import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, relative, resolve, win32 } from "node:path";
import type {
  MedicalCaseManifest,
  MedicalCaseSummary,
  MedicalClinicalEvent,
  MedicalMeshLayer,
  MedicalParameter,
  MedicalProvenance,
  MedicalScalarField,
  MedicalSliceAxis,
  MedicalSliceAxisName,
  MedicalSliceItem,
  MedicalTccSeries,
  MedicalVisit,
} from "./types.ts";

const CASE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/;
const ALLOWED_PROVENANCE = new Set<MedicalProvenance>(["measured", "prior", "predicted", "optimized"]);
const ALLOWED_EVENT_TYPES = new Set(["radiotherapy", "chemotherapy", "surgery", "other"]);
const ALLOWED_PALETTES = new Set(["inferno", "viridis", "plasma", "coolwarm"]);
const ALLOWED_SERIES_STYLES = new Set(["solid", "dashed", "points"]);
const AXES: MedicalSliceAxisName[] = ["axial", "sagittal", "coronal"];

export const MEDICAL_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".glb": "model/gltf-binary",
  ".json": "application/json; charset=utf-8",
};

const DEFAULT_DISCLAIMER =
  "仅限科研与教学展示，不可用于临床诊断或治疗决策。";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value.trim() : fallback;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function isSafeRelativeAssetPath(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  if (isAbsolute(trimmed) || win32.isAbsolute(trimmed) || /^[a-zA-Z]:/.test(trimmed)) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("\\")) return false;
  const normalized = trimmed.replaceAll("\\", "/");
  const segments = normalized.split("/");
  return segments.every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function normalizeRelativeAssetPath(raw: string): string {
  return raw.trim().replaceAll("\\", "/");
}

function isStrictlyInside(rootReal: string, candidateReal: string): boolean {
  const rel = relative(rootReal, candidateReal);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel) && !win32.isAbsolute(rel);
}

function parseSliceAxis(raw: unknown): MedicalSliceAxis | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.items)) return undefined;
  const items: MedicalSliceItem[] = [];
  for (const entry of raw.items) {
    if (!isRecord(entry) || !isSafeRelativeAssetPath(entry.image)) continue;
    const index = asFiniteNumber(entry.index) ?? items.length;
    const mm = asFiniteNumber(entry.mm) ?? index;
    const overlay = isSafeRelativeAssetPath(entry.overlay)
      ? normalizeRelativeAssetPath(entry.overlay)
      : undefined;
    items.push({
      index,
      mm,
      image: normalizeRelativeAssetPath(entry.image),
      ...(overlay ? { overlay } : {}),
    });
  }
  if (items.length === 0) return undefined;
  const rawDefault = asFiniteNumber(raw.defaultIndex) ?? Math.floor(items.length / 2);
  const defaultIndex = Math.max(0, Math.min(items.length - 1, Math.round(rawDefault)));
  return {
    defaultIndex,
    totalVoxels: Math.max(items.length, Math.round(asFiniteNumber(raw.totalVoxels) ?? items.length)),
    spacingMm: asFiniteNumber(raw.spacingMm) ?? 1,
    items,
  };
}

function parseMeshLayer(raw: unknown, idx: number): MedicalMeshLayer | null {
  if (!isRecord(raw) || !isSafeRelativeAssetPath(raw.url)) return null;
  const id = asString(raw.id) || `layer_${idx}`;
  const opacity = asFiniteNumber(raw.opacity) ?? 0.8;
  const stats =
    isRecord(raw.stats) &&
    asFiniteNumber(raw.stats.vertices) !== undefined &&
    asFiniteNumber(raw.stats.faces) !== undefined
      ? {
          vertices: Math.max(0, Math.round(raw.stats.vertices as number)),
          faces: Math.max(0, Math.round(raw.stats.faces as number)),
        }
      : undefined;
  return {
    id,
    name: asString(raw.name) || id,
    role: asString(raw.role) || "mesh",
    url: normalizeRelativeAssetPath(raw.url),
    color: /^#[0-9a-f]{6}$/i.test(asString(raw.color)) ? asString(raw.color) : "#cbd5e1",
    opacity: Math.max(0, Math.min(1, opacity)),
    visible: typeof raw.visible === "boolean" ? raw.visible : true,
    ...(stats ? { stats } : {}),
  };
}

