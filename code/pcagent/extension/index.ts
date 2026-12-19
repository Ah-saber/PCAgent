import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  ApprovalGate,
  BlenderRunner,
  CalibrationRunner,
  ComputeTargetStore,
  NedoClothAdapter,
  NedoRunManager,
  ObservationStore,
  PhysicalModelStore,
  WorkbenchEventBus,
  WorkspaceAssetStore,
  branchClothTrajectory,
  formatObservationValidationText,
  formatPreflightSummary,
  inspectAsset,
  inspectObservationRuntimeModalities,
  probeRemoteBlender,
  runGpuPreflight,
  validateObservation,
  type BlenderDevicePreference,
  type CalibrationParamSpec,
  type CalibrationValidationMode,
  type ClothCornerKey,
  type ClothTrajectoryPreset,
  type ComputeTarget,
  type MedicalViewCommand,
  type PhysicalBoundarySpec,
  type PhysicalModelIR,
  type PhysicalParameterEntry,
  type PhysicalTaskType,
  type RemoteTransport,
  type StudioObjectEdit,
  type WorkbenchCommandAction,
  type WorkbenchTabKey,
  type WorkspaceAssetCategory,
} from "../core/src/index.ts";

/**
 * Minimal structural subset of Pi's ExtensionAPI so this extension compiles cleanly both
 * standalone (under node --experimental-strip-types tests) and inside @earendil-works/pi-coding-agent.
 */
export type PiToolContentBlock =
  | {
      type: "text";
      text: string;
    }
  | {
      type: "image";
      data: string;
      mimeType: string;
    };

export interface PiToolResult {
  content: PiToolContentBlock[];
  details?: Record<string, unknown>;
  isError?: boolean;
}

export interface PiToolDefinition {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute: (
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: (partial: PiToolResult) => void,
    ctx?: unknown,
  ) => Promise<PiToolResult>;
}

export interface PiExtensionApiLike {
  registerTool(tool: PiToolDefinition): void;
  on?(event: string, handler: (...args: unknown[]) => unknown): void;
}

export interface PcagentExtensionDeps {
  transport: RemoteTransport;
  targetStore: ComputeTargetStore;
  runManager: NedoRunManager;
  approvalGate: ApprovalGate;
  assetStore?: WorkspaceAssetStore;
  observationStore?: ObservationStore;
  modelStore?: PhysicalModelStore;
  calibrationRunner?: CalibrationRunner;
  blenderRunner?: BlenderRunner;
  workbenchBus?: WorkbenchEventBus;
  /** Optional override for ssh_exec approval wait timeout in tests. */
  approvalTimeoutMs?: number;
}

function okResult(text: string, details?: Record<string, unknown>): PiToolResult {
  return { content: [{ type: "text", text }], ...(details ? { details } : {}) };
}

function errResult(text: string, details?: Record<string, unknown>): PiToolResult {
  return { content: [{ type: "text", text }], ...(details ? { details } : {}), isError: true };
}

function requireTarget(store: ComputeTargetStore, targetId: string): ComputeTarget {
  const found = store.get(targetId);
  if (!found) {
    const known = store.list().map((t) => `${t.id} (${t.sshAlias})`).join(", ");
    throw new Error(`Unknown ComputeTarget "${targetId}". Available targets: ${known}`);
  }
  return found;
}

/**
 * Thin native Pi Extension factory (ADR-0002) wrapping framework-agnostic @pcagent/core modules.
 * Exposes structured GPU/NeDO tools + human-approval-gated `ssh_exec`.
 */
