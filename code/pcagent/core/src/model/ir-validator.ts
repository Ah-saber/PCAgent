import type {
  IRValidationResult,
  PhysicalModelIR,
  PhysicalParameterEntry,
  PhysicalTaskType,
  ProvenanceKind,
} from "../types.ts";

const VALID_PROVENANCE = new Set<ProvenanceKind>(["measured", "prior", "predicted", "optimized"]);
const VALID_TASKS = new Set<PhysicalTaskType>(["cloth", "elastic", "fluid", "plastic"]);

interface ParamRule {
  required: boolean;
  positive?: boolean;
  nonNegative?: boolean;
  minExclusive?: number;
  maxExclusive?: number;
  minInclusive?: number;
  maxInclusive?: number;
  expectedUnits?: string[];
  warnBelow?: number;
  warnAbove?: number;
}

const TASK_PARAM_RULES: Record<PhysicalTaskType, Record<string, ParamRule>> = {
  cloth: {
    density: { required: true, positive: true, expectedUnits: ["kg/m^2", "kg/m2"], warnBelow: 0.01, warnAbove: 10 },
    tri_ke: { required: true, positive: true, expectedUnits: ["N/m", "Pa*m", "1"] },
    tri_ka: { required: true, positive: true, expectedUnits: ["N/m", "Pa*m", "1"] },
    edge_ke: { required: true, positive: true, expectedUnits: ["N*m", "N", "1"] },
    friction: { required: false, minInclusive: 0, maxInclusive: 5, expectedUnits: ["1", ""] },
    thickness_m: { required: false, positive: true, maxExclusive: 0.1, expectedUnits: ["m"] },
  },
  elastic: {
    density: { required: true, positive: true, expectedUnits: ["kg/m^3", "kg/m3"] },
    young_modulus: { required: true, positive: true, expectedUnits: ["Pa", "kPa", "MPa"] },
    poisson_ratio: { required: true, minExclusive: -1, maxExclusive: 0.5, expectedUnits: ["1", ""] },
    friction: { required: false, minInclusive: 0, maxInclusive: 5, expectedUnits: ["1", ""] },
  },
  fluid: {
    density: { required: true, positive: true, expectedUnits: ["kg/m^3", "kg/m3"] },
    viscosity: { required: true, positive: true, expectedUnits: ["Pa*s", "Pa.s"] },
    surface_tension: { required: false, nonNegative: true, expectedUnits: ["N/m"] },
    bulk_modulus: { required: false, positive: true, expectedUnits: ["Pa"] },
  },
  plastic: {
    density: { required: true, positive: true, expectedUnits: ["kg/m^3", "kg/m3"] },
    young_modulus: { required: true, positive: true, expectedUnits: ["Pa", "kPa", "MPa"] },
    poisson_ratio: { required: true, minExclusive: -1, maxExclusive: 0.5, expectedUnits: ["1", ""] },
    yield_stress: { required: true, positive: true, expectedUnits: ["Pa", "kPa", "MPa"] },
    friction_angle_deg: { required: false, minInclusive: 0, maxInclusive: 89, expectedUnits: ["deg"] },
    hardening: { required: false, nonNegative: true, expectedUnits: ["1", ""] },
  },
};

function validateParamEntry(
  key: string,
  entry: PhysicalParameterEntry,
  rule: ParamRule | undefined,
  errors: string[],
  warnings: string[],
  unconfirmedPriorFields: string[],
): void {
  if (!entry || typeof entry !== "object") {
    errors.push(`Parameter "${key}" must be an object`);
    return;
  }
  if (typeof entry.value !== "number" || !Number.isFinite(entry.value)) {
    errors.push(`Parameter "${key}" value must be a finite number (got ${String(entry.value)})`);
  }
  if (typeof entry.unit !== "string" || !entry.unit.trim()) {
    errors.push(`Parameter "${key}" must declare a non-empty unit (use "1" for dimensionless quantities)`);
  }
  if (!VALID_PROVENANCE.has(entry.provenance)) {
    errors.push(`Parameter "${key}" has invalid provenance "${String(entry.provenance)}"`);
  }
  if (typeof entry.source !== "string" || !entry.source.trim()) {
    errors.push(`Parameter "${key}" must declare a non-empty source`);
  }

  // STRICT PROVENANCE GATE: Any `prior` parameter MUST have explicit user confirmation timestamp.
  if (entry.provenance === "prior") {
    const confirmed = typeof entry.userConfirmedAt === "string" && entry.userConfirmedAt.trim().length > 0;
    if (!confirmed) {
      unconfirmedPriorFields.push(key);
      errors.push(
        `Provenance gate violation: parameter "${key}" is marked provenance="prior" without explicit userConfirmedAt confirmation`,
      );
    }
  }

  if (entry.bounds) {
    const [lo, hi] = entry.bounds;
    if (typeof lo !== "number" || typeof hi !== "number" || !Number.isFinite(lo) || !Number.isFinite(hi) || lo >= hi) {
      errors.push(`Parameter "${key}" bounds must be [low, high] with low < high`);
    } else if (typeof entry.value === "number" && (entry.value < lo || entry.value > hi)) {
      errors.push(`Parameter "${key}" value ${entry.value} lies outside declared bounds [${lo}, ${hi}]`);
    }
  }

  if (rule && typeof entry.value === "number" && Number.isFinite(entry.value)) {
    if (rule.positive && entry.value <= 0) {
      errors.push(`Parameter "${key}" must be > 0 (got ${entry.value})`);
    }
    if (rule.nonNegative && entry.value < 0) {
      errors.push(`Parameter "${key}" must be >= 0 (got ${entry.value})`);
    }
    if (rule.minExclusive !== undefined && entry.value <= rule.minExclusive) {
      errors.push(`Parameter "${key}" must be > ${rule.minExclusive} (got ${entry.value})`);
    }
    if (rule.maxExclusive !== undefined && entry.value >= rule.maxExclusive) {
      errors.push(`Parameter "${key}" must be < ${rule.maxExclusive} (got ${entry.value})`);
    }
    if (rule.minInclusive !== undefined && entry.value < rule.minInclusive) {
      errors.push(`Parameter "${key}" must be >= ${rule.minInclusive} (got ${entry.value})`);
    }
    if (rule.maxInclusive !== undefined && entry.value > rule.maxInclusive) {
      errors.push(`Parameter "${key}" must be <= ${rule.maxInclusive} (got ${entry.value})`);
    }
    if (rule.warnBelow !== undefined && entry.value < rule.warnBelow) {
      warnings.push(`Parameter "${key}"=${entry.value} is unusually small (< ${rule.warnBelow})`);
    }
    if (rule.warnAbove !== undefined && entry.value > rule.warnAbove) {
      warnings.push(`Parameter "${key}"=${entry.value} is unusually large (> ${rule.warnAbove})`);
    }
    if (rule.expectedUnits && rule.expectedUnits.length > 0 && entry.unit && !rule.expectedUnits.includes(entry.unit.trim())) {
      warnings.push(
        `Parameter "${key}" uses unit "${entry.unit}"; expected one of [${rule.expectedUnits.join(", ")}]`,
      );
    }
  }
}