function parseVisit(raw: unknown, idx: number): MedicalVisit | null {
  if (!isRecord(raw)) return null;
  const visitId = asString(raw.visitId) || `v${String(idx + 1).padStart(2, "0")}`;
  const day = asFiniteNumber(raw.day);
  if (day === undefined) return null;

  const slices: Partial<Record<MedicalSliceAxisName, MedicalSliceAxis>> = {};
  if (isRecord(raw.slices)) {
    for (const axis of AXES) {
      const parsed = parseSliceAxis(raw.slices[axis]);
      if (parsed) slices[axis] = parsed;
    }
  }

  const meshes: MedicalMeshLayer[] = Array.isArray(raw.meshes)
    ? raw.meshes.map((m, mi) => parseMeshLayer(m, mi)).filter((m): m is MedicalMeshLayer => m !== null)
    : [];

  return {
    visitId,
    label: asString(raw.label) || `V${idx + 1}`,
    ...(asString(raw.date) ? { date: asString(raw.date) } : {}),
    day,
    ...(typeof raw.usedForCalibration === "boolean" ? { usedForCalibration: raw.usedForCalibration } : {}),
    ...(asFiniteNumber(raw.roiVolumeCm3) !== undefined ? { roiVolumeCm3: raw.roiVolumeCm3 as number } : {}),
    ...(asFiniteNumber(raw.measuredTccBillion) !== undefined
      ? { measuredTccBillion: raw.measuredTccBillion as number }
      : {}),
    slices,
    meshes,
  };
}

function parseEvents(raw: unknown): MedicalClinicalEvent[] {
  if (!Array.isArray(raw)) return [];
  const out: MedicalClinicalEvent[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    if (!isRecord(entry)) continue;
    const day = asFiniteNumber(entry.day);
    if (day === undefined) continue;
    const rawType = asString(entry.type, "other");
    const type = (ALLOWED_EVENT_TYPES.has(rawType) ? rawType : "other") as MedicalClinicalEvent["type"];
    const endDay = asFiniteNumber(entry.endDay);
    out.push({
      id: asString(entry.id) || `evt_${i}`,
      day,
      ...(endDay !== undefined && endDay >= day ? { endDay } : {}),
      type,
      label: asString(entry.label) || type,
      ...(asString(entry.summary) ? { summary: asString(entry.summary) } : {}),
    });
  }
  return out.sort((a, b) => a.day - b.day);
}

function parseParameters(raw: unknown): MedicalParameter[] {
  if (!Array.isArray(raw)) return [];
  const out: MedicalParameter[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const key = asString(entry.key);
    const value = asFiniteNumber(entry.value);
    if (!key || value === undefined) continue;
    const rawProv = asString(entry.provenance) as MedicalProvenance;
    const provenance: MedicalProvenance = ALLOWED_PROVENANCE.has(rawProv) ? rawProv : "prior";
    const priorValue = asFiniteNumber(entry.priorValue);
    const bounds =
      Array.isArray(entry.bounds) &&
      entry.bounds.length === 2 &&
      asFiniteNumber(entry.bounds[0]) !== undefined &&
      asFiniteNumber(entry.bounds[1]) !== undefined
        ? ([entry.bounds[0], entry.bounds[1]] as [number, number])
        : undefined;
    out.push({
      key,
      label: asString(entry.label) || key,
      unit: asString(entry.unit),
      value,
      ...(priorValue !== undefined ? { priorValue } : {}),
      provenance,
      ...(bounds ? { bounds } : {}),
    });
  }
  return out;
}