export function createPcagentExtension(deps: PcagentExtensionDeps) {
  return function pcagentExtension(pi: PiExtensionApiLike): void {
    // 1. Read-only smoke / target listing tool (Issue 001 + 002)
    pi.registerTool({
      name: "pcagent_list_targets",
      label: "List Compute Targets",
      description: "List configured GPU Compute Targets (including the three RTX 5090 servers) and registered NeDO weights.",
      parameters: {
        type: "object",
        properties: {},
      },
      async execute() {
        const targets = deps.targetStore.list();
        const weights = deps.runManager.listWeights();
        const lines = targets.map((t) => {
          const envKeys = t.environments ? Object.keys(t.environments).join(",") : "nedo";
          return `- ${t.id} (${t.sshAlias}): defaultGpu=${t.defaultGpuId}, nedoDir=${t.remoteNedoDir}, envs=[${envKeys}]`;
        });
        return okResult(
          `Configured Compute Targets (${targets.length}):\n${lines.join("\n")}\nRegistered custom weights: ${weights.length}`,
          { targets, weights },
        );
      },
    });

    // 2. Read-only GPU + NeDO 3-tier preflight (Issue 002)
    pi.registerTool({
      name: "gpu_preflight",
      label: "GPU Preflight Check",
      description:
        "Run a strictly READ-ONLY preflight probe on a GPU Compute Target. Reports ALL GPUs' VRAM/processes in one call, RTX 5090 sm_120 PyTorch/Warp CUDA verification, and readiness for the selected environment key (default 'nedo', or 'pcagent-inv').",
      parameters: {
        type: "object",
        required: ["target_id"],
        properties: {
          target_id: { type: "string", description: "ComputeTarget id or SSH alias (e.g. benzhuang_5090)" },
          gpu_id: { type: "integer", description: "Target GPU index to test (defaults to target defaultGpuId)" },
          env_key: {
            type: "string",
            description: "Remote environment key on this host (default 'nedo'; also supports 'pcagent-inv' or custom keys)",
          },
        },
      },
      async execute(_id, params) {
        try {
          const target = requireTarget(deps.targetStore, String(params.target_id ?? ""));
          const gpuId = typeof params.gpu_id === "number" ? params.gpu_id : target.defaultGpuId;
          const envKey = typeof params.env_key === "string" && params.env_key.trim() ? params.env_key.trim() : "nedo";
          const report = await runGpuPreflight(target, deps.transport, gpuId, { envKey });
          const summary = formatPreflightSummary(report);
          return okResult(summary, { preflight: report });
        } catch (err) {
          return errResult(`gpu_preflight failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 3. Human-approval-gated general remote command execution (Issue 002)
    pi.registerTool({
      name: "ssh_exec",
      label: "Remote SSH Exec (Approval Required)",
      description:
        "Execute a shell command on a remote GPU Compute Target (e.g. installing NeDO or Python dependencies, diagnosing environment errors). ALWAYS blocks for explicit user approval in the GUI before executing.",
      parameters: {
        type: "object",
        required: ["target_id", "command", "reason"],
        properties: {
          target_id: { type: "string", description: "ComputeTarget id or SSH alias" },
          command: { type: "string", description: "Exact shell command to execute on the remote server" },
          cwd: { type: "string", description: "Remote working directory (defaults to target remoteWorkRoot)" },
          reason: { type: "string", description: "Clear explanation shown to the user on the approval card" },
          timeout_ms: { type: "integer", description: "Command timeout in milliseconds (default 300000)" },
        },
      },
      async execute(_id, params, signal, onUpdate) {
        const command = String(params.command ?? "").trim();
        const reason = String(params.reason ?? "").trim();
        if (!command) return errResult("ssh_exec requires a non-empty `command`");
        if (!reason) return errResult("ssh_exec requires a non-empty `reason` for human review");

        let target: ComputeTarget;
        try {
          target = requireTarget(deps.targetStore, String(params.target_id ?? ""));
        } catch (err) {
          return errResult(err instanceof Error ? err.message : String(err));
        }
        const cwd = typeof params.cwd === "string" && params.cwd.trim() ? params.cwd.trim() : target.remoteWorkRoot;

        onUpdate?.(
          okResult(`等待人工审批远程命令 (${target.sshAlias} @ ${cwd}):\n${command}`, {
            approvalPending: true,
            targetId: target.id,
            cwd,
            command,
            reason,
          }),
        );

        const decision = await deps.approvalGate.requestApproval({
          targetId: target.id,
          sshAlias: target.sshAlias,
          cwd,
          command,
          reason,
          timeoutMs: deps.approvalTimeoutMs,
          signal,
        });

        if (decision.status !== "approved") {
          return errResult(
            `Remote command NOT executed (${decision.status}): ${decision.decisionNote ?? "User did not approve"}.`,
            { approval: decision, executed: false },
          );
        }

        const timeoutMs = typeof params.timeout_ms === "number" && params.timeout_ms > 0 ? params.timeout_ms : 300_000;
        const execRes = await deps.transport.exec(target, command, { cwd, timeoutMs, signal });
        const text = [
          `Executed on ${target.sshAlias} (exit=${execRes.exitCode}${execRes.timedOut ? ", TIMED_OUT" : ""}):`,
          execRes.stdout ? `--- stdout ---\n${execRes.stdout.slice(-12_000)}` : "",
          execRes.stderr ? `--- stderr ---\n${execRes.stderr.slice(-8_000)}` : "",
        ]
          .filter(Boolean)
          .join("\n");
        return execRes.exitCode === 0
          ? okResult(text, { approval: decision, executed: true, exec: execRes })
          : errResult(text, { approval: decision, executed: true, exec: execRes });
      },
    });

    // 4. Local asset inspector (Issue 004)
    pi.registerTool({
      name: "nedo_inspect_asset",
      label: "Inspect Local Asset (Zero-Python)",
      description:
        "Inspect a local .npz/.npy/.yaml/.pt file in pure Node.js (zero Python), returning exact array shapes/dtypes, counts, or YAML/checkpoint metadata.",
      parameters: {
        type: "object",
        required: ["local_path"],
        properties: {
          local_path: { type: "string", description: "Absolute or workspace path to the local asset file" },
        },
      },
      async execute(_id, params) {
        try {
          const summary = inspectAsset(String(params.local_path ?? ""));
          return okResult(summary.summaryText, { asset: summary });
        } catch (err) {
          return errResult(`nedo_inspect_asset failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 5. Submit NeDO inference Run (Issue 003 + 004)
    pi.registerTool({
      name: "nedo_submit_infer",
      label: "Submit NeDO Inference Run",
      description:
        "Validate config, upload optional local assets, and launch NeDO infer.py in the background on a specified GPU. See the `nedo` skill for SI parameter ranges and asset layouts.",
      parameters: {
        type: "object",
        required: ["target_id", "case_name"],
        properties: {
          target_id: { type: "string", description: "ComputeTarget id or SSH alias" },
          gpu_id: { type: "integer", description: "Explicit CUDA_VISIBLE_DEVICES GPU index" },
          case_name: { type: "string", description: "Short descriptive name for this run (e.g. sphere-stiff)" },
          config_yaml: { type: "string", description: "Custom scene YAML content (validated before upload)" },
          remote_config_path: { type: "string", description: "Existing config path relative to nedo/ (e.g. examples/configs/sphere.yaml)" },
          weights_path: { type: "string", description: "Remote weights path (defaults to checkpoints/2026-12-05.pt)" },
          upload_assets: {
            type: "array",
            description: "Optional local asset files to upload into the run inputs/ folder",
            items: {
              type: "object",
              required: ["local_path"],
              properties: {
                local_path: { type: "string" },
                remote_relative_name: { type: "string" },
              },
            },
          },
        },
      },
      async execute(_id, params) {
        try {
          const uploadAssets = Array.isArray(params.upload_assets)
            ? params.upload_assets.map((item: Record<string, unknown>) => ({
                localPath: String(item.local_path),
                remoteRelativeName: item.remote_relative_name ? String(item.remote_relative_name) : undefined,
              }))
            : undefined;
          const run = await deps.runManager.submitInfer({
            targetId: String(params.target_id),
            gpuId: typeof params.gpu_id === "number" ? params.gpu_id : undefined,
            caseName: String(params.case_name),
            configYaml: typeof params.config_yaml === "string" ? params.config_yaml : undefined,
            remoteConfigPath: typeof params.remote_config_path === "string" ? params.remote_config_path : undefined,
            weightsPath: typeof params.weights_path === "string" ? params.weights_path : undefined,
            uploadAssets,
          });
          return okResult(
            `Submitted NeDO inference run ${run.runId} on ${run.sshAlias} GPU ${run.gpuId} (PID ${run.remotePid}). Remote dir: ${run.remoteRunDir}`,
            { run },
          );
        } catch (err) {
          return errResult(`nedo_submit_infer failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 6. Submit NeDO render Run (Issue 003)
    pi.registerTool({
      name: "nedo_submit_render",
      label: "Submit NeDO Render Run",
      description: "Launch NeDO render.py on the remote Compute Target to generate rollout.mp4 for a completed inference run.",
      parameters: {
        type: "object",
        required: ["parent_run_id"],
        properties: {
          parent_run_id: { type: "string", description: "Inference run_id containing rollout.npz" },
        },
      },
      async execute(_id, params) {
        try {
          const run = await deps.runManager.submitRender(String(params.parent_run_id));
          return okResult(`Submitted NeDO render run ${run.runId} for ${run.parentRunId} (PID ${run.remotePid}).`, { run });
        } catch (err) {
          return errResult(`nedo_submit_render failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 7. Submit NeDO training / resume Run (Issue 005)
    pi.registerTool({
      name: "nedo_submit_train",
      label: "Submit NeDO Training Run",
      description:
        "Launch NeDO self-supervised training (train.py, optional prepare_data.py, optional --steps override, and optional --resume checkpoint) on a specified GPU.",
      parameters: {
        type: "object",
        required: ["target_id"],
        properties: {
          target_id: { type: "string", description: "ComputeTarget id or SSH alias" },
          gpu_id: { type: "integer", description: "Explicit CUDA_VISIBLE_DEVICES GPU index" },
          case_name: { type: "string", description: "Short name for this training run" },
          config_yaml: { type: "string", description: "Custom train YAML content" },
          remote_config_path: { type: "string", description: "Remote config path (defaults to train.yaml)" },
          steps: { type: "integer", description: "Override total training steps (e.g. 200 for smoke test)" },
          resume_from: { type: "string", description: "Remote checkpoint.pt path for --resume" },
          run_prepare_data_first: { type: "boolean", description: "Run prepare_data.py before train.py" },
        },
      },
      async execute(_id, params) {
        try {
          const run = await deps.runManager.submitTrain({
            targetId: String(params.target_id),
            gpuId: typeof params.gpu_id === "number" ? params.gpu_id : undefined,
            caseName: typeof params.case_name === "string" ? params.case_name : undefined,
            configYaml: typeof params.config_yaml === "string" ? params.config_yaml : undefined,
            remoteConfigPath: typeof params.remote_config_path === "string" ? params.remote_config_path : undefined,
            steps: typeof params.steps === "number" ? params.steps : undefined,
            resumeFrom: typeof params.resume_from === "string" ? params.resume_from : undefined,
            runPrepareDataFirst: Boolean(params.run_prepare_data_first),
          });
          return okResult(
            `Submitted NeDO training run ${run.runId} on ${run.sshAlias} GPU ${run.gpuId} (PID ${run.remotePid}).`,
            { run },
          );
        } catch (err) {
          return errResult(`nedo_submit_train failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 8. Poll job status & auto-sync lightweight files (Issue 003 + 005)
    pi.registerTool({
      name: "nedo_job_status",
      label: "Check NeDO Run Status",
      description:
        "Poll remote run liveness/exit status (optionally waiting up to `wait_seconds` server-side until completion so you do not need shell sleep), auto-sync lightweight logs/metrics, register produced weights, and refresh numerical diagnostics.",
      parameters: {
        type: "object",
        required: ["run_id"],
        properties: {
          run_id: { type: "string", description: "PCAgent run_id" },
          wait_seconds: {
            type: "number",
            description: "Optional server-side polling duration in seconds (0..120). Returns early as soon as the run finishes.",
          },
        },
      },
      async execute(_id, params, signal) {
        try {
          const waitSeconds = typeof params.wait_seconds === "number" ? params.wait_seconds : 0;
          const run =
            waitSeconds > 0
              ? await deps.runManager.waitForStatus(String(params.run_id), { waitSeconds, signal })
              : await deps.runManager.getStatus(String(params.run_id));
          return okResult(
            `Run ${run.runId}: status=${run.status}, exit=${run.exitCode ?? "running"}, summary=${run.diagnostics?.summary ?? "pending"}`,
            { run },
          );
        } catch (err) {
          return errResult(`nedo_job_status failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 9. Safe exact-PID cancellation (Issue 003 + 005)
    pi.registerTool({
      name: "nedo_cancel_job",
      label: "Cancel NeDO Run Safely",
      description: "Safely cancel a running PCAgent NeDO run by signalling ONLY its exact recorded PID. Never touches unrelated GPU processes.",
      parameters: {
        type: "object",
        required: ["run_id"],
        properties: {
          run_id: { type: "string", description: "PCAgent run_id to cancel" },
        },
      },
      async execute(_id, params) {
        try {
          const run = await deps.runManager.cancel(String(params.run_id));
          return okResult(`Safely cancelled run ${run.runId} (exact PID ${run.remotePid}).`, { run });
        } catch (err) {
          return errResult(`nedo_cancel_job failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 10. Lazy on-demand large artifact sync & diagnostics (Issue 003 + 005)
    pi.registerTool({
      name: "nedo_sync_artifact",
      label: "Sync NeDO Artifact On Demand",
      description: "Download and cache a large NeDO artifact (rollout.npz, rollout.mp4, checkpoint.pt, weights_*.pt) into the local run directory.",
      parameters: {
        type: "object",
        required: ["run_id", "artifact_name"],
        properties: {
          run_id: { type: "string" },
          artifact_name: { type: "string", description: "Artifact file name or kind (e.g. rollout.npz, rollout.mp4, checkpoint.pt)" },
          force: { type: "boolean", description: "Force re-download even if cached locally" },
        },
      },
      async execute(_id, params) {
        try {
          const synced = await deps.runManager.syncArtifact(String(params.run_id), String(params.artifact_name), {
            force: Boolean(params.force),
          });
          const msg = `${synced.downloadedNow ? "Downloaded" : "Using cached"} ${synced.artifact.name} -> ${synced.artifact.localPath}${synced.sizeWarning ? `\nWARNING: ${synced.sizeWarning}` : ""}`;
          return okResult(msg, { synced });
        } catch (err) {
          return errResult(`nedo_sync_artifact failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    pi.registerTool({
      name: "nedo_diagnose",
      label: "Diagnose NeDO Run Metrics",
      description:
        "Run local numerical health diagnostics on synced result.json, metrics.jsonl, or train.jsonl and return graded ok/warn/critical cards. See the `nedo` skill for tuning decisions.",
      parameters: {
        type: "object",
        required: ["run_id"],
        properties: {
          run_id: { type: "string" },
        },
      },
      async execute(_id, params) {
        try {
          const report = deps.runManager.diagnose(String(params.run_id));
          const lines = [
            `Diagnosis [${report.overall.toUpperCase()}] for ${report.runId}: ${report.summary}`,
            ...report.cards.map((c) => `- [${c.severity}] ${c.title} (${c.metric}=${c.observed}; threshold ${c.threshold}) -> ${c.recommendation}`),
          ];
          return okResult(lines.join("\n"), { diagnostics: report });
        } catch (err) {
          return errResult(`nedo_diagnose failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 12. List registered workspace assets (unified workspace/assets/manifest.json)
    pi.registerTool({
      name: "pcagent_list_assets",
      label: "List Workspace Assets",
      description:
        "List registered assets stored in the unified PCAgent workspace (`pcagent_workspace/assets/`), including configs (.yaml), meshes (.npz), weights (.pt), and media (.mp4).",
      parameters: {
        type: "object",
        properties: {
          category: { type: "string", enum: ["configs", "meshes", "weights", "media", "other"] },
          solver: { type: "string" },
          query: { type: "string" },
        },
      },
      async execute(_id, params) {
        if (!deps.assetStore) {
          return errResult("WorkspaceAssetStore is not configured in this runtime.");
        }
        const assets = deps.assetStore.listAssets({
          category: typeof params.category === "string" ? (params.category as WorkspaceAssetCategory) : undefined,
          solver: typeof params.solver === "string" ? params.solver : undefined,
          query: typeof params.query === "string" ? params.query : undefined,
        });
        if (assets.length === 0) {
          return okResult(`No registered assets in ${deps.assetStore.spec.assetsDir}.`, {
            workspace: deps.assetStore.spec,
            assets: [],
          });
        }
        const lines = assets.map(
          (a) =>
            `- [${a.assetId}] (${a.category}/${a.summary.kind}) ${a.name} (${(a.sizeBytes / 1024).toFixed(1)} KB) -> ${a.localPath}`,
        );
        return okResult(
          `Workspace Assets (${assets.length}) in ${deps.assetStore.spec.rootDir}:\n${lines.join("\n")}`,
          { workspace: deps.assetStore.spec, assets },
        );
      },
    });

    // 13. Register / ingest a local file into the unified workspace assets directory
    pi.registerTool({
      name: "pcagent_register_asset",
      label: "Register Asset into Workspace",
      description:
        "Copy/ingest a local file (.npz, .yaml, .pt, .mp4, etc.) into the unified PCAgent workspace (`pcagent_workspace/assets/<category>/`) and update `assets/manifest.json` so both the model and the Workbench can reuse it.",
      parameters: {
        type: "object",
        required: ["local_path"],
        properties: {
          local_path: { type: "string", description: "Existing local file path to ingest" },
          name: { type: "string", description: "Optional display filename override" },
          solver: { type: "string", description: "Solver name (defaults to 'nedo')" },
          tags: { type: "array", items: { type: "string" } },
        },
      },
      async execute(_id, params) {
        if (!deps.assetStore) {
          return errResult("WorkspaceAssetStore is not configured in this runtime.");
        }
        try {
          const sourcePath = String(params.local_path ?? "").trim();
          if (!sourcePath) return errResult("pcagent_register_asset requires local_path");
          const fileName = typeof params.name === "string" && params.name.trim() ? params.name.trim() : basename(sourcePath);
          const tags = Array.isArray(params.tags) ? params.tags.map((t) => String(t)) : undefined;
          const record = deps.assetStore.ingestAsset({
            fileName,
            sourcePath,
            source: "agent_register",
            solver: typeof params.solver === "string" ? params.solver : "nedo",
            tags,
          });
          deps.workbenchBus?.emit({
            action: "assets_updated",
            assetId: record.assetId,
            message: `已登记资产 ${record.name}`,
          });
          return okResult(
            `Registered asset ${record.assetId}: ${record.relativePath} (${record.summary.summaryText})`,
            { asset: record },
          );
        } catch (err) {
          return errResult(`pcagent_register_asset failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    const unitInterval = { type: "number", minimum: 0, maximum: 1 };
    const vector = { type: "array", items: { type: "number" }, minItems: 3, maxItems: 3 };
    pi.registerTool({
      name: "pcagent_edit_scene",
      label: "修改当前 3D 场景",
      description:
        "Apply requested visual changes directly to selected objects in the live Studio viewport. " +
        "Use the target references from the latest 3D selection. Send all edits in one undoable batch. " +
        "For questions only, answer without editing. Changes apply to whole objects, not individual vertices. " +
        "Does not execute code, edit physics, change files or submit runs. Wait for viewport confirmation.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["edits"],
        properties: {
          edits: {
            type: "array", minItems: 1, maxItems: 64,
            items: {
              type: "object", required: ["target"], additionalProperties: false,
              properties: {
                target: { type: "string", description: "Exact target from the current selection" },
                name: { type: "string", minLength: 1, maxLength: 80 },
                color: { type: "string", pattern: "^#[0-9a-fA-F]{6}$", description: "Surface or light color" },
                roughness: unitInterval, metalness: unitInterval, opacity: unitInterval,
                intensity: { type: "number", minimum: 0, description: "Lights only" },
                position: { ...vector, description: "Absolute XYZ in metres, Y up" },
                rotation: { ...vector, description: "Absolute XYZ Euler angles in degrees" },
                scale: { ...vector, items: { type: "number", exclusiveMinimum: 0 } },
              },
            },
          },
        },
      },
      async execute(_id, params) {
        if (!deps.workbenchBus) return errResult("当前会话未连接到工作台。");
        if (!Array.isArray(params.edits) || !params.edits.length || params.edits.length > 64) {
          return errResult("请选择要修改的对象。");
        }
        try {
          await deps.workbenchBus.requestSceneEdit(params.edits as StudioObjectEdit[]);
          return okResult(`视口已确认修改 ${params.edits.length} 个对象，可一步撤销。尚未保存到文件。`);
        } catch (err) {
          return errResult(err instanceof Error ? err.message : String(err));
        }
      },
    });

    // 14. Programmatically control the embedded PCAgent Workbench GUI
    pi.registerTool({
      name: "pcagent_workbench_control",
      label: "Control PCAgent Workbench UI",
      description:
        "Open or navigate the user's PCAgent Workbench GUI in real time: show a completed Run's diagnostics/curves, launch 3D rollout playback, open rollout.mp4 video, switch to the unified Assets library, or open any local source/config/result file in the editor tab. Optionally syncs rollout.npz / rollout.mp4 locally first.",
      parameters: {
        type: "object",
        required: ["action"],
        properties: {
          action: {
            type: "string",
            enum: ["open_workbench", "show_calibration", "show_run", "show_viewer", "show_video", "show_assets", "open_file"],
            description: "Target UI action to perform in the user's browser",
          },
          tab: {
            type: "string",
            enum: ["compute", "calibrate", "assets", "runs", "viewer"],
            description: "Optional sub-tab when action is open_workbench",
          },
          run_id: {
            type: "string",
            description: "Run ID to select (required for show_run / show_viewer / show_video)",
          },
          asset_id: {
            type: "string",
            description: "Asset ID to highlight (optional for show_assets)",
          },
          file_path: {
            type: "string",
            description: "Local file path to open in the right-panel editor (required for open_file)",
          },
          show_video: {
            type: "boolean",
            description: "Whether to also expand the rollout.mp4 player in viewer mode",
          },
          auto_sync: {
            type: "boolean",
            description: "Download rollout.npz / rollout.mp4 to local workspace before opening (default true for show_viewer/show_video)",
          },
          message: {
            type: "string",
            description: "Short status banner shown in the workbench",
          },
        },
      },
      async execute(_id, params) {
        if (!deps.workbenchBus) {
          return errResult("WorkbenchEventBus is not available in this runtime.");
        }
        const action = String(params.action ?? "open_workbench") as WorkbenchCommandAction;
        const runId = typeof params.run_id === "string" && params.run_id.trim() ? params.run_id.trim() : undefined;
        const assetId = typeof params.asset_id === "string" && params.asset_id.trim() ? params.asset_id.trim() : undefined;
        let filePath = typeof params.file_path === "string" && params.file_path.trim() ? params.file_path.trim() : undefined;
        const autoSync = params.auto_sync !== false;

        const syncedNotes: string[] = [];
        if (runId && autoSync && (action === "show_viewer" || action === "show_video" || action === "show_run")) {
          const wantArtifacts =
            action === "show_video"
              ? ["rollout.mp4"]
              : action === "show_viewer"
                ? params.show_video
                  ? ["rollout.npz", "rollout.mp4"]
                  : ["rollout.npz"]
                : [];
          for (const artName of wantArtifacts) {
            try {
              const synced = await deps.runManager.syncArtifact(runId, artName);
              syncedNotes.push(`${artName}=${synced.downloadedNow ? "downloaded" : "cached"}`);
            } catch {
              // Non-fatal: artifact may not exist (e.g. MP4 not rendered yet)
            }
          }
        }

        if (action === "open_file" && !filePath && assetId && deps.assetStore) {
          filePath = deps.assetStore.getAsset(assetId)?.localPath;
        }
        if (action === "open_file" && !filePath) {
          return errResult("pcagent_workbench_control(open_file) requires file_path (or valid asset_id)");
        }

        const tab: WorkbenchTabKey | undefined =
          typeof params.tab === "string"
            ? (params.tab as WorkbenchTabKey)
            : action === "show_calibration"
              ? "calibrate"
              : action === "show_run"
                ? "runs"
                : action === "show_viewer" || action === "show_video"
                  ? "viewer"
                  : action === "show_assets"
                    ? "assets"
                    : undefined;

        const event = deps.workbenchBus.emit({
          action,
          tab,
          runId,
          assetId,
          filePath,
          fileName: filePath ? basename(filePath) : undefined,
          showVideo: action === "show_video" ? true : typeof params.show_video === "boolean" ? params.show_video : undefined,
          message: typeof params.message === "string" ? params.message : undefined,
        });

        return okResult(
          `Dispatched workbench command #${event.seq} (${action}${runId ? ` run=${runId}` : ""}${filePath ? ` file=${filePath}` : ""})${syncedNotes.length ? ` [synced: ${syncedNotes.join(", ")}]` : ""}.`,
          { event, synced: syncedNotes },
        );
      },
    });

    // 14c. Read-only Medical Workspace view controller (never mutates MRI/ROI/simulation evidence)
    pi.registerTool({
      name: "pcagent_control_medical_view",
      label: "控制医学视图显示",
      description:
        "Control how the PCAgent Medical Mode workspace displays an already-exported case in real time (switch to medical mode, change visit/day, jump orthogonal slices, toggle quad/3D/slices layout, adjust overlay/contrast, toggle 3D layer visibility/opacity, or switch the bottom timeline/TCC/calibration-loss dock). STRICTLY READ-ONLY: never alters raw MRI data, ROI masks, physical parameters, or simulation outputs. Do not call this for physics scenes.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          case_id: { type: "string", description: "Optional medical case ID (e.g. HGG_demo_001)" },
          visit: {
            description: "Target visit label or 1-based number (e.g. 'V8', 'v08', or 8)",
            anyOf: [{ type: "string" }, { type: "integer", minimum: 1, maximum: 999 }],
          },
          day: { type: "number", minimum: 0, description: "Snap to the visit nearest this clinical day (e.g. 210)" },
          layout: { type: "string", enum: ["quad", "3d", "slices"], description: "Viewport layout" },
          dock_tab: { type: "string", enum: ["timeline", "tcc", "loss"], description: "Bottom dock tab" },
          dock_open: { type: "boolean", description: "Expand or collapse the bottom dock" },
          overlay_visible: { type: "boolean", description: "Show or hide 2D cellularity heatmap + ROI contour" },
          overlay_opacity: { type: "number", minimum: 0, maximum: 1, description: "2D overlay opacity (0..1)" },
          slice_contrast: { type: "number", minimum: 0.7, maximum: 1.7, description: "MRI grayscale contrast (0.7..1.7)" },
          slices: {
            type: "object",
            additionalProperties: false,
            description: "Optional 1-based voxel slice index per axis",
            properties: {
              axial: { type: "integer", minimum: 1 },
              sagittal: { type: "integer", minimum: 1 },
              coronal: { type: "integer", minimum: 1 },
            },
          },
          layers: {
            type: "array",
            maxItems: 16,
            description: "Optional visibility/opacity adjustments for 3D layers (e.g. brain_shell, tumor_roi, tumor_pred)",
            items: {
              type: "object",
              required: ["id"],
              additionalProperties: false,
              properties: {
                id: { type: "string" },
                visible: { type: "boolean" },
                opacity: { type: "number", minimum: 0, maximum: 1 },
              },
            },
          },
          message: { type: "string", description: "Optional short status toast shown in the viewport" },
        },
      },
      async execute(_toolCallId, rawParams) {
        if (!deps.workbenchBus) {
          return errResult("Workbench event bus is not connected in this runtime.");
        }
        const p = (rawParams ?? {}) as Record<string, unknown>;
        const cmd: MedicalViewCommand = {};
        if (typeof p.case_id === "string" && p.case_id.trim()) cmd.caseId = p.case_id.trim();
        if (typeof p.visit === "string" || (typeof p.visit === "number" && Number.isFinite(p.visit))) {
          cmd.visit = p.visit;
        }
        if (typeof p.day === "number" && Number.isFinite(p.day)) cmd.day = p.day;
        if (p.layout === "quad" || p.layout === "3d" || p.layout === "slices") cmd.layout = p.layout;
        if (p.dock_tab === "timeline" || p.dock_tab === "tcc" || p.dock_tab === "loss") cmd.dockTab = p.dock_tab;
        if (typeof p.dock_open === "boolean") cmd.dockOpen = p.dock_open;
        if (typeof p.overlay_visible === "boolean") cmd.overlayVisible = p.overlay_visible;
        if (typeof p.overlay_opacity === "number" && Number.isFinite(p.overlay_opacity)) {
          cmd.overlayOpacity = Math.max(0, Math.min(1, p.overlay_opacity));
        }
        if (typeof p.slice_contrast === "number" && Number.isFinite(p.slice_contrast)) {
          cmd.sliceContrast = Math.max(0.7, Math.min(1.7, p.slice_contrast));
        }
        if (p.slices && typeof p.slices === "object" && !Array.isArray(p.slices)) {
          const s = p.slices as Record<string, unknown>;
          const slices: NonNullable<MedicalViewCommand["slices"]> = {};
          if (typeof s.axial === "number" && Number.isFinite(s.axial)) slices.axial = Math.round(s.axial);
          if (typeof s.sagittal === "number" && Number.isFinite(s.sagittal)) slices.sagittal = Math.round(s.sagittal);
          if (typeof s.coronal === "number" && Number.isFinite(s.coronal)) slices.coronal = Math.round(s.coronal);
          if (Object.keys(slices).length > 0) cmd.slices = slices;
        }
        if (Array.isArray(p.layers)) {
          const layers = p.layers
            .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object")
            .map((item) => {
              const id = typeof item.id === "string" ? item.id.trim() : "";
              if (!id) return null;
              const entry: { id: string; visible?: boolean; opacity?: number } = { id };
              if (typeof item.visible === "boolean") entry.visible = item.visible;
              if (typeof item.opacity === "number" && Number.isFinite(item.opacity)) {
                entry.opacity = Math.max(0, Math.min(1, item.opacity));
              }
              return entry;
            })
            .filter((item): item is { id: string; visible?: boolean; opacity?: number } => item !== null);
          if (layers.length > 0) cmd.layers = layers;
        }
        if (Object.keys(cmd).length === 0) {
          return errResult("pcagent_control_medical_view requires at least one display option.");
        }
        const message = typeof p.message === "string" && p.message.trim() ? p.message.trim() : "已更新医学视图显示";
        const event = deps.workbenchBus.emit({
          action: "control_medical_view",
          medicalView: cmd,
          message,
        });
        return okResult(`Dispatched read-only medical view command #${event.seq}: ${JSON.stringify(cmd)}`, { event });
      },
    });

    // 15. Ingest read-only multi-modal Observation bundle (Phase-2 Issue 002)
    pi.registerTool({
      name: "pcagent_ingest_observation",
      label: "Ingest Read-Only Observation",
      description:
        "Register a local RGB-D / video / 3D-track observation directory or file into the read-only `pcagent_workspace/observations/` store with SHA-256 integrity hashes and modality extraction. Refuses silent overwrite of existing observation IDs.",
      parameters: {
        type: "object",
        required: ["source_path"],
        properties: {
          source_path: { type: "string", description: "Existing local directory or file path of raw observation data" },
          observation_id: { type: "string", description: "Optional explicit immutable observation ID" },
          name: { type: "string", description: "Optional human-readable observation name" },
          task_hint: { type: "string", enum: ["cloth", "elastic", "fluid", "plastic"] },
          metadata: {
            type: "object",
            description: "Optional measured metadata (e.g. mass_kg, density, thickness_m, fps)",
          },
          notes: { type: "string" },
        },
      },
      async execute(_id, params) {
        if (!deps.observationStore) {
          return errResult("ObservationStore is not configured in this runtime.");
        }
        try {
          const record = deps.observationStore.ingest({
            sourcePath: String(params.source_path ?? "").trim(),
            observationId: typeof params.observation_id === "string" ? params.observation_id.trim() || undefined : undefined,
            name: typeof params.name === "string" ? params.name.trim() || undefined : undefined,
            taskHint: typeof params.task_hint === "string" ? (params.task_hint as PhysicalTaskType) : undefined,
            metadata: params.metadata && typeof params.metadata === "object" ? (params.metadata as Record<string, unknown>) : undefined,
            notes: typeof params.notes === "string" ? params.notes : undefined,
          });
          deps.workbenchBus?.emit({
            action: "observations_updated",
            message: `已登记只读观测包 ${record.observationId}`,
          });
          const m = record.modalities;
          return okResult(
            `Ingested read-only Observation ${record.observationId} (${record.name}): files=${m.totalFiles}, rgbFrames=${m.rgbFrameCount}, rgbVideos=${m.rgbVideoFiles.length}, depthFrames=${m.depthFrameCount}, calibration=${m.hasCalibration}, tracks=${m.hasTracks}, action=${m.hasActionTrajectory}, density=${m.measuredDensity ?? "missing"}, mass_kg=${m.measuredMassKg ?? "missing"}`,
            { observation: record },
          );
        } catch (err) {
          return errResult(`pcagent_ingest_observation failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 16. List read-only Observations (Phase-2 Issue 002)
    pi.registerTool({
      name: "pcagent_list_observations",
      label: "List Read-Only Observations",
      description: "List registered read-only multi-modal Observation bundles in `pcagent_workspace/observations/`.",
      parameters: {
        type: "object",
        properties: {
          task_hint: { type: "string", enum: ["cloth", "elastic", "fluid", "plastic"] },
          query: { type: "string" },
        },
      },
      async execute(_id, params) {
        if (!deps.observationStore) {
          return errResult("ObservationStore is not configured in this runtime.");
        }
        const items = deps.observationStore.list({
          taskHint: typeof params.task_hint === "string" ? (params.task_hint as PhysicalTaskType) : undefined,
          query: typeof params.query === "string" ? params.query : undefined,
        });
        if (items.length === 0) {
          return okResult(`No observations registered in ${deps.observationStore.spec.observationsDir}.`, {
            observations: [],
          });
        }
        const lines = items.map((o) => {
          const { modalities: m } = inspectObservationRuntimeModalities(o);
          return `- [${o.observationId}] ${o.name} (task=${o.taskHint ?? "unspecified"}, files=${m.totalFiles}, rgb=${m.rgbFrameCount}, depth=${m.depthFrameCount}, calib=${m.hasCalibration}, tracks=${m.hasTracks}${m.trackFrameCount ? `/${m.trackFrameCount}f` : ""}, action=${m.hasActionTrajectory}, confirmations=${o.confirmations.length})`;
        });
        return okResult(`Registered Observations (${items.length}):\n${lines.join("\n")}`, { observations: items });
      },
    });

    // 17. Validate Observation missing items & record explicit user confirmations (Phase-2 Issue 002)
    pi.registerTool({
      name: "pcagent_validate_observation",
      label: "Validate Observation Contract",
      description:
        "Validate a registered Observation and report detected modalities, zero-Python .npz/rest_mesh shapes, unconfirmed gaps with physical risks, and previously confirmed priors. Records confirmations only after explicit user confirmation. See the `cloth-modeling` skill for prior tables and workflow.",
      parameters: {
        type: "object",
        required: ["observation_id"],
        properties: {
          observation_id: { type: "string", description: "Registered observationId" },
          task_type: { type: "string", enum: ["cloth", "elastic", "fluid", "plastic"] },
          confirmations: {
            type: "array",
            description: "ONLY supply after the user has explicitly confirmed each missing item.",
            items: {
              type: "object",
              required: ["gap_id", "field", "decision"],
              properties: {
                gap_id: { type: "string" },
                field: { type: "string" },
                decision: { type: "string", enum: ["accept_prior", "provide_measured", "acknowledge_gap"] },
                value: {},
                unit: { type: "string" },
                confirmed_by: { type: "string" },
                note: { type: "string" },
              },
            },
          },
        },
      },
      async execute(_id, params) {
        if (!deps.observationStore) {
          return errResult("ObservationStore is not configured in this runtime.");
        }
        try {
          const obsId = String(params.observation_id ?? "").trim();
          let obs = deps.observationStore.get(obsId);
          if (!obs) return errResult(`Observation not found: ${obsId}`);

          if (Array.isArray(params.confirmations)) {
            for (const raw of params.confirmations as Array<Record<string, unknown>>) {
              obs = deps.observationStore.recordConfirmation(obsId, {
                gapId: String(raw.gap_id ?? ""),
                field: String(raw.field ?? ""),
                decision: String(raw.decision ?? "accept_prior") as "accept_prior" | "provide_measured" | "acknowledge_gap",
                confirmedBy: typeof raw.confirmed_by === "string" ? raw.confirmed_by : "user",
                value: typeof raw.value === "number" || typeof raw.value === "string" ? raw.value : undefined,
                unit: typeof raw.unit === "string" ? raw.unit : undefined,
                note: typeof raw.note === "string" ? raw.note : undefined,
              });
            }
            deps.workbenchBus?.emit({
              action: "observations_updated",
              message: `已记录观测 ${obsId} 的用户确认决策`,
            });
          }

          const taskType = (typeof params.task_type === "string" ? params.task_type : obs.taskHint ?? "cloth") as PhysicalTaskType;
          const report = validateObservation(obs, taskType);
          const text = formatObservationValidationText(obs, report);
          return okResult(text, { observation: obs, validation: report });
        } catch (err) {
          return errResult(`pcagent_validate_observation failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 18. Create immutable Physical Model IR (Phase-2 Issue 003)
    pi.registerTool({
      name: "pcagent_create_model",
      label: "Create Physical Model IR",
      description:
        "Create an immutable versioned Physical Model IR (`pm_<task>_<slug>_v<N>`) with physical-bound and prior-confirmation checks. See the `cloth-modeling` skill for fabric prior tables and modeling steps.",
      parameters: {
        type: "object",
        required: ["slug", "task_type", "parameters"],
        properties: {
          slug: { type: "string", description: "Short identifier slug (e.g. cotton-towel)" },
          task_type: { type: "string", enum: ["cloth", "elastic", "fluid", "plastic"] },
          name: { type: "string" },
          observation_id: { type: "string", description: "Optional linked Observation ID" },
          parameters: {
            type: "object",
            description: "Map of physical parameters with { value, unit, provenance, source, userConfirmedAt? }",
          },
          geometry: { type: "object", description: "Discretization metadata and optional inline cloth mesh" },
          boundary: { type: "object", description: "Boundary condition spec (mode, groundHeight, timestamps, graspTracks)" },
          solver_defaults: { type: "object" },
          note: { type: "string" },
        },
      },
      async execute(_id, params) {
        if (!deps.modelStore) {
          return errResult("PhysicalModelStore is not configured in this runtime.");
        }
        try {
          const taskType = String(params.task_type ?? "cloth") as PhysicalTaskType;
          const obsId = typeof params.observation_id === "string" && params.observation_id.trim() ? params.observation_id.trim() : undefined;
          const obs = obsId && deps.observationStore ? deps.observationStore.get(obsId) ?? undefined : undefined;
          const defaultDiscretization: PhysicalModelIR["geometry"]["discretization"] =
            taskType === "cloth" ? "tri_shell" : taskType === "elastic" ? "tet_mesh" : "particles";
          const geometry =
            params.geometry && typeof params.geometry === "object"
              ? (params.geometry as PhysicalModelIR["geometry"])
              : { discretization: defaultDiscretization };
          const boundary: PhysicalBoundarySpec =
            params.boundary && typeof params.boundary === "object"
              ? (params.boundary as PhysicalBoundarySpec)
              : { mode: "free_drop" };

          const model = deps.modelStore.create({
            slug: String(params.slug ?? "model"),
            taskType,
            name: typeof params.name === "string" ? params.name : undefined,
            parameters: (params.parameters ?? {}) as Record<string, PhysicalParameterEntry>,
            geometry,
            boundary,
            lineage: {
              ...(obsId ? { observationId: obsId } : {}),
              ...(typeof params.note === "string" ? { note: params.note } : {}),
            },
            solverDefaults:
              params.solver_defaults && typeof params.solver_defaults === "object"
                ? (params.solver_defaults as PhysicalModelIR["solverDefaults"])
                : undefined,
            observation: obs,
          });
          deps.workbenchBus?.emit({
            action: "models_updated",
            message: `已创建物理模型 ${model.modelId}`,
          });
          const paramSummary = Object.entries(model.parameters)
            .map(([k, v]) => `${k}=${v.value} ${v.unit} [${v.provenance}]`)
            .join(", ");
          return okResult(`Created Physical Model ${model.modelId} (${model.taskType}): ${paramSummary}`, { model });
        } catch (err) {
          return errResult(`pcagent_create_model failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 19. List Physical Model IR versions (Phase-2 Issue 003)
    pi.registerTool({
      name: "pcagent_list_models",
      label: "List Physical Model IRs",
      description:
        "List immutable versioned Physical Model IRs in `pcagent_workspace/models/` with provenance tags and lineage.",
      parameters: {
        type: "object",
        properties: {
          task_type: { type: "string", enum: ["cloth", "elastic", "fluid", "plastic"] },
          observation_id: { type: "string" },
          slug: { type: "string" },
        },
      },
      async execute(_id, params) {
        if (!deps.modelStore) {
          return errResult("PhysicalModelStore is not configured in this runtime.");
        }
        const models = deps.modelStore.list({
          taskType: typeof params.task_type === "string" ? (params.task_type as PhysicalTaskType) : undefined,
          observationId: typeof params.observation_id === "string" ? params.observation_id : undefined,
          slug: typeof params.slug === "string" ? params.slug : undefined,
        });
        if (models.length === 0) {
          return okResult(`No Physical Models stored in ${deps.modelStore.spec.modelsDir}.`, { models: [] });
        }
        const lines = models.map((m) => {
          const summary = Object.entries(m.parameters)
            .map(([k, v]) => `${k}=${v.value}[${v.provenance}]`)
            .join(", ");
          return `- [${m.modelId}] (${m.taskType}, obs=${m.lineage.observationId ?? "none"}, parent=${m.lineage.parentModelId ?? "root"}) ${summary}`;
        });
        return okResult(`Physical Models (${models.length}):\n${lines.join("\n")}`, { models });
      },
    });

    // 20. Explicitly confirm prior or override measured values on a Physical Model (Phase-2 Issue 003)
    pi.registerTool({
      name: "pcagent_confirm_prior",
      label: "Confirm Prior / Override Measured on Physical Model",
      description:
        "Create a new immutable Physical Model version by explicitly confirming prior parameter(s) (stamping userConfirmedAt) or upgrading parameter(s) to measured values (set mode='override_measured'). ONLY call after explicit user confirmation.",
      parameters: {
        type: "object",
        required: ["model_id", "updates"],
        properties: {
          model_id: { type: "string", description: "Parent modelId to branch a new immutable version from" },
          mode: {
            type: "string",
            enum: ["confirm_prior", "override_measured"],
            description: "Defaults to 'confirm_prior'; use 'override_measured' when upgrading with real measurements",
          },
          updates: {
            type: "object",
            description: "Map of parameter key -> { value, unit?, note?, confirmedBy? }",
          },
          note: { type: "string" },
        },
      },
      async execute(_id, params) {
        if (!deps.modelStore) {
          return errResult("PhysicalModelStore is not configured in this runtime.");
        }
        try {
          const parentId = String(params.model_id ?? "").trim();
          const mode = String(params.mode ?? "confirm_prior");
          const updates = (params.updates ?? {}) as Record<string, { value: number; unit?: string; note?: string; confirmedBy?: string }>;
          const note = typeof params.note === "string" ? params.note : undefined;
          const nextModel =
            mode === "override_measured"
              ? deps.modelStore.overrideMeasured(parentId, updates, note)
              : deps.modelStore.confirmPrior(parentId, updates, note);
          deps.workbenchBus?.emit({
            action: "models_updated",
            message: `已生成新版物理模型 ${nextModel.modelId}`,
          });
          return okResult(
            `Created new immutable model version ${nextModel.modelId} from ${parentId} (mode=${mode}).`,
            { model: nextModel },
          );
        } catch (err) {
          return errResult(`pcagent_confirm_prior failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 21. Compile Cloth Physical Model IR to deterministic NeDO bundle (Phase-2 Issue 003)
    pi.registerTool({
      name: "pcagent_compile_model",
      label: "Compile Physical Model to Solver Bundle",
      description:
        "Deterministically compile a validated Cloth Physical Model IR into a NeDO-ready sequence directory (`garment.npz`, `body.npz`, `plan.yaml`) and verify all outputs byte-level.",
      parameters: {
        type: "object",
        required: ["model_id"],
        properties: {
          model_id: { type: "string", description: "Registered PhysicalModelIR modelId" },
          output_dir: { type: "string", description: "Optional local output directory (defaults to models/<modelId>/compiled/nedo)" },
          remote_base_config: { type: "string", description: "Optional base_config path to embed in plan.yaml" },
        },
      },
      async execute(_id, params) {
        if (!deps.modelStore) {
          return errResult("PhysicalModelStore is not configured in this runtime.");
        }
        try {
          const modelId = String(params.model_id ?? "").trim();
          const model = deps.modelStore.get(modelId);
          if (!model) return errResult(`PhysicalModelIR not found: ${modelId}`);

          const adapter = new NedoClothAdapter();
          if (!adapter.supports(model)) {
            return errResult(
              `No compiler adapter currently active for taskType="${model.taskType}" (Phase-2 first slice compiles "cloth" -> NeDO).`,
            );
          }

          const outDir =
            typeof params.output_dir === "string" && params.output_dir.trim()
              ? params.output_dir.trim()
              : join(deps.modelStore.spec.modelsDir, model.modelId, "compiled", "nedo");
          const bundle = adapter.compile(model, outDir, {
            remoteBaseConfigPath: typeof params.remote_base_config === "string" ? params.remote_base_config : undefined,
          });
          const fileList = bundle.files.map((f) => `${f.name} (${f.kind}, ${f.sizeBytes} B)`).join(", ");
          const planYamlText = readFileSync(bundle.entryConfigPath, "utf8");
          const uploadPaths = bundle.files
            .filter((f) => f.name.endsWith(".npz"))
            .map((f) => `${f.path} -> ${f.name}`)
            .join(", ");
          return okResult(
            [
              `Compiled ${model.modelId} -> ${bundle.solver} at ${bundle.outputDir}: ${fileList}`,
              `Upload assets for nedo_submit_infer: ${uploadPaths}`,
              `plan.yaml (${bundle.entryConfigPath}):\n${planYamlText.trim()}`,
            ].join("\n"),
            { bundle, planYaml: planYamlText },
          );
        } catch (err) {
          return errResult(`pcagent_compile_model failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 21b. Branch an existing Cloth PhysicalModelIR with a safe procedural unseen trajectory (and optional NeDO compile)
    pi.registerTool({
      name: "pcagent_branch_trajectory",
      label: "Branch Cloth Model with Unseen Trajectory",
      description:
        "Branch a new immutable Cloth Physical Model version from `parent_model_id` with a strain-bounded procedural trajectory (`single_corner_lift`, `double_corner_pull`, `two_edge_lift`, or `free_drop`) and optional NeDO compilation (`garment.npz`, `body.npz`, `plan.yaml`).",
      parameters: {
        type: "object",
        required: ["parent_model_id", "preset"],
        properties: {
          parent_model_id: {
            type: "string",
            description: "Existing Cloth PhysicalModelIR modelId (e.g. calibrated/optimized model) to inherit mesh & parameters from",
          },
          preset: {
            type: "string",
            enum: ["single_corner_lift", "double_corner_pull", "two_edge_lift", "free_drop"],
            description: "Procedural unseen cloth trajectory preset",
          },
          name: { type: "string", description: "Optional display name for the new model version" },
          frames: { type: "integer", description: "Number of trajectory frames (default: parent frame count or 116)" },
          fps: { type: "number", description: "Frame rate in Hz (default: parent fps or 30)" },
          lift_height_m: { type: "number", description: "Vertical lift/drop height in meters (default: 0.24-0.28 m)" },
          lateral_shift_m: {
            type: "number",
            description: "Horizontal shift/pull distance in meters (auto-clamped on double_corner_pull so diagonal strain stays <=12%)",
          },
          corner: {
            type: "string",
            enum: ["min_x_min_z", "max_x_max_z", "min_x_max_z", "max_x_min_z"],
            description: "Target corner for single_corner_lift (default: min_x_min_z)",
          },
          pins_per_corner: { type: "integer", description: "Number of grasped vertices per corner cluster (1..4, default: 2)" },
          hold_seconds: { type: "number", description: "Hold duration at end of trajectory in seconds (default: 0.5)" },
          ground_height: { type: "number", description: "Optional ground height override in meters" },
          note: { type: "string", description: "Optional lineage note" },
          auto_compile: {
            type: "boolean",
            description: "Automatically compile garment.npz, body.npz, and plan.yaml for NeDO right after branching (default: true)",
          },
          remote_base_config: {
            type: "string",
            description: "Optional remote base_config path to embed in plan.yaml when auto_compile is true",
          },
        },
      },
      async execute(_id, params) {
        if (!deps.modelStore) {
          return errResult("PhysicalModelStore is not configured in this runtime.");
        }
        try {
          const parentModelId = String(params.parent_model_id ?? "").trim();
          const preset = String(params.preset ?? "single_corner_lift") as ClothTrajectoryPreset;
          const result = branchClothTrajectory(deps.modelStore, parentModelId, {
            preset,
            name: typeof params.name === "string" ? params.name : undefined,
            frames: typeof params.frames === "number" ? params.frames : undefined,
            fps: typeof params.fps === "number" ? params.fps : undefined,
            liftHeightM: typeof params.lift_height_m === "number" ? params.lift_height_m : undefined,
            lateralShiftM: typeof params.lateral_shift_m === "number" ? params.lateral_shift_m : undefined,
            corner: typeof params.corner === "string" ? (params.corner as ClothCornerKey) : undefined,
            pinsPerCorner: typeof params.pins_per_corner === "number" ? params.pins_per_corner : undefined,
            holdSeconds: typeof params.hold_seconds === "number" ? params.hold_seconds : undefined,
            groundHeight: typeof params.ground_height === "number" ? params.ground_height : undefined,
            note: typeof params.note === "string" ? params.note : undefined,
          });

          deps.workbenchBus?.emit({
            action: "models_updated",
            message: `已从 ${parentModelId} 派生新轨迹模型 ${result.model.modelId} (${preset})`,
          });

          const lines = [
            `Branched immutable model ${result.model.modelId} from ${parentModelId}: ${result.summaryText}`,
          ];
          if (result.safetyNotes.length > 0) {
            lines.push(`Safety notes: ${result.safetyNotes.join(" | ")}`);
          }

          let bundle: ReturnType<NedoClothAdapter["compile"]> | undefined;
          let planYamlText: string | undefined;
          if (params.auto_compile !== false) {
            const adapter = new NedoClothAdapter();
            const outDir = join(deps.modelStore.spec.modelsDir, result.model.modelId, "compiled", "nedo");
            bundle = adapter.compile(result.model, outDir, {
              remoteBaseConfigPath: typeof params.remote_base_config === "string" ? params.remote_base_config : undefined,
            });
            planYamlText = readFileSync(bundle.entryConfigPath, "utf8");
            const fileList = bundle.files.map((f) => `${f.name} (${f.kind}, ${f.sizeBytes} B)`).join(", ");
            const uploadPaths = bundle.files
              .filter((f) => f.name.endsWith(".npz"))
              .map((f) => `${f.path} -> ${f.name}`)
              .join(", ");
            lines.push(
              `Compiled NeDO bundle at ${bundle.outputDir}: ${fileList}`,
              `Upload assets for nedo_submit_infer: ${uploadPaths}`,
              `plan.yaml (${bundle.entryConfigPath}):\n${planYamlText.trim()}`,
            );
          }

          return okResult(lines.join("\n"), {
            model: result.model,
            pinnedVertexIds: result.pinnedVertexIds,
            safetyNotes: result.safetyNotes,
            ...(bundle ? { bundle, planYaml: planYamlText } : {}),
          });
        } catch (err) {
          return errResult(`pcagent_branch_trajectory failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 22. Submit hot single-process NeDO-Shell CMA-ES cloth calibration (Phase-2 Issue 004)
    pi.registerTool({
      name: "pcagent_submit_calibration",
      label: "Submit NeDO-Shell CMA-ES Calibration",
      description:
        "Submit a remote RTX 5090 NeDO-Shell CMA-ES cloth calibration run (`calibrate_*`) for a validated Physical Model IR. See the `cloth-modeling` skill for recommended search bounds, validation modes, and acceptance criteria.",
      parameters: {
        type: "object",
        required: ["target_id", "model_id", "obs_tracks_path"],
        properties: {
          target_id: { type: "string", description: "ComputeTarget id or SSH alias" },
          gpu_id: { type: "integer", description: "Explicit CUDA_VISIBLE_DEVICES GPU index" },
          model_id: { type: "string", description: "Validated Cloth PhysicalModelIR modelId" },
          obs_tracks_path: { type: "string", description: "Local path to observed 3D cloth tracks (.npz or .json)" },
          observation_id: { type: "string" },
          case_name: { type: "string" },
          weights_path: { type: "string", description: "Remote NeDO weights path (defaults to checkpoints/2026-12-05.pt)" },
          params: {
            type: "array",
            description: "Optional 1-4 calibration parameters [{ name, min, max, initial? }]",
            items: {
              type: "object",
              required: ["name", "min", "max"],
              properties: {
                name: { type: "string", enum: ["edge_ke", "tri_ke", "tri_ka", "friction"] },
                min: { type: "number" },
                max: { type: "number" },
                initial: { type: "number" },
              },
            },
          },
          max_evals: { type: "integer", description: "Maximum candidate evaluations including prior baseline (default 24)" },
          population_size: { type: "integer" },
          validation_mode: { type: "string", enum: ["full_sequence", "holdout", "cross_trajectory"] },
          holdout_ratio: { type: "number", description: "Holdout fraction when validation_mode='holdout' (e.g. 0.2)" },
          cross_trajectory_path: { type: "string", description: "Local path to held-out trajectory when validation_mode='cross_trajectory'" },
        },
      },
      async execute(_id, params) {
        if (!deps.calibrationRunner) {
          return errResult("CalibrationRunner is not configured in this runtime.");
        }
        try {
          const run = await deps.calibrationRunner.submitClothCalibration({
            targetId: String(params.target_id ?? ""),
            gpuId: typeof params.gpu_id === "number" ? params.gpu_id : undefined,
            modelId: String(params.model_id ?? ""),
            obsTracksPath: String(params.obs_tracks_path ?? ""),
            observationId: typeof params.observation_id === "string" ? params.observation_id : undefined,
            caseName: typeof params.case_name === "string" ? params.case_name : undefined,
            weightsPath: typeof params.weights_path === "string" ? params.weights_path : undefined,
            params: Array.isArray(params.params) ? (params.params as CalibrationParamSpec[]) : undefined,
            maxEvals: typeof params.max_evals === "number" ? params.max_evals : undefined,
            populationSize: typeof params.population_size === "number" ? params.population_size : undefined,
            validationMode: typeof params.validation_mode === "string"
              ? (params.validation_mode as CalibrationValidationMode)
              : undefined,
            holdoutRatio: typeof params.holdout_ratio === "number" ? params.holdout_ratio : undefined,
            crossTrajectoryPath:
              typeof params.cross_trajectory_path === "string" ? params.cross_trajectory_path : undefined,
          });
          return okResult(
            `Submitted Cloth calibration run ${run.runId} for model ${run.modelId} on ${run.sshAlias} GPU ${run.gpuId} (PID ${run.remotePid}).`,
            { run },
          );
        } catch (err) {
          return errResult(`pcagent_submit_calibration failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 23. Poll calibration status, convergence metrics, and dual acceptance gate (Phase-2 Issue 004)
    pi.registerTool({
      name: "pcagent_calibration_status",
      label: "Check Calibration Run Status",
      description:
        "Poll a Cloth calibration run (optional server-side `wait_seconds`), sync `calibration.jsonl`, evaluate acceptance, and idempotently promote an `optimized` model version when passed.",
      parameters: {
        type: "object",
        required: ["run_id"],
        properties: {
          run_id: { type: "string", description: "Calibration run_id (`calibrate_*`)" },
          wait_seconds: { type: "number", description: "Optional server-side polling duration in seconds (0..120)" },
        },
      },
      async execute(_id, params, signal) {
        if (!deps.calibrationRunner) {
          return errResult("CalibrationRunner is not configured in this runtime.");
        }
        try {
          const runId = String(params.run_id ?? "");
          const waitSeconds = typeof params.wait_seconds === "number" ? params.wait_seconds : 0;
          const run =
            waitSeconds > 0
              ? await deps.calibrationRunner.waitForCalibration(runId, { waitSeconds, signal })
              : await deps.calibrationRunner.pollCalibration(runId);
          const cal = run.calibration;
          const lines = [
            `Calibration ${run.runId}: status=${run.status}, evals=${cal?.totalEvals ?? 0}${cal?.promotedModelId ? `, promotedModel=${cal.promotedModelId}` : ""}`,
          ];
          if (cal) {
            lines.push(
              `Baseline: chamfer=${cal.priorBaseline.chamferMm}mm, rmse=${cal.priorBaseline.trackedRmseMm}mm, obj=${cal.priorBaseline.objective}mm`,
              `Best: chamfer=${cal.bestCandidate.chamferMm}mm, rmse=${cal.bestCandidate.trackedRmseMm}mm, obj=${cal.bestCandidate.objective}mm (improved=${cal.improvedOverBaseline}, diagPassed=${cal.diagnosticsPassed})`,
            );
            if (cal.rejectionReasons.length > 0) {
              lines.push(`Rejection reasons: ${cal.rejectionReasons.join("; ")}`);
            }
          }
          return okResult(lines.join("\n"), { run });
        } catch (err) {
          return errResult(`pcagent_calibration_status failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 24. Run headless bpy Python script on remote RTX 5090 Blender 5.2 LTS (Phase-3 Issue 001)
    pi.registerTool({
      name: "blender_run_script",
      label: "Run Blender Script (Cycles)",
      description:
        "Execute a headless Blender 5.2 LTS `bpy` script on a remote RTX 5090 target with Cycles OptiX, optional 2x2 visual QA sheet, GLB export, and geometry QA. Returns rendered image(s) directly for visual self-check and pushes artifacts to 3D Studio.",
      parameters: {
        type: "object",
        required: ["target_id"],
        properties: {
          target_id: { type: "string", description: "ComputeTarget id (e.g. 'media_5090_8')" },
          gpu_id: { type: "integer", description: "Explicit idle GPU index (pick via gpu_preflight)" },
          case_name: { type: "string", description: "Short slug for non-overwriting run directory" },
          script_content: { type: "string", description: "Inline Python `bpy` script source" },
          script_path: { type: "string", description: "Local path to a `.py` script file" },
          blend_path: { type: "string", description: "Optional existing `.blend` file path to open before running script" },
          render_cycles: { type: "boolean", description: "Render primary Cycles OptiX PNG (default true)" },
          render_multiview: { type: "boolean", description: "Render 2x2 multi-view QA contact sheet (default true)" },
          export_glb: { type: "boolean", description: "Export glTF 2.0 `.glb` for 3D Studio (default true)" },
          run_qa: { type: "boolean", description: "Run scene geometry/camera QA (default true)" },
          save_blend: { type: "boolean", description: "Save resulting `.blend` file (default false)" },
          samples: { type: "integer", description: "Cycles sample count (default 64)" },
          resolution: {
            type: "array",
            items: { type: "integer" },
            description: "Optional [width, height] (default [1024, 1024])",
          },
          device: { type: "string", enum: ["OPTIX", "CUDA", "CPU"] },
        },
      },
      async execute(_id, params) {
        if (!deps.blenderRunner) {
          return errResult("BlenderRunner is not configured in this runtime.");
        }
        try {
          const resArr = Array.isArray(params.resolution) && params.resolution.length >= 2
            ? ([Number(params.resolution[0]), Number(params.resolution[1])] as [number, number])
            : undefined;
          const run = await deps.blenderRunner.runScript({
            targetId: String(params.target_id ?? ""),
            gpuId: typeof params.gpu_id === "number" ? params.gpu_id : undefined,
            caseName: typeof params.case_name === "string" ? params.case_name : undefined,
            scriptContent: typeof params.script_content === "string" ? params.script_content : undefined,
            scriptPath: typeof params.script_path === "string" ? params.script_path : undefined,
            blendPath: typeof params.blend_path === "string" ? params.blend_path : undefined,
            renderCycles: typeof params.render_cycles === "boolean" ? params.render_cycles : true,
            renderMultiview: typeof params.render_multiview === "boolean" ? params.render_multiview : true,
            exportGlb: typeof params.export_glb === "boolean" ? params.export_glb : true,
            runQa: typeof params.run_qa === "boolean" ? params.run_qa : true,
            saveBlend: typeof params.save_blend === "boolean" ? params.save_blend : false,
            samples: typeof params.samples === "number" ? params.samples : undefined,
            resolution: resArr,
            device: typeof params.device === "string" ? (params.device as BlenderDevicePreference) : undefined,
          });
          const b = run.blender;
          const lines = [
            `Blender run ${run.runId} (${run.status}) on ${run.sshAlias} GPU ${run.gpuId}`,
            b?.blenderVersion ? `Blender: ${b.blenderVersion}, engine=${b.renderEngine ?? "CYCLES"}, device=${b.device ?? "OPTIX"}` : "",
            b?.qa ? `QA: ok=${b.qa.ok}, meshes=${b.qa.meshCount}, lights=${b.qa.lightCount}, cameras=${b.qa.cameraCount}, warnings=${b.qa.warnings.length}, issues=${b.qa.issues.length}` : "",
            b?.primaryImagePath ? `Render PNG: ${b.primaryImagePath}` : "",
            b?.multiviewImagePath ? `2x2 Multiview PNG: ${b.multiviewImagePath}` : "",
            b?.glbPath ? `Exported GLB: ${b.glbPath}` : "",
            run.error ? `Error: ${run.error}` : "",
          ].filter(Boolean);

          const content: PiToolContentBlock[] = [{ type: "text", text: lines.join("\n") }];
          const imgPath = b?.multiviewImagePath || b?.primaryImagePath;
          if (imgPath) {
            const img = deps.blenderRunner.readImageAsBase64(imgPath);
            if (img) content.push({ type: "image", data: img.data, mimeType: img.mimeType });
          }
          if (b?.primaryImagePath && b.primaryImagePath !== imgPath) {
            const hero = deps.blenderRunner.readImageAsBase64(b.primaryImagePath);
            if (hero) content.push({ type: "image", data: hero.data, mimeType: hero.mimeType });
          }
          if (deps.workbenchBus && run.status === "completed") {
            if (b?.glbPath) {
              deps.workbenchBus.emit({
                action: "load_scene",
                runId: run.runId,
                scenePath: b.glbPath,
                label: run.caseName,
                message: `Blender GLB 场景已就绪：${run.caseName}`,
              });
            }
            if (b?.primaryImagePath || b?.multiviewImagePath) {
              deps.workbenchBus.emit({
                action: "show_render",
                runId: run.runId,
                imagePath: b.primaryImagePath || b.multiviewImagePath,
                label: run.caseName,
                message: `Blender Cycles 渲染完成：${run.caseName}`,
              });
            }
          }
          return { content, details: { run }, isError: run.status === "failed" };
        } catch (err) {
          return errResult(`blender_run_script failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 25. Render 4-view 2x2 visual QA sheet + optional hero shot (Phase-3 Issue 001)
    pi.registerTool({
      name: "blender_render_views",
      label: "Blender Multi-View Visual QA",
      description:
        "Render a 2x2 multi-view contact sheet (and optional hero Cycles OptiX shot) from a `.blend` or inline `bpy` script on RTX 5090, returning the rendered PNG(s) inline for VLM visual self-check.",
      parameters: {
        type: "object",
        required: ["target_id"],
        properties: {
          target_id: { type: "string", description: "ComputeTarget id (e.g. 'media_5090_8')" },
          gpu_id: { type: "integer", description: "Explicit idle GPU index" },
          case_name: { type: "string" },
          blend_path: { type: "string", description: "Path to `.blend` scene file" },
          script_content: { type: "string", description: "Optional inline `bpy` script to construct/modify scene before rendering" },
          samples: { type: "integer", description: "Cycles sample count (default 32)" },
          tile_res: { type: "integer", description: "Per-tile resolution for 2x2 sheet (default 512)" },
          render_hero: { type: "boolean", description: "Also render primary hero view (default true)" },
          device: { type: "string", enum: ["OPTIX", "CUDA", "CPU"] },
        },
      },
      async execute(_id, params) {
        if (!deps.blenderRunner) {
          return errResult("BlenderRunner is not configured in this runtime.");
        }
        try {
          const run = await deps.blenderRunner.renderViews({
            targetId: String(params.target_id ?? ""),
            gpuId: typeof params.gpu_id === "number" ? params.gpu_id : undefined,
            caseName: typeof params.case_name === "string" ? params.case_name : undefined,
            blendPath: typeof params.blend_path === "string" ? params.blend_path : undefined,
            scriptContent: typeof params.script_content === "string" ? params.script_content : undefined,
            samples: typeof params.samples === "number" ? params.samples : undefined,
            tileRes: typeof params.tile_res === "number" ? params.tile_res : undefined,
            renderHero: typeof params.render_hero === "boolean" ? params.render_hero : true,
            device: typeof params.device === "string" ? (params.device as BlenderDevicePreference) : undefined,
          });
          const b = run.blender;
          const content: PiToolContentBlock[] = [
            {
              type: "text",
              text: [
                `Blender multi-view render ${run.runId} (${run.status}) on ${run.sshAlias} GPU ${run.gpuId}`,
                b?.multiviewImagePath ? `2x2 Multiview: ${b.multiviewImagePath}` : "",
                b?.primaryImagePath ? `Hero Cycles PNG: ${b.primaryImagePath}` : "",
                run.error ? `Error: ${run.error}` : "",
              ]
                .filter(Boolean)
                .join("\n"),
            },
          ];
          for (const imgPath of [b?.multiviewImagePath, b?.primaryImagePath]) {
            if (!imgPath) continue;
            const img = deps.blenderRunner.readImageAsBase64(imgPath);
            if (img) content.push({ type: "image", data: img.data, mimeType: img.mimeType });
          }
          if (deps.workbenchBus && run.status === "completed" && (b?.multiviewImagePath || b?.primaryImagePath)) {
            deps.workbenchBus.emit({
              action: "show_render",
              runId: run.runId,
              imagePath: b.multiviewImagePath || b.primaryImagePath,
              label: `${run.caseName} (2×2 QA)`,
            });
          }
          return { content, details: { run }, isError: run.status === "failed" };
        } catch (err) {
          return errResult(`blender_render_views failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 26. Export GLB or render NeDO rollout.npz via Blender Cycles OptiX (Phase-3 Issue 001)
    pi.registerTool({
      name: "blender_export_asset",
      label: "Export GLB / Render NeDO in Blender",
      description:
        "Export a `.glb` asset from a `.blend`/`bpy` scene, OR convert a NeDO `rollout.npz` cloth trajectory (auto Y-up->Z-up) into a Cycles OptiX photorealistic render, 2x2 QA sheet, PBR `.glb`, and optional H.264 MP4.",
      parameters: {
        type: "object",
        required: ["target_id"],
        properties: {
          target_id: { type: "string", description: "ComputeTarget id (e.g. 'media_5090_8')" },
          gpu_id: { type: "integer" },
          case_name: { type: "string" },
          blend_path: { type: "string", description: "Optional `.blend` source" },
          script_content: { type: "string", description: "Optional inline `bpy` script" },
          rollout_npz_path: { type: "string", description: "Local or remote path to NeDO `rollout.npz`" },
          source_run_id: { type: "string", description: "Existing NeDO run_id whose `rollout.npz` will be rendered" },
          frame: { type: "integer", description: "Target frame index for NeDO rollout (-1 = final frame)" },
          render_cycles: { type: "boolean", description: "Render Cycles OptiX still image (default true)" },
          render_multiview: { type: "boolean", description: "Render 2x2 QA contact sheet (default true)" },
          render_video: { type: "boolean", description: "Render full sequence MP4 via FFmpeg (default false)" },
          export_glb: { type: "boolean", description: "Export glTF 2.0 `.glb` (default true)" },
          samples: { type: "integer" },
          resolution: { type: "array", items: { type: "integer" } },
          device: { type: "string", enum: ["OPTIX", "CUDA", "CPU"] },
        },
      },
      async execute(_id, params) {
        if (!deps.blenderRunner) {
          return errResult("BlenderRunner is not configured in this runtime.");
        }
        try {
          let rolloutNpzPath = typeof params.rollout_npz_path === "string" ? params.rollout_npz_path : undefined;
          const sourceRunId = typeof params.source_run_id === "string" ? params.source_run_id : undefined;
          if (!rolloutNpzPath && sourceRunId) {
            const srcRun = deps.runManager.getRun(sourceRunId);
            if (srcRun) {
              const art = srcRun.artifacts.find((a) => a.kind === "rollout_npz");
              rolloutNpzPath = art?.localPath || join(srcRun.localRunDir, "rollout.npz");
            }
          }
          const resArr = Array.isArray(params.resolution) && params.resolution.length >= 2
            ? ([Number(params.resolution[0]), Number(params.resolution[1])] as [number, number])
            : undefined;
          const run = await deps.blenderRunner.exportAsset({
            targetId: String(params.target_id ?? ""),
            gpuId: typeof params.gpu_id === "number" ? params.gpu_id : undefined,
            caseName: typeof params.case_name === "string" ? params.case_name : sourceRunId ? `nedo-${sourceRunId.slice(0, 18)}` : undefined,
            blendPath: typeof params.blend_path === "string" ? params.blend_path : undefined,
            scriptContent: typeof params.script_content === "string" ? params.script_content : undefined,
            rolloutNpzPath,
            sourceRunId,
            frame: typeof params.frame === "number" ? params.frame : undefined,
            renderCycles: typeof params.render_cycles === "boolean" ? params.render_cycles : true,
            renderMultiview: typeof params.render_multiview === "boolean" ? params.render_multiview : true,
            renderVideo: typeof params.render_video === "boolean" ? params.render_video : false,
            exportGlb: typeof params.export_glb === "boolean" ? params.export_glb : true,
            samples: typeof params.samples === "number" ? params.samples : undefined,
            resolution: resArr,
            device: typeof params.device === "string" ? (params.device as BlenderDevicePreference) : undefined,
          });
          const b = run.blender;
          const content: PiToolContentBlock[] = [
            {
              type: "text",
              text: [
                `Blender asset export ${run.runId} (${run.status}) on ${run.sshAlias} GPU ${run.gpuId}`,
                b?.glbPath ? `GLB: ${b.glbPath}` : "",
                b?.primaryImagePath ? `Cycles PNG: ${b.primaryImagePath}` : "",
                b?.multiviewImagePath ? `2x2 QA PNG: ${b.multiviewImagePath}` : "",
                b?.mp4Path ? `Video MP4: ${b.mp4Path}` : "",
                run.error ? `Error: ${run.error}` : "",
              ]
                .filter(Boolean)
                .join("\n"),
            },
          ];
          for (const imgPath of [b?.primaryImagePath, b?.multiviewImagePath]) {
            if (!imgPath) continue;
            const img = deps.blenderRunner.readImageAsBase64(imgPath);
            if (img) content.push({ type: "image", data: img.data, mimeType: img.mimeType });
          }
          if (deps.workbenchBus && run.status === "completed") {
            if (b?.glbPath) {
              deps.workbenchBus.emit({
                action: "load_scene",
                runId: run.runId,
                scenePath: b.glbPath,
                label: run.caseName,
              });
            }
            if (b?.primaryImagePath || b?.multiviewImagePath) {
              deps.workbenchBus.emit({
                action: "show_render",
                runId: run.runId,
                imagePath: b.primaryImagePath || b.multiviewImagePath,
                label: run.caseName,
              });
            }
          }
          return { content, details: { run }, isError: run.status === "failed" };
        } catch (err) {
          return errResult(`blender_export_asset failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });

    // 27. Structured headless Blender scene QA & remote Blender env probe (Phase-3 Issue 001)
    pi.registerTool({
      name: "blender_scene_qa",
      label: "Blender Scene QA & Probe",
      description:
        "Inspect a Blender scene (`.blend` or `bpy` script) for geometry/lighting/camera/bbox health, OR probe remote Blender 5.2 LTS Cycles OptiX readiness when neither blend_path nor script_content is provided.",
      parameters: {
        type: "object",
        required: ["target_id"],
        properties: {
          target_id: { type: "string", description: "ComputeTarget id (e.g. 'media_5090_8')" },
          gpu_id: { type: "integer" },
          case_name: { type: "string" },
          blend_path: { type: "string" },
          script_content: { type: "string" },
        },
      },
      async execute(_id, params) {
        if (!deps.blenderRunner) {
          return errResult("BlenderRunner is not configured in this runtime.");
        }
        try {
          const targetId = String(params.target_id ?? "");
          const gpuId = typeof params.gpu_id === "number" ? params.gpu_id : undefined;
          if (!params.blend_path && !params.script_content) {
            const target = requireTarget(deps.targetStore, targetId);
            const env = await probeRemoteBlender(deps.transport, target, gpuId ?? target.defaultGpuId);
            return okResult(
              `Remote Blender probe on ${target.sshAlias}: ok=${env.ok}, version=${env.blenderVersion ?? "unknown"}, backends=[${env.cyclesBackends.join(", ")}], gpus=${env.gpus.length}${env.error ? `, error=${env.error}` : ""}`,
              { env },
            );
          }
          const run = await deps.blenderRunner.sceneQa({
            targetId,
            gpuId,
            caseName: typeof params.case_name === "string" ? params.case_name : undefined,
            blendPath: typeof params.blend_path === "string" ? params.blend_path : undefined,
            scriptContent: typeof params.script_content === "string" ? params.script_content : undefined,
          });
          const qa = run.blender?.qa;
          return okResult(
            qa
              ? `Scene QA ${run.runId}: ok=${qa.ok}, objects=${qa.objectCount} (meshes=${qa.meshCount}, lights=${qa.lightCount}, cameras=${qa.cameraCount}), warnings=${qa.warnings.length}, issues=${qa.issues.length}`
              : `Scene QA ${run.runId}: status=${run.status}${run.error ? `, error=${run.error}` : ""}`,
            { run, qa },
          );
        } catch (err) {
          return errResult(`blender_scene_qa failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      },
    });
  };
}
