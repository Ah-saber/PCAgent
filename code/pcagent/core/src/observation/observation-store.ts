import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, extname, join, relative, resolve } from "node:path";
import type {
  ObservationConfirmationRecord,
  ObservationFileEntry,
  ObservationModalitySummary,
  ObservationRecord,
  PhysicalTaskType,
  WorkspaceSpec,
} from "../types.ts";
import { ensureWorkspaceLayout } from "../workspace/workspace-store.ts";
import { inspectAsset } from "../nedo/asset-inspector.ts";
import { inspectNpzBuffer } from "../nedo/npz-reader.ts";

export interface IngestObservationInput {
  /** Existing local directory or file containing the raw observation bundle. Never modified in place. */
  sourcePath: string;
  /** Optional explicit observationId (must not already exist). */
  observationId?: string;
  /** Optional human-readable name. Defaults to basename(sourcePath). */
  name?: string;
  /** Optional physical task class hint (`cloth`, `elastic`, `fluid`, `plastic`). */
  taskHint?: PhysicalTaskType;
  /** Optional caller-supplied physical metadata (e.g. measured mass_kg, density, thickness_m, fps). */
  metadata?: Record<string, unknown>;
  notes?: string;
}

export interface RecordObservationConfirmationInput {
  gapId: string;
  field: string;
  decision: "accept_prior" | "provide_measured" | "acknowledge_gap";
  confirmedBy?: string;
  value?: number | string;
  unit?: string;
  note?: string;
}

function sanitizeSlug(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "obs"
  );
}

function makeObservationId(name: string): string {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const rand = randomBytes(2).toString("hex");
  return `obs_${sanitizeSlug(name)}_${stamp}_${rand}`;
}

function walkFilesDeterministic(rootPath: string): Array<{ absPath: string; relPosix: string }> {
  const stat = statSync(rootPath);
  if (stat.isFile()) {
    return [{ absPath: rootPath, relPosix: basename(rootPath) }];
  }
  const results: Array<{ absPath: string; relPosix: string }> = [];
  const visit = (dir: string) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(full);
      } else if (entry.isFile()) {
        const relPosix = relative(rootPath, full).replace(/\\/g, "/");
        results.push({ absPath: full, relPosix });
      }
    }
  };
  visit(rootPath);
  return results.sort((a, b) => a.relPosix.localeCompare(b.relPosix));
}

function sha256File(filePath: string): { sha256: string; sizeBytes: number } {
  const buf = readFileSync(filePath);
  return {
    sha256: createHash("sha256").update(buf).digest("hex"),
    sizeBytes: buf.byteLength,
  };
}

function toFinitePositive(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number.parseFloat(value);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

function extractNumericMeta(meta: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const val = toFinitePositive(meta[key]);
    if (val !== undefined) return val;
  }
  return undefined;
}

function extractResolution(meta: Record<string, unknown>): [number, number] | undefined {
  for (const key of ["resolution", "WH", "wh"]) {
    const candidate = meta[key];
    if (
      Array.isArray(candidate) &&
      candidate.length === 2 &&
      typeof candidate[0] === "number" &&
      typeof candidate[1] === "number" &&
      candidate[0] > 0 &&
      candidate[1] > 0
    ) {
      return [candidate[0], candidate[1]];
    }
  }
  if (typeof meta.width === "number" && typeof meta.height === "number" && meta.width > 0 && meta.height > 0) {
    return [meta.width, meta.height];
  }
  return undefined;
}

const NPZ_ACTION_KEYS = ["pin_positions", "pin_vertex_ids", "controller_points", "gripper_positions", "action", "actions"];
const MAX_INSPECT_NPZ_BYTES = 64 * 1024 * 1024;
const MAX_INSPECT_MESH_JSON_BYTES = 10 * 1024 * 1024;

