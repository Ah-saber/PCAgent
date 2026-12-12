export interface YamlValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Lightweight zero-dependency YAML parser covering NeDO config subset (maps, lists, inline lists/dicts, scalars).
 * Keeps @pcagent/core self-contained with zero runtime npm dependencies.
 */
export function parseSimpleYaml(text: string): Record<string, unknown> {
  const lines = text.split(/\r?\n/);
  const root: Record<string, unknown> = {};
  const stack: Array<{ indent: number; container: Record<string, unknown> | unknown[]; parentKey?: string }> = [
    { indent: -1, container: root },
  ];

  const parseScalar = (raw: string): unknown => {
    const trimmed = raw.trim();
    if (trimmed === "" || trimmed === "null" || trimmed === "~") return null;
    if (trimmed === "true") return true;
    if (trimmed === "false") return false;
    if (/^-?\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
    if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) return Number.parseFloat(trimmed);
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ) {
      return trimmed.slice(1, -1);
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      const inner = trimmed.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(",").map((item) => parseScalar(item));
    }
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      const inner = trimmed.slice(1, -1).trim();
      const obj: Record<string, unknown> = {};
      if (!inner) return obj;
      for (const part of inner.split(",")) {
        const idx = part.indexOf(":");
        if (idx > 0) {
          obj[part.slice(0, idx).trim()] = parseScalar(part.slice(idx + 1));
        }
      }
      return obj;
    }
    return trimmed;
  };

  for (let i = 0; i < lines.length; i += 1) {
    // Strip trailing comments outside quotes
    let line = lines[i];
    if (/^\s*#/.test(line) || !line.trim()) continue;
    const commentIdx = line.search(/\s+#/);
    if (commentIdx >= 0) line = line.slice(0, commentIdx);
    if (!line.trim()) continue;

    const indent = line.length - line.trimStart().length;
    const content = line.trim();

    while (stack.length > 1 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    const top = stack[stack.length - 1];

    if (content.startsWith("- ")) {
      const valueStr = content.slice(2).trim();
      if (!Array.isArray(top.container)) {
        // Attach array to previous key if needed
        throw new Error(`Unexpected list item at line ${i + 1}`);
      }
      top.container.push(parseScalar(valueStr));
      continue;
    }

    const colonIdx = content.indexOf(":");
    if (colonIdx <= 0) {
      throw new Error(`Invalid YAML syntax at line ${i + 1}: ${content}`);
    }
    const key = content.slice(0, colonIdx).trim();
    const rest = content.slice(colonIdx + 1).trim();

    if (Array.isArray(top.container)) {
      throw new Error(`Unexpected mapping key "${key}" inside list at line ${i + 1}`);
    }

    if (rest === "") {
      // Peek next non-empty line to see if child is list or map
      let nextIsList = false;
      for (let j = i + 1; j < lines.length; j += 1) {
        const nextLine = lines[j];
        if (!nextLine.trim() || /^\s*#/.test(nextLine)) continue;
        const nextIndent = nextLine.length - nextLine.trimStart().length;
        if (nextIndent > indent && nextLine.trim().startsWith("- ")) {
          nextIsList = true;
        }
        break;
      }
      const child: Record<string, unknown> | unknown[] = nextIsList ? [] : {};
      top.container[key] = child;
      stack.push({ indent, container: child, parentKey: key });
    } else {
      top.container[key] = parseScalar(rest);
    }
  }

  return root;
}

const KNOWN_SCENE_TYPES = new Set(["cloth_sphere", "twist", "squishy_ball", "teapot", "layered_beam"]);

export function validateNedoYaml(parsed: Record<string, unknown>, mode?: "infer" | "train"): YamlValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const detectedMode = mode ?? (parsed.train ? "train" : "infer");

  const physics = parsed.physics as Record<string, unknown> | undefined;
  if (physics && typeof physics === "object") {
    const dt = physics.dt;
    if (dt !== undefined && (typeof dt !== "number" || !Number.isFinite(dt) || dt <= 0)) {
      errors.push("physics.dt must be a positive number");
    } else if (typeof dt === "number" && dt > 0.05) {
      warnings.push(`physics.dt=${dt} is unusually large (> 0.05s) and may cause numerical instability`);
    }
  }

  const solver = parsed.solver as Record<string, unknown> | undefined;
  if (solver && typeof solver === "object") {
    const iters = solver.iterations;
    if (iters !== undefined && (typeof iters !== "number" || !Number.isInteger(iters) || iters < 1)) {
      errors.push("solver.iterations must be a positive integer");
    }
    const init = solver.initialization;
    if (init !== undefined && !["inertial", "adaptive", "gravity"].includes(String(init))) {
      errors.push(`solver.initialization must be one of inertial|adaptive|gravity (got ${String(init)})`);
    }
    if (detectedMode === "train" && solver.dat === true) {
      errors.push("solver.dat cannot be true during training (NeDO DAT is inference-only)");
    }
  }

  const material = parsed.material as Record<string, unknown> | undefined;
  if (material && typeof material === "object") {
    for (const key of ["density", "tri_ke", "tri_ka", "edge_ke", "young_modulus"]) {
      const val = material[key];
      if (val !== undefined && (typeof val !== "number" || !Number.isFinite(val) || val <= 0)) {
        errors.push(`material.${key} must be a positive number`);
      }
    }
    if (material.poisson_ratio !== undefined) {
      const nu = material.poisson_ratio;
      if (typeof nu !== "number" || nu <= -1 || nu >= 0.5) {
        errors.push(`material.poisson_ratio must lie in (-1, 0.5), got ${String(nu)}`);
      }
    }
  }

  if (detectedMode === "infer") {
    const scene = parsed.scene as Record<string, unknown> | undefined;
    if (!scene && !parsed.sequence) {
      errors.push("Inference config must specify either `scene` (procedural) or `sequence` (asset path)");
    }
    if (scene && typeof scene === "object") {
      const sceneType = String(scene.type ?? "");
      if (!KNOWN_SCENE_TYPES.has(sceneType)) {
        errors.push(`Unknown scene.type "${sceneType}"; expected one of ${[...KNOWN_SCENE_TYPES].join(", ")}`);
      }
    }
    if (parsed.save_stride !== undefined && (typeof parsed.save_stride !== "number" || parsed.save_stride < 1)) {
      errors.push("save_stride must be >= 1");
    }
    if (parsed.check_stride !== undefined && (typeof parsed.check_stride !== "number" || parsed.check_stride < 1)) {
      errors.push("check_stride must be >= 1");
    }
  } else {
    const train = parsed.train as Record<string, unknown> | undefined;
    if (!train || typeof train !== "object") {
      errors.push("Training config must include a `train` section");
    } else {
      const batch = train.batch_size;
      const pool = train.pool_size;
      if (typeof batch === "number" && typeof pool === "number" && (batch < 1 || batch > pool)) {
        errors.push(`train.batch_size (${batch}) must be within [1, pool_size=${pool}]`);
      }
      if (train.steps !== undefined && (typeof train.steps !== "number" || train.steps < 1)) {
        errors.push("train.steps must be a positive integer");
      }
    }
  }

  return { valid: errors.length === 0, errors, warnings };
}

/**
 * Rewrite a relative or missing top-level `base_config` field in custom NeDO YAML so remote
 * `infer.py` resolves `config.yaml` reliably even when the uploaded plan lives under `runs/<id>/inputs/`.
 * Absolute POSIX paths (starting with `/`) are preserved untouched.
 */
export function rewriteBaseConfigInYaml(yamlText: string, remoteBaseConfigPath: string): string {
  const normalizedTarget = remoteBaseConfigPath.trim();
  if (!normalizedTarget) return yamlText;

  const newline = yamlText.includes("\r\n") ? "\r\n" : "\n";
  const lines = yamlText.split(/\r?\n/);
  let foundIdx = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*#/.test(line) || !line.trim()) continue;
    // Match only top-level `base_config:` (no leading whitespace)
    const match = /^base_config\s*:\s*(.*)$/.exec(line);
    if (match) {
      foundIdx = i;
      const rawVal = match[1].replace(/\s+#.*$/, "").trim().replace(/^["']|["']$/g, "");
      if (rawVal.startsWith("/")) {
        return yamlText;
      }
      lines[i] = `base_config: ${normalizedTarget}`;
      return lines.join(newline);
    }
  }

  if (foundIdx === -1) {
    const trimmed = yamlText.trimStart();
    if (!trimmed) return `base_config: ${normalizedTarget}${newline}`;
    return `base_config: ${normalizedTarget}${newline}${yamlText}`;
  }
  return yamlText;
}
