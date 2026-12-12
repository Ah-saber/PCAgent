import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, posix } from "node:path";
import type {
  ComputeTarget,
  NedoArtifactRecord,
  NedoRunRecord,
  RegisteredWeight,
  RunKind,
} from "../types.ts";
import type { ComputeTargetStore } from "../config/targets.ts";
import { shellQuotePosix } from "../transport/ssh-transport.ts";
import type { RemoteTransport } from "../transport/types.ts";
import { diagnoseInferRun, diagnoseTrainRun, parseJsonlLines } from "./diagnostics.ts";
import { resolveRemotePythonCandidate } from "./preflight.ts";
import { parseSimpleYaml, rewriteBaseConfigInYaml, validateNedoYaml } from "./yaml-validator.ts";

export const DEFAULT_LARGE_ARTIFACT_THRESHOLD_BYTES = 150 * 1024 * 1024;

export interface SubmitInferSpec {
  targetId: string;
  gpuId?: number;
  caseName: string;
  /** Either path to a built-in example config inside remote nedo/ (e.g. `examples/configs/sphere.yaml`) OR custom YAML content. */
  configYaml?: string;
  remoteConfigPath?: string;
  /** Relative to remoteNedoDir or absolute remote path; defaults to checkpoints/2026-12-05.pt */
  weightsPath?: string;
  /** Optional local asset files to upload into the run directory before execution (e.g., garment.npz, body.npz, tet.npz, custom .pt). */
  uploadAssets?: Array<{ localPath: string; remoteRelativeName?: string }>;
  runIdOverride?: string;
}

export interface SubmitTrainSpec {
  targetId: string;
  gpuId?: number;
  caseName?: string;
  configYaml?: string;
  remoteConfigPath?: string;
  steps?: number;
  resumeFrom?: string;
  runPrepareDataFirst?: boolean;
  runIdOverride?: string;
}

export interface SyncArtifactResult {
  artifact: NedoArtifactRecord;
  downloadedNow: boolean;
  sizeWarning?: string;
}

function sanitizeSlug(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "run";
}

function makeUniqueRunId(kind: RunKind, caseName: string): string {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const rand = randomBytes(2).toString("hex");
  return `${kind}_${sanitizeSlug(caseName)}_${stamp}_${rand}`;
}

export class NedoRunManager {
  private readonly runsRoot: string;
  private readonly weightsFile: string;
  private readonly transport: RemoteTransport;
  private readonly targetStore: ComputeTargetStore;
  private readonly largeArtifactThresholdBytes: number;
  private readonly onRunChanged?: (run: NedoRunRecord, event: "submitted" | "updated" | "completed" | "cancelled") => void;

  constructor(
    transport: RemoteTransport,
    targetStore: ComputeTargetStore,
    stateDir: string,
    options: {
      largeArtifactThresholdBytes?: number;
      onRunChanged?: (run: NedoRunRecord, event: "submitted" | "updated" | "completed" | "cancelled") => void;
    } = {},
  ) {
    this.transport = transport;
    this.targetStore = targetStore;
    this.runsRoot = join(stateDir, "runs");
    this.weightsFile = join(stateDir, "weights.json");
    this.largeArtifactThresholdBytes = options.largeArtifactThresholdBytes ?? DEFAULT_LARGE_ARTIFACT_THRESHOLD_BYTES;
    this.onRunChanged = options.onRunChanged;
    mkdirSync(this.runsRoot, { recursive: true });
  }

