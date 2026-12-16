import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BlenderQaSummary,
  BlenderRunSummary,
  ComputeTarget,
  NedoArtifactRecord,
  NedoRunRecord,
} from "../types.ts";
import type { ComputeTargetStore } from "../config/targets.ts";
import { shellQuotePosix } from "../transport/ssh-transport.ts";
import type { RemoteTransport } from "../transport/types.ts";

export const DEFAULT_REMOTE_BLENDER_BIN = "/data/home/bzzhang/PCAgent/blender-5.2/blender";
export const DEFAULT_BLENDER_TIMEOUT_MS = 300_000;

export type BlenderDevicePreference = "OPTIX" | "CUDA" | "CPU";

export interface BlenderRunScriptSpec {
  targetId: string;
  gpuId?: number;
  caseName?: string;
  scriptContent?: string;
  scriptPath?: string;
  blendPath?: string;
  renderCycles?: boolean;
  renderMultiview?: boolean;
  exportGlb?: boolean;
  runQa?: boolean;
  saveBlend?: boolean;
  samples?: number;
  resolution?: [number, number];
  device?: BlenderDevicePreference;
  runIdOverride?: string;
}

export interface BlenderRenderViewsSpec {
  targetId: string;
  gpuId?: number;
  caseName?: string;
  blendPath?: string;
  scriptContent?: string;
  samples?: number;
  tileRes?: number;
  renderHero?: boolean;
  heroResolution?: [number, number];
  device?: BlenderDevicePreference;
  runIdOverride?: string;
}

export interface BlenderExportAssetSpec {
  targetId: string;
  gpuId?: number;
  caseName?: string;
  blendPath?: string;
  scriptContent?: string;
  rolloutNpzPath?: string;
  sourceRunId?: string;
  frame?: number;
  renderCycles?: boolean;
  renderMultiview?: boolean;
  renderVideo?: boolean;
  exportGlb?: boolean;
  samples?: number;
  resolution?: [number, number];
  device?: BlenderDevicePreference;
  runIdOverride?: string;
}

export interface BlenderSceneQaSpec {
  targetId: string;
  gpuId?: number;
  caseName?: string;
  blendPath?: string;
  scriptContent?: string;
  runIdOverride?: string;
}

export interface RemoteBlenderEnvReport {
  ok: boolean;
  blenderBin: string;
  blenderVersion?: string;
  pythonVersion?: string;
  cyclesBackends: string[];
  gpus: Array<{ name: string; type: string; backend?: string }>;
  ffmpegPath?: string | null;
  error?: string;
  rawOutput?: string;
}

export interface BlenderRunnerOptions {
  onRunChanged?: (run: NedoRunRecord, event: "submitted" | "updated" | "completed" | "failed") => void;
  helperScriptPath?: string;
  timeoutMs?: number;
}

interface CandidateArtifact {
  name: string;
  remotePath: string;
  kind: NedoArtifactRecord["kind"];
}

function sanitizeSlug(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "scene"
  );
}

function makeBlenderRunId(caseName: string): string {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const rand = randomBytes(2).toString("hex");
  return `blender_${sanitizeSlug(caseName)}_${stamp}_${rand}`;
}

function sanitizeGpuId(raw: number | undefined, fallback: number): number {
  const n = raw === undefined ? fallback : Number(raw);
  if (!Number.isFinite(n) || n < 0) return Math.max(0, Math.floor(fallback || 0));
  return Math.floor(n);
}

function defaultBlenderHelperScriptPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "..", "..", "..", "solvers", "blender", "pcagent_blender_tools.py");
}

export function resolveRemoteBlenderBin(target: ComputeTarget): string {
  const envSpec = target.environments?.blender;
  if (envSpec?.blenderBin?.trim()) {
    return envSpec.blenderBin.trim();
  }
  if (envSpec?.pythonBin?.trim() && /(?:^|\/)blender$/i.test(envSpec.pythonBin.trim())) {
    return envSpec.pythonBin.trim();
  }
  return DEFAULT_REMOTE_BLENDER_BIN;
}

function formatResolution(res?: [number, number], fallback: [number, number] = [1024, 1024]): string {
  const w = Math.max(64, Math.floor(res?.[0] ?? fallback[0]));
  const h = Math.max(64, Math.floor(res?.[1] ?? fallback[1]));
  return `${w}x${h}`;
}

function isRemotePosixPath(value: string): boolean {
  return value.startsWith("/") && !value.startsWith("//");
}

function extractLastJsonObject(text: string): Record<string, unknown> | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through to line-by-line scan
    }
  }
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith("{") || !line.endsWith("}")) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // continue scanning upwards
    }
  }
  return null;
}

function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item));
}

function toVec3(value: unknown): [number, number, number] | undefined {
  if (!Array.isArray(value) || value.length < 3) return undefined;
  const a = Number(value[0]);
  const b = Number(value[1]);
  const c = Number(value[2]);
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) return undefined;
  return [a, b, c];
}

