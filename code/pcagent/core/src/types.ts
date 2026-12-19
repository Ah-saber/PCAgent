export type ReadinessStatus = "PASS" | "WARN" | "FAIL";
export type DiagnosticSeverity = "ok" | "warn" | "critical";
export type RunKind = "infer" | "render" | "train" | "prepare_data" | "calibrate" | "blender";
export type RunStatus = "queued" | "running" | "completed" | "failed" | "cancelled" | "failed_validation";
export type ApprovalStatus = "pending" | "approved" | "rejected" | "timed_out";

export interface RemoteEnvironmentSpec {
  key: string;
  label?: string;
  condaBin?: string;
  condaEnv?: string;
  pythonBin?: string;
  blenderBin?: string;
  repoDir?: string;
  role?: string;
}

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
  /** Optional multi-environment map keyed by capability (e.g. "nedo", "pcagent-inv", "robosimstudio"). */
  environments?: Record<string, RemoteEnvironmentSpec>;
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
  envKey?: string;
  environmentReady?: ReadinessStatus;
  gpus: GpuDeviceInfo[];
  readiness: {
    ready_infer: ReadinessStatus;
    ready_render: ReadinessStatus;
    ready_train: ReadinessStatus;
  };
  checks: PreflightCheckItem[];
  resolvedPython?: string;
  resolvedNedoDir?: string;
  resolvedRepoDir?: string;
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
  kind:
    | "nedo_garment_npz"
    | "nedo_body_npz"
    | "nedo_tet_npz"
    | "nedo_rollout_npz"
    | "obs_tracks_npz"
    | "generic_npz"
    | "npy_array"
    | "nedo_yaml"
    | "torch_checkpoint"
    | "unknown";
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
  kind:
    | "config"
    | "metrics"
    | "result"
    | "rollout_npz"
    | "rollout_mp4"
    | "checkpoint"
    | "weights"
    | "log"
    | "blender_render"
    | "blender_multiview"
    | "glb_asset"
    | "qa_report"
    | "blend_file"
    | "bpy_script"
    | "other";
}

export type CalibrationValidationMode = "full_sequence" | "holdout" | "cross_trajectory";

export interface CalibrationParamSpec {
  name: "edge_ke" | "tri_ke" | "tri_ka" | "friction";
  min: number;
  max: number;
  initial?: number;
}

export interface CalibrationSpec {
  targetId: string;
  gpuId?: number;
  modelId: string;
  observationId?: string;
  /** Local path to 3D observed cloth tracks (.npz or .json). */
  obsTracksPath: string;
  caseName?: string;
  weightsPath?: string;
  params?: CalibrationParamSpec[];
  maxEvals?: number;
  populationSize?: number;
  validationMode?: CalibrationValidationMode;
  holdoutRatio?: number;
  crossTrajectoryPath?: string;
  runIdOverride?: string;
}

export interface CalibrationIterationRecord {
  evalIndex: number;
  generation: number;
  params: Record<string, number>;
  chamferMm: number;
  trackedRmseMm: number;
  objective: number;
  validationChamferMm?: number;
  validationTrackedRmseMm?: number;
  elapsedSeconds: number;
  isBaseline?: boolean;
  isBest?: boolean;
}

export interface CalibrationSummary {
  modelId: string;
  promotedModelId?: string;
  validationMode: CalibrationValidationMode;
  holdoutRatio?: number;
  optimizer: "cmaes" | "powell" | "nelder_mead" | "unknown";
  totalEvals: number;
  priorBaseline: {
    params: Record<string, number>;
    chamferMm: number;
    trackedRmseMm: number;
    objective: number;
  };
  bestCandidate: {
    params: Record<string, number>;
    chamferMm: number;
    trackedRmseMm: number;
    objective: number;
    validationChamferMm?: number;
    validationTrackedRmseMm?: number;
  };
  improvedOverBaseline: boolean;
  diagnosticsPassed: boolean;
  acceptancePassed: boolean;
  rejectionReasons: string[];
  iterations: CalibrationIterationRecord[];
}

export interface BlenderQaSummary {
  ok: boolean;
  objectCount: number;
  meshCount: number;
  lightCount: number;
  cameraCount: number;
  renderEngine?: string;
  device?: string;
  bboxMin?: [number, number, number];
  bboxMax?: [number, number, number];
  warnings: string[];
  issues: string[];
  objects?: Array<{
    name: string;
    type: string;
    vertices?: number;
    faces?: number;
    location?: [number, number, number];
  }>;
}