function parseCurves(raw: unknown): MedicalCaseManifest["curves"] {
  if (!isRecord(raw)) {
    return { calibrationLoss: [], tccUnit: "×10⁹ cells", tccSeries: [] };
  }
  const calibrationLoss = Array.isArray(raw.calibrationLoss)
    ? raw.calibrationLoss
        .filter((p): p is Record<string, unknown> => isRecord(p))
        .map((p, idx) => ({
          iteration: asFiniteNumber(p.iteration) ?? idx,
          loss: asFiniteNumber(p.loss),
        }))
        .filter((p): p is { iteration: number; loss: number } => p.loss !== undefined)
    : [];

  const tccSeries: MedicalTccSeries[] = [];
  if (Array.isArray(raw.tccSeries)) {
    for (let i = 0; i < raw.tccSeries.length; i++) {
      const s = raw.tccSeries[i];
      if (!isRecord(s) || !Array.isArray(s.points)) continue;
      const points = s.points
        .filter((p): p is Record<string, unknown> => isRecord(p))
        .map((p) => ({ day: asFiniteNumber(p.day), value: asFiniteNumber(p.value) }))
        .filter((p): p is { day: number; value: number } => p.day !== undefined && p.value !== undefined);
      if (points.length === 0) continue;
      const rawStyle = asString(s.style, "solid");
      tccSeries.push({
        id: asString(s.id) || `series_${i}`,
        label: asString(s.label) || `Series ${i + 1}`,
        color: /^#[0-9a-f]{6}$/i.test(asString(s.color)) ? asString(s.color) : "#38bdf8",
        style: (ALLOWED_SERIES_STYLES.has(rawStyle) ? rawStyle : "solid") as MedicalTccSeries["style"],
        points,
      });
    }
  }

  return {
    calibrationLoss,
    tccUnit: asString(raw.tccUnit) || "×10⁹ cells",
    tccSeries,
  };
}

function parseScalarField(raw: unknown): MedicalScalarField | undefined {
  if (!isRecord(raw)) return undefined;
  const name = asString(raw.name);
  const min = asFiniteNumber(raw.min);
  const max = asFiniteNumber(raw.max);
  if (!name || min === undefined || max === undefined || max <= min) return undefined;
  const rawPalette = asString(raw.palette, "inferno");
  return {
    name,
    unit: asString(raw.unit),
    min,
    max,
    palette: (ALLOWED_PALETTES.has(rawPalette) ? rawPalette : "inferno") as MedicalScalarField["palette"],
  };
}

