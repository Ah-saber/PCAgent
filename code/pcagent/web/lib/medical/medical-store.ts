import { create } from "zustand";
import type { MedicalViewCommand } from "../../../core/src/types";
import type {
  MedicalCaseManifest,
  MedicalCaseSummary,
  MedicalDockTab,
  MedicalSliceAxisName,
  MedicalViewLayout,
} from "./types";

export type MedicalTool = "inspect" | "box_select";

export interface MedicalLayerOverride {
  visible?: boolean;
  opacity?: number;
}

export interface MedicalStoreState {
  cases: MedicalCaseSummary[];
  activeCaseId: string | null;
  manifest: MedicalCaseManifest | null;
  loading: boolean;
  initialized: boolean;
  error: string | null;

  activeVisitIndex: number;
  viewLayout: MedicalViewLayout;
  tool: MedicalTool;
  sliceIndices: Record<MedicalSliceAxisName, number>;
  overlayVisible: boolean;
  overlayOpacity: number;
  sliceContrast: number;
  layerOverrides: Record<string, MedicalLayerOverride>;
  selectedLayerId: string | null;

  dockOpen: boolean;
  dockTab: MedicalDockTab;
  dockHeight: number | null;
  playing: boolean;
  cameraResetNonce: number;

  loadCases: (force?: boolean) => Promise<void>;
  selectCase: (caseId: string) => Promise<void>;
  setActiveVisitIndex: (index: number) => void;
  setViewLayout: (layout: MedicalViewLayout) => void;
  setTool: (tool: MedicalTool) => void;
  setSliceIndex: (axis: MedicalSliceAxisName, index: number) => void;
  setOverlayVisible: (visible: boolean) => void;
  setOverlayOpacity: (opacity: number) => void;
  setSliceContrast: (contrast: number) => void;
  setLayerOverride: (layerId: string, patch: MedicalLayerOverride) => void;
  resetViewSettings: () => void;
  setSelectedLayerId: (layerId: string | null) => void;
  setDockOpen: (open: boolean) => void;
  setDockTab: (tab: MedicalDockTab) => void;
  setDockHeight: (height: number | null) => void;
  setPlaying: (playing: boolean) => void;
  triggerCameraReset: () => void;
  applyViewCommand: (cmd: MedicalViewCommand) => Promise<void>;
}

function clampSliceIndices(
  manifest: MedicalCaseManifest | null,
  visitIndex: number,
  current?: Record<MedicalSliceAxisName, number>,
): Record<MedicalSliceAxisName, number> {
  const visit = manifest?.visits[visitIndex];
  const axes: MedicalSliceAxisName[] = ["axial", "sagittal", "coronal"];
  const next: Record<MedicalSliceAxisName, number> = { axial: 0, sagittal: 0, coronal: 0 };
  for (const ax of axes) {
    const axisData = visit?.slices[ax];
    if (!axisData || axisData.items.length === 0) {
      next[ax] = 0;
    } else if (current) {
      next[ax] = Math.max(0, Math.min(axisData.items.length - 1, current[ax]));
    } else {
      next[ax] = Math.max(0, Math.min(axisData.items.length - 1, axisData.defaultIndex));
    }
  }
  return next;
}

