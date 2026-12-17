"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { PcagentCalibrationPanel } from "./PcagentCalibrationPanel";
import { PcagentRolloutViewer } from "./PcagentRolloutViewer";
import type {
  ApprovalRequest,
  CalibrationIterationRecord,
  ComputeTarget,
  DiagnosticCard,
  NedoArtifactRecord,
  NedoRunRecord,
  ObservationRecord,
  ObservationValidationReport,
  PhysicalModelIR,
  PhysicalTaskType,
  PreflightReport,
  ProvenanceKind,
  ReadinessStatus,
  RegisteredWeight,
  WorkbenchCommandEvent,
  WorkbenchTabKey,
  WorkspaceAssetCategory,
  WorkspaceAssetRecord,
  WorkspaceSpec,
} from "../../core/src/types";

type ExecutionMode = "auto" | "ask";

const DEFAULT_CUSTOM_YAML = `base_config: ../../config.yaml
material:
  density: 0.4
  tri_ke: 20.0
  tri_ka: 40.0
  edge_ke: 0.003
  cloth_friction: 0.6
solver:
  iterations: 15
save_stride: 10
check_stride: 60
scene:
  type: cloth_sphere
  side: 1.1
  resolution: 51
  layers: 5
  layer_gap: 0.008
  layer_rotation_step_degrees: 18.0
  height: 0.1
  sphere_radius: 0.2
  sphere_subdivisions: 4
  ground_side: 3.6
  ground_thickness: 0.1
  settle_seconds: 2.0
  rotation_seconds: 2.0
  hold_seconds: 2.0
`;

function badgeClass(status: ReadinessStatus | "ok" | "warn" | "critical" | string): string {
  if (status === "PASS" || status === "ok" || status === "completed") {
    return "border-emerald-500/40 bg-emerald-500/15 text-emerald-600 dark:text-emerald-300";
  }
  if (status === "WARN" || status === "warn" || status === "running" || status === "queued") {
    return "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-200";
  }
  return "border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-200";
}

function provenanceBadgeClass(kind: ProvenanceKind): string {
  if (kind === "measured") return "border-emerald-500/40 bg-emerald-500/15 text-emerald-600 dark:text-emerald-300";
  if (kind === "optimized") return "border-sky-500/40 bg-sky-500/15 text-sky-600 dark:text-sky-300";
  if (kind === "prior") return "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-200";
  return "border-violet-500/40 bg-violet-500/15 text-violet-600 dark:text-violet-300";
}

function formatBytes(bytes?: number): string {
  if (bytes === undefined || bytes < 0) return "-";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function isTextEditableArtifact(art: NedoArtifactRecord): boolean {
  return ["config", "metrics", "result", "log"].includes(art.kind);
}

function MetricSparkline({
  title,
  points,
  color,
}: {
  title: string;
  points: Array<{ x: number; y: number }>;
  color: string;
}) {
  if (points.length === 0) return null;
  const width = 320;
  const height = 84;
  const pad = 8;
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = Math.max(maxX - minX, 1);
  const spanY = Math.max(maxY - minY, 1e-9);

  const polyline = points
    .map((p) => {
      const px = pad + ((p.x - minX) / spanX) * (width - 2 * pad);
      const py = height - pad - ((p.y - minY) / spanY) * (height - 2 * pad);
      return `${px.toFixed(1)},${py.toFixed(1)}`;
    })
    .join(" ");

  const latest = points[points.length - 1];
  return (
    <div
      className="rounded border p-2"
      style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
    >
      <div className="mb-1 flex items-center justify-between text-[11px]" style={{ color: "var(--text-muted)" }}>
        <span>{title}</span>
        <span className="font-mono" style={{ color: "var(--text)" }}>
          step {latest.x}: {latest.y.toPrecision(4)}
        </span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} className="h-20 w-full">
        <polyline fill="none" stroke={color} strokeWidth="2" points={polyline} />
      </svg>
    </div>
  );
}

/**
 * Lightweight global approval banner that ONLY appears when a command actually requires approval
 * (in `ask` mode, or when a high-risk command like `killall`/`pkill -f` is escalated in `auto` mode).
 */
export function PcagentApprovalBanner() {
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [approvalBusy, setApprovalBusy] = useState<string | null>(null);

  const loadApprovals = useCallback(async () => {
    try {
      const res = await fetch("/api/pcagent/approvals");
      if (!res.ok) return;
      const json = await res.json();
      setApprovals((json.pending ?? []) as ApprovalRequest[]);
    } catch {
      // ignore transient errors
    }
  }, []);

  useEffect(() => {
    void loadApprovals();
    const timer = setInterval(() => void loadApprovals(), 2000);
    return () => clearInterval(timer);
  }, [loadApprovals]);

  const handleDecision = async (id: string, decision: "approve" | "reject") => {
    setApprovalBusy(id);
    try {
      await fetch("/api/pcagent/approvals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id, decision }),
      });
      await loadApprovals();
    } finally {
      setApprovalBusy(null);
    }
  };

  if (approvals.length === 0) return null;

  return (
    <div
      className="fixed inset-x-4 top-4 z-50 mx-auto max-w-2xl rounded-xl border border-amber-500/60 p-4 shadow-2xl backdrop-blur"
      style={{ background: "var(--bg-panel)", color: "var(--text)" }}
    >
      <div className="mb-2 text-sm font-semibold text-amber-500">
        远程命令人工审批 (ssh_exec) · 待处理 {approvals.length} 项
      </div>
      {approvals.map((req) => (
        <div
          key={req.id}
          className="mb-3 rounded-lg border p-3 last:mb-0"
          style={{ borderColor: "var(--border)", background: "var(--bg)" }}
        >
          <div className="mb-1 flex flex-wrap gap-2 text-xs" style={{ color: "var(--text-muted)" }}>
            <span className="rounded border px-2 py-0.5 font-mono" style={{ borderColor: "var(--border)" }}>
              {req.sshAlias}
            </span>
            <span className="rounded border px-2 py-0.5 font-mono" style={{ borderColor: "var(--border)" }}>
              cwd: {req.cwd}
            </span>
          </div>
          <p className="mb-2 text-xs" style={{ color: "var(--text-muted)" }}>
            说明：{req.reason}
          </p>
          <pre className="mb-3 overflow-x-auto rounded bg-slate-950 p-2 font-mono text-xs text-emerald-300">
            {req.command}
          </pre>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={approvalBusy === req.id}
              onClick={() => void handleDecision(req.id, "reject")}
              className="rounded border border-rose-500/50 bg-rose-500/15 px-3 py-1 text-xs font-medium text-rose-500 hover:bg-rose-500/25"
            >
              拒绝执行
            </button>
            <button
              type="button"
              disabled={approvalBusy === req.id}
              onClick={() => void handleDecision(req.id, "approve")}
              className="rounded bg-emerald-600 px-3 py-1 text-xs font-semibold text-white hover:bg-emerald-500"
            >
              批准并在远端执行
            </button>
          </div>
        </div>
      ))}
    </div>
  );
}

interface WorkbenchProps {
  active?: boolean;
  command?: WorkbenchCommandEvent | null;
  onOpenFile?: (filePath: string, fileName?: string) => void;
  onSendToModel?: (prompt: string, mode?: "send" | "draft") => void;
}

/**
 * Embedded right-sidebar PCAgent Workbench panel (natively mounted inside AppShell's right panel TabBar).
 * Supports bidirectional interaction:
 * - User can inspect GPUs, manage unified workspace assets, edit YAML, launch/cancel runs, open files, and scrub 3D/MP4 directly.
 * - User can delegate any run, diagnostic warning, or asset directly to the Pi model (`onSendToModel`).
 * - Pi model can open/switch this workbench, sync outputs, jump to 3D/MP4 playback, or open source files via `command` SSE events.
 */
