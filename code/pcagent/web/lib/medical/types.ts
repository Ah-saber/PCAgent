export type MedicalProvenance = "measured" | "prior" | "predicted" | "optimized";

export type MedicalSliceAxisName = "axial" | "sagittal" | "coronal";

export type MedicalViewLayout = "3d" | "slices" | "quad";

export type MedicalDockTab = "timeline" | "loss" | "tcc";

export interface MedicalLicenseInfo {
  spdxOrName: string;
  usageRestriction: string;
  source?: string;
}

export interface MedicalSliceItem {
  index: number;
  mm: number;
  image: string;
  overlay?: string;
}

export interface MedicalSliceAxis {
  defaultIndex: number;
  totalVoxels: number;
  spacingMm: number;
  items: MedicalSliceItem[];
}

export interface MedicalMeshLayer {
  id: string;
  name: string;
  role: string;
  url: string;
  color: string;
  opacity: number;
  visible: boolean;
  stats?: { vertices: number; faces: number };
}

export interface MedicalVisit {
  visitId: string;
  label: string;
  date?: string;
  day: number;
  usedForCalibration?: boolean;
  roiVolumeCm3?: number;
  measuredTccBillion?: number;
  slices: Partial<Record<MedicalSliceAxisName, MedicalSliceAxis>>;
  meshes: MedicalMeshLayer[];
}

export interface MedicalClinicalEvent {
  id: string;
  day: number;
  endDay?: number;
  type: "radiotherapy" | "chemotherapy" | "surgery" | "other";
  label: string;
  summary?: string;
}

export interface MedicalParameter {
  key: string;
  label: string;
  unit: string;
  value: number;
  priorValue?: number;
  provenance: MedicalProvenance;
  bounds?: [number, number];
}

export interface MedicalLossPoint {
  iteration: number;
  loss: number;
}

export interface MedicalTccPoint {
  day: number;
  value: number;
}

export interface MedicalTccSeries {
  id: string;
  label: string;
  color: string;
  style: "solid" | "dashed" | "points";
  points: MedicalTccPoint[];
}

export interface MedicalCurves {
  calibrationLoss: MedicalLossPoint[];
  tccUnit: string;
  tccSeries: MedicalTccSeries[];
}

export interface MedicalScalarField {
  name: string;
  unit: string;
  min: number;
  max: number;
  palette: "inferno" | "viridis" | "plasma" | "coolwarm";
}

export interface MedicalCaseManifest {
  schemaVersion: string;
  caseId: string;
  title: string;
  subtitle?: string;
  modality: string;
  solver?: string;
  volumeShape?: [number, number, number];
  spacingMm?: [number, number, number];
  calibrationVisits?: number;
  calibrationEndDay?: number;
  defaultVisitIndex: number;
  license: MedicalLicenseInfo;
  disclaimer: string;
  scalarField?: MedicalScalarField;
  visits: MedicalVisit[];
  events: MedicalClinicalEvent[];
  parameters: MedicalParameter[];
  curves: MedicalCurves;
  exportedAt?: string;
}

export interface MedicalCaseSummary {
  caseId: string;
  title: string;
  subtitle?: string;
  modality: string;
  visitCount: number;
  usageRestriction: string;
  exportedAt?: string;
}

export function buildMedicalAssetUrl(caseId: string, relativePath: string): string {
  return `/api/pcagent/medical?caseId=${encodeURIComponent(caseId)}&asset=${encodeURIComponent(relativePath)}`;
}

export function medicalManifestPath(caseId: string): string {
  return `pcagent_workspace/medical/${caseId}/manifest.json`;
}

export function formatMedicalCaseSummary(manifest: MedicalCaseManifest): string {
  const parts = [
    `病例 ${manifest.caseId}：${manifest.title}${manifest.subtitle ? `（${manifest.subtitle}）` : ""}`,
    `模态 ${manifest.modality}${manifest.solver ? `，求解器 ${manifest.solver}` : ""}`,
    manifest.volumeShape && manifest.spacingMm
      ? `体数据 ${manifest.volumeShape.join("×")} 体素（间距 ${manifest.spacingMm.join("×")} mm）`
      : "",
    `共 ${manifest.visits.length} 次访视${
      manifest.calibrationVisits
        ? `（前 ${manifest.calibrationVisits} 次至 Day ${manifest.calibrationEndDay ?? "—"} 用于校准）`
        : ""
    }`,
    `清单文件 ${medicalManifestPath(manifest.caseId)}`,
    `仅限科研展示，非临床诊断（${manifest.license.usageRestriction}）`,
  ];
  return parts.filter(Boolean).join("。");
}

export function formatMedicalVisitMetrics(manifest: MedicalCaseManifest, visit: MedicalVisit): string {
  const parts = [
    `当前访视 ${visit.label}（Day ${visit.day}${visit.date ? `，${visit.date}` : ""}${visit.usedForCalibration ? "，校准期" : ""}）`,
    typeof visit.roiVolumeCm3 === "number" ? `增强病灶 ROI 体积 ${visit.roiVolumeCm3.toFixed(1)} cm³` : "",
    typeof visit.measuredTccBillion === "number"
      ? `实测 TCC ${visit.measuredTccBillion.toFixed(1)} ${manifest.curves.tccUnit}`
      : "",
  ];
  return parts.filter(Boolean).join("。");
}