export function parseMedicalManifest(raw: unknown, fallbackCaseId: string): MedicalCaseManifest {
  if (!isRecord(raw)) {
    throw new Error("Medical manifest must be a JSON object.");
  }
  const caseId = asString(raw.caseId) || fallbackCaseId;
  if (!CASE_ID_RE.test(caseId)) {
    throw new Error("Invalid medical caseId.");
  }
  if (!Array.isArray(raw.visits)) {
    throw new Error("Medical manifest is missing required visits array.");
  }
  const visits = raw.visits
    .map((v, i) => parseVisit(v, i))
    .filter((v): v is MedicalVisit => v !== null)
    .sort((a, b) => a.day - b.day);
  if (visits.length === 0) {
    throw new Error("Medical manifest contains no valid visits.");
  }

  const lic = isRecord(raw.license) ? raw.license : {};
  const rawDefaultVisit = asFiniteNumber(raw.defaultVisitIndex) ?? 0;
  const defaultVisitIndex = Math.max(0, Math.min(visits.length - 1, Math.round(rawDefaultVisit)));
  const scalarField = parseScalarField(raw.scalarField);

  const volumeShape =
    Array.isArray(raw.volumeShape) &&
    raw.volumeShape.length === 3 &&
    raw.volumeShape.every((n) => asFiniteNumber(n) !== undefined)
      ? ([raw.volumeShape[0], raw.volumeShape[1], raw.volumeShape[2]] as [number, number, number])
      : undefined;

  const spacingMm =
    Array.isArray(raw.spacingMm) &&
    raw.spacingMm.length === 3 &&
    raw.spacingMm.every((n) => asFiniteNumber(n) !== undefined)
      ? ([raw.spacingMm[0], raw.spacingMm[1], raw.spacingMm[2]] as [number, number, number])
      : undefined;

  return {
    schemaVersion: asString(raw.schemaVersion) || "pcagent.medical_bundle/v1",
    caseId,
    title: asString(raw.title) || caseId,
    ...(asString(raw.subtitle) ? { subtitle: asString(raw.subtitle) } : {}),
    modality: asString(raw.modality) || "Medical Imaging",
    ...(asString(raw.solver) ? { solver: asString(raw.solver) } : {}),
    ...(volumeShape ? { volumeShape } : {}),
    ...(spacingMm ? { spacingMm } : {}),
    ...(asFiniteNumber(raw.calibrationVisits) !== undefined
      ? { calibrationVisits: Math.max(0, Math.round(raw.calibrationVisits as number)) }
      : {}),
    ...(asFiniteNumber(raw.calibrationEndDay) !== undefined
      ? { calibrationEndDay: raw.calibrationEndDay as number }
      : {}),
    defaultVisitIndex,
    license: {
      spdxOrName: asString(lic.spdxOrName) || "Restricted Research License",
      usageRestriction: asString(lic.usageRestriction) || "academic-only",
      ...(asString(lic.source) ? { source: asString(lic.source) } : {}),
    },
    disclaimer: asString(raw.disclaimer) || DEFAULT_DISCLAIMER,
    ...(scalarField ? { scalarField } : {}),
    visits,
    events: parseEvents(raw.events),
    parameters: parseParameters(raw.parameters),
    curves: parseCurves(raw.curves),
    ...(asString(raw.exportedAt) ? { exportedAt: asString(raw.exportedAt) } : {}),
  };
}

export interface ResolvedMedicalAsset {
  filePath: string;
  mimeType: string;
  sizeBytes: number;
}

export class MedicalBundleStoreError extends Error {
  readonly status: 400 | 403 | 404 | 422;
  constructor(status: 400 | 403 | 404 | 422, message: string) {
    super(message);
    this.name = "MedicalBundleStoreError";
    this.status = status;
  }
}

export class MedicalBundleStore {
  private readonly medicalRoot: string;

  constructor(workspaceRoot: string, subdir = "medical") {
    this.medicalRoot = resolve(workspaceRoot, subdir);
  }

  private getRootReal(): string | null {
    if (!existsSync(this.medicalRoot)) return null;
    try {
      const st = statSync(this.medicalRoot);
      if (!st.isDirectory()) return null;
      return realpathSync(this.medicalRoot);
    } catch {
      return null;
    }
  }

  private resolveCaseDir(caseId: string): { rootReal: string; caseReal: string } {
    if (!caseId || !CASE_ID_RE.test(caseId)) {
      throw new MedicalBundleStoreError(400, "非法的病例标识 (caseId)。");
    }
    const rootReal = this.getRootReal();
    if (!rootReal) {
      throw new MedicalBundleStoreError(404, "本地工作区尚未同步任何医学展示数据包。");
    }
    const candidate = resolve(rootReal, caseId);
    if (!isStrictlyInside(rootReal, candidate) || !existsSync(candidate)) {
      throw new MedicalBundleStoreError(404, `未找到医学病例：${caseId}`);
    }
    let caseReal: string;
    try {
      caseReal = realpathSync(candidate);
    } catch {
      throw new MedicalBundleStoreError(404, `未找到医学病例：${caseId}`);
    }
    if (!isStrictlyInside(rootReal, caseReal) || !statSync(caseReal).isDirectory()) {
      throw new MedicalBundleStoreError(403, "病例路径超出受控工作区范围。");
    }
    return { rootReal, caseReal };
  }