function inspectEmbeddedTrackEvidence(
  files: ObservationFileEntry[],
  rawRoot: string,
  meta: Record<string, unknown>,
): { embeddedActionFiles: string[]; trackFrameCount?: number; inspectedTracks: string[] } {
  const embeddedActionFiles: string[] = [];
  const inspectedTracks: string[] = [];
  let trackFrameCount = extractNumericMeta(meta, ["trackFrameCount", "frame_num", "frame_len", "frameCount", "frames"]);

  if (!rawRoot || !existsSync(rawRoot)) {
    return { embeddedActionFiles, trackFrameCount, inspectedTracks };
  }

  let inspectedNpzCount = 0;
  for (const entry of files) {
    const rel = entry.relativePath;
    const lower = rel.toLowerCase();
    const base = basename(lower);
    const ext = extname(lower);
    const absPath = join(rawRoot, ...rel.split("/"));
    if (!existsSync(absPath)) continue;

    if (ext === ".npz" && entry.sizeBytes <= MAX_INSPECT_NPZ_BYTES && inspectedNpzCount < 4) {
      inspectedNpzCount += 1;
      try {
        const buf = readFileSync(absPath);
        const headers = inspectNpzBuffer(buf);
        const hasEmbeddedAction = NPZ_ACTION_KEYS.some((k) => headers.has(k));
        if (hasEmbeddedAction) {
          embeddedActionFiles.push(rel);
        }
        const framesFromNpz =
          headers.get("timestamps")?.shape[0] ??
          headers.get("cloth_points")?.shape[0] ??
          headers.get("tracked_points")?.shape[0] ??
          headers.get("pin_positions")?.shape[0];
        if (typeof framesFromNpz === "number" && framesFromNpz > 0) {
          trackFrameCount = Math.max(trackFrameCount ?? 0, framesFromNpz);
        }
        const summary = inspectAsset(absPath, buf);
        if (summary.valid) {
          inspectedTracks.push(`${rel}: ${summary.summaryText}`);
        }
      } catch {
        // Non-fatal: corrupted or non-standard .npz
      }
      continue;
    }

    if (ext === ".json" && (base === "rest_mesh.json" || base.includes("mesh")) && entry.sizeBytes <= MAX_INSPECT_MESH_JSON_BYTES) {
      try {
        const parsed = JSON.parse(readFileSync(absPath, "utf8")) as Record<string, unknown>;
        const meshObj =
          parsed.mesh && typeof parsed.mesh === "object" ? (parsed.mesh as Record<string, unknown>) : parsed;
        const boundaryObj =
          parsed.boundary && typeof parsed.boundary === "object"
            ? (parsed.boundary as Record<string, unknown>)
            : parsed;
        const verts = Array.isArray(meshObj.restVertices) ? meshObj.restVertices.length : 0;
        const tris = Array.isArray(meshObj.triangles) ? meshObj.triangles.length : 0;
        const graspTracks = Array.isArray(boundaryObj.graspTracks) ? boundaryObj.graspTracks : [];
        const timestamps = Array.isArray(boundaryObj.timestamps) ? boundaryObj.timestamps : [];
        if (graspTracks.length > 0) {
          embeddedActionFiles.push(rel);
        }
        const firstTrack = graspTracks[0] as Record<string, unknown> | undefined;
        const trackLen =
          (Array.isArray(firstTrack?.positions) ? firstTrack.positions.length : 0) ||
          timestamps.length ||
          (typeof parsed.numFrames === "number" ? parsed.numFrames : 0);
        if (trackLen > 0) {
          trackFrameCount = Math.max(trackFrameCount ?? 0, trackLen);
        }
        if (verts > 0 || graspTracks.length > 0) {
          inspectedTracks.push(
            `${rel}: 初始网格 ${verts} 顶点, ${tris} 三角面片${graspTracks.length > 0 ? `, 含 ${graspTracks.length} 条抓手/固定点轨迹 (${trackLen || "?"} 帧)` : ""}`,
          );
        }
      } catch {
        // Non-fatal: ignore non-mesh JSON
      }
    }
  }

  return { embeddedActionFiles, trackFrameCount, inspectedTracks };
}

