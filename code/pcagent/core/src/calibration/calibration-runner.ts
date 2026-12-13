import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CalibrationIterationRecord,
  CalibrationParamSpec,
  CalibrationSpec,
  CalibrationSummary,
  ComputeTarget,
  DiagnosticReport,
  NedoRunRecord,
  PhysicalParameterEntry,
} from "../types.ts";
import type { ComputeTargetStore } from "../config/targets.ts";
import { validatePhysicalModelIR } from "../model/ir-validator.ts";
import type { PhysicalModelStore } from "../model/model-store.ts";
import { diagnoseInferRun, parseJsonlLines } from "../nedo/diagnostics.ts";
import { resolveRemotePythonCandidate } from "../nedo/preflight.ts";
import { DEFAULT_LARGE_ARTIFACT_THRESHOLD_BYTES } from "../nedo/run-manager.ts";
import { shellQuotePosix } from "../transport/ssh-transport.ts";
import type { RemoteTransport } from "../transport/types.ts";

const DEFAULT_CLOTH_CALIBRATION_PARAMS: CalibrationParamSpec[] = [
  { name: "edge_ke", min: 1e-4, max: 1e-1 },
  { name: "tri_ke", min: 1.0, max: 200.0 },
];

function sanitizeSlug(raw: string): string {
  return (
    raw
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "calib"
  );
}

function makeCalibrationRunId(caseName: string): string {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  const rand = randomBytes(2).toString("hex");
  return `calibrate_${sanitizeSlug(caseName)}_${stamp}_${rand}`;
}

function defaultCalibrateScriptPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, "..", "..", "..", "solvers", "nedo_calibrate.py");
}

export function parseCalibrationJsonl(text: string): CalibrationIterationRecord[] {
  const rows = parseJsonlLines<Record<string, unknown>>(text);
  const out: CalibrationIterationRecord[] = [];
  for (const row of rows) {
    if (typeof row.evalIndex !== "number") continue;
    out.push({
      evalIndex: row.evalIndex,
      generation: typeof row.generation === "number" ? row.generation : 0,
      params: (row.params && typeof row.params === "object" ? row.params : {}) as Record<string, number>,
      chamferMm: typeof row.chamferMm === "number" ? row.chamferMm : Number.NaN,
      trackedRmseMm: typeof row.trackedRmseMm === "number" ? row.trackedRmseMm : Number.NaN,
      objective: typeof row.objective === "number" ? row.objective : Number.NaN,
      ...(typeof row.validationChamferMm === "number" ? { validationChamferMm: row.validationChamferMm } : {}),
      ...(typeof row.validationTrackedRmseMm === "number"
        ? { validationTrackedRmseMm: row.validationTrackedRmseMm }
        : {}),
      elapsedSeconds: typeof row.elapsedSeconds === "number" ? row.elapsedSeconds : 0,
      ...(row.isBaseline ? { isBaseline: true } : {}),
      ...(row.isBest ? { isBest: true } : {}),
    });
  }
  return out;
}

export interface CalibrationAcceptanceEvaluation {
  improvedOverBaseline: boolean;
  diagnosticsPassed: boolean;
  acceptancePassed: boolean;
  rejectionReasons: string[];
}

/**
 * Evaluate the mandatory dual acceptance gate (ADR-0003 & Issue 004):
 * 1. Best calibrated observation objective MUST strictly improve over uncalibrated prior baseline;
 * 2. Best-candidate NeDO numerical health diagnostics (`diagnoseInferRun`) MUST have NO `critical` card.
 */
export function evaluateCalibrationAcceptance(
  baseline: { objective: number; chamferMm: number; trackedRmseMm: number },
  best: { objective: number; chamferMm: number; trackedRmseMm: number },
  diagnostics: DiagnosticReport,
): CalibrationAcceptanceEvaluation {
  const rejectionReasons: string[] = [];

  const baselineObj = baseline.objective;
  const bestObj = best.objective;
  const improvedOverBaseline =
    Number.isFinite(baselineObj) && Number.isFinite(bestObj) && bestObj < baselineObj;

  if (!improvedOverBaseline) {
    rejectionReasons.push(
      `Calibrated error did not strictly improve over prior baseline (best=${bestObj}, baseline=${baselineObj})`,
    );
  }

  const criticalCards = diagnostics.cards.filter((c) => c.severity === "critical");
  const diagnosticsPassed = diagnostics.overall !== "critical" && criticalCards.length === 0;
  if (!diagnosticsPassed) {
    rejectionReasons.push(
      `NeDO numerical diagnostics flagged critical issue(s): ${criticalCards.map((c) => c.title).join(", ") || diagnostics.summary}`,
    );
  }

  return {
    improvedOverBaseline,
    diagnosticsPassed,
    acceptancePassed: improvedOverBaseline && diagnosticsPassed,
    rejectionReasons,
  };
}

