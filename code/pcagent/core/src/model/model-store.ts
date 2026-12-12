import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type {
  ObservationRecord,
  PhysicalBoundarySpec,
  PhysicalModelIR,
  PhysicalParameterEntry,
  PhysicalTaskType,
  WorkspaceSpec,
} from "../types.ts";
import { ensureWorkspaceLayout } from "../workspace/workspace-store.ts";
import { validatePhysicalModelIR } from "./ir-validator.ts";

export interface CreatePhysicalModelInput {
  slug: string;
  taskType: PhysicalTaskType;
  name?: string;
  parameters: Record<string, PhysicalParameterEntry>;
  geometry: PhysicalModelIR["geometry"];
  boundary: PhysicalBoundarySpec;
  lineage?: PhysicalModelIR["lineage"];
  solverDefaults?: PhysicalModelIR["solverDefaults"];
  /** Optional Observation record whose explicit confirmations can stamp matching prior entries. */
  observation?: ObservationRecord;
}

export interface ConfirmPriorUpdate {
  value: number;
  unit?: string;
  confirmedBy?: string;
  source?: string;
  note?: string;
  bounds?: [number, number];
}

export interface MeasuredOverrideUpdate {
  value: number;
  unit?: string;
  source?: string;
  note?: string;
}

function sanitizeSlug(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 36) || "model"
  );
}

/**
 * Immutable versioned store for solver-agnostic `PhysicalModelIR` documents under `<workspace>/models/`.
 * Every creation or modification produces a new `pm_<task>_<slug>_v<N>` version and enforces
 * `IRValidator` + the mandatory `Provenance` confirmation gate before persisting.
 */
export class PhysicalModelStore {
  public readonly spec: WorkspaceSpec;
  private readonly manifestFile: string;

  constructor(rootDir: string) {
    this.spec = ensureWorkspaceLayout(rootDir);
    this.manifestFile = this.spec.manifestFiles.models;
  }

  list(filter?: { taskType?: PhysicalTaskType; observationId?: string; slug?: string }): PhysicalModelIR[] {
    let items = this.readManifest();
    if (filter?.taskType) {
      items = items.filter((m) => m.taskType === filter.taskType);
    }
    if (filter?.observationId) {
      items = items.filter((m) => m.lineage.observationId === filter.observationId);
    }
    if (filter?.slug) {
      const s = sanitizeSlug(filter.slug);
      items = items.filter((m) => m.slug === s);
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.version - a.version);
  }

  get(modelId: string): PhysicalModelIR | null {
    const file = join(this.spec.modelsDir, modelId, "model.json");
    if (existsSync(file)) {
      try {
        return JSON.parse(readFileSync(file, "utf8")) as PhysicalModelIR;
      } catch {
        // fallback to manifest
      }
    }
    return this.readManifest().find((m) => m.modelId === modelId) ?? null;
  }

  create(input: CreatePhysicalModelInput): PhysicalModelIR {
    const slug = sanitizeSlug(input.slug);
    const existing = this.readManifest().filter((m) => m.taskType === input.taskType && m.slug === slug);
    const nextVersion = existing.reduce((max, m) => Math.max(max, m.version), 0) + 1;
    const modelId = `pm_${input.taskType}_${slug}_v${nextVersion}`;

    const clonedParams: Record<string, PhysicalParameterEntry> = {};
    for (const [k, v] of Object.entries(input.parameters)) {
      const entry: PhysicalParameterEntry = { ...v };
      // If caller linked an Observation with an explicit confirmation for this prior field, stamp it automatically.
      if (entry.provenance === "prior" && !entry.userConfirmedAt && input.observation) {
        const match = (input.observation.confirmations ?? []).find(
          (c) => c.field === k && c.decision === "accept_prior",
        );
        if (match) {
          entry.userConfirmedAt = match.confirmedAt;
          entry.confirmedBy = match.confirmedBy;
        }
      }
      clonedParams[k] = entry;
    }

    const geometry: PhysicalModelIR["geometry"] = {
      ...input.geometry,
      vertexCount: input.geometry.vertexCount ?? input.geometry.mesh?.restVertices.length,
      faceCount: input.geometry.faceCount ?? input.geometry.mesh?.triangles.length,
    };

    const candidate: PhysicalModelIR = {
      schemaVersion: "pcagent.physical_model/v1",
      modelId,
      slug,
      version: nextVersion,
      taskType: input.taskType,
      name: input.name?.trim() || `${input.taskType}:${slug} v${nextVersion}`,
      createdAt: new Date().toISOString(),
      lineage: {
        ...(input.lineage ?? {}),
        ...(input.observation && !input.lineage?.observationId
          ? { observationId: input.observation.observationId }
          : {}),
      },
      geometry,
      parameters: clonedParams,
      boundary: input.boundary,
      ...(input.solverDefaults ? { solverDefaults: input.solverDefaults } : {}),
    };

    const validation = validatePhysicalModelIR(candidate);
    if (!validation.valid) {
      throw new Error(`Invalid PhysicalModelIR (${modelId}): ${validation.errors.join("; ")}`);
    }
    candidate.validationSummary = {
      valid: true,
      checkedAt: new Date().toISOString(),
      errors: [],
      warnings: validation.warnings,
    };

    return this.persistImmutable(candidate);
  }