/**
 * Non-destructively enriches an already-archived ObservationRecord's modality view by inspecting
 * its read-only raw `.npz` tracks, `rest_mesh.json`, and `metadata` without mutating any files on disk.
 */
export function inspectObservationRuntimeModalities(obs: ObservationRecord): {
  modalities: ObservationModalitySummary;
  inspectedTracks: string[];
} {
  const { embeddedActionFiles, trackFrameCount, inspectedTracks } = inspectEmbeddedTrackEvidence(
    obs.files ?? [],
    obs.rawDir,
    obs.metadata ?? {},
  );
  const mergedActionFiles = Array.from(new Set([...(obs.modalities.actionFiles ?? []), ...embeddedActionFiles]));
  const resolution = obs.modalities.resolution ?? extractResolution(obs.metadata ?? {});
  const mergedTrackFrames = obs.modalities.trackFrameCount ?? trackFrameCount;
  const modalities: ObservationModalitySummary = {
    ...obs.modalities,
    hasActionTrajectory: obs.modalities.hasActionTrajectory || mergedActionFiles.length > 0,
    actionFiles: mergedActionFiles,
    ...(mergedTrackFrames !== undefined ? { trackFrameCount: mergedTrackFrames } : {}),
    ...(resolution ? { resolution } : {}),
  };
  return { modalities, inspectedTracks };
}