function normalizeQaSummary(raw: unknown): BlenderQaSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const issues = toStringArray(obj.issues);
  const warnings = toStringArray(obj.warnings);
  const ok = typeof obj.ok === "boolean" ? obj.ok : issues.length === 0;
  const bboxMin = toVec3(obj.bboxMin);
  const bboxMax = toVec3(obj.bboxMax);

  let objects: BlenderQaSummary["objects"];
  if (Array.isArray(obj.objects)) {
    objects = obj.objects
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map((item) => ({
        name: String(item.name ?? ""),
        type: String(item.type ?? "UNKNOWN"),
        ...(typeof item.vertices === "number" ? { vertices: item.vertices } : {}),
        ...(typeof item.faces === "number" ? { faces: item.faces } : {}),
        ...(toVec3(item.location) ? { location: toVec3(item.location) } : {}),
      }));
  }

  return {
    ok,
    objectCount: typeof obj.objectCount === "number" ? obj.objectCount : objects?.length ?? 0,
    meshCount: typeof obj.meshCount === "number" ? obj.meshCount : 0,
    lightCount: typeof obj.lightCount === "number" ? obj.lightCount : 0,
    cameraCount: typeof obj.cameraCount === "number" ? obj.cameraCount : 0,
    ...(typeof obj.renderEngine === "string" ? { renderEngine: obj.renderEngine } : {}),
    ...(typeof obj.device === "string" ? { device: obj.device } : {}),
    ...(bboxMin ? { bboxMin } : {}),
    ...(bboxMax ? { bboxMax } : {}),
    warnings,
    issues,
    ...(objects ? { objects } : {}),
  };
}

function buildBlenderHeadlessCommand(params: {
  blenderBin: string;
  gpuId: number;
  remoteHelperPath: string;
  remoteBlendPath?: string;
  subcommand: string;
  subcommandArgs: string[];
}): string {
  const safeGpuId = sanitizeGpuId(params.gpuId, 0);
  const tokens: string[] = [
    shellQuotePosix(params.blenderBin),
    "--background",
    "--factory-startup",
  ];
  if (params.remoteBlendPath) {
    tokens.push(shellQuotePosix(params.remoteBlendPath));
  }
  tokens.push(
    "--python",
    shellQuotePosix(params.remoteHelperPath),
    "--",
    shellQuotePosix(params.subcommand),
    ...params.subcommandArgs.map(shellQuotePosix),
  );
  return `CUDA_VISIBLE_DEVICES=${safeGpuId} CYCLES_OPENIMAGEDENOISE_MAX_THREADS=8 ${tokens.join(" ")}`;
}

/**
 * Probe Blender 5.2 LTS and Cycles OptiX/CUDA availability on a remote ComputeTarget.
 */