export const useMedicalStore = create<MedicalStoreState>((set, get) => ({
  cases: [],
  activeCaseId: null,
  manifest: null,
  loading: false,
  initialized: false,
  error: null,

  activeVisitIndex: 0,
  viewLayout: "quad",
  tool: "inspect",
  sliceIndices: { axial: 0, sagittal: 0, coronal: 0 },
  overlayVisible: true,
  overlayOpacity: 0.78,
  sliceContrast: 1.08,
  layerOverrides: {},
  selectedLayerId: null,

  dockOpen: true,
  dockTab: "timeline",
  dockHeight: null,
  playing: false,
  cameraResetNonce: 0,

  loadCases: async (force = false) => {
    const state = get();
    if (state.loading) return;
    if (state.initialized && !force) return;
    set({ loading: true, error: null });
    try {
      const res = await fetch("/api/pcagent/medical");
      const data = (await res.json()) as { ok?: boolean; cases?: MedicalCaseSummary[]; error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "无法读取医学病例列表。");
      }
      const cases = Array.isArray(data.cases) ? data.cases : [];
      set({ cases, initialized: true });
      if (cases.length === 0) {
        set({ activeCaseId: null, manifest: null, loading: false, error: null });
        return;
      }
      const targetId =
        state.activeCaseId && cases.some((c) => c.caseId === state.activeCaseId)
          ? state.activeCaseId
          : cases[0].caseId;
      await get().selectCase(targetId);
    } catch (err) {
      set({
        loading: false,
        initialized: true,
        error: err instanceof Error ? err.message : "读取医学病例列表失败。",
      });
    }
  },

  selectCase: async (caseId: string) => {
    set({ loading: true, error: null, activeCaseId: caseId, playing: false });
    try {
      const res = await fetch(`/api/pcagent/medical?caseId=${encodeURIComponent(caseId)}`);
      const data = (await res.json()) as { ok?: boolean; manifest?: MedicalCaseManifest; error?: string };
      if (!res.ok || !data.ok || !data.manifest) {
        throw new Error(data.error || `无法加载病例 ${caseId}。`);
      }
      const manifest = data.manifest;
      const defaultVisit = Math.max(0, Math.min(manifest.visits.length - 1, manifest.defaultVisitIndex));
      set({
        manifest,
        activeCaseId: manifest.caseId,
        activeVisitIndex: defaultVisit,
        sliceIndices: clampSliceIndices(manifest, defaultVisit),
        layerOverrides: {},
        selectedLayerId: null,
        loading: false,
        error: null,
      });
    } catch (err) {
      set({
        manifest: null,
        loading: false,
        error: err instanceof Error ? err.message : "加载病例清单失败。",
      });
    }
  },

  setActiveVisitIndex: (index: number) => {
    const { manifest, sliceIndices } = get();
    if (!manifest || manifest.visits.length === 0) return;
    const clamped = Math.max(0, Math.min(manifest.visits.length - 1, Math.round(index)));
    set({
      activeVisitIndex: clamped,
      sliceIndices: clampSliceIndices(manifest, clamped, sliceIndices),
    });
  },

  setViewLayout: (viewLayout) => set({ viewLayout }),
  setTool: (tool) => set({ tool }),

  setSliceIndex: (axis, index) => {
    const { manifest, activeVisitIndex, sliceIndices } = get();
    const len = manifest?.visits[activeVisitIndex]?.slices[axis]?.items.length ?? 0;
    const clamped = len > 0 ? Math.max(0, Math.min(len - 1, Math.round(index))) : 0;
    if (sliceIndices[axis] === clamped) return;
    set({ sliceIndices: { ...sliceIndices, [axis]: clamped } });
  },

  setOverlayVisible: (overlayVisible) => set({ overlayVisible }),
  setOverlayOpacity: (overlayOpacity) => set({ overlayOpacity: Math.max(0, Math.min(1, overlayOpacity)) }),
  setSliceContrast: (sliceContrast) => set({ sliceContrast: Math.max(0.6, Math.min(1.8, sliceContrast)) }),

  setLayerOverride: (layerId, patch) =>
    set((s) => ({
      layerOverrides: {
        ...s.layerOverrides,
        [layerId]: { ...s.layerOverrides[layerId], ...patch },
      },
    })),

  resetViewSettings: () => {
    const { manifest, activeVisitIndex } = get();
    set({
      layerOverrides: {},
      overlayVisible: true,
      overlayOpacity: 0.78,
      sliceContrast: 1.08,
      sliceIndices: clampSliceIndices(manifest, activeVisitIndex),
      cameraResetNonce: get().cameraResetNonce + 1,
    });
  },

  setSelectedLayerId: (selectedLayerId) => set({ selectedLayerId }),
  setDockOpen: (dockOpen) => set({ dockOpen }),
  setDockTab: (dockTab) => set({ dockTab, dockOpen: true }),
  setDockHeight: (dockHeight) =>
    set({
      dockHeight: dockHeight === null ? null : Math.max(136, Math.min(540, Math.round(dockHeight))),
    }),
  setPlaying: (playing) => set({ playing }),
  triggerCameraReset: () => set((s) => ({ cameraResetNonce: s.cameraResetNonce + 1 })),

  applyViewCommand: async (cmd) => {
    if (!get().manifest || (cmd.caseId && cmd.caseId !== get().activeCaseId)) {
      await get().loadCases(!get().initialized);
      if (cmd.caseId && cmd.caseId !== get().activeCaseId && get().cases.some((c) => c.caseId === cmd.caseId)) {
        await get().selectCase(cmd.caseId);
      }
    }
    const state = get();
    const manifest = state.manifest;
    const patch: Partial<MedicalStoreState> = { playing: false };
    if (cmd.layout) patch.viewLayout = cmd.layout;
    if (cmd.dockTab) {
      patch.dockTab = cmd.dockTab;
      patch.dockOpen = cmd.dockOpen ?? true;
    } else if (typeof cmd.dockOpen === "boolean") {
      patch.dockOpen = cmd.dockOpen;
    }
    if (typeof cmd.overlayVisible === "boolean") patch.overlayVisible = cmd.overlayVisible;
    if (typeof cmd.overlayOpacity === "number" && Number.isFinite(cmd.overlayOpacity)) {
      patch.overlayOpacity = Math.max(0, Math.min(1, cmd.overlayOpacity));
    }
    if (typeof cmd.sliceContrast === "number" && Number.isFinite(cmd.sliceContrast)) {
      patch.sliceContrast = Math.max(0.6, Math.min(1.8, cmd.sliceContrast));
    }

    let nextVisitIdx = state.activeVisitIndex;
    if (manifest && manifest.visits.length > 0) {
      if (cmd.visit !== undefined) {
        if (typeof cmd.visit === "number" && Number.isFinite(cmd.visit)) {
          nextVisitIdx = Math.max(0, Math.min(manifest.visits.length - 1, Math.round(cmd.visit) - 1));
        } else if (typeof cmd.visit === "string") {
          const norm = cmd.visit.trim().toLowerCase();
          const numMatch = norm.match(/^v?0*(\d+)$/);
          const found = manifest.visits.findIndex(
            (v) => v.visitId.toLowerCase() === norm || v.label.toLowerCase() === norm,
          );
          if (found >= 0) nextVisitIdx = found;
          else if (numMatch) {
            nextVisitIdx = Math.max(0, Math.min(manifest.visits.length - 1, Number(numMatch[1]) - 1));
          }
        }
      } else if (typeof cmd.day === "number" && Number.isFinite(cmd.day)) {
        let bestIdx = 0;
        let bestDiff = Infinity;
        manifest.visits.forEach((v, i) => {
          const diff = Math.abs(v.day - cmd.day!);
          if (diff < bestDiff) {
            bestDiff = diff;
            bestIdx = i;
          }
        });
        nextVisitIdx = bestIdx;
      }
      patch.activeVisitIndex = nextVisitIdx;

      const nextSlices = clampSliceIndices(manifest, nextVisitIdx, state.sliceIndices);
      if (cmd.slices) {
        const visit = manifest.visits[nextVisitIdx];
        for (const ax of ["axial", "sagittal", "coronal"] as MedicalSliceAxisName[]) {
          const requested1Based = cmd.slices[ax];
          const axisData = visit?.slices[ax];
          if (typeof requested1Based === "number" && axisData && axisData.items.length > 0) {
            const target0 = requested1Based - 1;
            let bestPos = 0;
            let bestDiff = Infinity;
            axisData.items.forEach((it, pos) => {
              const diff = Math.abs(it.index - target0);
              if (diff < bestDiff) {
                bestDiff = diff;
                bestPos = pos;
              }
            });
            nextSlices[ax] = bestPos;
          }
        }
      }
      patch.sliceIndices = nextSlices;

      if (cmd.layers && cmd.layers.length > 0) {
        const nextOverrides = { ...state.layerOverrides };
        const visitMeshes = manifest.visits[nextVisitIdx]?.meshes ?? [];
        for (const req of cmd.layers) {
          const key = req.id.trim().toLowerCase();
          const matched = visitMeshes.find(
            (m) =>
              m.id.toLowerCase() === key ||
              m.role.toLowerCase() === key ||
              m.name.toLowerCase().includes(key),
          );
          const targetId = matched?.id ?? req.id;
          nextOverrides[targetId] = {
            ...nextOverrides[targetId],
            ...(typeof req.visible === "boolean" ? { visible: req.visible } : {}),
            ...(typeof req.opacity === "number" ? { opacity: Math.max(0.04, Math.min(1, req.opacity)) } : {}),
          };
        }
        patch.layerOverrides = nextOverrides;
      }
    }
    set(patch);
  },
}));
