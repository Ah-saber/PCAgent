import { existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import {
  ApprovalGate,
  CalibrationRunner,
  ComputeTargetStore,
  NedoClothAdapter,
  NedoRunManager,
  ObservationStore,
  PhysicalModelStore,
  SshTransportAdapter,
  WorkbenchEventBus,
  WorkspaceAssetStore,
  ensureWorkspaceLayout,
  migrateLegacyStateDir,
  type RemoteTransport,
  type WorkspaceSpec,
} from "../../core/src/index.ts";
import { createPcagentExtension, type PiExtensionApiLike } from "../../extension/index.ts";

export {
  buildZipBuffer,
  inspectAsset,
  loadRolloutForPlayback,
  parseCalibrationJsonl,
  parseJsonlLines,
  runGpuPreflight,
  validateObservation,
  validatePhysicalModelIR,
  type ComputeTarget,
  type PhysicalTaskType,
  type WorkbenchCommandAction,
  type WorkbenchTabKey,
  type WorkspaceAssetCategory,
} from "../../core/src/index.ts";

export interface PcagentRuntime {
  stateDir: string;
  workspaceSpec: WorkspaceSpec;
  skillsDir: string;
  transport: RemoteTransport;
  targetStore: ComputeTargetStore;
  assetStore: WorkspaceAssetStore;
  observationStore: ObservationStore;
  modelStore: PhysicalModelStore;
  nedoClothAdapter: NedoClothAdapter;
  calibrationRunner: CalibrationRunner;
  workbenchBus: WorkbenchEventBus;
  runManager: NedoRunManager;
  approvalGate: ApprovalGate;
  extensionFactory: (pi: PiExtensionApiLike) => void;
}

const RUNTIME_SYMBOL = Symbol.for("pcagent.runtime.v2");

function resolveStateDir(): { stateDir: string; legacyDir?: string } {
  const explicit = process.env.PCAGENT_WORKSPACE_DIR?.trim() || process.env.PCAGENT_STATE_DIR?.trim();
  if (explicit) {
    const dir = resolve(explicit);
    mkdirSync(dir, { recursive: true });
    return { stateDir: dir };
  }
  // Default to <repo>/pcagent_workspace when inside PCAgent repo, else <cwd>/pcagent_workspace
  const repoRoot = resolve(process.cwd(), "..", "..", "..");
  const repoMarker = resolve(repoRoot, "CONTEXT.md");
  if (existsSync(repoMarker)) {
    const workspaceDir = resolve(repoRoot, "pcagent_workspace");
    const legacyDir = resolve(repoRoot, ".scratch", "pcagent-state");
    mkdirSync(workspaceDir, { recursive: true });
    return { stateDir: workspaceDir, legacyDir };
  }
  const fallback = resolve(process.cwd(), "pcagent_workspace");
  mkdirSync(fallback, { recursive: true });
  return { stateDir: fallback };
}

function resolveSkillsDir(): string {
  const sibling = resolve(process.cwd(), "..", "skills");
  if (existsSync(sibling)) return sibling;
  return resolve(process.cwd(), "code", "pcagent", "skills");
}

export function getPcagentRuntime(): PcagentRuntime {
  const store = globalThis as Record<symbol, PcagentRuntime | undefined>;
  if (store[RUNTIME_SYMBOL]) return store[RUNTIME_SYMBOL]!;

  const { stateDir, legacyDir } = resolveStateDir();
  const workspaceSpec = ensureWorkspaceLayout(stateDir);
  if (legacyDir && existsSync(legacyDir)) {
    try {
      migrateLegacyStateDir(legacyDir, stateDir);
    } catch {
      // Non-fatal migration guard
    }
  }

  const skillsDir = resolveSkillsDir();
  const transport = new SshTransportAdapter({ preferPersistentPool: true });
  const targetStore = new ComputeTargetStore(stateDir);
  const assetStore = new WorkspaceAssetStore(stateDir);
  const observationStore = new ObservationStore(stateDir);
  const modelStore = new PhysicalModelStore(stateDir);
  const nedoClothAdapter = new NedoClothAdapter();
  const workbenchBus = new WorkbenchEventBus();
  const runManager = new NedoRunManager(transport, targetStore, stateDir, {
    onRunChanged(run, event) {
      if (event === "completed") {
        if (run.kind === "render" && run.parentRunId) {
          workbenchBus.emit({
            action: "show_video",
            tab: "viewer",
            runId: run.parentRunId,
            showVideo: true,
            message: `渲染完成：${run.caseName}`,
          });
        } else if (run.kind === "infer") {
          workbenchBus.emit({
            action: "show_viewer",
            tab: "viewer",
            runId: run.runId,
            showVideo: run.artifacts.some((a) => a.kind === "rollout_mp4" && a.cached),
            message: `仿真完成：${run.caseName}`,
          });
        } else {
          workbenchBus.emit({
            action: "show_run",
            tab: "runs",
            runId: run.runId,
            message: `任务完成：${run.caseName}`,
          });
        }
      } else {
        workbenchBus.emit({
          action: "runs_updated",
          runId: run.runId,
        });
      }
    },
  });
  const calibrationRunner = new CalibrationRunner(transport, targetStore, modelStore, stateDir, {
    onRunChanged(run, event) {
      if (event === "submitted") {
        workbenchBus.emit({
          action: "show_calibration",
          tab: "calibrate",
          runId: run.runId,
          message: `已启动参数估计：${run.caseName}（GPU ${run.gpuId}）`,
        });
      } else if (event === "completed") {
        workbenchBus.emit({ action: "models_updated" });
        workbenchBus.emit({
          action: "show_calibration",
          tab: "calibrate",
          runId: run.runId,
          message: `校准验收通过：${run.caseName}${run.calibration?.promotedModelId ? ` → ${run.calibration.promotedModelId}` : ""}`,
        });
      } else if (event === "failed_validation") {
        workbenchBus.emit({
          action: "show_calibration",
          tab: "calibrate",
          runId: run.runId,
          message: `校准未通过验收 (failed_validation)：${run.caseName}`,
        });
      } else {
        workbenchBus.emit({ action: "runs_updated", runId: run.runId });
      }
    },
  });
  const approvalGate = new ApprovalGate();
  const extensionFactory = createPcagentExtension({
    transport,
    targetStore,
    runManager,
    approvalGate,
    assetStore,
    observationStore,
    modelStore,
    calibrationRunner,
    workbenchBus,
  });

  const runtime: PcagentRuntime = {
    stateDir,
    workspaceSpec,
    skillsDir,
    transport,
    targetStore,
    assetStore,
    observationStore,
    modelStore,
    nedoClothAdapter,
    calibrationRunner,
    workbenchBus,
    runManager,
    approvalGate,
    extensionFactory,
  };
  store[RUNTIME_SYMBOL] = runtime;
  return runtime;
}