export interface BlenderRunSummary {
  action: "run_script" | "render_views" | "export_asset" | "scene_qa" | "render_nedo_rollout";
  blenderVersion?: string;
  renderEngine?: string;
  device?: string;
  samples?: number;
  resolution?: [number, number];
  qa?: BlenderQaSummary;
  primaryImagePath?: string;
  multiviewImagePath?: string;
  glbPath?: string;
  mp4Path?: string;
  blendPath?: string;
  scriptPath?: string;
  sourceRunId?: string;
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
  modelId?: string;
  observationId?: string;
  producedWeights?: string[];
  exitCode?: number | null;
  error?: string;
  lastMetricsLine?: Record<string, unknown>;
  artifacts: NedoArtifactRecord[];
  diagnostics?: DiagnosticReport;
  calibration?: CalibrationSummary;
  blender?: BlenderRunSummary;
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

export type PhysicalTaskType = "cloth" | "elastic" | "fluid" | "plastic";
export type ProvenanceKind = "measured" | "prior" | "predicted" | "optimized";
export type ObservationGapSeverity = "hard_gap" | "prior_eligible";

export interface PhysicalParameterEntry {
  value: number;
  unit: string;
  provenance: ProvenanceKind;
  source: string;
  /** Mandatory ISO timestamp whenever provenance === "prior" (Provenance gate). */
  userConfirmedAt?: string;
  confirmedBy?: string;
  bounds?: [number, number];
  note?: string;
}

export interface ClothMeshSpec {
  /** [N, 3] rest vertex positions in meters (Y-up for NeDO). */
  restVertices: number[][];
  /** [F, 3] triangle vertex indices. */
  triangles: number[][];
  /** Optional [N, 3] initial deformed positions (defaults to restVertices). */
  initialPositions?: number[][];
  /** Optional [N, 3] initial velocities (defaults to zeros). */
  initialVelocities?: number[][];
  /** Optional [N] per-vertex component IDs (defaults to zeros). */
  componentIds?: number[];
}

export interface GraspTrackSpec {
  clothVertexId: number;
  /** [T, 3] world-space target coordinates per timestamp. */
  positions: number[][];
}

export interface PhysicalBoundarySpec {
  mode: "free_drop" | "pinned_grasp" | "body_collider" | "container";
  groundHeight?: number;
  upAxis?: "y" | "z";
  timestamps?: number[];
  graspTracks?: GraspTrackSpec[];
  attachmentStiffness?: number;
}

export interface PhysicalModelIR {
  schemaVersion: "pcagent.physical_model/v1";
  modelId: string;
  slug: string;
  version: number;
  taskType: PhysicalTaskType;
  name: string;
  createdAt: string;
  lineage: {
    parentModelId?: string;
    observationId?: string;
    sourceRunId?: string;
    note?: string;
  };
  geometry: {
    discretization: "tri_shell" | "tet_mesh" | "particles" | "point_cloud";
    assetPath?: string;
    mesh?: ClothMeshSpec;
    vertexCount?: number;
    faceCount?: number;
  };
  parameters: Record<string, PhysicalParameterEntry>;
  boundary: PhysicalBoundarySpec;
  solverDefaults?: {
    dt?: number;
    iterations?: number;
    saveStride?: number;
    checkStride?: number;
    holdSeconds?: number;
    baseConfig?: string;
  };
  validationSummary?: {
    valid: boolean;
    checkedAt: string;
    errors: string[];
    warnings: string[];
    calibrationMetrics?: Record<string, number | string>;
  };
}

export interface IRValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  unconfirmedPriorFields: string[];
}

export interface CompiledSolverBundle {
  solver: "nedo" | "robosimstudio_genesis_sph" | "robosimstudio_newton_mpm";
  modelId: string;
  outputDir: string;
  entryConfigPath: string;
  files: Array<{
    name: string;
    path: string;
    sizeBytes: number;
    kind: string;
  }>;
  warnings: string[];
}

export interface ObservationFileEntry {
  relativePath: string;
  sizeBytes: number;
  sha256: string;
}

export interface ObservationModalitySummary {
  rgbCameras: number;
  rgbFrameCount: number;
  rgbVideoFiles: string[];
  depthCameras: number;
  depthFrameCount: number;
  hasCalibration: boolean;
  calibrationFiles: string[];
  hasTracks: boolean;
  trackFiles: string[];
  hasProcessedPcd: boolean;
  processedPcdFiles: string[];
  hasActionTrajectory: boolean;
  actionFiles: string[];
  hasMetadata: boolean;
  measuredMassKg?: number;
  measuredDensity?: number;
  measuredThicknessM?: number;
  fps?: number;
  trackFrameCount?: number;
  resolution?: [number, number];
  totalFiles: number;
  totalBytes: number;
}