  listRuns(): NedoRunRecord[] {
    if (!existsSync(this.runsRoot)) return [];
    const indexPath = join(this.runsRoot, "index.json");
    if (!existsSync(indexPath)) return [];
    try {
      const ids = JSON.parse(readFileSync(indexPath, "utf8")) as string[];
      const runs: NedoRunRecord[] = [];
      for (const id of ids) {
        const rec = this.getRun(id);
        if (rec) runs.push(rec);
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

  listWeights(targetId?: string): RegisteredWeight[] {
    const items = this.readWeights();
    return targetId ? items.filter((w) => w.targetId === targetId) : items;
  }

  registerWeight(weight: Omit<RegisteredWeight, "id" | "createdAt">): RegisteredWeight {
    const items = this.readWeights();
    const existing = items.find((w) => w.targetId === weight.targetId && w.remotePath === weight.remotePath);
    if (existing) return existing;
    const entry: RegisteredWeight = {
      ...weight,
      id: `w_${randomBytes(4).toString("hex")}`,
      createdAt: new Date().toISOString(),
    };
    items.unshift(entry);
    mkdirSync(this.runsRoot, { recursive: true });
    writeFileSync(this.weightsFile, JSON.stringify(items, null, 2), "utf8");
    return entry;
  }

  async submitInfer(spec: SubmitInferSpec): Promise<NedoRunRecord> {
    const target = this.requireTarget(spec.targetId);
    const gpuId = spec.gpuId ?? target.defaultGpuId;
    const runId = spec.runIdOverride ?? makeUniqueRunId("infer", spec.caseName);
    this.assertRunIdUnused(runId);

    if (spec.configYaml) {
      const parsed = parseSimpleYaml(spec.configYaml);
      const check = validateNedoYaml(parsed, "infer");
      if (!check.valid) {
        throw new Error(`Invalid NeDO inference YAML: ${check.errors.join("; ")}`);
      }
    } else if (!spec.remoteConfigPath) {
      throw new Error("submitInfer requires either configYaml or remoteConfigPath");
    }

    const localRunDir = join(this.runsRoot, runId);
    mkdirSync(localRunDir, { recursive: true });
    const remoteRunDir = posix.join(target.remoteWorkRoot, "runs", runId);
    const remoteOutDir = posix.join(remoteRunDir, "output");

    try {
      // Refuse overwriting an existing remote run directory.
      const existsCheck = await this.transport.exec(
        target,
        `if [ -e ${shellQuotePosix(remoteRunDir)} ]; then echo EXISTS; else mkdir -p ${shellQuotePosix(remoteRunDir)}/inputs; echo OK; fi`,
        { timeoutMs: 15_000 },
      );
      if (existsCheck.stdout.includes("EXISTS")) {
        throw new Error(`Remote run directory already exists and cannot be overwritten: ${remoteRunDir}`);
      }

      // Upload optional custom local assets and preserve a local inputs/ copy
      if (spec.uploadAssets?.length) {
        const localInputsDir = join(localRunDir, "inputs");
        mkdirSync(localInputsDir, { recursive: true });
        for (const asset of spec.uploadAssets) {
          const relName = asset.remoteRelativeName ?? basename(asset.localPath);
          const remoteAssetPath = posix.join(remoteRunDir, "inputs", relName);
          await this.transport.upload(target, asset.localPath, remoteAssetPath);
          try {
            if (existsSync(asset.localPath)) {
              copyFileSync(asset.localPath, join(localInputsDir, basename(relName)));
            }
          } catch {
            // non-fatal local mirror
          }
        }
      }

      let remoteConfigArg = spec.remoteConfigPath ?? "";
      if (spec.configYaml) {
        const localYaml = join(localRunDir, "plan_input.yaml");
        const rewrittenYaml = rewriteBaseConfigInYaml(
          spec.configYaml,
          posix.join(target.remoteNedoDir, "config.yaml"),
        );
        writeFileSync(localYaml, rewrittenYaml, "utf8");
        remoteConfigArg = posix.join(remoteRunDir, "inputs", "plan_input.yaml");
        await this.transport.upload(target, localYaml, remoteConfigArg);
      }

      let weightsPath = spec.weightsPath ?? "checkpoints/2026-12-05.pt";
      if (/^(?:\.\.\/)?inputs\//.test(weightsPath)) {
        const relWeight = weightsPath.replace(/^(?:\.\.\/)?inputs\//, "");
        weightsPath = posix.join(remoteRunDir, "inputs", relWeight);
      }
      const py = resolveRemotePythonCandidate(target);
      const inferCmd = `${shellQuotePosix(py)} infer.py --config ${shellQuotePosix(remoteConfigArg)} --weights ${shellQuotePosix(weightsPath)} --output ${shellQuotePosix(remoteOutDir)}`;

      const spawned = await this.transport.spawnBackground(target, {
        cwd: target.remoteNedoDir,
        command: inferCmd,
        env: { CUDA_VISIBLE_DEVICES: String(gpuId), PYTHONUNBUFFERED: "1" },
        logPath: posix.join(remoteRunDir, "run.log"),
        pidFile: posix.join(remoteRunDir, "run.pid"),
        exitCodeFile: posix.join(remoteRunDir, "run.exit"),
        tmuxSession: `pcagent_${runId.slice(0, 32)}`,
      });

      const record: NedoRunRecord = {
        runId,
        kind: "infer",
        targetId: target.id,
        sshAlias: target.sshAlias,
        gpuId,
        caseName: spec.caseName,
        status: "running",
        createdAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        remoteRunDir,
        localRunDir,
        remotePid: spawned.pid,
        tmuxSession: spawned.tmuxSession,
        configPath: remoteConfigArg,
        weightsPath,
        artifacts: [
          { name: "run.log", remotePath: posix.join(remoteRunDir, "run.log"), cached: false, kind: "log" },
          { name: "plan.yaml", remotePath: posix.join(remoteOutDir, "plan.yaml"), cached: false, kind: "config" },
          { name: "metrics.jsonl", remotePath: posix.join(remoteOutDir, "metrics.jsonl"), cached: false, kind: "metrics" },
          { name: "result.json", remotePath: posix.join(remoteOutDir, "result.json"), cached: false, kind: "result" },
          { name: "rollout.npz", remotePath: posix.join(remoteOutDir, "rollout.npz"), cached: false, kind: "rollout_npz" },
          { name: "rollout.mp4", remotePath: posix.join(remoteOutDir, "rollout.mp4"), cached: false, kind: "rollout_mp4" },
        ],
      };

      this.saveRun(record);
      this.onRunChanged?.(record, "submitted");
      return record;
    } catch (err) {
      rmSync(localRunDir, { recursive: true, force: true });
      throw err;
    }
  }

  async submitRender(parentRunId: string): Promise<NedoRunRecord> {
    const parent = this.getRun(parentRunId);
    if (!parent) throw new Error(`Run not found: ${parentRunId}`);
    const target = this.requireTarget(parent.targetId);
    const runId = makeUniqueRunId("render", parent.caseName);
    this.assertRunIdUnused(runId);

    const localRunDir = join(this.runsRoot, runId);
    mkdirSync(localRunDir, { recursive: true });
    const remoteRunDir = posix.join(target.remoteWorkRoot, "runs", runId);
    const parentOutDir = posix.join(parent.remoteRunDir, "output");
    const outputMp4 = posix.join(parentOutDir, "rollout.mp4");
    const py = resolveRemotePythonCandidate(target);

    // Run offscreen via xvfb-run if available on headless Linux servers.
    const renderCmd = `if command -v xvfb-run >/dev/null 2>&1; then xvfb-run -a ${shellQuotePosix(py)} render.py ${shellQuotePosix(parentOutDir)} --output ${shellQuotePosix(outputMp4)}; else ${shellQuotePosix(py)} render.py ${shellQuotePosix(parentOutDir)} --output ${shellQuotePosix(outputMp4)}; fi`;

    try {
      const spawned = await this.transport.spawnBackground(target, {
        cwd: target.remoteNedoDir,
        command: renderCmd,
        env: { CUDA_VISIBLE_DEVICES: String(parent.gpuId), PYTHONUNBUFFERED: "1" },
        logPath: posix.join(remoteRunDir, "run.log"),
        pidFile: posix.join(remoteRunDir, "run.pid"),
        exitCodeFile: posix.join(remoteRunDir, "run.exit"),
        tmuxSession: `pcagent_${runId.slice(0, 32)}`,
      });

      const record: NedoRunRecord = {
        runId,
        kind: "render",
        targetId: target.id,
        sshAlias: target.sshAlias,
        gpuId: parent.gpuId,
        caseName: `${parent.caseName} (render)`,
        status: "running",
        createdAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        remoteRunDir,
        localRunDir,
        remotePid: spawned.pid,
        tmuxSession: spawned.tmuxSession,
        parentRunId,
        artifacts: [
          { name: "run.log", remotePath: posix.join(remoteRunDir, "run.log"), cached: false, kind: "log" },
          { name: "rollout.mp4", remotePath: outputMp4, cached: false, kind: "rollout_mp4" },
        ],
      };
      this.saveRun(record);
      this.onRunChanged?.(record, "submitted");
      return record;
    } catch (err) {
      rmSync(localRunDir, { recursive: true, force: true });
      throw err;
    }
  }

  async submitTrain(spec: SubmitTrainSpec): Promise<NedoRunRecord> {
    const target = this.requireTarget(spec.targetId);
    const gpuId = spec.gpuId ?? target.defaultGpuId;
    const caseName = spec.caseName ?? (spec.resumeFrom ? "train-resume" : "train");
    const runId = spec.runIdOverride ?? makeUniqueRunId("train", caseName);
    this.assertRunIdUnused(runId);

    if (spec.configYaml) {
      const parsed = parseSimpleYaml(spec.configYaml);
      const check = validateNedoYaml(parsed, "train");
      if (!check.valid) {
        throw new Error(`Invalid NeDO training YAML: ${check.errors.join("; ")}`);
      }
    }

    const localRunDir = join(this.runsRoot, runId);
    mkdirSync(localRunDir, { recursive: true });
    const remoteRunDir = posix.join(target.remoteWorkRoot, "runs", runId);
    const remoteOutDir = posix.join(remoteRunDir, "output");

    try {
      const existsCheck = await this.transport.exec(
        target,
        `if [ -e ${shellQuotePosix(remoteRunDir)} ]; then echo EXISTS; else mkdir -p ${shellQuotePosix(remoteRunDir)}/inputs; echo OK; fi`,
        { timeoutMs: 15_000 },
      );
      if (existsCheck.stdout.includes("EXISTS")) {
        throw new Error(`Remote run directory already exists and cannot be overwritten: ${remoteRunDir}`);
      }

      let remoteConfigArg = spec.remoteConfigPath ?? "train.yaml";
      if (spec.configYaml) {
        const localYaml = join(localRunDir, "train_input.yaml");
        writeFileSync(localYaml, spec.configYaml, "utf8");
        remoteConfigArg = posix.join(remoteRunDir, "inputs", "train_input.yaml");
        await this.transport.upload(target, localYaml, remoteConfigArg);
      }

      const py = resolveRemotePythonCandidate(target);
      const stepsArg = spec.steps ? ` --steps ${Math.floor(spec.steps)}` : "";
      const resumeArg = spec.resumeFrom ? ` --resume ${shellQuotePosix(spec.resumeFrom)}` : "";
      const preparePrefix = spec.runPrepareDataFirst
        ? `${shellQuotePosix(py)} prepare_data.py --config ${shellQuotePosix(remoteConfigArg)} && `
        : "";
      const trainCmd = `${preparePrefix}${shellQuotePosix(py)} train.py --config ${shellQuotePosix(remoteConfigArg)} --output ${shellQuotePosix(remoteOutDir)}${stepsArg}${resumeArg}`;

      const spawned = await this.transport.spawnBackground(target, {
        cwd: target.remoteNedoDir,
        command: trainCmd,
        env: { CUDA_VISIBLE_DEVICES: String(gpuId), PYTHONUNBUFFERED: "1" },
        logPath: posix.join(remoteRunDir, "run.log"),
        pidFile: posix.join(remoteRunDir, "run.pid"),
        exitCodeFile: posix.join(remoteRunDir, "run.exit"),
        tmuxSession: `pcagent_${runId.slice(0, 32)}`,
      });

      const record: NedoRunRecord = {
        runId,
        kind: "train",
        targetId: target.id,
        sshAlias: target.sshAlias,
        gpuId,
        caseName,
        status: "running",
        createdAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
        remoteRunDir,
        localRunDir,
        remotePid: spawned.pid,
        tmuxSession: spawned.tmuxSession,
        configPath: remoteConfigArg,
        resumeFrom: spec.resumeFrom,
        artifacts: [
          { name: "run.log", remotePath: posix.join(remoteRunDir, "run.log"), cached: false, kind: "log" },
          { name: "train.jsonl", remotePath: posix.join(remoteOutDir, "train.jsonl"), cached: false, kind: "metrics" },
          { name: "checkpoint.pt", remotePath: posix.join(remoteOutDir, "checkpoint.pt"), cached: false, kind: "checkpoint" },
        ],
      };

      this.saveRun(record);
      this.onRunChanged?.(record, "submitted");
      return record;
    } catch (err) {
      rmSync(localRunDir, { recursive: true, force: true });
      throw err;
    }
  }

  /**
   * Poll status once immediately, or wait up to `waitSeconds` (clamped to 0..120s) until
   * the run reaches a terminal status or the caller's AbortSignal fires.
   */
  async waitForStatus(
    runId: string,
    options: { waitSeconds?: number; pollIntervalMs?: number; signal?: AbortSignal } = {},
  ): Promise<NedoRunRecord> {
    const rawWait = typeof options.waitSeconds === "number" && Number.isFinite(options.waitSeconds) ? options.waitSeconds : 0;
    const clampedWaitSec = Math.max(0, Math.min(120, rawWait));
    const pollIntervalMs = Math.max(50, Math.min(10_000, options.pollIntervalMs ?? 2000));
    const deadline = Date.now() + clampedWaitSec * 1000;

    let run = await this.getStatus(runId);
    while (
      (run.status === "running" || run.status === "queued") &&
      Date.now() < deadline &&
      !options.signal?.aborted
    ) {
      const remaining = deadline - Date.now();
      const sleepMs = Math.min(pollIntervalMs, Math.max(0, remaining));
      if (sleepMs <= 0) break;
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          options.signal?.removeEventListener("abort", onAbort);
          resolve();
        }, sleepMs);
        const onAbort = () => {
          clearTimeout(timer);
          resolve();
        };
        if (options.signal) {
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      });
      if (options.signal?.aborted) break;
      run = await this.getStatus(runId);
    }
    return run;
  }

  /**
   * Poll remote run status, automatically sync lightweight artifacts (plan.yaml, result.json, metrics.jsonl, train.jsonl, run.log),
   * discover produced inference weights, and compute local numerical diagnostics.
   */
  async getStatus(runId: string): Promise<NedoRunRecord> {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const target = this.requireTarget(run.targetId);

    const exitFile = posix.join(run.remoteRunDir, "run.exit");
    const outDir = posix.join(run.remoteRunDir, "output");
    const pid = run.remotePid;

    const probeCmd = [
      `echo "ALIVE=$(${pid ? `kill -0 ${pid} 2>/dev/null && echo 1 || echo 0` : "echo 0"})"`,
      `echo "EXIT=$([ -f ${shellQuotePosix(exitFile)} ] && cat ${shellQuotePosix(exitFile)} | tr -d '\\r\\n' || echo NONE)"`,
      `echo "WEIGHTS=$(ls ${shellQuotePosix(outDir)}/weights_*.pt 2>/dev/null | tr '\\n' ',' || true)"`,
      `for p in ${run.artifacts.map((a) => shellQuotePosix(a.remotePath)).join(" ")}; do if [ -f "$p" ]; then sz=$(stat -c%s "$p" 2>/dev/null || wc -c < "$p"); echo "SIZE:$p=$sz"; fi; done`,
    ].join("\n");

    const res = await this.transport.exec(target, probeCmd, { timeoutMs: 20_000 });
    const lines = res.stdout.split(/\r?\n/);
    let alive = false;
    let exitStr = "NONE";
    const foundWeights: string[] = [];
    const sizes = new Map<string, number>();

    for (const line of lines) {
      if (line.startsWith("ALIVE=")) alive = line.slice(6).trim() === "1";
      else if (line.startsWith("EXIT=")) exitStr = line.slice(5).trim();
      else if (line.startsWith("WEIGHTS=")) {
        for (const w of line.slice(8).split(",").map((s) => s.trim()).filter(Boolean)) {
          foundWeights.push(w);
        }
      } else if (line.startsWith("SIZE:")) {
        const eq = line.lastIndexOf("=");
        if (eq > 5) {
          sizes.set(line.slice(5, eq), Number.parseInt(line.slice(eq + 1), 10) || 0);
        }
      }
    }

    for (const art of run.artifacts) {
      if (sizes.has(art.remotePath)) {
        art.sizeBytes = sizes.get(art.remotePath);
      }
    }

    // Automatically sync lightweight artifacts (config, metrics, result, log)
    for (const art of run.artifacts) {
      if (!["config", "metrics", "result", "log"].includes(art.kind)) continue;
      if (!sizes.has(art.remotePath) && art.sizeBytes === undefined) continue;
      const localDest = join(run.localRunDir, art.name);
      try {
        await this.transport.download(target, art.remotePath, localDest);
        art.localPath = localDest;
        art.cached = true;
      } catch {
        // Ignore transient read race if file not created yet.
      }
    }

    const previousStatus = run.status;
    if (run.status !== "cancelled") {
      if (exitStr !== "NONE" && exitStr !== "") {
        const code = Number.parseInt(exitStr, 10);
        run.exitCode = Number.isFinite(code) ? code : 1;
        run.status = run.exitCode === 0 ? "completed" : "failed";
        run.finishedAt = run.finishedAt ?? new Date().toISOString();
      } else if (alive) {
        run.status = "running";
      } else if (run.status === "running") {
        run.status = "failed";
        run.error = run.error ?? "Remote process exited without writing exit code";
        run.finishedAt = run.finishedAt ?? new Date().toISOString();
      }
    }

    // Automatically pull simulation outputs (rollout.npz / rollout.mp4) on completion
    // whenever their size is within the auto-sync threshold (<= 150 MB by default).
    if (run.status === "completed") {
      for (const art of run.artifacts) {
        if (!["rollout_npz", "rollout_mp4"].includes(art.kind)) continue;
        const remoteSz = sizes.get(art.remotePath) ?? art.sizeBytes;
        if (remoteSz === undefined || remoteSz <= 0) continue;
        if (remoteSz > this.largeArtifactThresholdBytes) continue;
        const localDest = join(run.localRunDir, art.name);
        if (art.cached && existsSync(localDest)) continue;
        try {
          await this.transport.download(target, art.remotePath, localDest);
          art.localPath = localDest;
          art.cached = true;
          art.sizeBytes = remoteSz;
        } catch {
          // Non-fatal: user/model can retry via syncArtifact
        }
      }

      // If this was a render run, propagate the locally cached rollout.mp4 back to the parent infer run.
      if (run.kind === "render" && run.parentRunId) {
        const mp4Art = run.artifacts.find((a) => a.kind === "rollout_mp4" && a.cached && a.localPath && existsSync(a.localPath));
        const parent = this.getRun(run.parentRunId);
        if (mp4Art?.localPath && parent) {
          const parentMp4Path = join(parent.localRunDir, "rollout.mp4");
          try {
            copyFileSync(mp4Art.localPath, parentMp4Path);
            const targetArt = parent.artifacts.find((a) => a.kind === "rollout_mp4");
            if (targetArt) {
              targetArt.localPath = parentMp4Path;
              targetArt.cached = true;
              targetArt.sizeBytes = mp4Art.sizeBytes;
            }
            this.saveRun(parent);
          } catch {
            // ignore propagation failure
          }
        }
      }
    }

    // Register produced training inference weights automatically
    if (foundWeights.length > 0) {
      run.producedWeights = foundWeights;
      for (const remoteW of foundWeights) {
        const stepMatch = remoteW.match(/weights_(\d+)\.pt$/);
        const step = stepMatch ? Number.parseInt(stepMatch[1], 10) : undefined;
        this.registerWeight({
          label: `${run.caseName} (step ${step ?? "?"})`,
          targetId: run.targetId,
          remotePath: remoteW,
          sourceRunId: run.runId,
          step,
        });
        if (!run.artifacts.some((a) => a.remotePath === remoteW)) {
          run.artifacts.push({
            name: basename(remoteW),
            remotePath: remoteW,
            cached: false,
            kind: "weights",
          });
        }
      }
    }

    // Update last metrics line + diagnostics locally
    this.refreshLocalDiagnostics(run);
    this.saveRun(run);
    if (previousStatus !== "completed" && run.status === "completed") {
      this.onRunChanged?.(run, "completed");
    } else {
      this.onRunChanged?.(run, "updated");
    }
    return run;
  }

  /**
   * Safely cancel ONLY this PCAgent Run using its exact recorded PID.
   * Never uses pkill/killall or touches unrelated GPU processes.
   */
  async cancel(runId: string): Promise<NedoRunRecord> {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (!run.remotePid || !Number.isInteger(run.remotePid) || run.remotePid <= 1) {
      throw new Error(`Refusing to cancel run ${runId}: no exact valid PID recorded`);
    }
    const target = this.requireTarget(run.targetId);
    const pid = run.remotePid;
    // Send SIGTERM to exact recorded PID and direct children via parent-PID match (never pattern matching on python/gpu).
    const cancelCmd = [
      `if kill -0 ${pid} 2>/dev/null; then`,
      `  pkill -TERM -P ${pid} 2>/dev/null || true;`,
      `  kill -TERM ${pid} 2>/dev/null || true;`,
      `  sleep 1;`,
      `  if kill -0 ${pid} 2>/dev/null; then pkill -KILL -P ${pid} 2>/dev/null || true; kill -KILL ${pid} 2>/dev/null || true; fi;`,
      `fi`,
    ].join(" ");

    await this.transport.exec(target, cancelCmd, { timeoutMs: 20_000 });
    run.status = "cancelled";
    run.finishedAt = new Date().toISOString();
    this.saveRun(run);
    this.onRunChanged?.(run, "cancelled");
    return run;
  }

  /**
   * Lazily download and cache large artifacts (`rollout.npz`, `rollout.mp4`, `checkpoint.pt`, `weights_*.pt`) on demand.
   */
  async syncArtifact(
    runId: string,
    artifactName: string,
    options: { force?: boolean } = {},
  ): Promise<SyncArtifactResult> {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const target = this.requireTarget(run.targetId);
    const artifact = run.artifacts.find((a) => a.name === artifactName || a.kind === artifactName);
    if (!artifact) {
      throw new Error(`Artifact "${artifactName}" not found in run ${runId}`);
    }

    const localDest = join(run.localRunDir, artifact.name);
    if (!options.force && artifact.cached && existsSync(localDest)) {
      const sz = statSync(localDest).size;
      artifact.sizeBytes = sz;
      return {
        artifact,
        downloadedNow: false,
        sizeWarning: this.formatSizeWarning(artifact.name, sz),
      };
    }

    // Check remote size first so we can warn if over browser threshold
    const sizeRes = await this.transport.exec(
      target,
      `if [ -f ${shellQuotePosix(artifact.remotePath)} ]; then stat -c%s ${shellQuotePosix(artifact.remotePath)} 2>/dev/null || wc -c < ${shellQuotePosix(artifact.remotePath)}; else echo MISSING; fi`,
      { timeoutMs: 15_000 },
    );
    const rawSize = sizeRes.stdout.trim();
    if (rawSize === "MISSING") {
      throw new Error(`Remote artifact does not exist yet: ${artifact.remotePath}`);
    }
    const remoteSize = Number.parseInt(rawSize, 10) || 0;
    artifact.sizeBytes = remoteSize;

    await this.transport.download(target, artifact.remotePath, localDest);
    artifact.localPath = localDest;
    artifact.cached = true;
    this.saveRun(run);

    return {
      artifact,
      downloadedNow: true,
      sizeWarning: this.formatSizeWarning(artifact.name, remoteSize),
    };
  }

  diagnose(runId: string) {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    this.refreshLocalDiagnostics(run);
    this.saveRun(run);
    return run.diagnostics!;
  }

  private refreshLocalDiagnostics(run: NedoRunRecord): void {
    if (run.kind === "infer" || run.kind === "calibrate") {
      const metricsPath = join(run.localRunDir, "metrics.jsonl");
      const resultPath = join(run.localRunDir, "result.json");
      const metricsText = existsSync(metricsPath) ? readFileSync(metricsPath, "utf8") : "";
      let resultJson: Record<string, unknown> | null = null;
      if (existsSync(resultPath)) {
        try {
          resultJson = JSON.parse(readFileSync(resultPath, "utf8"));
        } catch {
          resultJson = null;
        }
      }
      const rows = parseJsonlLines(metricsText);
      if (rows.length > 0) run.lastMetricsLine = rows[rows.length - 1];
      run.diagnostics = diagnoseInferRun(run.runId, resultJson, metricsText);
    } else if (run.kind === "train") {
      const trainPath = join(run.localRunDir, "train.jsonl");
      const trainText = existsSync(trainPath) ? readFileSync(trainPath, "utf8") : "";
      const rows = parseJsonlLines(trainText);
      if (rows.length > 0) run.lastMetricsLine = rows[rows.length - 1];
      run.diagnostics = diagnoseTrainRun(run.runId, trainText, run.status);
    }
  }

  private formatSizeWarning(name: string, sizeBytes: number): string | undefined {
    if (sizeBytes <= this.largeArtifactThresholdBytes) return undefined;
    const mb = (sizeBytes / (1024 * 1024)).toFixed(1);
    const limitMb = (this.largeArtifactThresholdBytes / (1024 * 1024)).toFixed(0);
    return `${name} 体积为 ${mb} MB（超过 ${limitMb} MB 阈值）：浏览器 3D 回放将自动抽帧，建议优先观看 rollout.mp4。`;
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

  private readWeights(): RegisteredWeight[] {
    if (!existsSync(this.weightsFile)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.weightsFile, "utf8"));
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
}