  createNewVersion(
    parentModelId: string,
    patch: {
      name?: string;
      parameters?: Record<string, PhysicalParameterEntry>;
      geometry?: PhysicalModelIR["geometry"];
      boundary?: PhysicalBoundarySpec;
      solverDefaults?: PhysicalModelIR["solverDefaults"];
      sourceRunId?: string;
      note?: string;
      calibrationMetrics?: Record<string, number | string>;
    },
  ): PhysicalModelIR {
    const parent = this.get(parentModelId);
    if (!parent) {
      throw new Error(`Parent PhysicalModelIR not found: ${parentModelId}`);
    }

    const existing = this.readManifest().filter((m) => m.taskType === parent.taskType && m.slug === parent.slug);
    const nextVersion = existing.reduce((max, m) => Math.max(max, m.version), parent.version) + 1;
    const modelId = `pm_${parent.taskType}_${parent.slug}_v${nextVersion}`;

    const mergedParams: Record<string, PhysicalParameterEntry> = {};
    for (const [k, v] of Object.entries(parent.parameters)) {
      mergedParams[k] = { ...v };
    }
    if (patch.parameters) {
      for (const [k, v] of Object.entries(patch.parameters)) {
        mergedParams[k] = { ...v };
      }
    }

    const candidate: PhysicalModelIR = {
      schemaVersion: "pcagent.physical_model/v1",
      modelId,
      slug: parent.slug,
      version: nextVersion,
      taskType: parent.taskType,
      name: patch.name?.trim() || `${parent.taskType}:${parent.slug} v${nextVersion}`,
      createdAt: new Date().toISOString(),
      lineage: {
        parentModelId: parent.modelId,
        observationId: parent.lineage.observationId,
        sourceRunId: patch.sourceRunId ?? parent.lineage.sourceRunId,
        note: patch.note,
      },
      geometry: patch.geometry ?? parent.geometry,
      parameters: mergedParams,
      boundary: patch.boundary ?? parent.boundary,
      solverDefaults: patch.solverDefaults ?? parent.solverDefaults,
    };

    const validation = validatePhysicalModelIR(candidate);
    if (!validation.valid) {
      throw new Error(`Invalid PhysicalModelIR (${modelId}): ${validation.errors.join("; ")}`);
    }
    candidate.validationSummary = {
      valid: true,
      checkedAt: new Date().toISOString(),
      errors: [],
      warnings: validation.warnings,
      ...(patch.calibrationMetrics ? { calibrationMetrics: patch.calibrationMetrics } : {}),
    };

    return this.persistImmutable(candidate);
  }

  /**
   * Explicitly confirm one or more `prior` parameters on an existing model,
   * producing a new immutable version stamped with `userConfirmedAt`.
   */
  confirmPrior(
    parentModelId: string,
    priors: Record<string, ConfirmPriorUpdate>,
    note?: string,
  ): PhysicalModelIR {
    const parent = this.get(parentModelId);
    if (!parent) throw new Error(`Parent PhysicalModelIR not found: ${parentModelId}`);
    const now = new Date().toISOString();
    const updates: Record<string, PhysicalParameterEntry> = {};
    for (const [key, item] of Object.entries(priors)) {
      const prev = parent.parameters[key];
      updates[key] = {
        value: item.value,
        unit: item.unit ?? prev?.unit ?? "1",
        provenance: "prior",
        source: item.source ?? "user_confirmed_prior",
        userConfirmedAt: now,
        confirmedBy: item.confirmedBy ?? "user",
        ...(item.bounds ? { bounds: item.bounds } : prev?.bounds ? { bounds: prev.bounds } : {}),
        ...(item.note ? { note: item.note } : {}),
      };
    }
    return this.createNewVersion(parentModelId, {
      parameters: updates,
      note: note ?? `User explicitly confirmed prior parameters: ${Object.keys(priors).join(", ")}`,
    });
  }

  /**
   * Upgrade parameters (e.g., replacing prior density with weighed value) to `provenance="measured"`,
   * creating a new immutable version without mutating any historical version.
   */
  overrideMeasured(
    parentModelId: string,
    overrides: Record<string, MeasuredOverrideUpdate>,
    note?: string,
  ): PhysicalModelIR {
    const parent = this.get(parentModelId);
    if (!parent) throw new Error(`Parent PhysicalModelIR not found: ${parentModelId}`);
    const updates: Record<string, PhysicalParameterEntry> = {};
    for (const [key, item] of Object.entries(overrides)) {
      const prev = parent.parameters[key];
      updates[key] = {
        value: item.value,
        unit: item.unit ?? prev?.unit ?? "1",
        provenance: "measured",
        source: item.source ?? "user_measurement",
        ...(prev?.bounds ? { bounds: prev.bounds } : {}),
        ...(item.note ? { note: item.note } : {}),
      };
    }
    return this.createNewVersion(parentModelId, {
      parameters: updates,
      note: note ?? `Measured override for: ${Object.keys(overrides).join(", ")}`,
    });
  }

  private persistImmutable(model: PhysicalModelIR): PhysicalModelIR {
    const modelDir = join(this.spec.modelsDir, model.modelId);
    if (existsSync(modelDir)) {
      throw new Error(`Model version "${model.modelId}" already exists and is immutable`);
    }
    mkdirSync(modelDir, { recursive: true });
    writeFileSync(join(modelDir, "model.json"), JSON.stringify(model, null, 2), "utf8");

    const list = this.readManifest();
    list.unshift(model);
    mkdirSync(this.spec.modelsDir, { recursive: true });
    writeFileSync(this.manifestFile, JSON.stringify(list, null, 2), "utf8");
    return model;
  }

  private readManifest(): PhysicalModelIR[] {
    if (!existsSync(this.manifestFile)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.manifestFile, "utf8"));
      return Array.isArray(parsed) ? (parsed as PhysicalModelIR[]) : [];
    } catch {
      return [];
    }
  }
}
