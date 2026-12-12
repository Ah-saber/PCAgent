export type ReadinessStatus = "PASS" | "WARN" | "FAIL";
export type DiagnosticSeverity = "ok" | "warn" | "critical";
export type RunKind = "infer" | "render" | "train" | "prepare_data";
export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled";
export type ApprovalStatus = "pending" | "approved" | "rejected" | "timed_out";

export interface ComputeTarget {
  id: string;
  name: string;
  sshAlias: string;
  host?: string;
  port?: number;
  username?: string;
  identityFile?: string;
  remoteWorkRoot: string;
  remoteNedoDir: string;
  condaBin?: string;
  condaEnv?: string;
  pythonBin?: string;
  defaultGpuId: number;
  gpuCountHint?: number;
  description?: string;
  builtin?: boolean;
}

export interface GpuProcessInfo {
  pid: number;
  processName: string;
  usedMemoryMiB: number;
}

export interface GpuDeviceInfo {
  index: number;
  name: string;
  computeCap: string;
  driverVersion: string;
  memoryTotalMiB: number;
  memoryUsedMiB: number;
  memoryFreeMiB: number;
  utilizationPct: number;
  processes: GpuProcessInfo[];
}

export interface PreflightCheckItem {
  id: string;
  tier: "ready_infer" | "ready_render" | "ready_train" | "general";
  severity: ReadinessStatus;
  message: string;
  evidence?: string;
  hint?: string;
}

export interface PreflightReport {
  targetId: string;
  sshAlias: string;
  checkedAt: string;
  gpuId: number;
  gpus: GpuDeviceInfo[];
  readiness: {
    ready_infer: ReadinessStatus;
    ready_render: ReadinessStatus;
    ready_train: ReadinessStatus;
  };
  checks: PreflightCheckItem[];
  resolvedPython?: string;
  resolvedNedoDir?: string;
}

export interface ApprovalRequest {
  id: string;
  targetId: string;
  sshAlias: string;
  cwd: string;
  command: string;
  reason: string;
  createdAt: string;
  status: ApprovalStatus;
  decidedAt?: string;
  decisionNote?: string;
}

export interface AssetSummary {
  fileName: string;
  localPath: string;
  sizeBytes: number;
  kind: "nedo_garment_npz" | "nedo_body_npz" | "nedo_tet_npz" | "nedo_rollout_npz" | "generic_npz" | "nedo_yaml" | "torch_checkpoint" | "unknown";
  valid: boolean;
  summaryText: string;
  metadata: Record<string, unknown>;
  warnings: string[];
}

export interface DiagnosticCard {
  id: string;
  severity: DiagnosticSeverity;
  title: string;
  metric: string;
  observed: string;
  threshold: string;
  source: string;
  recommendation: string;
}

export interface DiagnosticReport {
  runId: string;
  kind: RunKind;
  overall: DiagnosticSeverity;
  generatedAt: string;
  summary: string;
  stats: Record<string, number | string | null>;
  cards: DiagnosticCard[];
}

export interface NedoArtifactRecord {
  name: string;
  remotePath: string;
  localPath?: string;
  sizeBytes?: number;
  cached: boolean;
  kind: "config" | "metrics" | "result" | "rollout_npz" | "rollout_mp4" | "checkpoint" | "weights" | "log" | "other";
}

export interface NedoRunRecord {
  runId: string;
  kind: RunKind;
  targetId: string;
  sshAlias: string;
  gpuId: number;
  caseName: string;
  status: RunStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  remoteRunDir: string;
  localRunDir: string;
  remotePid?: number;
  tmuxSession?: string;
  configPath?: string;
  weightsPath?: string;
  resumeFrom?: string;
  parentRunId?: string;
  producedWeights?: string[];
  exitCode?: number | null;
  error?: string;
  lastMetricsLine?: Record<string, unknown>;
  artifacts: NedoArtifactRecord[];
  diagnostics?: DiagnosticReport;
}

export interface RegisteredWeight {
  id: string;
  label: string;
  targetId: string;
  remotePath: string;
  sourceRunId?: string;
  step?: number;
  createdAt: string;
}

export type WorkspaceAssetCategory = "configs" | "meshes" | "weights" | "media" | "other";

export interface WorkspaceAssetRecord {
  assetId: string;
  name: string;
  category: WorkspaceAssetCategory;
  solver: string;
  relativePath: string;
  localPath: string;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  source: "workbench_upload" | "chat_drop" | "agent_register" | "run_output";
  tags: string[];
  summary: AssetSummary;
}

export interface WorkspaceSpec {
  schemaVersion: "pcagent.workspace/v1";
  rootDir: string;
  assetsDir: string;
  runsDir: string;
  manifestFiles: {
    workspace: string;
    assets: string;
    runsIndex: string;
    weights: string;
    targets: string;
  };
}

export type WorkbenchTabKey = "compute" | "assets" | "runs" | "viewer";

export type WorkbenchCommandAction =
  | "open_workbench"
  | "show_run"
  | "show_viewer"
  | "show_video"
  | "show_assets"
  | "open_file"
  | "runs_updated"
  | "assets_updated";

export interface WorkbenchCommandEvent {
  seq: number;
  timestamp: string;
  action: WorkbenchCommandAction;
  tab?: WorkbenchTabKey;
  runId?: string;
  assetId?: string;
  filePath?: string;
  fileName?: string;
  showVideo?: boolean;
  message?: string;
}