export interface ObservationGapItem {
  id: string;
  field: string;
  severity: ObservationGapSeverity;
  title: string;
  physicalRisk: string;
  suggestedResolution: string;
  suggestedPrior?: {
    value: number | string;
    unit?: string;
    basis: string;
  };
}

export interface ObservationConfirmationRecord {
  id: string;
  gapId: string;
  field: string;
  decision: "accept_prior" | "provide_measured" | "acknowledge_gap";
  confirmedAt: string;
  confirmedBy: string;
  value?: number | string;
  unit?: string;
  note?: string;
}

export interface ObservationConfirmedItem {
  gapId: string;
  field: string;
  title: string;
  physicalRisk: string;
  decision: "accept_prior" | "provide_measured" | "acknowledge_gap";
  value?: number | string;
  unit?: string;
  confirmedAt: string;
  confirmedBy: string;
  note?: string;
}

export interface ObservationValidationReport {
  observationId: string;
  taskType: PhysicalTaskType;
  validatedAt: string;
  readyForModeling: boolean;
  blockingGaps: ObservationGapItem[];
  priorEligibleGaps: ObservationGapItem[];
  missingItems: ObservationGapItem[];
  confirmedGapIds: string[];
  confirmedItems: ObservationConfirmedItem[];
  effectiveModalities?: ObservationModalitySummary;
  inspectedTracks?: string[];
  summary: string;
}

export interface ObservationRecord {
  observationId: string;
  name: string;
  taskHint?: PhysicalTaskType;
  sourcePath: string;
  localDir: string;
  rawDir: string;
  readOnly: true;
  createdAt: string;
  bundleSha256: string;
  modalities: ObservationModalitySummary;
  files: ObservationFileEntry[];
  metadata: Record<string, unknown>;
  confirmations: ObservationConfirmationRecord[];
  notes?: string;
}

export interface WorkspaceSpec {
  schemaVersion: "pcagent.workspace/v1";
  rootDir: string;
  observationsDir: string;
  modelsDir: string;
  assetsDir: string;
  runsDir: string;
  manifestFiles: {
    workspace: string;
    observations: string;
    models: string;
    assets: string;
    runsIndex: string;
    weights: string;
    targets: string;
  };
}

export type WorkbenchTabKey = "compute" | "calibrate" | "assets" | "runs" | "viewer";

export type WorkbenchCommandAction =
  | "open_workbench"
  | "edit_scene"
  | "control_medical_view"
  | "show_studio"
  | "load_scene"
  | "focus_object"
  | "show_render"
  | "show_calibration"
  | "show_run"
  | "show_viewer"
  | "show_video"
  | "show_assets"
  | "open_file"
  | "runs_updated"
  | "assets_updated"
  | "observations_updated"
  | "models_updated";

export interface StudioSelectionChip {
  id: string;
  nodeId?: string;
  domain?: "physics" | "medical";
  label: string;
  kind: "object" | "box_select" | "render" | "rollout";
  objectName?: string;
  summary?: string;
  contextPrompt?: string;
}

export interface StudioObjectEdit {
  target: string;
  name?: string;
  color?: string;
  roughness?: number;
  metalness?: number;
  opacity?: number;
  intensity?: number;
  position?: [number, number, number];
  rotation?: [number, number, number];
  scale?: [number, number, number];
}

export interface StudioEditRequest {
  id: string;
  expiresAt: number;
  edits: StudioObjectEdit[];
}

export interface MedicalViewCommand {
  caseId?: string;
  visit?: number | string;
  day?: number;
  layout?: "quad" | "3d" | "slices";
  dockTab?: "timeline" | "tcc" | "loss";
  dockOpen?: boolean;
  overlayVisible?: boolean;
  overlayOpacity?: number;
  sliceContrast?: number;
  slices?: { axial?: number; sagittal?: number; coronal?: number };
  layers?: Array<{ id: string; visible?: boolean; opacity?: number }>;
}

export interface WorkbenchCommandEvent {
  seq: number;
  sceneEdit?: StudioEditRequest;
  medicalView?: MedicalViewCommand;
  timestamp: string;
  action: WorkbenchCommandAction;
  tab?: WorkbenchTabKey;
  runId?: string;
  assetId?: string;
  filePath?: string;
  fileName?: string;
  scenePath?: string;
  objectName?: string;
  imagePath?: string;
  label?: string;
  showVideo?: boolean;
  message?: string;
}