function detectModalities(
  files: ObservationFileEntry[],
  rawRoot: string,
  extraMeta: Record<string, unknown>,
): { modalities: ObservationModalitySummary; mergedMetadata: Record<string, unknown> } {
  const mergedMetadata: Record<string, unknown> = {};
  let hasMetadataFile = false;

  const rgbCameraDirs = new Set<string>();
  const depthCameraDirs = new Set<string>();
  let rgbFrameCount = 0;
  let depthFrameCount = 0;
  const rgbVideoFiles: string[] = [];
  const calibrationFiles: string[] = [];
  const trackFiles: string[] = [];
  const processedPcdFiles: string[] = [];
  const actionFiles: string[] = [];

  let totalBytes = 0;

  for (const entry of files) {
    totalBytes += entry.sizeBytes;
    const rel = entry.relativePath;
    const lower = rel.toLowerCase();
    const base = basename(lower);
    const ext = extname(lower);
    const segments = lower.split("/");

    // Load bundled metadata JSON if present
    if (
      ext === ".json" &&
      (base === "metadata.json" || base === "obs_meta.json" || base === "info.json" || base === "meta.json")
    ) {
      hasMetadataFile = true;
      try {
        const parsed = JSON.parse(readFileSync(join(rawRoot, rel), "utf8"));
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          Object.assign(mergedMetadata, parsed as Record<string, unknown>);
        }
      } catch {
        // Ignore malformed metadata json; keep file indexed
      }
    }

    // Calibration files (PhysTwin calibrate.pkl, intrinsics/extrinsics JSON/NPY/YAML)
    if (
      base === "calibrate.pkl" ||
      base.includes("calibrat") ||
      base.includes("intrinsic") ||
      base.includes("extrinsic") ||
      base.includes("cam_param") ||
      (base.includes("camera") && [".json", ".yaml", ".yml", ".pkl", ".npz", ".npy"].includes(ext))
    ) {
      calibrationFiles.push(rel);
    }

    // Tracks / PhysTwin final_data.pkl / 3D tracks
    if (
      base === "final_data.pkl" ||
      base.includes("track") ||
      (base.includes("pcd") && [".npz", ".npy", ".pkl"].includes(ext)) ||
      (segments.includes("tracks") && [".npz", ".npy", ".pkl", ".json"].includes(ext))
    ) {
      trackFiles.push(rel);
    }

    // Processed point clouds / meshes
    if (
      ext === ".pcd" ||
      ext === ".ply" ||
      (segments.some((s) => s.includes("pcd") || s.includes("pointcloud") || s.includes("processed")) &&
        [".pcd", ".ply", ".npz", ".npy", ".pkl"].includes(ext))
    ) {
      processedPcdFiles.push(rel);
    }

    // Action / gripper / robot / pin trajectories
    if (
      base.includes("action") ||
      base.includes("gripper") ||
      base.includes("hand_pose") ||
      base.includes("ee_pose") ||
      base.includes("robot_state") ||
      base.includes("pins") ||
      base.includes("control")
    ) {
      actionFiles.push(rel);
    }

    // RGB videos
    if ([".mp4", ".mov", ".avi", ".mkv", ".webm"].includes(ext)) {
      rgbVideoFiles.push(rel);
      const camKey = segments.length > 1 ? segments.slice(0, -1).join("/") : base;
      rgbCameraDirs.add(camKey);
    }

    // Depth images / arrays
    const isDepthPath = segments.some((s) => s === "depth" || s.startsWith("depth_") || s.includes("depth"));
    if (isDepthPath && [".npy", ".png", ".exr", ".tiff", ".tif", ".npz"].includes(ext)) {
      depthFrameCount += 1;
      const camKey = segments.length > 1 ? segments.slice(0, -1).join("/") : "depth";
      depthCameraDirs.add(camKey);
      continue;
    }

    // RGB frames
    const isRgbPath =
      segments.some((s) => s === "color" || s === "rgb" || s.startsWith("cam") || s === "images" || s === "frames") ||
      (!isDepthPath && !segments.some((s) => s.includes("mask")));
    if (isRgbPath && [".png", ".jpg", ".jpeg", ".bmp", ".webp"].includes(ext)) {
      rgbFrameCount += 1;
      const camKey = segments.length > 1 ? segments.slice(0, -1).join("/") : "rgb";
      rgbCameraDirs.add(camKey);
    }
  }

  Object.assign(mergedMetadata, extraMeta);

  const measuredMassKg = extractNumericMeta(mergedMetadata, ["measuredMassKg", "mass_kg", "massKg", "mass"]);
  const measuredDensity = extractNumericMeta(mergedMetadata, [
    "measuredDensity",
    "area_density",
    "areaDensity",
    "density",
    "density_kg_m2",
    "density_kg_m3",
  ]);
  const measuredThicknessM = extractNumericMeta(mergedMetadata, ["measuredThicknessM", "thickness_m", "thickness"]);
  const fps = extractNumericMeta(mergedMetadata, ["fps", "frame_rate", "frameRate"]);
  const resolution = extractResolution(mergedMetadata);
  const { embeddedActionFiles, trackFrameCount } = inspectEmbeddedTrackEvidence(files, rawRoot, mergedMetadata);
  const allActionFiles = Array.from(new Set([...actionFiles, ...embeddedActionFiles]));

  const modalities: ObservationModalitySummary = {
    rgbCameras: rgbCameraDirs.size,
    rgbFrameCount,
    rgbVideoFiles,
    depthCameras: depthCameraDirs.size,
    depthFrameCount,
    hasCalibration: calibrationFiles.length > 0 || Boolean(mergedMetadata.hasCalibration),
    calibrationFiles,
    hasTracks: trackFiles.length > 0 || Boolean(mergedMetadata.hasTracks),
    trackFiles,
    hasProcessedPcd: processedPcdFiles.length > 0 || Boolean(mergedMetadata.hasProcessedPcd),
    processedPcdFiles,
    hasActionTrajectory: allActionFiles.length > 0 || Boolean(mergedMetadata.hasActionTrajectory),
    actionFiles: allActionFiles,
    hasMetadata: hasMetadataFile || Object.keys(extraMeta).length > 0,
    ...(measuredMassKg !== undefined ? { measuredMassKg } : {}),
    ...(measuredDensity !== undefined ? { measuredDensity } : {}),
    ...(measuredThicknessM !== undefined ? { measuredThicknessM } : {}),
    ...(fps !== undefined ? { fps } : {}),
    ...(trackFrameCount !== undefined ? { trackFrameCount } : {}),
    ...(resolution ? { resolution } : {}),
    totalFiles: files.length,
    totalBytes,
  };

  return { modalities, mergedMetadata };
}