/**
 * Orchestrates target-solver-in-the-loop Cloth CMA-ES calibration runs on remote RTX 5090 targets.
 * Shares `<workspace>/runs/` & `runs/index.json` seamlessly with `NedoRunManager`, enforces the
 * Provenance gate before submission, parses `calibration.jsonl` live, applies the dual acceptance
 * gate, and promotes validated results to immutable `optimized` PhysicalModelIR versions.
 */
export class CalibrationRunner {
  private readonly runsRoot: string;
  private readonly transport: RemoteTransport;
  private readonly targetStore: ComputeTargetStore;
  private readonly modelStore: PhysicalModelStore;
  private readonly inFlightPolls = new Map<string, Promise<NedoRunRecord>>();
  private readonly scriptPath: string;
  private readonly largeArtifactThresholdBytes: number;
  private readonly onRunChanged?: (
    run: NedoRunRecord,
    event: "submitted" | "updated" | "completed" | "failed_validation" | "cancelled",
  ) => void;

  constructor(
    transport: RemoteTransport,
    targetStore: ComputeTargetStore,
    modelStore: PhysicalModelStore,
    stateDir: string,
    options: {
      scriptPath?: string;
      largeArtifactThresholdBytes?: number;
      onRunChanged?: (
        run: NedoRunRecord,
        event: "submitted" | "updated" | "completed" | "failed_validation" | "cancelled",
      ) => void;
    } = {},
  ) {
    this.transport = transport;
    this.targetStore = targetStore;
    this.modelStore = modelStore;
    this.runsRoot = join(stateDir, "runs");
    this.scriptPath = options.scriptPath ?? defaultCalibrateScriptPath();
    this.largeArtifactThresholdBytes =
      options.largeArtifactThresholdBytes ?? DEFAULT_LARGE_ARTIFACT_THRESHOLD_BYTES;
    this.onRunChanged = options.onRunChanged;
    mkdirSync(this.runsRoot, { recursive: true });
  }

