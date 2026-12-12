import { basename } from "node:path";
import {
  ApprovalGate,
  ComputeTargetStore,
  NedoRunManager,
  WorkbenchEventBus,
  WorkspaceAssetStore,
  inspectAsset,
  runGpuPreflight,
  type ComputeTarget,
  type RemoteTransport,
  type WorkbenchCommandAction,
  type WorkbenchTabKey,
  type WorkspaceAssetCategory,
} from "../core/src/index.ts";

/**
 * Minimal structural subset of Pi's ExtensionAPI so this extension compiles cleanly both
 * standalone (under node --experimental-strip-types tests) and inside @earendil-works/pi-coding-agent.
 */
export interface PiToolContentBlock {
  type: "text";
  text: string;
}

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
        const lines = targets.map(
          (t) => `- ${t.id} (${t.sshAlias}): defaultGpu=${t.defaultGpuId}, nedoDir=${t.remoteNedoDir}`,
        );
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
        "Run a strictly READ-ONLY preflight probe on a GPU Compute Target. Reports per-GPU VRAM/processes, RTX 5090 sm_120 PyTorch/Warp CUDA verification, and ready_infer / ready_render / ready_train PASS|WARN|FAIL cards.",
      parameters: {
        type: "object",
        required: ["target_id"],
        properties: {
          target_id: { type: "string", description: "ComputeTarget id or SSH alias (e.g. benzhuang_5090)" },
          gpu_id: { type: "integer", description: "Target GPU index to test (defaults to target defaultGpuId)" },
        },
      },
      async execute(_id, params) {
        try {
          const target = requireTarget(deps.targetStore, String(params.target_id ?? ""));
          const gpuId = typeof params.gpu_id === "number" ? params.gpu_id : target.defaultGpuId;
          const report = await runGpuPreflight(target, deps.transport, gpuId);
          const summary = [
            `Preflight ${target.sshAlias} (GPU ${report.gpuId}): infer=${report.readiness.ready_infer}, render=${report.readiness.ready_render}, train=${report.readiness.ready_train}`,
            ...report.checks.map((c) => `[${c.severity}] (${c.tier}) ${c.message}${c.hint ? ` — ${c.hint}` : ""}`),
          ].join("\n");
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
      label: "Inspect Local NeDO Asset",
      description:
        "Inspect a local .npz (garment/body/tet/rollout), .yaml, or .pt asset file without requiring Python, returning vertex/face/tet counts, config fields, or checkpoint metadata.",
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
        "Validate config, create a unique non-overwriting remote run directory, optionally upload local custom assets, and launch NeDO infer.py in the background on a specified GPU.",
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
        "Poll remote run liveness/exit status, auto-sync lightweight config/logs/JSONL metrics to the local workspace, register produced weights, and refresh numerical diagnostics.",
      parameters: {
        type: "object",
        required: ["run_id"],
        properties: {
          run_id: { type: "string", description: "PCAgent run_id" },
        },
      },
      async execute(_id, params) {
        try {
          const run = await deps.runManager.getStatus(String(params.run_id));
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
      description: "Run local numerical health diagnostics on synced result.json, metrics.jsonl, or train.jsonl and return graded ok/warn/critical cards.",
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
            enum: ["open_workbench", "show_run", "show_viewer", "show_video", "show_assets", "open_file"],
            description: "Target UI action to perform in the user's browser",
          },
          tab: {
            type: "string",
            enum: ["compute", "assets", "runs", "viewer"],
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
  };
}