/**
 * Read-only multi-modal Observation store backed by `<workspace>/observations/`.
 * Guarantees raw observation files are archived immutably with SHA-256 hashes,
 * never overwritten silently, and never mutated in place.
 */
export class ObservationStore {
  public readonly spec: WorkspaceSpec;
  private readonly manifestFile: string;

  constructor(rootDir: string) {
    this.spec = ensureWorkspaceLayout(rootDir);
    this.manifestFile = this.spec.manifestFiles.observations;
  }

  list(filter?: { taskHint?: PhysicalTaskType; query?: string }): ObservationRecord[] {
    let items = this.readManifest();
    if (filter?.taskHint) {
      items = items.filter((o) => o.taskHint === filter.taskHint);
    }
    if (filter?.query?.trim()) {
      const q = filter.query.trim().toLowerCase();
      items = items.filter(
        (o) =>
          o.observationId.toLowerCase().includes(q) ||
          o.name.toLowerCase().includes(q) ||
          (o.notes ?? "").toLowerCase().includes(q),
      );
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(observationId: string): ObservationRecord | null {
    const file = join(this.spec.observationsDir, observationId, "observation.json");
    if (existsSync(file)) {
      try {
        return JSON.parse(readFileSync(file, "utf8")) as ObservationRecord;
      } catch {
        // fallback to manifest
      }
    }
    return this.readManifest().find((o) => o.observationId === observationId) ?? null;
  }

  ingest(input: IngestObservationInput): ObservationRecord {
    const absSource = resolve(input.sourcePath);
    if (!existsSync(absSource)) {
      throw new Error(`Observation source path does not exist: ${absSource}`);
    }

    const displayName = input.name?.trim() || basename(absSource);
    const observationId = input.observationId?.trim() || makeObservationId(displayName);
    if (!/^[a-zA-Z0-9._-]+$/.test(observationId)) {
      throw new Error(`Invalid observationId "${observationId}": only [a-zA-Z0-9._-] allowed`);
    }

    const existingList = this.readManifest();
    const localDir = join(this.spec.observationsDir, observationId);
    if (existsSync(localDir) || existingList.some((o) => o.observationId === observationId)) {
      throw new Error(`Observation "${observationId}" already exists and cannot be overwritten`);
    }

    const rawDir = join(localDir, "raw");
    mkdirSync(rawDir, { recursive: true });

    const sourceFiles = walkFilesDeterministic(absSource);
    if (sourceFiles.length === 0) {
      throw new Error(`Observation source directory is empty: ${absSource}`);
    }

    const entries: ObservationFileEntry[] = [];
    const bundleHasher = createHash("sha256");

    for (const sf of sourceFiles) {
      const destFile = join(rawDir, ...sf.relPosix.split("/"));
      mkdirSync(dirname(destFile), { recursive: true });
      copyFileSync(sf.absPath, destFile);
      const { sha256, sizeBytes } = sha256File(destFile);
      entries.push({ relativePath: sf.relPosix, sizeBytes, sha256 });
      bundleHasher.update(`${sf.relPosix}:${sha256}\n`);
    }

    const bundleSha256 = bundleHasher.digest("hex");
    const { modalities, mergedMetadata } = detectModalities(entries, rawDir, input.metadata ?? {});

    const record: ObservationRecord = {
      observationId,
      name: displayName,
      taskHint: input.taskHint,
      sourcePath: absSource,
      localDir,
      rawDir,
      readOnly: true,
      createdAt: new Date().toISOString(),
      bundleSha256,
      modalities,
      files: entries,
      metadata: mergedMetadata,
      confirmations: [],
      notes: input.notes,
    };

    writeFileSync(join(localDir, "observation.json"), JSON.stringify(record, null, 2), "utf8");
    existingList.unshift(record);
    this.writeManifest(existingList);
    return record;
  }

  /**
   * Verify that none of the archived read-only raw files have been tampered with or deleted.
   */
  verifyIntegrity(observationId: string): { valid: boolean; mismatches: string[] } {
    const record = this.get(observationId);
    if (!record) {
      return { valid: false, mismatches: [`Observation not found: ${observationId}`] };
    }
    const mismatches: string[] = [];
    const hasher = createHash("sha256");
    for (const entry of record.files) {
      const abs = join(record.rawDir, ...entry.relativePath.split("/"));
      if (!existsSync(abs)) {
        mismatches.push(`Missing raw file: ${entry.relativePath}`);
        continue;
      }
      const { sha256 } = sha256File(abs);
      if (sha256 !== entry.sha256) {
        mismatches.push(`Modified raw file: ${entry.relativePath}`);
      }
      hasher.update(`${entry.relativePath}:${sha256}\n`);
    }
    if (mismatches.length === 0 && hasher.digest("hex") !== record.bundleSha256) {
      mismatches.push("Bundle SHA-256 mismatch");
    }
    return { valid: mismatches.length === 0, mismatches };
  }

  /**
   * Record an explicit user confirmation for a missing observation item / prior assumption.
   * Appends metadata to `observation.json` only — raw files under `raw/` are NEVER touched.
   */
  recordConfirmation(observationId: string, input: RecordObservationConfirmationInput): ObservationRecord {
    const record = this.get(observationId);
    if (!record) {
      throw new Error(`Observation not found: ${observationId}`);
    }
    if (!input.gapId.trim() || !input.field.trim()) {
      throw new Error("recordConfirmation requires non-empty gapId and field");
    }

    const confirmation: ObservationConfirmationRecord = {
      id: `cnf_${Date.now().toString(36)}_${randomBytes(2).toString("hex")}`,
      gapId: input.gapId.trim(),
      field: input.field.trim(),
      decision: input.decision,
      confirmedAt: new Date().toISOString(),
      confirmedBy: input.confirmedBy?.trim() || "user",
      ...(input.value !== undefined ? { value: input.value } : {}),
      ...(input.unit ? { unit: input.unit } : {}),
      ...(input.note ? { note: input.note } : {}),
    };

    record.confirmations = [...(record.confirmations ?? []), confirmation];
    // If user provided an actual measured value, mirror it in modalities summary for downstream checks
    if (input.decision === "provide_measured" && typeof input.value === "number" && Number.isFinite(input.value) && input.value > 0) {
      if (input.field === "density" || input.field === "area_density") {
        record.modalities.measuredDensity = input.value;
      } else if (input.field === "mass_kg" || input.field === "mass") {
        record.modalities.measuredMassKg = input.value;
      } else if (input.field === "thickness_m" || input.field === "thickness") {
        record.modalities.measuredThicknessM = input.value;
      }
    }

    writeFileSync(join(record.localDir, "observation.json"), JSON.stringify(record, null, 2), "utf8");
    const list = this.readManifest();
    const nextList = list.map((o) => (o.observationId === observationId ? record : o));
    if (!nextList.some((o) => o.observationId === observationId)) {
      nextList.unshift(record);
    }
    this.writeManifest(nextList);
    return record;
  }

  private readManifest(): ObservationRecord[] {
    if (!existsSync(this.manifestFile)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.manifestFile, "utf8"));
      return Array.isArray(parsed) ? (parsed as ObservationRecord[]) : [];
    } catch {
      return [];
    }
  }

  private writeManifest(items: ObservationRecord[]): void {
    mkdirSync(this.spec.observationsDir, { recursive: true });
    writeFileSync(this.manifestFile, JSON.stringify(items, null, 2), "utf8");
  }
}