  listCalibrationRuns(): NedoRunRecord[] {
    const indexPath = join(this.runsRoot, "index.json");
    if (!existsSync(indexPath)) return [];
    try {
      const ids = JSON.parse(readFileSync(indexPath, "utf8")) as string[];
      const items: NedoRunRecord[] = [];
      for (const id of ids) {
        const rec = this.getRun(id);
        if (rec && rec.kind === "calibrate") items.push(rec);
      }
      return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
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

  async submitClothCalibration(spec: CalibrationSpec): Promise<NedoRunRecord> {
    const target = this.requireTarget(spec.targetId);
    const gpuId = spec.gpuId ?? target.defaultGpuId;
    const model = this.modelStore.get(spec.modelId);
    if (!model) {
      throw new Error(`PhysicalModelIR not found: ${spec.modelId}`);
    }
    if (model.taskType !== "cloth") {
      throw new Error(`Cloth CalibrationRunner only supports taskType="cloth" (got "${model.taskType}")`);
    }

    const irCheck = validatePhysicalModelIR(model);
    if (!irCheck.valid) {
      throw new Error(`Calibration blocked by PhysicalModelIR validation: ${irCheck.errors.join("; ")}`);
    }

    const obsTracksAbs = resolve(spec.obsTracksPath);
    if (!existsSync(obsTracksAbs)) {
      throw new Error(`Observed 3D tracks file does not exist: ${obsTracksAbs}`);
    }
    if (!existsSync(this.scriptPath)) {
      throw new Error(`Calibration runner Python script missing: ${this.scriptPath}`);
    }

    const validationMode = spec.validationMode ?? "full_sequence";
    if (validationMode === "cross_trajectory" && (!spec.crossTrajectoryPath || !existsSync(spec.crossTrajectoryPath))) {
      throw new Error("validationMode='cross_trajectory' requires an existing crossTrajectoryPath");
    }

    const caseName = spec.caseName?.trim() || `${model.slug}-calib`;
    const runId = spec.runIdOverride ?? makeCalibrationRunId(caseName);
    this.assertRunIdUnused(runId);

    const localRunDir = join(this.runsRoot, runId);
    const localInputsDir = join(localRunDir, "inputs");
    mkdirSync(localInputsDir, { recursive: true });

    const remoteRunDir = posix.join(target.remoteWorkRoot, "runs", runId);
    const remoteInputsDir = posix.join(remoteRunDir, "inputs");
    const remoteOutDir = posix.join(remoteRunDir, "output");

    try {
      const existsCheck = await this.transport.exec(
        target,
        `if [ -e ${shellQuotePosix(remoteRunDir)} ]; then echo EXISTS; else mkdir -p ${shellQuotePosix(remoteInputsDir)} ${shellQuotePosix(remoteOutDir)}; echo OK; fi`,
        { timeoutMs: 15_000 },
      );
      if (existsCheck.stdout.includes("EXISTS")) {
        throw new Error(`Remote run directory already exists and cannot be overwritten: ${remoteRunDir}`);
      }

      const paramSpecs = spec.params && spec.params.length > 0 ? spec.params : DEFAULT_CLOTH_CALIBRATION_PARAMS;
      const localModelJson = join(localInputsDir, "model.json");
      const localParamsJson = join(localInputsDir, "params.json");
      const obsFileName = basename(obsTracksAbs);
      const localObsCopy = join(localInputsDir, obsFileName);
      writeFileSync(localModelJson, JSON.stringify(model, null, 2), "utf8");
      writeFileSync(localParamsJson, JSON.stringify(paramSpecs, null, 2), "utf8");
      copyFileSync(obsTracksAbs, localObsCopy);

      const remoteScript = posix.join(remoteInputsDir, "nedo_calibrate.py");
      const remoteModelJson = posix.join(remoteInputsDir, "model.json");
      const remoteParamsJson = posix.join(remoteInputsDir, "params.json");
      const remoteObsTracks = posix.join(remoteInputsDir, obsFileName);

      await this.transport.upload(target, this.scriptPath, remoteScript);
      await this.transport.upload(target, localModelJson, remoteModelJson);
      await this.transport.upload(target, localParamsJson, remoteParamsJson);
      await this.transport.upload(target, obsTracksAbs, remoteObsTracks);

      let remoteCrossTracks: string | undefined;
      if (validationMode === "cross_trajectory" && spec.crossTrajectoryPath) {
        const crossAbs = resolve(spec.crossTrajectoryPath);
        const crossName = `cross_${basename(crossAbs)}`;
        copyFileSync(crossAbs, join(localInputsDir, crossName));
        remoteCrossTracks = posix.join(remoteInputsDir, crossName);
        await this.transport.upload(target, crossAbs, remoteCrossTracks);
      }

      const py = resolveRemotePythonCandidate(target, "nedo");
      const weightsPath = spec.weightsPath ?? "checkpoints/2026-12-05.pt";
      const baseConfig = posix.join(target.remoteNedoDir, "config.yaml");
      const maxEvals = Math.max(2, Math.floor(spec.maxEvals ?? 24));
      const cmdParts = [
        shellQuotePosix(py),
        shellQuotePosix(remoteScript),
        "--model-json",
        shellQuotePosix(remoteModelJson),
        "--obs-tracks",
        shellQuotePosix(remoteObsTracks),
        "--weights",
        shellQuotePosix(weightsPath),
        "--output",
        shellQuotePosix(remoteOutDir),
        "--base-config",
        shellQuotePosix(baseConfig),
        "--params-json",
        shellQuotePosix(remoteParamsJson),
        "--max-evals",
        String(maxEvals),
        "--validation-mode",
        shellQuotePosix(validationMode),
      ];
      if (spec.populationSize && spec.populationSize >= 2) {
        cmdParts.push("--population-size", String(Math.floor(spec.populationSize)));
      }
      if (validationMode === "holdout" && typeof spec.holdoutRatio === "number") {
        cmdParts.push("--holdout-ratio", String(spec.holdoutRatio));
      }
      if (remoteCrossTracks) {
        cmdParts.push("--cross-trajectory", shellQuotePosix(remoteCrossTracks));
      }

      const spawned = await this.transport.spawnBackground(target, {
        cwd: target.remoteNedoDir,
        command: cmdParts.join(" "),
        env: {
          CUDA_VISIBLE_DEVICES: String(gpuId),
          PYTHONUNBUFFERED: "1",
          PYTHONPATH: target.remoteNedoDir,
        },
        logPath: posix.join(remoteRunDir, "run.log"),
        pidFile: posix.join(remoteRunDir, "run.pid"),
        exitCodeFile: posix.join(remoteRunDir, "run.exit"),
        tmuxSession: `pcagent_${runId.slice(0, 32)}`,
      });

      const record: NedoRunRecord = {
        runId,
        kind: "calibrate",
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
        weightsPath,
        modelId: model.modelId,
        observationId: spec.observationId ?? model.lineage.observationId,
        artifacts: [
          { name: "run.log", remotePath: posix.join(remoteRunDir, "run.log"), cached: false, kind: "log" },
          { name: "calibration.jsonl", remotePath: posix.join(remoteOutDir, "calibration.jsonl"), cached: false, kind: "metrics" },
          { name: "calibration_result.json", remotePath: posix.join(remoteOutDir, "calibration_result.json"), cached: false, kind: "result" },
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

  async waitForCalibration(
    runId: string,
    options: { waitSeconds?: number; pollIntervalMs?: number; signal?: AbortSignal } = {},
  ): Promise<NedoRunRecord> {
    const rawWait =
      typeof options.waitSeconds === "number" && Number.isFinite(options.waitSeconds) ? options.waitSeconds : 0;
    const clampedWaitSec = Math.max(0, Math.min(120, rawWait));
    const pollIntervalMs = Math.max(50, Math.min(10_000, options.pollIntervalMs ?? 2000));
    const deadline = Date.now() + clampedWaitSec * 1000;

    let run = await this.pollCalibration(runId);
    while (
      (run.status === "running" || run.status === "queued") &&
      Date.now() < deadline &&
      !options.signal?.aborted
    ) {
      const remaining = deadline - Date.now();
      const sleepMs = Math.min(pollIntervalMs, Math.max(0, remaining));
      if (sleepMs <= 0) break;
      await new Promise<void>((resolveWait) => {
        const timer = setTimeout(() => {
          options.signal?.removeEventListener("abort", onAbort);
          resolveWait();
        }, sleepMs);
        const onAbort = () => {
          clearTimeout(timer);
          resolveWait();
        };
        if (options.signal) {
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      });
      if (options.signal?.aborted) break;
      run = await this.pollCalibration(runId);
    }
    return run;
  }

  async pollCalibration(runId: string): Promise<NedoRunRecord> {
    const existing = this.inFlightPolls.get(runId);
    if (existing) {
      return existing;
    }
    const task = this.pollCalibrationInternal(runId).finally(() => {
      if (this.inFlightPolls.get(runId) === task) {
        this.inFlightPolls.delete(runId);
      }
    });
    this.inFlightPolls.set(runId, task);
    return task;
  }

  private async pollCalibrationInternal(runId: string): Promise<NedoRunRecord> {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Calibration run not found: ${runId}`);
    const target = this.requireTarget(run.targetId);

    const exitFile = posix.join(run.remoteRunDir, "run.exit");
    const pid = run.remotePid;
    const probeCmd = [
      `echo "ALIVE=$(${pid ? `kill -0 ${pid} 2>/dev/null && echo 1 || echo 0` : "echo 0"})"`,
      `echo "EXIT=$([ -f ${shellQuotePosix(exitFile)} ] && cat ${shellQuotePosix(exitFile)} | tr -d '\\r\\n' || echo NONE)"`,
      `for p in ${run.artifacts.map((a) => shellQuotePosix(a.remotePath)).join(" ")}; do if [ -f "$p" ]; then sz=$(stat -c%s "$p" 2>/dev/null || wc -c < "$p"); echo "SIZE:$p=$sz"; fi; done`,
    ].join("\n");

    const res = await this.transport.exec(target, probeCmd, { timeoutMs: 20_000 });
    let alive = false;
    let exitStr = "NONE";
    const sizes = new Map<string, number>();

    for (const line of res.stdout.split(/\r?\n/)) {
      if (line.startsWith("ALIVE=")) alive = line.slice(6).trim() === "1";
      else if (line.startsWith("EXIT=")) exitStr = line.slice(5).trim();
      else if (line.startsWith("SIZE:")) {
        const eq = line.lastIndexOf("=");
        if (eq > 5) sizes.set(line.slice(5, eq), Number.parseInt(line.slice(eq + 1), 10) || 0);
      }
    }

    for (const art of run.artifacts) {
      if (sizes.has(art.remotePath)) art.sizeBytes = sizes.get(art.remotePath);
    }

    // Sync lightweight logs, calibration.jsonl, calibration_result.json, metrics.jsonl, result.json, plan.yaml
    for (const art of run.artifacts) {
      if (!["config", "metrics", "result", "log"].includes(art.kind)) continue;
      if (!sizes.has(art.remotePath) && art.sizeBytes === undefined) continue;
      const localDest = join(run.localRunDir, art.name);
      try {
        await this.transport.download(target, art.remotePath, localDest);
        art.localPath = localDest;
        art.cached = true;
      } catch {
        // ignore transient download race
      }
    }

    const previousStatus = run.status;
    let processExitedOk = false;
    if (run.status !== "cancelled") {
      if (exitStr !== "NONE" && exitStr !== "") {
        const code = Number.parseInt(exitStr, 10);
        run.exitCode = Number.isFinite(code) ? code : 1;
        run.finishedAt = run.finishedAt ?? new Date().toISOString();
        if (run.exitCode === 0) {
          processExitedOk = true;
        } else {
          run.status = "failed";
        }
      } else if (alive) {
        run.status = "running";
      } else if (run.status === "running") {
        run.status = "failed";
        run.error = run.error ?? "Remote calibration process exited without writing exit code";
        run.finishedAt = run.finishedAt ?? new Date().toISOString();
      }
    }

    // Parse calibration progress & final result
    const calibJsonlPath = join(run.localRunDir, "calibration.jsonl");
    const iterations = existsSync(calibJsonlPath)
      ? parseCalibrationJsonl(readFileSync(calibJsonlPath, "utf8"))
      : [];

    const calibResPath = join(run.localRunDir, "calibration_result.json");
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let rawCalibResult: any = null;
    if (existsSync(calibResPath)) {
      try {
        rawCalibResult = JSON.parse(readFileSync(calibResPath, "utf8"));
      } catch {
        rawCalibResult = null;
      }
    }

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

    if (metricsText || resultJson) {
      run.diagnostics = diagnoseInferRun(run.runId, resultJson, metricsText);
    }

    const baselineIter = iterations.find((i) => i.isBaseline) ?? iterations[0];
    const bestIter = iterations.reduce<CalibrationIterationRecord | undefined>((best, cur) => {
      if (!best) return cur;
      return cur.objective < best.objective ? cur : best;
    }, undefined);

    const priorBaseline = rawCalibResult?.priorBaseline ?? (baselineIter
      ? {
          params: baselineIter.params,
          chamferMm: baselineIter.chamferMm,
          trackedRmseMm: baselineIter.trackedRmseMm,
          objective: baselineIter.objective,
        }
      : undefined);
    const bestCandidate = rawCalibResult?.bestCandidate ?? (bestIter
      ? {
          params: bestIter.params,
          chamferMm: bestIter.chamferMm,
          trackedRmseMm: bestIter.trackedRmseMm,
          objective: bestIter.objective,
        }
      : undefined);

    if (priorBaseline && bestCandidate) {
      const existingPromoted = run.calibration?.promotedModelId;
      const diag = run.diagnostics ?? diagnoseInferRun(run.runId, resultJson, metricsText);
      const acceptance = evaluateCalibrationAcceptance(priorBaseline, bestCandidate, diag);

      const summary: CalibrationSummary = {
        modelId: run.modelId ?? String(rawCalibResult?.modelId ?? "unknown"),
        ...(existingPromoted ? { promotedModelId: existingPromoted } : {}),
        validationMode: rawCalibResult?.validationMode ?? "full_sequence",
        ...(typeof rawCalibResult?.holdoutRatio === "number" ? { holdoutRatio: rawCalibResult.holdoutRatio } : {}),
        optimizer: rawCalibResult?.optimizer ?? "cmaes",
        totalEvals: rawCalibResult?.totalEvals ?? iterations.length,
        priorBaseline,
        bestCandidate,
        improvedOverBaseline: acceptance.improvedOverBaseline,
        diagnosticsPassed: acceptance.diagnosticsPassed,
        acceptancePassed: acceptance.acceptancePassed,
        rejectionReasons: acceptance.rejectionReasons,
        iterations,
      };
      run.calibration = summary;
      run.lastMetricsLine = iterations.length > 0 ? (iterations[iterations.length - 1] as unknown as Record<string, unknown>) : run.lastMetricsLine;

      if (processExitedOk) {
        if (acceptance.acceptancePassed) {
          run.status = "completed";
          // Auto-promote validated optimized parameters into a new immutable PhysicalModelIR version ONCE (idempotent across restarts/concurrent callers)
          if (!summary.promotedModelId && run.modelId) {
            const latestDiskRun = this.getRun(run.runId);
            if (latestDiskRun?.calibration?.promotedModelId) {
              summary.promotedModelId = latestDiskRun.calibration.promotedModelId;
            }
          }
          if (!summary.promotedModelId && run.modelId) {
            const parentModel = this.modelStore.get(run.modelId);
            if (parentModel) {
              const calibrationSourceTag = `cmaes_calibration:${run.runId}`;
              const alreadyPromoted = this.modelStore
                .list({ taskType: parentModel.taskType, slug: parentModel.slug })
                .find(
                  (m) =>
                    m.lineage.parentModelId === parentModel.modelId &&
                    m.lineage.sourceRunId === run.runId &&
                    Object.values(m.parameters).some((p) => p.source === calibrationSourceTag),
                );
              if (alreadyPromoted) {
                summary.promotedModelId = alreadyPromoted.modelId;
              } else {
                const updatedParams: Record<string, PhysicalParameterEntry> = {};
                for (const [k, prevEntry] of Object.entries(parentModel.parameters)) {
                  const calibratedVal = bestCandidate.params[k];
                  if (typeof calibratedVal === "number" && Number.isFinite(calibratedVal) && calibratedVal !== prevEntry.value) {
                    updatedParams[k] = {
                      ...prevEntry,
                      value: calibratedVal,
                      provenance: "optimized",
                      source: calibrationSourceTag,
                    };
                  } else {
                    updatedParams[k] = { ...prevEntry };
                  }
                }
                const promoted = this.modelStore.createNewVersion(parentModel.modelId, {
                  parameters: updatedParams,
                  sourceRunId: run.runId,
                  note: `CMA-ES calibration accepted (objective ${priorBaseline.objective} -> ${bestCandidate.objective} mm)`,
                  calibrationMetrics: {
                    baselineObjectiveMm: priorBaseline.objective,
                    calibratedObjectiveMm: bestCandidate.objective,
                    baselineChamferMm: priorBaseline.chamferMm,
                    calibratedChamferMm: bestCandidate.chamferMm,
                    baselineTrackedRmseMm: priorBaseline.trackedRmseMm,
                    calibratedTrackedRmseMm: bestCandidate.trackedRmseMm,
                    validationMode: summary.validationMode,
                  },
                });
                summary.promotedModelId = promoted.modelId;
              }
            }
          }
        } else {
          run.status = "failed_validation";
          run.error = acceptance.rejectionReasons.join("; ");
        }
      }
    } else if (processExitedOk) {
      run.status = "failed_validation";
      run.error = "Calibration finished without calibration_result.json or calibration.jsonl metrics";
    }

    // Auto-pull rollout.npz / rollout.mp4 when finished (even for failed_validation so user can inspect failure!)
    if (run.status === "completed" || run.status === "failed_validation") {
      for (const art of run.artifacts) {
        if (!["rollout_npz", "rollout_mp4"].includes(art.kind)) continue;
        const remoteSz = sizes.get(art.remotePath) ?? art.sizeBytes;
        if (remoteSz === undefined || remoteSz <= 0 || remoteSz > this.largeArtifactThresholdBytes) continue;
        const localDest = join(run.localRunDir, art.name);
        if (art.cached && existsSync(localDest)) continue;
        try {
          await this.transport.download(target, art.remotePath, localDest);
          art.localPath = localDest;
          art.cached = true;
          art.sizeBytes = remoteSz;
        } catch {
          // non-fatal
        }
      }
    }

    this.saveRun(run);
    if (previousStatus !== "completed" && run.status === "completed") {
      this.onRunChanged?.(run, "completed");
    } else if (previousStatus !== "failed_validation" && run.status === "failed_validation") {
      this.onRunChanged?.(run, "failed_validation");
    } else {
      this.onRunChanged?.(run, "updated");
    }
    return run;
  }

  /**
   * Safely cancel ONLY this calibration Run using its exact recorded PID.
   * Never uses killall or pattern-matching pkill -f.
   */
  async cancelCalibration(runId: string): Promise<NedoRunRecord> {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Calibration run not found: ${runId}`);
    if (!run.remotePid || !Number.isInteger(run.remotePid) || run.remotePid <= 1) {
      throw new Error(`Refusing to cancel calibration run ${runId}: no exact valid PID recorded`);
    }
    const target = this.requireTarget(run.targetId);
    const pid = run.remotePid;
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