/**
 * Validate a solver-agnostic Physical Model IR against task-specific physical constraints
 * and the mandatory Provenance confirmation gate.
 */
export function validatePhysicalModelIR(model: PhysicalModelIR): IRValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const unconfirmedPriorFields: string[] = [];

  if (model.schemaVersion !== "pcagent.physical_model/v1") {
    errors.push(`Unsupported PhysicalModelIR schemaVersion "${String(model.schemaVersion)}"`);
  }
  if (!model.modelId || !/^[a-zA-Z0-9._-]+$/.test(model.modelId)) {
    errors.push(`Invalid modelId "${String(model.modelId)}"`);
  }
  if (!VALID_TASKS.has(model.taskType)) {
    errors.push(`Unsupported taskType "${String(model.taskType)}"; expected cloth|elastic|fluid|plastic`);
    return { valid: false, errors, warnings, unconfirmedPriorFields };
  }
  if (!Number.isInteger(model.version) || model.version < 1) {
    errors.push(`Model version must be a positive integer (got ${String(model.version)})`);
  }
  if (!model.parameters || typeof model.parameters !== "object") {
    errors.push("PhysicalModelIR.parameters must be a non-empty record");
    return { valid: false, errors, warnings, unconfirmedPriorFields };
  }

  const rules = TASK_PARAM_RULES[model.taskType];
  for (const [reqKey, rule] of Object.entries(rules)) {
    if (rule.required && !(reqKey in model.parameters)) {
      errors.push(`Missing required ${model.taskType} parameter "${reqKey}"`);
    }
  }
  for (const [key, entry] of Object.entries(model.parameters)) {
    validateParamEntry(key, entry, rules[key], errors, warnings, unconfirmedPriorFields);
  }

  // Geometry consistency checks when inline cloth mesh is present
  if (model.geometry?.mesh) {
    const mesh = model.geometry.mesh;
    const nVerts = mesh.restVertices?.length ?? 0;
    const nTris = mesh.triangles?.length ?? 0;
    if (nVerts < 3) errors.push(`Cloth mesh requires at least 3 rest vertices (got ${nVerts})`);
    if (nTris < 1) errors.push(`Cloth mesh requires at least 1 triangle (got ${nTris})`);
    for (let i = 0; i < nTris; i += 1) {
      const tri = mesh.triangles[i];
      if (!Array.isArray(tri) || tri.length !== 3 || tri.some((idx) => idx < 0 || idx >= nVerts)) {
        errors.push(`Invalid triangle at index ${i}: vertex index out of range [0, ${nVerts - 1}]`);
        break;
      }
    }
    if (mesh.initialPositions && mesh.initialPositions.length !== nVerts) {
      errors.push(`mesh.initialPositions length (${mesh.initialPositions.length}) must match restVertices (${nVerts})`);
    }
    if (model.boundary?.graspTracks) {
      for (const track of model.boundary.graspTracks) {
        if (track.clothVertexId < 0 || track.clothVertexId >= nVerts) {
          errors.push(`Grasp track clothVertexId=${track.clothVertexId} out of mesh vertex range [0, ${nVerts - 1}]`);
        }
        if (!Array.isArray(track.positions) || track.positions.length === 0) {
          errors.push(`Grasp track for vertex ${track.clothVertexId} has empty positions`);
        }
      }
    }
  }

  if (model.solverDefaults?.dt !== undefined && model.solverDefaults.dt <= 0) {
    errors.push(`solverDefaults.dt must be > 0 (got ${model.solverDefaults.dt})`);
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    unconfirmedPriorFields,
  };
}