export async function probeRemoteBlender(
  transport: RemoteTransport,
  target: ComputeTarget,
  gpuId?: number,
  options: { helperScriptPath?: string } = {},
): Promise<RemoteBlenderEnvReport> {
  const blenderBin = resolveRemoteBlenderBin(target);
  const safeGpuId = sanitizeGpuId(gpuId, target.defaultGpuId);
  const helperScriptPath = options.helperScriptPath ?? defaultBlenderHelperScriptPath();
  if (!existsSync(helperScriptPath)) {
    return {
      ok: false,
      blenderBin,
      cyclesBackends: [],
      gpus: [],
      error: `Local Blender helper script not found: ${helperScriptPath}`,
    };
  }

  const remoteToolsDir = posix.join(target.remoteWorkRoot, "tools");
  const remoteHelperPath = posix.join(remoteToolsDir, "pcagent_blender_tools.py");

  try {
    await transport.exec(target, `mkdir -p ${shellQuotePosix(remoteToolsDir)}`, { timeoutMs: 15_000 });
    await transport.upload(target, helperScriptPath, remoteHelperPath);
    const cmd = buildBlenderHeadlessCommand({
      blenderBin,
      gpuId: safeGpuId,
      remoteHelperPath,
      subcommand: "env_report",
      subcommandArgs: [],
    });
    const res = await transport.exec(target, cmd, { timeoutMs: 60_000 });
    const parsed = extractLastJsonObject(res.stdout);
    if (res.exitCode !== 0 || !parsed) {
      return {
        ok: false,
        blenderBin,
        cyclesBackends: [],
        gpus: [],
        error:
          res.stderr.trim() ||
          (res.exitCode !== 0
            ? `Blender env_report exited with code ${res.exitCode}`
            : "Blender env_report did not emit JSON"),
        rawOutput: res.stdout,
      };
    }

    const gpusRaw = Array.isArray(parsed.gpus) ? parsed.gpus : [];
    const gpus = gpusRaw
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
      .map((item) => ({
        name: String(item.name ?? "GPU"),
        type: String(item.type ?? "GPU"),
        ...(typeof item.backend === "string" ? { backend: item.backend } : {}),
      }));

    return {
      ok: Boolean(parsed.ok ?? true),
      blenderBin,
      blenderVersion: typeof parsed.blender_version === "string" ? parsed.blender_version : undefined,
      pythonVersion: typeof parsed.python_version === "string" ? parsed.python_version : undefined,
      cyclesBackends: toStringArray(parsed.cycles_backends),
      gpus,
      ffmpegPath: typeof parsed.ffmpeg_path === "string" ? parsed.ffmpeg_path : null,
      rawOutput: res.stdout,
    };
  } catch (err) {
    return {
      ok: false,
      blenderBin,
      cyclesBackends: [],
      gpus: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Orchestrates headless Blender 5.2 LTS execution on remote RTX 5090 Compute Targets.
 * Shares `<stateDir>/runs/` and `runs/index.json` with `NedoRunManager` and `CalibrationRunner`
 * so Blender renders, 2x2 QA multiviews, GLB assets, and MP4 rollouts surface uniformly in
 * Runs, Assets, and 3D Studio.
 */
export class BlenderRunner {
  private readonly runsRoot: string;
  private readonly transport: RemoteTransport;
  private readonly targetStore: ComputeTargetStore;
  private readonly helperScriptPath: string;
  private readonly timeoutMs: number;
  private readonly onRunChanged?: (
    run: NedoRunRecord,
    event: "submitted" | "updated" | "completed" | "failed",
  ) => void;

  constructor(
    transport: RemoteTransport,
    targetStore: ComputeTargetStore,
    stateDir: string,
    options: BlenderRunnerOptions = {},
  ) {
    this.transport = transport;
    this.targetStore = targetStore;
    this.runsRoot = join(stateDir, "runs");
    this.helperScriptPath = options.helperScriptPath ?? defaultBlenderHelperScriptPath();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_BLENDER_TIMEOUT_MS;
    this.onRunChanged = options.onRunChanged;
    mkdirSync(this.runsRoot, { recursive: true });
  }

  listBlenderRuns(): NedoRunRecord[] {
    const indexPath = join(this.runsRoot, "index.json");
    if (!existsSync(indexPath)) return [];
    try {
      const ids = JSON.parse(readFileSync(indexPath, "utf8")) as string[];
      const runs: NedoRunRecord[] = [];
      for (const id of ids) {
        const rec = this.getRun(id);
        if (rec && rec.kind === "blender") runs.push(rec);
      }
      return runs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    } catch {
      return [];
    }
  }

  getRun(runId: string): NedoRunRecord | null {
    const file = join(this.runsRoot, runId, "run.json");
    if (!existsSync(file)) return null;
    try {
      return JSON.parse(readFileSync(file, "utf8")) as NedoRunRecord;
    } catch {
      return null;
    }
  }

  readImageAsBase64(localPath: string): { data: string; mimeType: string } | null {
    if (!localPath || !existsSync(localPath)) return null;
    try {
      const buf = readFileSync(localPath);
      if (buf.length === 0) return null;
      const ext = extname(localPath).toLowerCase();
      const mimeType =
        ext === ".jpg" || ext === ".jpeg"
          ? "image/jpeg"
          : ext === ".webp"
            ? "image/webp"
            : "image/png";
      return { data: buf.toString("base64"), mimeType };
    } catch {
      return null;
    }
  }

  async runScript(spec: BlenderRunScriptSpec): Promise<NedoRunRecord> {
    if (!spec.scriptContent && !spec.scriptPath) {
      throw new Error("runScript requires either scriptContent or scriptPath");
    }
    const renderCycles = spec.renderCycles ?? true;
    const renderMultiview = spec.renderMultiview ?? true;
    const exportGlb = spec.exportGlb ?? true;
    const runQa = spec.runQa ?? true;
    const saveBlend = spec.saveBlend ?? false;
    const samples = spec.samples ?? 64;
    const resolution: [number, number] = spec.resolution ?? [1024, 1024];
    const device = spec.device ?? "OPTIX";

    return this.executeBlenderRun({
      targetId: spec.targetId,
      gpuId: spec.gpuId,
      caseName: spec.caseName ?? (spec.scriptPath ? basename(spec.scriptPath, extname(spec.scriptPath)) : "bpy-script"),
      action: "run_script",
      subcommand: "run_script",
      scriptContent: spec.scriptContent,
      scriptPath: spec.scriptPath,
      blendPath: spec.blendPath,
      samples,
      resolution,
      runIdOverride: spec.runIdOverride,
      buildArgs: ({ remoteOutDir, remoteScriptPath }) => {
        const args = [
          "--script",
          remoteScriptPath!,
          "--out-dir",
          remoteOutDir,
          "--samples",
          String(samples),
          "--res",
          formatResolution(resolution),
          "--device",
          device,
        ];
        const expected: CandidateArtifact[] = [
          { name: "result.json", remotePath: posix.join(remoteOutDir, "result.json"), kind: "result" },
        ];
        if (renderCycles) {
          const p = posix.join(remoteOutDir, "render_cycles.png");
          args.push("--render-out", p);
          expected.push({ name: "render_cycles.png", remotePath: p, kind: "blender_render" });
        }
        if (renderMultiview) {
          const p = posix.join(remoteOutDir, "qa_multiview.png");
          args.push("--multiview-out", p);
          expected.push({ name: "qa_multiview.png", remotePath: p, kind: "blender_multiview" });
        }
        if (exportGlb) {
          const p = posix.join(remoteOutDir, "scene.glb");
          args.push("--export-glb", p);
          expected.push({ name: "scene.glb", remotePath: p, kind: "glb_asset" });
        }
        if (runQa) {
          const p = posix.join(remoteOutDir, "qa_report.json");
          args.push("--qa-out", p);
          expected.push({ name: "qa_report.json", remotePath: p, kind: "qa_report" });
        }
        if (saveBlend) {
          const p = posix.join(remoteOutDir, "scene.blend");
          args.push("--save-blend", p);
          expected.push({ name: "scene.blend", remotePath: p, kind: "blend_file" });
        }
        return { args, expected };
      },
    });
  }

  async renderViews(spec: BlenderRenderViewsSpec): Promise<NedoRunRecord> {
    const samples = spec.samples ?? 32;
    const tileRes = spec.tileRes ?? 512;
    const renderHero = spec.renderHero ?? false;
    const heroResolution: [number, number] = spec.heroResolution ?? [1024, 1024];
    const device = spec.device ?? "OPTIX";

    return this.executeBlenderRun({
      targetId: spec.targetId,
      gpuId: spec.gpuId,
      caseName: spec.caseName ?? "review-views",
      action: "render_views",
      subcommand: "review_shots",
      scriptContent: spec.scriptContent,
      blendPath: spec.blendPath,
      samples,
      resolution: [tileRes * 2, tileRes * 2],
      runIdOverride: spec.runIdOverride,
      buildArgs: ({ remoteOutDir, remoteScriptPath }) => {
        const multiviewPath = posix.join(remoteOutDir, "qa_multiview.png");
        const qaPath = posix.join(remoteOutDir, "qa_report.json");
        const args = [
          "--out",
          multiviewPath,
          "--samples",
          String(samples),
          "--tile-res",
          String(tileRes),
          "--device",
          device,
          "--qa-out",
          qaPath,
          "--out-dir",
          remoteOutDir,
        ];
        const expected: CandidateArtifact[] = [
          { name: "result.json", remotePath: posix.join(remoteOutDir, "result.json"), kind: "result" },
          { name: "qa_multiview.png", remotePath: multiviewPath, kind: "blender_multiview" },
          { name: "qa_report.json", remotePath: qaPath, kind: "qa_report" },
        ];
        if (remoteScriptPath) {
          args.push("--script", remoteScriptPath);
        }
        if (renderHero) {
          const heroPath = posix.join(remoteOutDir, "render_cycles.png");
          args.push("--render-out", heroPath, "--hero-res", formatResolution(heroResolution));
          expected.push({ name: "render_cycles.png", remotePath: heroPath, kind: "blender_render" });
        }
        return { args, expected };
      },
    });
  }

  async exportAsset(spec: BlenderExportAssetSpec): Promise<NedoRunRecord> {
    let resolvedNpzPath = spec.rolloutNpzPath;
    let resolvedBlendPath = spec.blendPath;

    if (spec.sourceRunId) {
      const sourceRun = this.getRun(spec.sourceRunId);
      if (sourceRun) {
        if (!resolvedNpzPath) {
          const rolloutArtifact = sourceRun.artifacts.find(
            (a) => a.kind === "rollout_npz" || a.name === "rollout.npz",
          );
          if (rolloutArtifact) {
            if (sourceRun.targetId === spec.targetId && rolloutArtifact.remotePath) {
              resolvedNpzPath = rolloutArtifact.remotePath;
            } else if (rolloutArtifact.localPath && existsSync(rolloutArtifact.localPath)) {
              resolvedNpzPath = rolloutArtifact.localPath;
            }
          }
        }
        if (!resolvedNpzPath && !resolvedBlendPath) {
          const blendArtifact = sourceRun.artifacts.find((a) => a.kind === "blend_file");
          if (blendArtifact) {
            if (sourceRun.targetId === spec.targetId && blendArtifact.remotePath) {
              resolvedBlendPath = blendArtifact.remotePath;
            } else if (blendArtifact.localPath && existsSync(blendArtifact.localPath)) {
              resolvedBlendPath = blendArtifact.localPath;
            }
          }
        }
      }
    }

    const device = spec.device ?? "OPTIX";

    if (resolvedNpzPath) {
      const frame = spec.frame ?? -1;
      const samples = spec.samples ?? 64;
      const resolution: [number, number] = spec.resolution ?? [1280, 720];
      const exportGlb = spec.exportGlb ?? true;
      const renderCycles = spec.renderCycles ?? true;
      const renderMultiview = spec.renderMultiview ?? true;
      const renderVideo = spec.renderVideo ?? false;

      return this.executeBlenderRun({
        targetId: spec.targetId,
        gpuId: spec.gpuId,
        caseName: spec.caseName ?? (spec.sourceRunId ? `nedo-${spec.sourceRunId}` : "nedo-rollout"),
        action: "render_nedo_rollout",
        subcommand: "render_nedo_rollout",
        rolloutNpzPath: resolvedNpzPath,
        sourceRunId: spec.sourceRunId,
        samples,
        resolution,
        runIdOverride: spec.runIdOverride,
        buildArgs: ({ remoteOutDir, remoteNpzPath }) => {
          const glbPath = posix.join(remoteOutDir, "scene.glb");
          const multiviewPath = posix.join(remoteOutDir, "qa_multiview.png");
          const qaPath = posix.join(remoteOutDir, "qa_report.json");
          const args = [
            "--npz",
            remoteNpzPath!,
            "--out-dir",
            remoteOutDir,
            "--frame",
            String(frame),
            "--samples",
            String(samples),
            "--res",
            formatResolution(resolution, [1280, 720]),
            "--device",
            device,
            "--qa-out",
            qaPath,
          ];
          const expected: CandidateArtifact[] = [
            { name: "result.json", remotePath: posix.join(remoteOutDir, "result.json"), kind: "result" },
            { name: "qa_report.json", remotePath: qaPath, kind: "qa_report" },
          ];
          if (renderCycles) {
            expected.push({
              name: "render_cycles.png",
              remotePath: posix.join(remoteOutDir, "render_cycles.png"),
              kind: "blender_render",
            });
          }
          if (renderMultiview) {
            args.push("--multiview-out", multiviewPath);
            expected.push({
              name: "qa_multiview.png",
              remotePath: multiviewPath,
              kind: "blender_multiview",
            });
          }
          if (exportGlb) {
            args.push("--export-glb", glbPath);
            expected.push({ name: "scene.glb", remotePath: glbPath, kind: "glb_asset" });
          }
          if (renderVideo) {
            args.push("--render-video");
            expected.push({
              name: "rollout_cycles.mp4",
              remotePath: posix.join(remoteOutDir, "rollout_cycles.mp4"),
              kind: "rollout_mp4",
            });
          }
          return { args, expected };
        },
      });
    }

    const samples = spec.samples ?? 64;
    const resolution: [number, number] = spec.resolution ?? [1024, 1024];
    const renderCycles = spec.renderCycles ?? false;
    const renderMultiview = spec.renderMultiview ?? false;

    return this.executeBlenderRun({
      targetId: spec.targetId,
      gpuId: spec.gpuId,
      caseName: spec.caseName ?? "export-glb",
      action: "export_asset",
      subcommand: "export_glb",
      scriptContent: spec.scriptContent,
      blendPath: resolvedBlendPath,
      sourceRunId: spec.sourceRunId,
      samples,
      resolution,
      runIdOverride: spec.runIdOverride,
      buildArgs: ({ remoteOutDir, remoteScriptPath }) => {
        const glbPath = posix.join(remoteOutDir, "scene.glb");
        const qaPath = posix.join(remoteOutDir, "qa_report.json");
        const args = [
          "--out",
          glbPath,
          "--qa-out",
          qaPath,
          "--out-dir",
          remoteOutDir,
          "--samples",
          String(samples),
          "--res",
          formatResolution(resolution),
          "--device",
          device,
        ];
        const expected: CandidateArtifact[] = [
          { name: "result.json", remotePath: posix.join(remoteOutDir, "result.json"), kind: "result" },
          { name: "scene.glb", remotePath: glbPath, kind: "glb_asset" },
          { name: "qa_report.json", remotePath: qaPath, kind: "qa_report" },
        ];
        if (remoteScriptPath) {
          args.push("--script", remoteScriptPath);
        }
        if (renderCycles) {
          const p = posix.join(remoteOutDir, "render_cycles.png");
          args.push("--render-out", p);
          expected.push({ name: "render_cycles.png", remotePath: p, kind: "blender_render" });
        }
        if (renderMultiview) {
          const p = posix.join(remoteOutDir, "qa_multiview.png");
          args.push("--multiview-out", p);
          expected.push({ name: "qa_multiview.png", remotePath: p, kind: "blender_multiview" });
        }
        return { args, expected };
      },
    });
  }

  async sceneQa(spec: BlenderSceneQaSpec): Promise<NedoRunRecord> {
    return this.executeBlenderRun({
      targetId: spec.targetId,
      gpuId: spec.gpuId,
      caseName: spec.caseName ?? "scene-qa",
      action: "scene_qa",
      subcommand: "qa_check",
      scriptContent: spec.scriptContent,
      blendPath: spec.blendPath,
      runIdOverride: spec.runIdOverride,
      buildArgs: ({ remoteOutDir, remoteScriptPath }) => {
        const qaPath = posix.join(remoteOutDir, "qa_report.json");
        const args = ["--out", qaPath, "--out-dir", remoteOutDir];
        if (remoteScriptPath) {
          args.push("--script", remoteScriptPath);
        }
        const expected: CandidateArtifact[] = [
          { name: "result.json", remotePath: posix.join(remoteOutDir, "result.json"), kind: "result" },
          { name: "qa_report.json", remotePath: qaPath, kind: "qa_report" },
        ];
        return { args, expected };
      },
    });
  }

  private async executeBlenderRun(params: {
    targetId: string;
    gpuId?: number;
    caseName: string;
    action: BlenderRunSummary["action"];
    subcommand: string;
    scriptContent?: string;
    scriptPath?: string;
    blendPath?: string;
    rolloutNpzPath?: string;
    sourceRunId?: string;
    samples?: number;
    resolution?: [number, number];
    runIdOverride?: string;
    buildArgs: (ctx: {
      remoteOutDir: string;
      remoteScriptPath?: string;
      remoteNpzPath?: string;
    }) => { args: string[]; expected: CandidateArtifact[] };
  }): Promise<NedoRunRecord> {
    const target = this.requireTarget(params.targetId);
    const gpuId = sanitizeGpuId(params.gpuId, target.defaultGpuId);
    const runId = params.runIdOverride ?? makeBlenderRunId(params.caseName);
    this.assertRunIdUnused(runId);

    if (!existsSync(this.helperScriptPath)) {
      throw new Error(`Blender helper script missing at: ${this.helperScriptPath}`);
    }

    const localRunDir = join(this.runsRoot, runId);
    const localInputsDir = join(localRunDir, "inputs");
    mkdirSync(localInputsDir, { recursive: true });

    const remoteRunDir = posix.join(target.remoteWorkRoot, "runs", runId);
    const remoteInputsDir = posix.join(remoteRunDir, "inputs");
    const remoteOutDir = posix.join(remoteRunDir, "output");

    let runSaved = false;

    try {
      const existsCheck = await this.transport.exec(
        target,
        `if [ -e ${shellQuotePosix(remoteRunDir)} ]; then echo EXISTS; else mkdir -p ${shellQuotePosix(remoteInputsDir)} ${shellQuotePosix(remoteOutDir)}; echo OK; fi`,
        { timeoutMs: 15_000 },
      );
      if (existsCheck.stdout.includes("EXISTS")) {
        throw new Error(`Remote run directory already exists and cannot be overwritten: ${remoteRunDir}`);
      }

      // Upload zero-dependency Blender helper script
      const remoteHelperPath = posix.join(remoteInputsDir, "pcagent_blender_tools.py");
      await this.transport.upload(target, this.helperScriptPath, remoteHelperPath);

      const artifacts: NedoArtifactRecord[] = [];

      // Upload optional user bpy script
      let remoteScriptPath: string | undefined;
      let localScriptPath: string | undefined;
      if (params.scriptContent !== undefined || params.scriptPath) {
        const scriptFileName = params.scriptPath ? basename(params.scriptPath) : "user_script.py";
        localScriptPath = join(localInputsDir, scriptFileName);
        if (params.scriptContent !== undefined) {
          writeFileSync(localScriptPath, params.scriptContent, "utf8");
        } else if (params.scriptPath) {
          if (!existsSync(params.scriptPath)) {
            throw new Error(`Local bpy script not found: ${params.scriptPath}`);
          }
          copyFileSync(params.scriptPath, localScriptPath);
        }
        remoteScriptPath = posix.join(remoteInputsDir, scriptFileName);
        await this.transport.upload(target, localScriptPath, remoteScriptPath);
        artifacts.push({
          name: scriptFileName,
          remotePath: remoteScriptPath,
          localPath: localScriptPath,
          sizeBytes: statSync(localScriptPath).size,
          cached: true,
          kind: "bpy_script",
        });
      }

      // Stage optional .blend file (local upload or remote POSIX path)
      let remoteBlendPath: string | undefined;
      let localInputBlendPath: string | undefined;
      if (params.blendPath) {
        if (existsSync(params.blendPath)) {
          const blendName = basename(params.blendPath);
          localInputBlendPath = join(localInputsDir, blendName);
          copyFileSync(params.blendPath, localInputBlendPath);
          remoteBlendPath = posix.join(remoteInputsDir, blendName);
          await this.transport.upload(target, localInputBlendPath, remoteBlendPath);
        } else if (isRemotePosixPath(params.blendPath)) {
          remoteBlendPath = params.blendPath;
        } else {
          throw new Error(`Blend file not found locally and is not a remote POSIX path: ${params.blendPath}`);
        }
      }

      // Stage optional NeDO rollout.npz file (local upload or remote POSIX path)
      let remoteNpzPath: string | undefined;
      if (params.rolloutNpzPath) {
        if (existsSync(params.rolloutNpzPath)) {
          const npzName = basename(params.rolloutNpzPath);
          const localNpzCopy = join(localInputsDir, npzName);
          copyFileSync(params.rolloutNpzPath, localNpzCopy);
          remoteNpzPath = posix.join(remoteInputsDir, npzName);
          await this.transport.upload(target, localNpzCopy, remoteNpzPath);
        } else if (isRemotePosixPath(params.rolloutNpzPath)) {
          remoteNpzPath = params.rolloutNpzPath;
        } else {
          throw new Error(`Rollout NPZ not found locally and is not a remote POSIX path: ${params.rolloutNpzPath}`);
        }
      }

      const { args: subcommandArgs, expected } = params.buildArgs({
        remoteOutDir,
        remoteScriptPath,
        remoteNpzPath,
      });

      const blenderBin = resolveRemoteBlenderBin(target);
      const cmd = buildBlenderHeadlessCommand({
        blenderBin,
        gpuId,
        remoteHelperPath,
        remoteBlendPath,
        subcommand: params.subcommand,
        subcommandArgs,
      });

      const now = new Date().toISOString();
      const record: NedoRunRecord = {
        runId,
        kind: "blender",
        targetId: target.id,
        sshAlias: target.sshAlias,
        gpuId,
        caseName: params.caseName,
        status: "running",
        createdAt: now,
        startedAt: now,
        remoteRunDir,
        localRunDir,
        ...(params.sourceRunId ? { parentRunId: params.sourceRunId } : {}),
        artifacts,
        blender: {
          action: params.action,
          ...(params.samples !== undefined ? { samples: params.samples } : {}),
          ...(params.resolution ? { resolution: params.resolution } : {}),
          ...(localScriptPath ? { scriptPath: localScriptPath } : {}),
          ...(localInputBlendPath ? { blendPath: localInputBlendPath } : {}),
          ...(params.sourceRunId ? { sourceRunId: params.sourceRunId } : {}),
        },
      };

      this.saveRun(record);
      runSaved = true;
      this.onRunChanged?.(record, "submitted");

      const execRes = await this.transport.exec(target, cmd, { timeoutMs: this.timeoutMs });

      // Persist combined stdout/stderr locally for inspection
      const combinedLog = [execRes.stdout, execRes.stderr].filter(Boolean).join("\n");
      const localLogPath = join(localRunDir, "stdout.log");
      writeFileSync(localLogPath, combinedLog, "utf8");
      record.artifacts.push({
        name: "stdout.log",
        remotePath: posix.join(remoteRunDir, "stdout.log"),
        localPath: localLogPath,
        sizeBytes: Buffer.byteLength(combinedLog, "utf8"),
        cached: true,
        kind: "log",
      });

      // Download expected remote artifacts back to localRunDir
      const downloadedByName = new Map<string, NedoArtifactRecord>();
      for (const item of expected) {
        const localDest = join(localRunDir, item.name);
        try {
          await this.transport.download(target, item.remotePath, localDest);
          const sizeBytes = existsSync(localDest) ? statSync(localDest).size : undefined;
          const art: NedoArtifactRecord = {
            name: item.name,
            remotePath: item.remotePath,
            localPath: localDest,
            sizeBytes,
            cached: true,
            kind: item.kind,
          };
          record.artifacts.push(art);
          downloadedByName.set(item.name, art);
        } catch {
          // Optional/unproduced artifact — keep record clean without throwing
        }
      }

      // Parse result.json (downloaded file takes precedence over stdout JSON)
      let resultJson: Record<string, unknown> | null = null;
      const resultArt = downloadedByName.get("result.json");
      if (resultArt?.localPath && existsSync(resultArt.localPath)) {
        try {
          resultJson = JSON.parse(readFileSync(resultArt.localPath, "utf8")) as Record<string, unknown>;
        } catch {
          resultJson = null;
        }
      }
      if (!resultJson) {
        resultJson = extractLastJsonObject(execRes.stdout);
      }

      // Download any additional output paths listed in result.json if not yet cached
      const resultOutputs =
        resultJson?.outputs && typeof resultJson.outputs === "object" && !Array.isArray(resultJson.outputs)
          ? (resultJson.outputs as Record<string, unknown>)
          : null;
      if (resultOutputs) {
        const outputKindMap: Record<string, NedoArtifactRecord["kind"]> = {
          render_cycles: "blender_render",
          qa_multiview: "blender_multiview",
          scene_glb: "glb_asset",
          qa_report: "qa_report",
          scene_blend: "blend_file",
          rollout_mp4: "rollout_mp4",
        };
        for (const [key, val] of Object.entries(resultOutputs)) {
          if (typeof val !== "string" || !val) continue;
          const fileName = posix.basename(val);
          if (downloadedByName.has(fileName)) continue;
          const localDest = join(localRunDir, fileName);
          try {
            await this.transport.download(target, val, localDest);
            const art: NedoArtifactRecord = {
              name: fileName,
              remotePath: val,
              localPath: localDest,
              sizeBytes: existsSync(localDest) ? statSync(localDest).size : undefined,
              cached: true,
              kind: outputKindMap[key] ?? "other",
            };
            record.artifacts.push(art);
            downloadedByName.set(fileName, art);
          } catch {
            // ignore unreachable extra outputs
          }
        }
      }

      // Parse qa_report.json (or embedded resultJson.qa)
      let qaSummary: BlenderQaSummary | undefined;
      const qaArt = downloadedByName.get("qa_report.json");
      if (qaArt?.localPath && existsSync(qaArt.localPath)) {
        try {
          qaSummary = normalizeQaSummary(JSON.parse(readFileSync(qaArt.localPath, "utf8")));
        } catch {
          qaSummary = undefined;
        }
      }
      if (!qaSummary && resultJson?.qa) {
        qaSummary = normalizeQaSummary(resultJson.qa);
      }

      const parsedResolution =
        Array.isArray(resultJson?.resolution) && resultJson.resolution.length >= 2
          ? ([Number(resultJson.resolution[0]), Number(resultJson.resolution[1])] as [number, number])
          : params.resolution;

      const summary: BlenderRunSummary = {
        action: params.action,
        ...(typeof resultJson?.blender_version === "string"
          ? { blenderVersion: resultJson.blender_version }
          : {}),
        ...(typeof resultJson?.render_engine === "string"
          ? { renderEngine: resultJson.render_engine }
          : qaSummary?.renderEngine
            ? { renderEngine: qaSummary.renderEngine }
            : {}),
        ...(typeof resultJson?.device === "string"
          ? { device: resultJson.device }
          : qaSummary?.device
            ? { device: qaSummary.device }
            : {}),
        ...(typeof resultJson?.samples === "number"
          ? { samples: resultJson.samples }
          : params.samples !== undefined
            ? { samples: params.samples }
            : {}),
        ...(parsedResolution ? { resolution: parsedResolution } : {}),
        ...(qaSummary ? { qa: qaSummary } : {}),
        ...(downloadedByName.get("render_cycles.png")?.localPath
          ? { primaryImagePath: downloadedByName.get("render_cycles.png")!.localPath }
          : {}),
        ...(downloadedByName.get("qa_multiview.png")?.localPath
          ? { multiviewImagePath: downloadedByName.get("qa_multiview.png")!.localPath }
          : {}),
        ...(downloadedByName.get("scene.glb")?.localPath
          ? { glbPath: downloadedByName.get("scene.glb")!.localPath }
          : {}),
        ...(downloadedByName.get("rollout_cycles.mp4")?.localPath
          ? { mp4Path: downloadedByName.get("rollout_cycles.mp4")!.localPath }
          : {}),
        ...(downloadedByName.get("scene.blend")?.localPath
          ? { blendPath: downloadedByName.get("scene.blend")!.localPath }
          : localInputBlendPath
            ? { blendPath: localInputBlendPath }
            : {}),
        ...(localScriptPath ? { scriptPath: localScriptPath } : {}),
        ...(params.sourceRunId ? { sourceRunId: params.sourceRunId } : {}),
      };

      record.blender = summary;
      record.exitCode = execRes.exitCode;
      record.finishedAt = new Date().toISOString();

      const failed = execRes.exitCode !== 0 || resultJson?.ok === false;
      if (failed) {
        record.status = "failed";
        record.error =
          (typeof resultJson?.error === "string" && resultJson.error) ||
          execRes.stderr.trim() ||
          `Blender ${params.subcommand} failed with exit code ${execRes.exitCode}`;
        this.saveRun(record);
        this.onRunChanged?.(record, "failed");
      } else {
        record.status = "completed";
        this.saveRun(record);
        this.onRunChanged?.(record, "completed");
      }

      return record;
    } catch (err) {
      if (!runSaved) {
        rmSync(localRunDir, { recursive: true, force: true });
      }
      throw err;
    }
  }

  private assertRunIdUnused(runId: string): void {
    if (existsSync(join(this.runsRoot, runId))) {
      throw new Error(`Local run directory already exists and cannot be overwritten: ${runId}`);
    }
  }

  private requireTarget(targetId: string): ComputeTarget {
    const target = this.targetStore.get(targetId);
    if (!target) throw new Error(`Unknown ComputeTarget: ${targetId}`);
    return target;
  }

  private saveRun(record: NedoRunRecord): void {
    mkdirSync(record.localRunDir, { recursive: true });
    writeFileSync(join(record.localRunDir, "run.json"), JSON.stringify(record, null, 2), "utf8");
    const indexPath = join(this.runsRoot, "index.json");
    let ids: string[] = [];
    if (existsSync(indexPath)) {
      try {
        ids = JSON.parse(readFileSync(indexPath, "utf8"));
      } catch {
        ids = [];
      }
    }
    if (!ids.includes(record.runId)) {
      ids.unshift(record.runId);
      writeFileSync(indexPath, JSON.stringify(ids, null, 2), "utf8");
    }
  }
}