export function PcagentWorkbench({ active = true, command, onOpenFile, onSendToModel }: WorkbenchProps) {
  const [tab, setTab] = useState<WorkbenchTabKey>("compute");
  const [bannerMsg, setBannerMsg] = useState<string | null>(null);

  const [targets, setTargets] = useState<ComputeTarget[]>([]);
  const [weights, setWeights] = useState<RegisteredWeight[]>([]);
  const [workspaceSpec, setWorkspaceSpec] = useState<WorkspaceSpec | null>(null);
  const [selectedTargetId, setSelectedTargetId] = useState("media_5090_8");
  const [selectedGpuId, setSelectedGpuId] = useState(0);
  const [selectedEnvKey, setSelectedEnvKey] = useState("nedo");
  const [preflight, setPreflight] = useState<PreflightReport | null>(null);
  const [allReports, setAllReports] = useState<Record<string, PreflightReport>>({});
  const [preflightLoading, setPreflightLoading] = useState(false);
  const [scanAllLoading, setScanAllLoading] = useState(false);
  const [preflightError, setPreflightError] = useState<string | null>(null);

  const [execMode, setExecMode] = useState<ExecutionMode>("auto");

  // Unified workspace assets + observations + physical models state
  const [assetsSubTab, setAssetsSubTab] = useState<"files" | "observations" | "models">("files");
  const [assets, setAssets] = useState<WorkspaceAssetRecord[]>([]);
  const [observations, setObservations] = useState<ObservationRecord[]>([]);
  const [obsValidations, setObsValidations] = useState<Record<string, ObservationValidationReport>>({});
  const [obsSourcePath, setObsSourcePath] = useState("");
  const [obsName, setObsName] = useState("");
  const [obsTaskHint, setObsTaskHint] = useState<PhysicalTaskType>("cloth");
  const [obsActionMsg, setObsActionMsg] = useState<string | null>(null);
  const [models, setModels] = useState<PhysicalModelIR[]>([]);
  const [modelActionMsg, setModelActionMsg] = useState<string | null>(null);
  const [overrideDrafts, setOverrideDrafts] = useState<Record<string, string>>({});
  const [assetCategory, setAssetCategory] = useState<WorkspaceAssetCategory | "all">("all");
  const [highlightAssetId, setHighlightAssetId] = useState<string | null>(null);
  const [assetUploading, setAssetUploading] = useState(false);
  const [assetMsg, setAssetMsg] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Simulation launcher state (preset vs custom workspace assets / YAML)
  const [launchMode, setLaunchMode] = useState<"preset" | "custom">("preset");
  const [quickCase, setQuickCase] = useState<"sphere" | "beam-mass-ratio" | "beam-stiffness-ratio">("sphere");
  const [customCaseName, setCustomCaseName] = useState("custom-sim");
  const [customYaml, setCustomYaml] = useState(DEFAULT_CUSTOM_YAML);
  const [customWeightsPath, setCustomWeightsPath] = useState("checkpoints/2026-12-05.pt");
  const [selectedAssetIds, setSelectedAssetIds] = useState<string[]>([]);
  const [trainSteps, setTrainSteps] = useState(200);
  const [resumePath, setResumePath] = useState("");

  // Runs & playback state
  const [runs, setRuns] = useState<NedoRunRecord[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [metricsSeries, setMetricsSeries] = useState<Array<Record<string, unknown>>>([]);
  const [calibrationSeries, setCalibrationSeries] = useState<CalibrationIterationRecord[]>([]);
  const [logTail, setLogTail] = useState("");
  const [runActionMsg, setRunActionMsg] = useState<string | null>(null);
  const [showVideo, setShowVideo] = useState(false);
  const [videoBust, setVideoBust] = useState(0);

  const lastHandledSeqRef = useRef<number>(0);

  const loadTargets = useCallback(async () => {
    try {
      const res = await fetch("/api/pcagent/targets");
      if (!res.ok) return;
      const json = await res.json();
      setTargets(json.targets ?? []);
      setWeights(json.weights ?? []);
    } catch {
      // ignore
    }
  }, []);

  const loadMode = useCallback(async () => {
    try {
      const res = await fetch("/api/pcagent/approvals");
      if (!res.ok) return;
      const json = await res.json();
      if (json.mode === "auto" || json.mode === "ask") setExecMode(json.mode);
    } catch {
      // ignore
    }
  }, []);

  const loadAssets = useCallback(async () => {
    try {
      const res = await fetch("/api/pcagent/assets");
      if (!res.ok) return;
      const json = await res.json();
      setAssets((json.assets ?? []) as WorkspaceAssetRecord[]);
      if (json.workspace) setWorkspaceSpec(json.workspace as WorkspaceSpec);
    } catch {
      // ignore
    }
  }, []);

  const loadObservations = useCallback(async () => {
    try {
      const res = await fetch("/api/pcagent/observations");
      if (!res.ok) return;
      const json = await res.json();
      setObservations((json.observations ?? []) as ObservationRecord[]);
      setObsValidations((json.validations ?? {}) as Record<string, ObservationValidationReport>);
      if (json.workspace) setWorkspaceSpec(json.workspace as WorkspaceSpec);
    } catch {
      // ignore
    }
  }, []);

  const loadModels = useCallback(async () => {
    try {
      const res = await fetch("/api/pcagent/models");
      if (!res.ok) return;
      const json = await res.json();
      setModels((json.models ?? []) as PhysicalModelIR[]);
      if (json.workspace) setWorkspaceSpec(json.workspace as WorkspaceSpec);
    } catch {
      // ignore
    }
  }, []);

  const loadRuns = useCallback(async () => {
    try {
      const res = await fetch("/api/pcagent/runs");
      if (!res.ok) return;
      const json = await res.json();
      const list = (json.runs ?? []) as NedoRunRecord[];
      setRuns(list);
      setWeights(json.weights ?? []);
      setSelectedRunId((cur) => cur ?? (list.length > 0 ? list[0].runId : null));
    } catch {
      // ignore
    }
  }, []);

  const refreshRunDetail = useCallback(async (runId: string, pollRemote: boolean) => {
    try {
      const res = await fetch(`/api/pcagent/runs/${encodeURIComponent(runId)}${pollRemote ? "?poll=1" : ""}`);
      if (!res.ok) return;
      const json = await res.json();
      setMetricsSeries((json.metricsSeries ?? []) as Array<Record<string, unknown>>);
      setCalibrationSeries((json.calibrationSeries ?? []) as CalibrationIterationRecord[]);
      setLogTail(String(json.logTail ?? ""));
      if (json.run) {
        setRuns((prev) => {
          const exists = prev.some((r) => r.runId === runId);
          return exists
            ? prev.map((r) => (r.runId === runId ? (json.run as NedoRunRecord) : r))
            : [json.run as NedoRunRecord, ...prev];
        });
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void loadTargets();
    void loadAssets();
    void loadObservations();
    void loadModels();
    void loadRuns();
    void loadMode();
  }, [loadTargets, loadAssets, loadObservations, loadModels, loadRuns, loadMode]);

  // Apply real-time model/lifecycle commands coming from SSE (`/api/pcagent/events`)
  useEffect(() => {
    if (!command || command.seq <= lastHandledSeqRef.current) return;
    lastHandledSeqRef.current = command.seq;

    if (command.message) {
      setBannerMsg(command.message);
    }

    if (command.action === "assets_updated") {
      void loadAssets();
      if (command.assetId) setHighlightAssetId(command.assetId);
      return;
    }

    if (command.action === "observations_updated") {
      void loadObservations();
      return;
    }

    if (command.action === "models_updated") {
      void loadModels();
      return;
    }

    if (command.action === "runs_updated") {
      void loadRuns();
      if (command.runId) void refreshRunDetail(command.runId, false);
      return;
    }

    if (command.action === "show_assets") {
      setTab("assets");
      void loadAssets();
      if (command.assetId) setHighlightAssetId(command.assetId);
      return;
    }

    if (command.action === "show_calibration") {
      setTab("calibrate");
      void loadRuns();
      void loadModels();
      void loadObservations();
      if (command.runId) {
        setSelectedRunId(command.runId);
        void refreshRunDetail(command.runId, false);
      }
      return;
    }

    if (command.action === "show_run") {
      setTab("runs");
      void loadRuns();
      if (command.runId) {
        setSelectedRunId(command.runId);
        void refreshRunDetail(command.runId, false);
      }
      return;
    }

    if (command.action === "show_viewer" || command.action === "show_video") {
      setTab("viewer");
      void loadRuns();
      if (command.runId) {
        setSelectedRunId(command.runId);
        void refreshRunDetail(command.runId, false);
      }
      const wantVideo = command.action === "show_video" || Boolean(command.showVideo);
      setShowVideo(wantVideo);
      if (wantVideo) setVideoBust((v) => v + 1);
      return;
    }

    if (command.action === "open_workbench") {
      if (command.tab) setTab(command.tab);
      void loadRuns();
      void loadAssets();
    }
  }, [command, loadAssets, loadObservations, loadModels, loadRuns, refreshRunDetail]);

  useEffect(() => {
    if (!active || !selectedRunId) return;
    const current = runs.find((r) => r.runId === selectedRunId);
    void refreshRunDetail(selectedRunId, current?.status === "running");
    if (current?.status !== "running") return;
    const timer = setInterval(() => void refreshRunDetail(selectedRunId, true), 4000);
    return () => clearInterval(timer);
  }, [active, selectedRunId, runs, refreshRunDetail]);

  const handleToggleMode = async (next: ExecutionMode) => {
    setExecMode(next);
    try {
      const res = await fetch("/api/pcagent/approvals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ mode: next }),
      });
      if (res.ok) {
        const json = await res.json();
        if (json.mode === "auto" || json.mode === "ask") setExecMode(json.mode);
      }
    } catch {
      // ignore
    }
  };

  const handlePreflight = async (targetId = selectedTargetId, gpuId = selectedGpuId, envKey = selectedEnvKey) => {
    setPreflightLoading(true);
    setPreflightError(null);
    try {
      const res = await fetch("/api/pcagent/preflight", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ targetId, gpuId, envKey }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      const report = json.report as PreflightReport;
      setPreflight(report);
      setAllReports((prev) => ({ ...prev, [targetId]: report }));
    } catch (err) {
      setPreflightError(err instanceof Error ? err.message : String(err));
    } finally {
      setPreflightLoading(false);
    }
  };

  const handleScanAllServers = async () => {
    setScanAllLoading(true);
    setPreflightError(null);
    try {
      const results = await Promise.all(
        targets.map(async (t) => {
          try {
            const res = await fetch("/api/pcagent/preflight", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ targetId: t.id, gpuId: t.defaultGpuId }),
            });
            const json = await res.json();
            return res.ok ? ([t.id, json.report as PreflightReport] as const) : null;
          } catch {
            return null;
          }
        }),
      );
      const nextMap: Record<string, PreflightReport> = {};
      for (const item of results) {
        if (item) nextMap[item[0]] = item[1];
      }
      setAllReports(nextMap);
      if (nextMap[selectedTargetId]) setPreflight(nextMap[selectedTargetId]);
    } finally {
      setScanAllLoading(false);
    }
  };

  const handleUploadAssets = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    setAssetUploading(true);
    setAssetMsg(`正在导入 ${list.length} 个文件到统一工作区...`);
    try {
      const form = new FormData();
      form.append("solver", "nedo");
      for (const f of list) form.append("files", f, f.name);
      const res = await fetch("/api/pcagent/assets", { method: "POST", body: form });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setAssetMsg(`已归档 ${(json.assets ?? []).length} 个资产到 pcagent_workspace/assets/`);
      await loadAssets();
    } catch (err) {
      setAssetMsg(`导入失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setAssetUploading(false);
    }
  };

  const handleDeleteAsset = async (assetId: string) => {
    try {
      const res = await fetch(`/api/pcagent/assets?assetId=${encodeURIComponent(assetId)}`, {
        method: "DELETE",
      });
      if (res.ok) {
        setSelectedAssetIds((prev) => prev.filter((id) => id !== assetId));
        await loadAssets();
      }
    } catch {
      // ignore
    }
  };

  const handleIngestObservationWithArgs = async (sourcePath: string, name: string, taskHint: PhysicalTaskType) => {
    setObsActionMsg("正在归档只读观测包...");
    try {
      const res = await fetch("/api/pcagent/observations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "ingest",
          sourcePath,
          name: name || undefined,
          taskHint,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setObsActionMsg(`已登记只读观测包：${json.observation.observationId}`);
      await loadObservations();
    } catch (err) {
      setObsActionMsg(`导入失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleIngestObservation = async () => {
    if (!obsSourcePath.trim()) {
      setObsActionMsg("请输入本地观测目录或文件路径");
      return;
    }
    await handleIngestObservationWithArgs(obsSourcePath.trim(), obsName.trim(), obsTaskHint);
    setObsSourcePath("");
    setObsName("");
  };

  const handleConfirmObsGap = async (
    observationId: string,
    gapId: string,
    field: string,
    decision: "accept_prior" | "provide_measured",
    value?: number | string,
    unit?: string,
  ) => {
    try {
      const res = await fetch("/api/pcagent/observations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "confirm",
          observationId,
          gapId,
          field,
          decision,
          value,
          unit,
          confirmedBy: "workbench_user",
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setObsActionMsg(`已记录确认：${field} (${decision})`);
      await loadObservations();
    } catch (err) {
      setObsActionMsg(`确认失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleOverrideMeasured = async (modelId: string, paramKey: string, rawVal: string, unit: string) => {
    const val = Number.parseFloat(rawVal);
    if (!Number.isFinite(val)) {
      setModelActionMsg(`参数 ${paramKey} 请输入合法数值`);
      return;
    }
    try {
      const res = await fetch("/api/pcagent/models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "override_measured",
          modelId,
          updates: { [paramKey]: { value: val, unit } },
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setModelActionMsg(`已用实测值升级生成新版模型：${json.model.modelId}`);
      await loadModels();
    } catch (err) {
      setModelActionMsg(`实测覆盖失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleCompileModel = async (modelId: string) => {
    setModelActionMsg(`正在编译 ${modelId} 为 NeDO 场景...`);
    try {
      const res = await fetch("/api/pcagent/models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "compile", modelId }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setModelActionMsg(`编译完成：${json.bundle.outputDir}`);
    } catch (err) {
      setModelActionMsg(`编译失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleQuickInfer = async () => {
    setRunActionMsg("正在提交推理 Run...");
    try {
      const selectedAssetRecords = assets.filter((a) => selectedAssetIds.includes(a.assetId));
      const payload =
        launchMode === "preset"
          ? {
              kind: "infer",
              targetId: selectedTargetId,
              gpuId: selectedGpuId,
              caseName: quickCase,
              remoteConfigPath: `examples/configs/${quickCase}.yaml`,
              weightsPath: "checkpoints/2026-12-05.pt",
            }
          : {
              kind: "infer",
              targetId: selectedTargetId,
              gpuId: selectedGpuId,
              caseName: customCaseName.trim() || "custom-sim",
              configYaml: customYaml,
              weightsPath: customWeightsPath.trim() || "checkpoints/2026-12-05.pt",
              uploadAssets: selectedAssetRecords.map((a) => ({
                localPath: a.localPath,
                remoteRelativeName: a.name,
              })),
            };
      const res = await fetch("/api/pcagent/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setRunActionMsg(`已提交推理 Run: ${json.run.runId}`);
      await loadRuns();
      setSelectedRunId(json.run.runId);
      setTab("runs");
    } catch (err) {
      setRunActionMsg(`提交失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleAskModelLaunch = () => {
    if (!onSendToModel) return;
    if (launchMode === "preset") {
      onSendToModel(
        `请在 ${selectedTargetId} 的 GPU ${selectedGpuId} 上运行 NeDO 零资产推理 ${quickCase}（examples/configs/${quickCase}.yaml），完成后拉回结果、做数值体检并在工作台打开 3D/视频。`,
        "send",
      );
    } else {
      const picked = assets.filter((a) => selectedAssetIds.includes(a.assetId));
      const assetDesc = picked.length
        ? `使用工作区资产：${picked.map((a) => `${a.name} (${a.localPath})`).join("、")}。`
        : "";
      onSendToModel(
        `请在 ${selectedTargetId} 的 GPU ${selectedGpuId} 上运行 NeDO 自定义仿真 "${customCaseName}"。${assetDesc}请先校验下面 YAML 参数再提交，完成后拉回结果并在工作台打开查看：\n\`\`\`yaml\n${customYaml.trim()}\n\`\`\``,
        "send",
      );
    }
  };

  const handleQuickTrain = async () => {
    setRunActionMsg("正在提交 NeDO 训练...");
    try {
      const res = await fetch("/api/pcagent/runs", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "train",
          targetId: selectedTargetId,
          gpuId: selectedGpuId,
          caseName: resumePath.trim() ? "train-resume" : "train-smoke",
          steps: trainSteps,
          resumeFrom: resumePath.trim() || undefined,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setRunActionMsg(`已提交训练 Run: ${json.run.runId}`);
      await loadRuns();
      setSelectedRunId(json.run.runId);
      setTab("runs");
    } catch (err) {
      setRunActionMsg(`提交失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const handleRunAction = async (
    runId: string,
    action: "cancel" | "render" | "diagnose" | "sync",
    artifactName?: string,
  ) => {
    setRunActionMsg(`正在执行 ${action}${artifactName ? ` (${artifactName})` : ""}...`);
    try {
      const res = await fetch(`/api/pcagent/runs/${encodeURIComponent(runId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, artifactName }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setRunActionMsg(`${action}${artifactName ? ` (${artifactName})` : ""} 成功`);
      await loadRuns();
      await refreshRunDetail(runId, false);
      if (artifactName === "rollout.mp4") setVideoBust((v) => v + 1);
    } catch (err) {
      setRunActionMsg(`${action} 失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const selectedRun = runs.find((r) => r.runId === selectedRunId) ?? null;
  const calibrationRuns = runs.filter((r) => r.kind === "calibrate");
  const inferRuns = runs.filter((r) => r.kind === "infer" || r.kind === "calibrate");
  const filteredAssets =
    assetCategory === "all" ? assets : assets.filter((a) => a.category === assetCategory);

  const inferEdgePoints = metricsSeries
    .filter((r) => typeof r.step === "number" && typeof r.edge_p99 === "number")
    .map((r) => ({ x: r.step as number, y: r.edge_p99 as number }));
  const inferDepthPoints = metricsSeries
    .filter((r) => typeof r.step === "number" && typeof r.body_max_depth_mm === "number")
    .map((r) => ({ x: r.step as number, y: r.body_max_depth_mm as number }));
  const trainLossPoints = metricsSeries
    .filter((r) => typeof r.step === "number" && typeof r.loss === "number")
    .map((r) => ({ x: r.step as number, y: r.loss as number }));
  const calibSource = calibrationSeries.length > 0 ? calibrationSeries : (selectedRun?.calibration?.iterations ?? []);
  const calibChamferPoints = calibSource
    .filter((r) => typeof r.evalIndex === "number" && typeof r.chamferMm === "number" && Number.isFinite(r.chamferMm))
    .map((r) => ({ x: r.evalIndex, y: r.chamferMm }));
  const calibRmsePoints = calibSource
    .filter((r) => typeof r.evalIndex === "number" && typeof r.trackedRmseMm === "number" && Number.isFinite(r.trackedRmseMm))
    .map((r) => ({ x: r.evalIndex, y: r.trackedRmseMm }));

  return (
    <div
      className="flex h-full w-full flex-col overflow-hidden text-xs"
      style={{ background: "var(--bg)", color: "var(--text)" }}
    >
      {/* Sub-header with 4 tabs + Pi Auto / Ask switch */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-2"
        style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
      >
        <div className="flex flex-wrap items-center gap-1">
          {(
            [
              ["compute", "算力 & 仿真"],
              ["calibrate", `参数估计 (${calibrationRuns.length})`],
              ["assets", `资产 (${assets.length})`],
              ["runs", `Runs (${runs.length})`],
              ["viewer", "3D & 视频"],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setTab(key)}
              className="rounded px-2.5 py-1 text-xs font-medium transition"
              style={{
                background: tab === key ? "var(--bg-selected)" : "transparent",
                color: tab === key ? "var(--text)" : "var(--text-muted)",
              }}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="flex items-center gap-1 text-[11px]" title="Auto 模式自动执行常规 ssh_exec（仅高危命令拦截）；手动审批逐条弹窗确认">
          <span style={{ color: "var(--text-muted)" }}>SSH:</span>
          <button
            type="button"
            onClick={() => void handleToggleMode("auto")}
            className="rounded border px-2 py-0.5 font-medium"
            style={{
              borderColor: execMode === "auto" ? "var(--accent)" : "var(--border)",
              background: execMode === "auto" ? "var(--bg-selected)" : "transparent",
              color: execMode === "auto" ? "var(--text)" : "var(--text-muted)",
            }}
          >
            Auto
          </button>
          <button
            type="button"
            onClick={() => void handleToggleMode("ask")}
            className="rounded border px-2 py-0.5 font-medium"
            style={{
              borderColor: execMode === "ask" ? "var(--warning)" : "var(--border)",
              background: execMode === "ask" ? "var(--bg-selected)" : "transparent",
              color: execMode === "ask" ? "var(--text)" : "var(--text-muted)",
            }}
          >
            审批
          </button>
        </div>
      </div>

      {/* Live status toast when the model controls the workbench */}
      {bannerMsg && (
        <div
          className="flex items-center justify-between gap-2 border-b px-3 py-1.5 text-[11px]"
          style={{ borderColor: "var(--border)", background: "var(--bg-selected)", color: "var(--text)" }}
        >
          <span>{bannerMsg}</span>
          <button
            type="button"
            onClick={() => setBannerMsg(null)}
            className="opacity-70 hover:opacity-100"
          >
            关闭
          </button>
        </div>
      )}

      {/* Main scrollable body */}
      <div className="flex-1 overflow-y-auto p-3">
        {tab === "compute" && (
          <div className="flex flex-col gap-3">
            <div
              className="grid grid-cols-1 gap-2.5 rounded-lg border p-3 sm:grid-cols-3"
              style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
            >
              <label className="flex flex-col gap-1 sm:col-span-2">
                <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  Compute Target（三台 RTX 5090）
                </span>
                <select
                  value={selectedTargetId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setSelectedTargetId(id);
                    const found = targets.find((t) => t.id === id);
                    if (found) setSelectedGpuId(found.defaultGpuId);
                    if (allReports[id]) setPreflight(allReports[id]);
                  }}
                  className="rounded border px-2 py-1.5 text-xs"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                >
                  {targets.map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  GPU 卡号
                </span>
                <input
                  type="number"
                  min={0}
                  max={7}
                  value={selectedGpuId}
                  onChange={(e) => setSelectedGpuId(Number(e.target.value))}
                  className="rounded border px-2 py-1.5 text-xs"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                />
              </label>
              <label className="flex flex-col gap-1 sm:col-span-3">
                <span className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  远程运行环境（同一主机按能力隔离）
                </span>
                <select
                  value={selectedEnvKey}
                  onChange={(e) => setSelectedEnvKey(e.target.value)}
                  className="rounded border px-2 py-1.5 text-xs"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                >
                  {(() => {
                    const activeTarget = targets.find((t) => t.id === selectedTargetId);
                    const envList = activeTarget?.environments
                      ? Object.values(activeTarget.environments)
                      : [
                          { key: "nedo", label: "NeDO Solver (nedo)" },
                          { key: "pcagent-inv", label: "Real2Sim Frontend (pcagent-inv)" },
                        ];
                    return envList.map((env) => (
                      <option key={env.key} value={env.key}>
                        {env.key} — {env.label ?? env.condaEnv ?? env.key}
                      </option>
                    ));
                  })()}
                </select>
              </label>
              <div className="flex flex-wrap items-center gap-2 sm:col-span-3">
                <button
                  type="button"
                  disabled={preflightLoading}
                  onClick={() => void handlePreflight()}
                  className="rounded bg-sky-600 px-3 py-1.5 font-medium text-white hover:bg-sky-500 disabled:opacity-50"
                >
                  {preflightLoading ? "探测中..." : "检查当前服务器"}
                </button>
                <button
                  type="button"
                  disabled={scanAllLoading}
                  onClick={() => void handleScanAllServers()}
                  className="rounded border px-3 py-1.5 font-medium hover:opacity-90 disabled:opacity-50"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                >
                  {scanAllLoading ? "扫描三台 5090..." : "一键扫全服空闲卡"}
                </button>
                {onSendToModel && (
                  <button
                    type="button"
                    onClick={() =>
                      onSendToModel(
                        `请先检查 ${selectedTargetId}（GPU ${selectedGpuId}）的 gpu_preflight 状态，如果缺少 NeDO 推理环境请帮我配好。`,
                        "send",
                      )
                    }
                    className="rounded border px-3 py-1.5 font-medium hover:opacity-90"
                    style={{ borderColor: "var(--accent)", background: "transparent", color: "var(--text)" }}
                  >
                    让模型配环境
                  </button>
                )}
              </div>
            </div>

            {Object.keys(allReports).length > 1 && (
              <div
                className="rounded-lg border p-2.5"
                style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
              >
                <div className="mb-1.5 font-medium">全服 RTX 5090 空闲卡总览（点击选中）</div>
                <div className="flex flex-col gap-1.5">
                  {Object.entries(allReports).map(([tid, rep]) => (
                    <div key={tid} className="text-[11px]">
                      <div className="mb-0.5 font-mono font-semibold" style={{ color: "var(--text-muted)" }}>
                        {rep.sshAlias}
                      </div>
                      <div className="flex flex-wrap gap-1">
                        {rep.gpus.map((g) => {
                          const freeGiB = g.memoryFreeMiB / 1024;
                          const isIdle = freeGiB >= 20 && g.processes.length === 0;
                          return (
                            <button
                              key={`${tid}:${g.index}`}
                              type="button"
                              onClick={() => {
                                setSelectedTargetId(tid);
                                setSelectedGpuId(g.index);
                                setPreflight(rep);
                              }}
                              className={`rounded border px-2 py-0.5 font-mono ${
                                isIdle
                                  ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-600 dark:text-emerald-300"
                                  : freeGiB >= 12
                                    ? "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-200"
                                    : "border-rose-500/40 bg-rose-500/10 text-rose-600 dark:text-rose-300"
                              }`}
                            >
                              GPU {g.index}: 剩 {freeGiB.toFixed(1)}G
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {preflightError && (
              <div className="rounded border border-rose-500/50 bg-rose-500/10 p-2.5 text-rose-600 dark:text-rose-200">
                预检失败：{preflightError}
              </div>
            )}

            {preflight && (
              <div className="flex flex-col gap-2.5">
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded border px-2.5 py-1.5 text-[11px]"
                  style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
                >
                  <span>
                    探测环境：<strong className="font-mono">{preflight.envKey ?? "nedo"}</strong>
                    {preflight.resolvedRepoDir ? (
                      <span className="ml-2 font-mono opacity-80">({preflight.resolvedRepoDir})</span>
                    ) : null}
                  </span>
                  <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${badgeClass(preflight.environmentReady ?? preflight.readiness.ready_infer)}`}>
                    {preflight.environmentReady ?? preflight.readiness.ready_infer}
                  </span>
                </div>
                {preflight.envKey && preflight.envKey !== "nedo" ? null : (
                  <div className="grid grid-cols-3 gap-2">
                    {(
                      [
                        ["推理就绪", preflight.readiness.ready_infer],
                        ["渲染就绪", preflight.readiness.ready_render],
                        ["训练数据", preflight.readiness.ready_train],
                      ] as const
                    ).map(([label, st]) => (
                      <div key={label} className={`rounded-lg border p-2 text-center ${badgeClass(st)}`}>
                        <div className="text-[11px] opacity-80">{label}</div>
                        <div className="mt-0.5 text-sm font-bold">{st}</div>
                      </div>
                    ))}
                  </div>
                )}

                {preflight.gpus.length > 0 && (
                  <div
                    className="rounded-lg border p-2.5"
                    style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
                  >
                    <div className="mb-1.5 font-medium">当前主机各卡状态（点击切换卡号）</div>
                    <div className="flex flex-col gap-1.5">
                      {preflight.gpus.map((g) => {
                        const pct = g.memoryTotalMiB > 0 ? Math.min(100, (g.memoryUsedMiB / g.memoryTotalMiB) * 100) : 0;
                        return (
                          <button
                            key={g.index}
                            type="button"
                            onClick={() => setSelectedGpuId(g.index)}
                            className="rounded border p-2 text-left transition"
                            style={{
                              borderColor: selectedGpuId === g.index ? "var(--accent)" : "var(--border)",
                              background: selectedGpuId === g.index ? "var(--bg-selected)" : "var(--bg)",
                            }}
                          >
                            <div className="flex items-center justify-between">
                              <span className="font-mono font-semibold">
                                GPU {g.index} · {g.name}
                              </span>
                              <span className="font-mono text-[11px]" style={{ color: "var(--text-muted)" }}>
                                {(g.memoryUsedMiB / 1024).toFixed(1)} / {(g.memoryTotalMiB / 1024).toFixed(1)} GiB ({g.utilizationPct}%)
                              </span>
                            </div>
                            <div className="mt-1 h-1.5 w-full overflow-hidden rounded bg-slate-500/20">
                              <div
                                className={`h-full ${pct > 80 ? "bg-rose-500" : pct > 40 ? "bg-amber-400" : "bg-emerald-500"}`}
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                            {g.processes.length > 0 && (
                              <div className="mt-1 text-[11px]" style={{ color: "var(--text-muted)" }}>
                                进程：{g.processes.map((p) => `PID ${p.pid} (${Math.round(p.usedMemoryMiB)} MiB)`).join(", ")}
                              </div>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                <div className="flex flex-col gap-1.5">
                  {preflight.checks.map((c) => (
                    <div key={c.id} className={`rounded border p-2 ${badgeClass(c.severity)}`}>
                      <div className="flex items-center justify-between font-medium">
                        <span>{c.message}</span>
                        <span className="font-mono text-[10px]">{c.severity}</span>
                      </div>
                      {c.hint && <p className="mt-1 text-[11px] opacity-90">建议：{c.hint}</p>}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Direct & Model-Assisted Simulation Launcher */}
            <div
              className="flex flex-col gap-2.5 rounded-lg border p-3"
              style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">发起 NeDO 仿真（人可直接运行，或一键交给模型）</span>
                <div className="flex items-center gap-1 text-[11px]">
                  <button
                    type="button"
                    onClick={() => setLaunchMode("preset")}
                    className="rounded border px-2 py-0.5"
                    style={{
                      borderColor: launchMode === "preset" ? "var(--accent)" : "var(--border)",
                      background: launchMode === "preset" ? "var(--bg-selected)" : "transparent",
                    }}
                  >
                    零资产样例
                  </button>
                  <button
                    type="button"
                    onClick={() => setLaunchMode("custom")}
                    className="rounded border px-2 py-0.5"
                    style={{
                      borderColor: launchMode === "custom" ? "var(--accent)" : "var(--border)",
                      background: launchMode === "custom" ? "var(--bg-selected)" : "transparent",
                    }}
                  >
                    自定义 YAML / 资产
                  </button>
                </div>
              </div>

              {launchMode === "preset" ? (
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={quickCase}
                    onChange={(e) => setQuickCase(e.target.value as typeof quickCase)}
                    className="flex-1 rounded border px-2 py-1.5 text-xs"
                    style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                  >
                    <option value="sphere">零资产：sphere (5 层布料落球)</option>
                    <option value="beam-mass-ratio">零资产：beam-mass-ratio (四面体梁质量比)</option>
                    <option value="beam-stiffness-ratio">零资产：beam-stiffness-ratio (四面体梁刚度比)</option>
                  </select>
                  <button
                    type="button"
                    onClick={() => void handleQuickInfer()}
                    className="rounded bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500"
                  >
                    直接启动仿真
                  </button>
                  {onSendToModel && (
                    <button
                      type="button"
                      onClick={handleAskModelLaunch}
                      className="rounded border px-3 py-1.5 font-medium"
                      style={{ borderColor: "var(--accent)", background: "var(--bg)" }}
                    >
                      交给模型跑
                    </button>
                  )}
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={customCaseName}
                      onChange={(e) => setCustomCaseName(e.target.value)}
                      placeholder="场景名称 (如 sphere-stiff)"
                      className="flex-1 rounded border px-2 py-1 text-xs"
                      style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                    />
                    <button
                      type="button"
                      onClick={() => setTab("assets")}
                      className="rounded border px-2 py-1 text-[11px]"
                      style={{ borderColor: "var(--border)", background: "var(--bg)" }}
                    >
                      选择工作区资产 ({selectedAssetIds.length})
                    </button>
                  </div>
                  {selectedAssetIds.length > 0 && (
                    <div className="flex flex-wrap gap-1 text-[11px]">
                      {assets
                        .filter((a) => selectedAssetIds.includes(a.assetId))
                        .map((a) => (
                          <span
                            key={a.assetId}
                            className="inline-flex items-center gap-1 rounded border px-2 py-0.5 font-mono"
                            style={{ borderColor: "var(--accent)", background: "var(--bg)" }}
                          >
                            {a.name}
                            <button
                              type="button"
                              onClick={() => setSelectedAssetIds((prev) => prev.filter((id) => id !== a.assetId))}
                              className="opacity-70 hover:opacity-100"
                            >
                              ×
                            </button>
                          </span>
                        ))}
                    </div>
                  )}
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] whitespace-nowrap" style={{ color: "var(--text-muted)" }}>
                      权重路径:
                    </span>
                    <input
                      type="text"
                      value={customWeightsPath}
                      onChange={(e) => setCustomWeightsPath(e.target.value)}
                      placeholder="checkpoints/2026-12-05.pt"
                      className="flex-1 rounded border px-2 py-1 font-mono text-[11px]"
                      style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                    />
                  </div>
                  <textarea
                    rows={8}
                    value={customYaml}
                    onChange={(e) => setCustomYaml(e.target.value)}
                    spellCheck={false}
                    className="w-full rounded border p-2 font-mono text-[11px]"
                    style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleQuickInfer()}
                      className="rounded bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500"
                    >
                      直接提交自定义仿真
                    </button>
                    {onSendToModel && (
                      <button
                        type="button"
                        onClick={handleAskModelLaunch}
                        className="rounded border px-3 py-1.5 font-medium"
                        style={{ borderColor: "var(--accent)", background: "var(--bg)" }}
                      >
                        交给模型校验并运行
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2 border-t pt-2" style={{ borderColor: "var(--border)" }}>
                <input
                  type="number"
                  min={10}
                  value={trainSteps}
                  onChange={(e) => setTrainSteps(Number(e.target.value))}
                  className="w-20 rounded border px-2 py-1 text-xs"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                  placeholder="steps"
                />
                <input
                  type="text"
                  value={resumePath}
                  onChange={(e) => setResumePath(e.target.value)}
                  className="flex-1 rounded border px-2 py-1 text-xs"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                  placeholder="可选 --resume 远端 checkpoint.pt"
                />
                <button
                  type="button"
                  onClick={() => void handleQuickTrain()}
                  className="rounded bg-indigo-600 px-3 py-1 font-medium text-white hover:bg-indigo-500"
                >
                  训练 / 续训
                </button>
              </div>
              {weights.length > 0 && (
                <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  已登记权重：{weights.map((w) => w.label).join("、")}
                </div>
              )}
              {runActionMsg && <p className="text-[11px] text-sky-500">{runActionMsg}</p>}
            </div>
          </div>
        )}

        {tab === "calibrate" && (
          <PcagentCalibrationPanel
            targets={targets}
            selectedTargetId={selectedTargetId}
            selectedGpuId={selectedGpuId}
            onSelectTarget={(id) => {
              setSelectedTargetId(id);
              const found = targets.find((t) => t.id === id);
              if (found) setSelectedGpuId(found.defaultGpuId);
            }}
            onSelectGpu={setSelectedGpuId}
            observations={observations}
            obsValidations={obsValidations}
            models={models}
            calibrationRuns={calibrationRuns}
            selectedCalibRunId={selectedRun?.kind === "calibrate" ? selectedRun.runId : null}
            onSelectCalibRun={(id) => {
              setSelectedRunId(id);
              void refreshRunDetail(id, false);
            }}
            calibrationSeries={calibrationSeries}
            onRefresh={async (runId, pollRemote) => {
              await Promise.all([loadRuns(), loadModels(), loadObservations()]);
              if (runId) await refreshRunDetail(runId, Boolean(pollRemote));
            }}
            onIngestObservation={handleIngestObservationWithArgs}
            onConfirmObsGap={handleConfirmObsGap}
            onOverrideMeasured={handleOverrideMeasured}
            onCompileModel={handleCompileModel}
            onRunAction={handleRunAction}
            onOpenViewer={(runId, wantVideo) => {
              setSelectedRunId(runId);
              setShowVideo(wantVideo);
              if (wantVideo) setVideoBust((v) => v + 1);
              setTab("viewer");
            }}
            onOpenFile={onOpenFile}
            onSendToModel={onSendToModel}
          />
        )}

        {tab === "assets" && (
          <div className="flex flex-col gap-3">
            {/* Unified workspace specification card */}
            <div
              className="rounded-lg border p-3"
              style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
            >
              <div className="mb-1 flex items-center justify-between gap-2">
                <span className="font-medium">统一工作区目录规范 (pcagent.workspace/v1)</span>
                {workspaceSpec && onOpenFile && (
                  <button
                    type="button"
                    onClick={() => onOpenFile(workspaceSpec.manifestFiles.workspace, "workspace.json")}
                    className="rounded border px-2 py-0.5 text-[11px]"
                    style={{ borderColor: "var(--border)", background: "var(--bg)" }}
                  >
                    查看 workspace.json
                  </button>
                )}
              </div>
              <div className="font-mono text-[11px]" style={{ color: "var(--text-muted)" }}>
                <div>根目录：{workspaceSpec?.rootDir ?? "pcagent_workspace/"}</div>
                <div>观测库：observations/&lt;obs_id&gt;/raw/ + observations/manifest.json（只读）</div>
                <div>模型库：models/&lt;model_id&gt;/model.json + models/manifest.json（版本化 IR）</div>
                <div>资产库：assets/&#123;configs,meshes,weights,media,other&#125;/ + assets/manifest.json</div>
                <div>运行库：runs/&lt;kind&gt;_&lt;case&gt;_&lt;timestamp&gt;_&lt;id&gt;/ + runs/index.json</div>
              </div>
            </div>

            <div className="flex items-center gap-1.5 text-[11px]">
              <button
                type="button"
                onClick={() => setAssetsSubTab("files")}
                className="rounded border px-2.5 py-1 font-medium"
                style={{
                  borderColor: assetsSubTab === "files" ? "var(--accent)" : "var(--border)",
                  background: assetsSubTab === "files" ? "var(--bg-selected)" : "var(--bg-panel)",
                }}
              >
                文件资产 ({assets.length})
              </button>
              <button
                type="button"
                onClick={() => setAssetsSubTab("observations")}
                className="rounded border px-2.5 py-1 font-medium"
                style={{
                  borderColor: assetsSubTab === "observations" ? "var(--accent)" : "var(--border)",
                  background: assetsSubTab === "observations" ? "var(--bg-selected)" : "var(--bg-panel)",
                }}
              >
                只读观测包 ({observations.length})
              </button>
              <button
                type="button"
                onClick={() => setAssetsSubTab("models")}
                className="rounded border px-2.5 py-1 font-medium"
                style={{
                  borderColor: assetsSubTab === "models" ? "var(--accent)" : "var(--border)",
                  background: assetsSubTab === "models" ? "var(--bg-selected)" : "var(--bg-panel)",
                }}
              >
                物理模型 IR ({models.length})
              </button>
            </div>

            {assetsSubTab === "models" ? (
              <div className="flex flex-col gap-2.5">
                {modelActionMsg && <div className="text-[11px] text-sky-500">{modelActionMsg}</div>}
                {models.length === 0 ? (
                  <div
                    className="rounded border p-4 text-center"
                    style={{ borderColor: "var(--border)", color: "var(--text-muted)" }}
                  >
                    暂无版本化 Physical Model IR。可从只读观测包经用户确认后由模型创建，或经校准自动产出 `optimized` 版本。
                  </div>
                ) : (
                  models.map((m) => (
                    <div
                      key={m.modelId}
                      className="flex flex-col gap-2 rounded-lg border p-2.5"
                      style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <div className="font-mono font-semibold">{m.modelId}</div>
                          <div className="font-mono text-[10px]" style={{ color: "var(--text-muted)" }}>
                            task={m.taskType} · v{m.version}
                            {m.lineage.parentModelId ? ` · parent=${m.lineage.parentModelId}` : ""}
                            {m.lineage.observationId ? ` · obs=${m.lineage.observationId}` : ""}
                            {m.lineage.sourceRunId ? ` · run=${m.lineage.sourceRunId}` : ""}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          {m.taskType === "cloth" && m.geometry.mesh && (
                            <button
                              type="button"
                              onClick={() => void handleCompileModel(m.modelId)}
                              className="rounded border px-2 py-0.5 text-[10px]"
                              style={{ borderColor: "var(--accent)", background: "var(--bg)" }}
                            >
                              编译为 NeDO
                            </button>
                          )}
                          {onSendToModel && (
                            <button
                              type="button"
                              onClick={() =>
                                onSendToModel(
                                  `请基于 Physical Model ${m.modelId}（task=${m.taskType}）检查参数 Provenance 并在需要时编译或提交 NeDO-Shell 校准。`,
                                  "send",
                                )
                              }
                              className="rounded bg-sky-600 px-2 py-0.5 text-[10px] font-medium text-white hover:bg-sky-500"
                            >
                              交给模型
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-col gap-1">
                        {Object.entries(m.parameters).map(([k, entry]) => {
                          const draftKey = `${m.modelId}:${k}`;
                          const draftVal = overrideDrafts[draftKey] ?? String(entry.value);
                          return (
                            <div
                              key={k}
                              className="flex flex-wrap items-center justify-between gap-1.5 rounded border px-2 py-1 text-[11px]"
                              style={{ borderColor: "var(--border)", background: "var(--bg)" }}
                            >
                              <div className="flex items-center gap-1.5 font-mono">
                                <span className="font-semibold">{k}</span>
                                <span>
                                  {entry.value} {entry.unit}
                                </span>
                                <span
                                  className={`rounded border px-1.5 py-0.2 text-[10px] ${provenanceBadgeClass(entry.provenance)}`}
                                >
                                  {entry.provenance}
                                </span>
                              </div>
                              <div className="flex items-center gap-1">
                                <input
                                  type="text"
                                  value={draftVal}
                                  onChange={(e) =>
                                    setOverrideDrafts((prev) => ({ ...prev, [draftKey]: e.target.value }))
                                  }
                                  className="w-20 rounded border px-1.5 py-0.5 font-mono text-[10px]"
                                  style={{ borderColor: "var(--border)", background: "var(--bg-panel)", color: "var(--text)" }}
                                />
                                <button
                                  type="button"
                                  onClick={() => void handleOverrideMeasured(m.modelId, k, draftVal, entry.unit)}
                                  className="rounded border border-emerald-500/40 px-1.5 py-0.5 text-[10px] text-emerald-500 hover:bg-emerald-500/10"
                                >
                                  实测覆盖
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ))
                )}
              </div>
            ) : assetsSubTab === "observations" ? (
              <div className="flex flex-col gap-3">
                <div
                  className="flex flex-col gap-2 rounded-lg border p-3"
                  style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
                >
                  <div className="font-medium">导入只读观测包（原始文件只读归档并校验缺失项）</div>
                  <input
                    type="text"
                    value={obsSourcePath}
                    onChange={(e) => setObsSourcePath(e.target.value)}
                    placeholder="本地观测目录或文件路径（如 PhysTwin RGB-D 目录）"
                    className="rounded border px-2 py-1 text-xs"
                    style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                  />
                  <div className="flex flex-wrap items-center gap-2">
                    <input
                      type="text"
                      value={obsName}
                      onChange={(e) => setObsName(e.target.value)}
                      placeholder="可选名称"
                      className="flex-1 rounded border px-2 py-1 text-xs"
                      style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                    />
                    <select
                      value={obsTaskHint}
                      onChange={(e) => setObsTaskHint(e.target.value as PhysicalTaskType)}
                      className="rounded border px-2 py-1 text-xs"
                      style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                    >
                      <option value="cloth">cloth (布料)</option>
                      <option value="elastic">elastic (弹性体)</option>
                      <option value="fluid">fluid (流体)</option>
                      <option value="plastic">plastic (弹塑性)</option>
                    </select>
                    <button
                      type="button"
                      onClick={() => void handleIngestObservation()}
                      className="rounded bg-sky-600 px-3 py-1 font-medium text-white hover:bg-sky-500"
                    >
                      登记观测包
                    </button>
                  </div>
                  {obsActionMsg && <div className="text-[11px] text-sky-500">{obsActionMsg}</div>}
                </div>

                {observations.length === 0 ? (
                  <div
                    className="rounded border p-4 text-center"
                    style={{ borderColor: "var(--border)", color: "var(--text-muted)" }}
                  >
                    暂无只读观测包。可在上方输入本地目录路径导入，或让模型调用 `pcagent_ingest_observation`。
                  </div>
                ) : (
                  <div className="flex flex-col gap-2">
                    {observations.map((obs) => {
                      const val = obsValidations[obs.observationId];
                      return (
                        <div
                          key={obs.observationId}
                          className="flex flex-col gap-2 rounded-lg border p-2.5"
                          style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <div className="font-mono font-semibold">{obs.name}</div>
                              <div className="font-mono text-[10px]" style={{ color: "var(--text-muted)" }}>
                                {obs.observationId} · files={obs.modalities.totalFiles} · rgb={obs.modalities.rgbFrameCount} · depth={obs.modalities.depthFrameCount} · calib={obs.modalities.hasCalibration ? "yes" : "no"} · tracks={obs.modalities.hasTracks ? "yes" : "no"}
                              </div>
                            </div>
                            <span
                              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${badgeClass(val?.readyForModeling ? "PASS" : val?.blockingGaps.length ? "FAIL" : "WARN")}`}
                            >
                              {val?.readyForModeling ? "可建模" : val?.blockingGaps.length ? "存在硬缺口" : "待确认先验"}
                            </span>
                          </div>
                          {val && (
                            <div className="flex flex-col gap-1.5">
                              <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                                {val.summary}
                              </div>
                              {val.missingItems.map((gap) => (
                                <div
                                  key={gap.id}
                                  className={`rounded border p-2 text-[11px] ${badgeClass(gap.severity === "hard_gap" ? "FAIL" : "WARN")}`}
                                >
                                  <div className="flex items-center justify-between font-medium">
                                    <span>{gap.title}</span>
                                    <span className="font-mono text-[10px]">{gap.severity}</span>
                                  </div>
                                  <div className="mt-1 opacity-90">物理风险：{gap.physicalRisk}</div>
                                  <div className="mt-0.5 opacity-90">建议：{gap.suggestedResolution}</div>
                                  {gap.severity === "prior_eligible" && gap.suggestedPrior && (
                                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                                      <button
                                        type="button"
                                        onClick={() =>
                                          void handleConfirmObsGap(
                                            obs.observationId,
                                            gap.id,
                                            gap.field,
                                            "accept_prior",
                                            gap.suggestedPrior?.value,
                                            gap.suggestedPrior?.unit,
                                          )
                                        }
                                        className="rounded bg-emerald-600 px-2 py-0.5 text-[10px] font-medium text-white hover:bg-emerald-500"
                                      >
                                        显式确认采用先验 ({String(gap.suggestedPrior.value)}
                                        {gap.suggestedPrior.unit ? ` ${gap.suggestedPrior.unit}` : ""})
                                      </button>
                                    </div>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                          {onSendToModel && (
                            <div className="flex gap-2">
                              <button
                                type="button"
                                onClick={() =>
                                  onSendToModel(
                                    `请检查只读观测包 ${obs.observationId}（task=${obs.taskHint ?? "cloth"}），列出所有缺失项和物理风险，并在我确认后构建 Physical Model。`,
                                    "send",
                                  )
                                }
                                className="rounded bg-sky-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-sky-500"
                              >
                                交给模型校验建模
                              </button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : (
              <>

            {/* Drag-and-drop / file upload zone */}
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                if (e.dataTransfer.files?.length) void handleUploadAssets(e.dataTransfer.files);
              }}
              className="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed p-4 text-center"
              style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
            >
              <div className="text-xs font-medium">
                拖入 `.npz` / `.yaml` / `.pt` / `.mp4` 资产，或点击导入到统一资产库
              </div>
              <div className="flex items-center gap-2">
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files?.length) void handleUploadAssets(e.target.files);
                    e.target.value = "";
                  }}
                />
                <button
                  type="button"
                  disabled={assetUploading}
                  onClick={() => fileInputRef.current?.click()}
                  className="rounded bg-sky-600 px-3 py-1 text-xs font-medium text-white hover:bg-sky-500 disabled:opacity-50"
                >
                  {assetUploading ? "导入中..." : "选择本地文件导入"}
                </button>
                <button
                  type="button"
                  onClick={() => void loadAssets()}
                  className="rounded border px-2.5 py-1 text-xs"
                  style={{ borderColor: "var(--border)", background: "var(--bg)" }}
                >
                  刷新列表
                </button>
              </div>
              {assetMsg && <div className="text-[11px] text-sky-500">{assetMsg}</div>}
            </div>

            {/* Category filter */}
            <div className="flex flex-wrap gap-1 text-[11px]">
              {(["all", "configs", "meshes", "weights", "media", "other"] as const).map((cat) => (
                <button
                  key={cat}
                  type="button"
                  onClick={() => setAssetCategory(cat)}
                  className="rounded border px-2 py-0.5"
                  style={{
                    borderColor: assetCategory === cat ? "var(--accent)" : "var(--border)",
                    background: assetCategory === cat ? "var(--bg-selected)" : "var(--bg-panel)",
                  }}
                >
                  {cat === "all" ? `全部 (${assets.length})` : cat}
                </button>
              ))}
            </div>

            {filteredAssets.length === 0 ? (
              <div
                className="rounded border p-4 text-center"
                style={{ borderColor: "var(--border)", color: "var(--text-muted)" }}
              >
                当前分类下暂无资产。可直接拖入文件到上方，或拖入左侧对话框（会自动归档到这里）。
              </div>
            ) : (
              <div className="flex flex-col gap-2">
                {filteredAssets.map((a) => {
                  const isPicked = selectedAssetIds.includes(a.assetId);
                  const isHighlighted = highlightAssetId === a.assetId;
                  return (
                    <div
                      key={a.assetId}
                      className="flex flex-col gap-1.5 rounded-lg border p-2.5"
                      style={{
                        borderColor: isHighlighted || isPicked ? "var(--accent)" : "var(--border)",
                        background: "var(--bg-panel)",
                      }}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="truncate font-mono font-semibold">{a.name}</div>
                          <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                            {a.relativePath} · {formatBytes(a.sizeBytes)} · {a.summary.kind}
                          </div>
                        </div>
                        <span className="rounded border px-1.5 py-0.5 font-mono text-[10px]" style={{ borderColor: "var(--border)" }}>
                          {a.category}
                        </span>
                      </div>
                      <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        {a.summary.summaryText}
                      </div>
                      <div className="flex flex-wrap gap-1.5 pt-1">
                        {onOpenFile && (
                          <button
                            type="button"
                            onClick={() => onOpenFile(a.localPath, a.name)}
                            className="rounded border px-2 py-0.5 text-[11px]"
                            style={{ borderColor: "var(--border)", background: "var(--bg)" }}
                          >
                            打开原文件
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={async () => {
                            const lowerName = a.name.toLowerCase();
                            if (lowerName.endsWith(".yaml") || lowerName.endsWith(".yml")) {
                              try {
                                const r = await fetch(
                                  `/api/pcagent/assets?assetId=${encodeURIComponent(a.assetId)}&includeContent=1`,
                                );
                                const data = await r.json();
                                if (r.ok && typeof data.content === "string") {
                                  setCustomYaml(data.content);
                                  setCustomCaseName(a.name.replace(/\.(ya?ml)$/i, ""));
                                  setRunActionMsg(`已将配置 ${a.name} 载入自定义 YAML 编辑器`);
                                }
                              } catch {
                                // non-fatal
                              }
                            } else if (lowerName.endsWith(".pt") || lowerName.endsWith(".pth")) {
                              setSelectedAssetIds((prev) => (prev.includes(a.assetId) ? prev : [...prev, a.assetId]));
                              setCustomWeightsPath(`inputs/${a.name}`);
                              setRunActionMsg(`已绑定自定义权重 ${a.name}（提交时自动上传并映射到远端 inputs/）`);
                            } else {
                              setSelectedAssetIds((prev) =>
                                prev.includes(a.assetId) ? prev.filter((id) => id !== a.assetId) : [...prev, a.assetId],
                              );
                            }
                            setLaunchMode("custom");
                            setTab("compute");
                          }}
                          className="rounded border px-2 py-0.5 text-[11px]"
                          style={{
                            borderColor: isPicked ? "var(--accent)" : "var(--border)",
                            background: isPicked ? "var(--bg-selected)" : "var(--bg)",
                          }}
                        >
                          {isPicked ? "已选作仿真输入" : "用于仿真"}
                        </button>
                        {onSendToModel && (
                          <button
                            type="button"
                            onClick={() =>
                              onSendToModel(
                                `请使用工作区资产 ${a.name}（路径：${a.localPath}，类型：${a.summary.kind}）帮我准备 NeDO 配置并在空闲 GPU 上运行仿真，完成后在工作台打开结果。`,
                                "send",
                              )
                            }
                            className="rounded bg-sky-600 px-2 py-0.5 text-[11px] font-medium text-white hover:bg-sky-500"
                          >
                            交给模型仿真
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleDeleteAsset(a.assetId)}
                          className="ml-auto rounded border border-rose-500/40 px-2 py-0.5 text-[11px] text-rose-500"
                        >
                          移除
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
              </>
            )}
          </div>
        )}

        {tab === "runs" && (
          <div className="flex flex-col gap-3">
            <div className="flex items-center justify-between">
              <span className="font-medium">NeDO Runs（统一存放在 pcagent_workspace/runs/）</span>
              <button
                type="button"
                onClick={() => {
                  void loadRuns();
                  if (selectedRunId) void refreshRunDetail(selectedRunId, true);
                }}
                className="rounded border px-2 py-1 text-[11px]"
                style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
              >
                刷新远端状态
              </button>
            </div>

            {runs.length === 0 ? (
              <div
                className="rounded border p-4 text-center"
                style={{ borderColor: "var(--border)", color: "var(--text-muted)" }}
              >
                暂无 NeDO Run。可在“算力 & 仿真”直接提交，或在左侧对话框要求模型运行。
              </div>
            ) : (
              <div className="flex max-h-40 flex-col gap-1.5 overflow-y-auto">
                {runs.map((r) => (
                  <button
                    key={r.runId}
                    type="button"
                    onClick={() => setSelectedRunId(r.runId)}
                    className="flex items-center justify-between rounded border px-2.5 py-2 text-left"
                    style={{
                      borderColor: selectedRunId === r.runId ? "var(--accent)" : "var(--border)",
                      background: selectedRunId === r.runId ? "var(--bg-selected)" : "var(--bg-panel)",
                    }}
                  >
                    <div>
                      <div className="font-mono font-medium">{r.runId}</div>
                      <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        {r.sshAlias} · GPU {r.gpuId} · PID {r.remotePid ?? "?"}
                      </div>
                    </div>
                    <span className={`rounded border px-2 py-0.5 text-[10px] font-semibold ${badgeClass(r.status)}`}>
                      {r.status}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {selectedRun && (
              <div
                className="flex flex-col gap-3 rounded-lg border p-3"
                style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate font-mono text-xs font-semibold">{selectedRun.runId}</div>
                    <div className="truncate text-[11px]" style={{ color: "var(--text-muted)" }}>
                      本地：{selectedRun.localRunDir}
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {selectedRun.status === "running" && (
                      <button
                        type="button"
                        onClick={() => void handleRunAction(selectedRun.runId, "cancel")}
                        className="rounded border border-rose-500/50 bg-rose-500/15 px-2.5 py-1 text-[11px] text-rose-500"
                      >
                        安全取消 (PID {selectedRun.remotePid})
                      </button>
                    )}
                    {(selectedRun.kind === "infer" || selectedRun.kind === "calibrate") && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setShowVideo(false);
                            setTab("viewer");
                          }}
                          className="rounded bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-500"
                        >
                          3D 回放
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setShowVideo(true);
                            setVideoBust((v) => v + 1);
                            setTab("viewer");
                          }}
                          className="rounded border px-2.5 py-1 text-[11px]"
                          style={{ borderColor: "var(--border)", background: "var(--bg)" }}
                        >
                          播放 MP4
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleRunAction(selectedRun.runId, "render")}
                          className="rounded border px-2.5 py-1 text-[11px]"
                          style={{ borderColor: "var(--border)", background: "var(--bg)" }}
                        >
                          重新渲染 MP4
                        </button>
                      </>
                    )}
                    {onSendToModel && (
                      <button
                        type="button"
                        onClick={() =>
                          onSendToModel(
                            `请分析 Run ${selectedRun.runId}（状态：${selectedRun.status}，体检摘要：${selectedRun.diagnostics?.summary ?? "待诊断"}），检查配置与数值稳定性并给出下一步优化建议。`,
                            "send",
                          )
                        }
                        className="rounded border px-2.5 py-1 text-[11px] font-medium"
                        style={{ borderColor: "var(--accent)", background: "var(--bg)" }}
                      >
                        让模型分析/调参
                      </button>
                    )}
                    <a
                      href={`/api/pcagent/runs/${encodeURIComponent(selectedRun.runId)}/export`}
                      className="rounded border px-2.5 py-1 text-[11px]"
                      style={{ borderColor: "var(--border)", background: "var(--bg)" }}
                    >
                      导出 ZIP
                    </a>
                  </div>
                </div>

                {/* Artifacts file list with direct open / sync / playback */}
                <div className="flex flex-col gap-1">
                  <div className="font-medium">本地文件与仿真产物</div>
                  <div className="flex flex-col gap-1">
                    {selectedRun.artifacts.map((art) => (
                      <div
                        key={art.name}
                        className="flex flex-wrap items-center justify-between gap-2 rounded border px-2 py-1.5 text-[11px]"
                        style={{ borderColor: "var(--border)", background: "var(--bg)" }}
                      >
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-medium">{art.name}</span>
                          <span style={{ color: "var(--text-muted)" }}>{formatBytes(art.sizeBytes)}</span>
                          <span
                            className={`rounded border px-1.5 py-0.5 text-[10px] ${
                              art.cached ? badgeClass("ok") : badgeClass("warn")
                            }`}
                          >
                            {art.cached ? "已拉到本地" : "仅在远端"}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          {art.cached && art.localPath && isTextEditableArtifact(art) && onOpenFile && (
                            <button
                              type="button"
                              onClick={() => onOpenFile(art.localPath!, art.name)}
                              className="rounded border px-2 py-0.5"
                              style={{ borderColor: "var(--border)" }}
                            >
                              打开原文件
                            </button>
                          )}
                          {art.kind === "rollout_npz" && (
                            <button
                              type="button"
                              onClick={() => {
                                setShowVideo(false);
                                setTab("viewer");
                              }}
                              className="rounded bg-sky-600 px-2 py-0.5 text-white"
                            >
                              3D 交互查看
                            </button>
                          )}
                          {art.kind === "rollout_mp4" && (
                            <button
                              type="button"
                              onClick={() => {
                                setShowVideo(true);
                                setVideoBust((v) => v + 1);
                                setTab("viewer");
                              }}
                              className="rounded border px-2 py-0.5"
                              style={{ borderColor: "var(--accent)" }}
                            >
                              播放视频
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleRunAction(selectedRun.runId, "sync", art.name)}
                            className="rounded border px-2 py-0.5"
                            style={{ borderColor: "var(--border)" }}
                          >
                            {art.cached ? "重新同步" : "拉取到本地"}
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>

                {runActionMsg && <p className="text-[11px] text-sky-500">{runActionMsg}</p>}

                {selectedRun.kind === "calibrate" && selectedRun.calibration && (
                  <div
                    className="flex flex-col gap-2 rounded-lg border p-2.5"
                    style={{ borderColor: "var(--border)", background: "var(--bg)" }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium">
                        CMA-ES 参数校准对比 ({selectedRun.calibration.optimizer} · {selectedRun.calibration.validationMode})
                      </span>
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${badgeClass(selectedRun.calibration.acceptancePassed ? "PASS" : "FAIL")}`}
                      >
                        {selectedRun.calibration.acceptancePassed ? "验收通过" : "未通过验收 (failed_validation)"}
                      </span>
                    </div>
                    <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
                      <div className="rounded border p-2" style={{ borderColor: "var(--border)" }}>
                        <div className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                          先验基线 (Prior Baseline)
                        </div>
                        <div>Chamfer: {selectedRun.calibration.priorBaseline.chamferMm.toFixed(2)} mm</div>
                        <div>RMSE: {selectedRun.calibration.priorBaseline.trackedRmseMm.toFixed(2)} mm</div>
                        <div>Obj: {selectedRun.calibration.priorBaseline.objective.toFixed(2)} mm</div>
                      </div>
                      <div className="rounded border p-2" style={{ borderColor: "var(--accent)" }}>
                        <div className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                          最优校准 (Calibrated Best)
                        </div>
                        <div>Chamfer: {selectedRun.calibration.bestCandidate.chamferMm.toFixed(2)} mm</div>
                        <div>RMSE: {selectedRun.calibration.bestCandidate.trackedRmseMm.toFixed(2)} mm</div>
                        <div>Obj: {selectedRun.calibration.bestCandidate.objective.toFixed(2)} mm</div>
                      </div>
                    </div>
                    {selectedRun.calibration.promotedModelId && (
                      <div className="font-mono text-[11px] text-emerald-500">
                        已自动登记 optimized 模型：{selectedRun.calibration.promotedModelId}
                      </div>
                    )}
                    {selectedRun.calibration.rejectionReasons.length > 0 && (
                      <div className="text-[11px] text-rose-500">
                        拒收原因：{selectedRun.calibration.rejectionReasons.join("；")}
                      </div>
                    )}
                  </div>
                )}

                <div className="grid grid-cols-1 gap-2">
                  <MetricSparkline title="CMA-ES Chamfer Distance (mm)" points={calibChamferPoints} color="var(--success)" />
                  <MetricSparkline title="CMA-ES Tracked RMSE (mm)" points={calibRmsePoints} color="#06b6d4" />
                  <MetricSparkline title="edge_p99 (拉伸畸变)" points={inferEdgePoints} color="#38bdf8" />
                  <MetricSparkline title="body_max_depth_mm (穿透深度)" points={inferDepthPoints} color="var(--warning)" />
                  <MetricSparkline title="train loss" points={trainLossPoints} color="#a78bfa" />
                </div>

                {selectedRun.diagnostics && (
                  <div className="flex flex-col gap-1.5">
                    <div className="font-medium">数值体检卡片</div>
                    {selectedRun.diagnostics.cards.map((card: DiagnosticCard) => (
                      <div key={card.id} className={`rounded border p-2 ${badgeClass(card.severity)}`}>
                        <div className="flex items-center justify-between gap-2 font-medium">
                          <span>{card.title}</span>
                          <span className="font-mono text-[10px]">
                            {card.metric}: {card.observed}
                          </span>
                        </div>
                        <div className="mt-1 flex items-center justify-between gap-2">
                          <p className="text-[11px] opacity-90">{card.recommendation}</p>
                          {card.severity !== "ok" && onSendToModel && (
                            <button
                              type="button"
                              onClick={() =>
                                onSendToModel(
                                  `Run ${selectedRun.runId} 体检出现 [${card.severity}] ${card.title}（${card.metric}=${card.observed}，阈值 ${card.threshold}）。请按 NeDO 调参树调整配置并重新提交一次推理。`,
                                  "send",
                                )
                              }
                              className="shrink-0 rounded border px-2 py-0.5 text-[10px] font-medium"
                              style={{ borderColor: "currentColor" }}
                            >
                              让模型修复
                            </button>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {logTail && (
                  <details className="rounded border p-2" style={{ borderColor: "var(--border)", background: "var(--bg)" }}>
                    <summary className="cursor-pointer text-[11px]" style={{ color: "var(--text-muted)" }}>
                      远端日志尾部
                    </summary>
                    <pre className="mt-2 max-h-40 overflow-auto font-mono text-[11px]">{logTail}</pre>
                  </details>
                )}
              </div>
            )}
          </div>
        )}

        {tab === "viewer" && (
          <div className="flex flex-col gap-3">
            {inferRuns.length === 0 ? (
              <div
                className="rounded border p-4 text-center"
                style={{ borderColor: "var(--border)", color: "var(--text-muted)" }}
              >
                暂无可回放的推理（infer）Run。
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <select
                    value={
                      selectedRun && (selectedRun.kind === "infer" || selectedRun.kind === "calibrate")
                        ? selectedRun.runId
                        : inferRuns[0].runId
                    }
                    onChange={(e) => setSelectedRunId(e.target.value)}
                    className="flex-1 rounded border px-2 py-1 font-mono text-xs"
                    style={{ borderColor: "var(--border)", background: "var(--bg-panel)", color: "var(--text)" }}
                  >
                    {inferRuns.map((r) => (
                      <option key={r.runId} value={r.runId}>
                        {r.runId} ({r.status})
                      </option>
                    ))}
                  </select>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => {
                        setShowVideo((v) => !v);
                        setVideoBust((b) => b + 1);
                      }}
                      className="rounded border px-2.5 py-1 text-[11px]"
                      style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
                    >
                      {showVideo ? "隐藏 MP4" : "播放 rollout.mp4"}
                    </button>
                    {selectedRun &&
                      onOpenFile &&
                      selectedRun.artifacts.find((a) => a.name === "plan.yaml" && a.cached && a.localPath) && (
                        <button
                          type="button"
                          onClick={() => {
                            const art = selectedRun.artifacts.find((a) => a.name === "plan.yaml");
                            if (art?.localPath) onOpenFile(art.localPath, "plan.yaml");
                          }}
                          className="rounded border px-2.5 py-1 text-[11px]"
                          style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
                        >
                          打开 plan.yaml
                        </button>
                      )}
                  </div>
                </div>

                {(() => {
                  const activeInfer =
                    selectedRun && (selectedRun.kind === "infer" || selectedRun.kind === "calibrate")
                      ? selectedRun
                      : inferRuns[0];
                  return (
                    <>
                      <PcagentRolloutViewer runId={activeInfer.runId} />
                      {showVideo && (
                        <div
                          className="rounded-lg border p-2"
                          style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
                        >
                          <div className="mb-1 flex items-center justify-between text-[11px]" style={{ color: "var(--text-muted)" }}>
                            <span>渲染视频 (rollout.mp4)</span>
                            <a
                              href={`/api/pcagent/runs/${encodeURIComponent(activeInfer.runId)}/video`}
                              target="_blank"
                              rel="noreferrer"
                              className="underline"
                            >
                              新标签页打开
                            </a>
                          </div>
                          <video
                            key={`${activeInfer.runId}:${videoBust}`}
                            controls
                            loop
                            autoPlay
                            muted
                            className="w-full rounded bg-black"
                            src={`/api/pcagent/runs/${encodeURIComponent(activeInfer.runId)}/video?v=${videoBust}`}
                          />
                        </div>
                      )}
                    </>
                  );
                })()}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