  listCases(): MedicalCaseSummary[] {
    const rootReal = this.getRootReal();
    if (!rootReal) return [];
    const entries = readdirSync(rootReal, { withFileTypes: true });
    const summaries: MedicalCaseSummary[] = [];
    for (const entry of entries) {
      if (!CASE_ID_RE.test(entry.name)) continue;
      const candidate = resolve(rootReal, entry.name);
      try {
        const realDir = realpathSync(candidate);
        if (!isStrictlyInside(rootReal, realDir) || !statSync(realDir).isDirectory()) continue;
        const manifest = this.loadCaseManifest(entry.name);
        summaries.push({
          caseId: manifest.caseId,
          title: manifest.title,
          ...(manifest.subtitle ? { subtitle: manifest.subtitle } : {}),
          modality: manifest.modality,
          visitCount: manifest.visits.length,
          usageRestriction: manifest.license.usageRestriction,
          ...(manifest.exportedAt ? { exportedAt: manifest.exportedAt } : {}),
        });
      } catch {
        // Skip malformed or unreadable case directories gracefully when listing
      }
    }
    return summaries.sort((a, b) => a.caseId.localeCompare(b.caseId));
  }

  loadCaseManifest(caseId: string): MedicalCaseManifest {
    const { caseReal } = this.resolveCaseDir(caseId);
    const manifestPath = join(caseReal, "manifest.json");
    if (!existsSync(manifestPath)) {
      throw new MedicalBundleStoreError(404, `病例 ${caseId} 缺少 manifest.json。`);
    }
    let realManifest: string;
    try {
      realManifest = realpathSync(manifestPath);
    } catch {
      throw new MedicalBundleStoreError(404, `病例 ${caseId} 缺少 manifest.json。`);
    }
    if (!isStrictlyInside(caseReal, realManifest)) {
      throw new MedicalBundleStoreError(403, "清单文件超出受控病例目录。");
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(readFileSync(realManifest, "utf-8"));
    } catch {
      throw new MedicalBundleStoreError(422, `病例 ${caseId} 的 manifest.json 解析失败。`);
    }
    try {
      return parseMedicalManifest(parsedJson, caseId);
    } catch (err) {
      throw new MedicalBundleStoreError(
        422,
        err instanceof Error ? err.message : `病例 ${caseId} 的清单格式无效。`,
      );
    }
  }

  resolveCaseAsset(caseId: string, relativePath: string): ResolvedMedicalAsset {
    const { caseReal } = this.resolveCaseDir(caseId);
    if (!isSafeRelativeAssetPath(relativePath)) {
      throw new MedicalBundleStoreError(400, "非法的资源相对路径。");
    }
    const normalized = normalizeRelativeAssetPath(relativePath);
    const ext = extname(normalized).toLowerCase();
    const mimeType = MEDICAL_MIME_BY_EXT[ext];
    if (!mimeType) {
      throw new MedicalBundleStoreError(403, `不支持的医学资源文件类型：${ext || "unknown"}`);
    }
    const candidate = resolve(caseReal, normalized);
    if (!isStrictlyInside(caseReal, candidate)) {
      throw new MedicalBundleStoreError(403, "资源路径超出受控病例目录。");
    }
    if (!existsSync(candidate)) {
      throw new MedicalBundleStoreError(404, `未找到资源文件：${normalized}`);
    }
    let realTarget: string;
    let st: ReturnType<typeof statSync>;
    try {
      realTarget = realpathSync(candidate);
      st = statSync(realTarget);
    } catch {
      throw new MedicalBundleStoreError(404, `未找到资源文件：${normalized}`);
    }
    if (!isStrictlyInside(caseReal, realTarget) || !st.isFile()) {
      throw new MedicalBundleStoreError(403, "资源路径存在越界或符号链接逃逸。");
    }
    return { filePath: realTarget, mimeType, sizeBytes: st.size };
  }
}
