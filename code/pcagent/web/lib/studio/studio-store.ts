import { create } from "zustand";
import type { StudioSelectionChip } from "../../../core/src/types";

export type StudioMode = "preview" | "edit" | "code";
export type StudioDomainMode = "physics" | "medical";
export type StudioTool = "select" | "box_select" | "translate" | "rotate" | "scale";
export type StudioLeftTab = "agent" | "objects" | "assets";
export type StudioOverlayDrawer = null | "calibrate" | "compute" | "runs" | "mcp";
export type StudioNodeKind = "mesh" | "primitive" | "glb" | "nedo_rollout" | "light" | "camera" | "group";
export type StudioPrimitiveType = "box" | "sphere" | "plane" | "cylinder" | "torus";
export type StudioLightType = "directional" | "point" | "spot";
export type Vec3Tuple = [number, number, number];

export interface StudioMaterialProps {
  color: string;
  roughness: number;
  metalness: number;
  opacity: number;
  wireframe: boolean;
  doubleSide?: boolean;
}

export interface StudioLightProps {
  lightType: StudioLightType;
  color: string;
  intensity: number;
  /** Radius of the light source orb in meters (editor gizmo scale). Defaults to 0.11. */
  size?: number;
  /** Reach/cutoff distance in meters for point/spot lights (point: 24, spot: 30). */
  distance?: number;
  /** Falloff exponent for point/spot lights (point: 1.5, spot: 1.4). */
  decay?: number;
}

export interface StudioCameraProps {
  fov: number;
  near: number;
  far: number;
}

export interface StudioSceneNode {
  id: string;
  name: string;
  kind: StudioNodeKind;
  parentId?: string | null;
  visible: boolean;
  locked: boolean;
  position: Vec3Tuple;
  rotation: Vec3Tuple; // degrees for intuitive editor inspector
  scale: Vec3Tuple;
  primitiveType?: StudioPrimitiveType;
  material?: StudioMaterialProps;
  light?: StudioLightProps;
  camera?: StudioCameraProps;
  /** Workspace-served URL (e.g. /api/pcagent/scenes?file=...) for GLB/GLTF models */
  sourceUrl?: string;
  /** Original absolute or workspace-relative file path on disk */
  sourcePath?: string;
  /** Underlying simulation for a Blender export, distinct from a live rollout. */
  sourceRunId?: string;
  /** Linked NeDO runId when kind === "nedo_rollout" */
  runId?: string;
  /** Linked PhysicalModelIR id when associated with cloth physics */
  modelId?: string;
  meshStats?: { vertices: number; faces: number };
}

export interface StudioRenderItem {
  id: string;
  title: string;
  kind: "render" | "multiview" | "video" | "glb";
  runId?: string;
  filePath: string;
  url: string;
  createdAt?: string;
  resolution?: [number, number];
  engine?: string;
}

export interface StudioSceneDocument {
  schemaVersion: "pcagent.studio_scene/v1";
  id: string;
  name: string;
  versionLabel: string;
  updatedAt: string;
  background: string;
  showGrid: boolean;
  nodes: StudioSceneNode[];
}

export interface StudioSelectionPayload {
  prompt: string;
  images?: File[];
  chips: StudioSelectionChip[];
  mode: "draft" | "send";
}

export interface StudioTimelineState {
  activeRunId: string | null;
  frame: number;
  totalFrames: number;
  playing: boolean;
  speed: number;
  dt: number;
}

export interface StudioCodeState {
  filePath: string | null;
  fileName: string;
  language: "python" | "yaml" | "json";
  content: string;
  dirty: boolean;
}

export interface StudioViewportActions {
  focusObject: (nodeId?: string) => void;
  resetCamera: () => void;
  setCameraPreset: (preset: "perspective" | "front" | "top" | "right") => void;
  exportGlb: () => Promise<void>;
  captureViewportPng: (label?: string) => Promise<File | null>;
}

interface AssetDisplay {
  replaceStarter?: boolean;
  isolate?: boolean;
}

interface HistorySnapshot {
  label: string;
  assetSwitch: boolean;
  bottomDockOpen: boolean;
  timeline: StudioTimelineState;
  nodes: StudioSceneNode[];
  selectedIds: string[];
}

const MAX_HISTORY = 60;

function cloneNodes(nodes: StudioSceneNode[]): StudioSceneNode[] {
  return nodes.map((n) => ({
    ...n,
    position: [...n.position] as Vec3Tuple,
    rotation: [...n.rotation] as Vec3Tuple,
    scale: [...n.scale] as Vec3Tuple,
    ...(n.material ? { material: { ...n.material } } : {}),
    ...(n.light ? { light: { ...n.light } } : {}),
    ...(n.camera ? { camera: { ...n.camera } } : {}),
    ...(n.meshStats ? { meshStats: { ...n.meshStats } } : {}),
  }));
}

function makeId(prefix: string): string {
  return `${prefix}_${Math.random().toString(36).slice(2, 9)}`;
}

export function createDefaultStudioNodes(): StudioSceneNode[] {
  return [
    {
      id: "node_key_light",
      name: "StudioKeyLight",
      kind: "light",
      visible: true,
      locked: false,
      position: [2.8, 4.2, 3.2],
      rotation: [-35, 38, 0],
      scale: [1, 1, 1],
      light: { lightType: "directional", color: "#fff8ee", intensity: 2.2 },
    },
    {
      id: "node_rim_light",
      name: "StudioRimLight",
      kind: "light",
      visible: true,
      locked: false,
      position: [-3.2, 2.4, -2.8],
      rotation: [-20, -135, 0],
      scale: [1, 1, 1],
      light: { lightType: "point", color: "#7db2ff", intensity: 1.4 },
    },
    {
      id: "node_pedestal",
      name: "DisplayPedestal",
      kind: "primitive",
      primitiveType: "cylinder",
      visible: true,
      locked: false,
      position: [0, -0.06, 0],
      rotation: [0, 0, 0],
      scale: [0.85, 0.12, 0.85],
      material: {
        color: "#2a2d36",
        roughness: 0.42,
        metalness: 0.18,
        opacity: 1,
        wireframe: false,
      },
    },
    {
      id: "node_showcase_orb",
      name: "ReferenceSphere",
      kind: "primitive",
      primitiveType: "sphere",
      visible: true,
      locked: false,
      position: [0, 0.34, 0],
      rotation: [0, 0, 0],
      scale: [0.34, 0.34, 0.34],
      material: {
        color: "#5b8def",
        roughness: 0.28,
        metalness: 0.12,
        opacity: 1,
        wireframe: false,
      },
    },
  ];
}

export const DEFAULT_BPY_TEMPLATE = `import bpy
import math

# PCAgent Blender 5.2 LTS headless Cycles script
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "CYCLES"

# Create studio backdrop floor
bpy.ops.mesh.primitive_plane_add(size=8.0, location=(0, 0, 0))
floor = bpy.context.active_object
floor.name = "StudioFloor"
floor_mat = bpy.data.materials.new("FloorMat")
floor_mat.use_nodes = True
floor_mat.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = (0.08, 0.09, 0.11, 1.0)
floor_mat.node_tree.nodes["Principled BSDF"].inputs["Roughness"].default_value = 0.45
floor.data.materials.append(floor_mat)

# Create sculpted hero sphere
bpy.ops.mesh.primitive_uv_sphere_add(segments=64, ring_count=32, radius=0.45, location=(0, 0, 0.45))
hero = bpy.context.active_object
hero.name = "HeroAsset"
bpy.ops.object.shade_smooth()
mat = bpy.data.materials.new("HeroMat")
mat.use_nodes = True
bsdf = mat.node_tree.nodes["Principled BSDF"]
bsdf.inputs["Base Color"].default_value = (0.24, 0.52, 0.94, 1.0)
bsdf.inputs["Roughness"].default_value = 0.22
bsdf.inputs["Metallic"].default_value = 0.15
hero.data.materials.append(mat)

# Key light + camera
bpy.ops.object.light_add(type="AREA", location=(2.2, -2.4, 2.8))
key = bpy.context.active_object
key.name = "KeyLight"
key.data.energy = 260.0
key.data.size = 1.6
key.rotation_euler = (math.radians(52), 0, math.radians(42))

bpy.ops.object.camera_add(location=(1.8, -2.2, 1.25))
cam = bpy.context.active_object
cam.name = "MainCamera"
cam.rotation_euler = (math.radians(68), 0, math.radians(38))
scene.camera = cam
`;

export interface StudioStoreState {
  sceneId: string;
  sceneName: string;
  versionLabel: string;
  background: string;
  showGrid: boolean;
  wireframeAll: boolean;
  mode: StudioMode;
  domainMode: StudioDomainMode;
  physicsInspectorOpen: boolean;
  tool: StudioTool;
  leftTab: StudioLeftTab;
  inspectorOpen: boolean;
  bottomDockOpen: boolean;
  overlayDrawer: StudioOverlayDrawer;
  nodes: StudioSceneNode[];
  selectedIds: string[];
  hoveredId: string | null;
  undoStack: HistorySnapshot[];
  redoStack: HistorySnapshot[];
  timeline: StudioTimelineState;
  renders: StudioRenderItem[];
  activeRenderId: string | null;
  code: StudioCodeState;
  statusBanner: string | null;
  viewportActions: StudioViewportActions | null;

  // Actions
  setMode: (mode: StudioMode) => void;
  setDomainMode: (domainMode: StudioDomainMode) => void;
  setTool: (tool: StudioTool) => void;
  setLeftTab: (tab: StudioLeftTab) => void;
  setInspectorOpen: (open: boolean) => void;
  setBottomDockOpen: (open: boolean) => void;
  setOverlayDrawer: (drawer: StudioOverlayDrawer) => void;
  setShowGrid: (show: boolean) => void;
  setWireframeAll: (wireframe: boolean) => void;
  setBackground: (hex: string) => void;
  setSceneMeta: (patch: { sceneId?: string; sceneName?: string; versionLabel?: string }) => void;
  setStatusBanner: (msg: string | null) => void;
  setHoveredId: (id: string | null) => void;

  selectNodes: (ids: string[]) => void;
  toggleSelectNode: (id: string) => void;
  clearSelection: () => void;

  pushUndoSnapshot: (label: string) => void;
  undo: () => void;
  redo: () => void;

  addPrimitive: (type: StudioPrimitiveType) => StudioSceneNode;
  addLight: (type: StudioLightType) => StudioSceneNode;
  addCamera: () => StudioSceneNode;
  addGlbNode: (opts: { name: string; sourceUrl: string; sourcePath?: string; sourceRunId?: string } & AssetDisplay) => StudioSceneNode;
  addNedoRolloutNode: (opts: { runId: string; name?: string; modelId?: string } & AssetDisplay) => StudioSceneNode;
  removeNode: (id: string) => void;
  duplicateNode: (id: string) => StudioSceneNode | null;
  renameNode: (id: string, name: string) => void;
  toggleNodeVisible: (id: string) => void;
  toggleNodeLocked: (id: string) => void;
  updateNodeTransform: (
    id: string,
    patch: Partial<Pick<StudioSceneNode, "position" | "rotation" | "scale">>,
    commitUndo?: boolean,
  ) => void;
  updateNodeMaterial: (id: string, patch: Partial<StudioMaterialProps>, commitUndo?: boolean) => void;
  updateNodeLight: (id: string, patch: Partial<StudioLightProps>, commitUndo?: boolean) => void;
  updateNodeCamera: (id: string, patch: Partial<StudioCameraProps>, commitUndo?: boolean) => void;
  updateNodeMeshStats: (id: string, stats: { vertices: number; faces: number }, material?: StudioMaterialProps) => void;

  loadSceneDocument: (doc: StudioSceneDocument) => void;
  exportSceneDocument: () => StudioSceneDocument;

  setTimelineState: (patch: Partial<StudioTimelineState>) => void;
  setRenders: (items: StudioRenderItem[]) => void;
  addRenderItem: (item: StudioRenderItem) => void;
  setActiveRenderId: (id: string | null) => void;
  setCodeState: (patch: Partial<StudioCodeState>) => void;
  setViewportActions: (actions: StudioViewportActions | null) => void;
}

export const useStudioStore = create<StudioStoreState>((set, get) => {
  const snapshot = (state: StudioStoreState, label: string, assetSwitch = false): HistorySnapshot => ({
    label,
    assetSwitch,
    bottomDockOpen: state.bottomDockOpen,
    nodes: cloneNodes(state.nodes),
    selectedIds: [...state.selectedIds],
    timeline: { ...state.timeline },
  });

  const pushSnapshot = (label: string, assetSwitch = false) => {
    const state = get();
    const snap = snapshot(state, label, assetSwitch);
    const nextUndo = [...state.undoStack, snap].slice(-MAX_HISTORY);
    set({ undoStack: nextUndo, redoStack: [] });
  };

  const restoreHistory = (direction: "undo" | "redo") => {
    const state = get();
    const from = direction === "undo" ? "undoStack" : "redoStack";
    const to = direction === "undo" ? "redoStack" : "undoStack";
    const previous = state[from].at(-1);
    if (!previous) return;
    const current = snapshot(state, previous.label, previous.assetSwitch);
    set({
      nodes: cloneNodes(previous.nodes),
      selectedIds: [...previous.selectedIds],
      ...(previous.timeline.activeRunId !== state.timeline.activeRunId && {
        timeline: previous.timeline,
        bottomDockOpen: previous.bottomDockOpen,
      }),
      [from]: state[from].slice(0, -1),
      [to]: [...state[to], current].slice(-MAX_HISTORY),
      statusBanner: null,
    });
    // A new file can be many times larger than the previous model.
    if (previous.assetSwitch) state.viewportActions?.focusObject();
  };

  // Opening a file hides other imported models in one undo step. Adding keeps them visible.
  const showAsset = (node: StudioSceneNode, { replaceStarter, isolate }: AssetDisplay) => {
    const state = get();
    const existing = state.nodes.includes(node);
    const nodes = state.nodes
      .filter((n) => !replaceStarter || (n.id !== "node_showcase_orb" && n.id !== "node_pedestal"))
      .map((n) => {
        if (n === node) return n.visible ? n : { ...n, visible: true };
        if (isolate && n.visible && !n.locked && (n.kind === "glb" || n.kind === "nedo_rollout")) {
          return { ...n, visible: false };
        }
        return n;
      });
    if (!existing) nodes.push(node);
    if (!existing || nodes.length !== state.nodes.length || nodes.some((n, i) => n !== state.nodes[i])) {
      pushSnapshot(`载入 ${node.name}`, true);
    }
    const timeline = state.timeline;
    const runId = node.runId;
    const activeHidden = timeline.activeRunId && !nodes.some((n) => n.visible && n.runId === timeline.activeRunId);
    set({
      nodes,
      selectedIds: [node.id],
      ...(runId ? {
        bottomDockOpen: true,
        timeline: { ...timeline, activeRunId: runId, frame: 0, playing: true,
          totalFrames: timeline.activeRunId === runId ? timeline.totalFrames : 0 },
      } : activeHidden ? {
        bottomDockOpen: false,
        timeline: { ...timeline, activeRunId: null, frame: 0, playing: false, totalFrames: 0 },
      } : {}),
    });
    if (existing) state.viewportActions?.focusObject(node.id);
    return nodes.find((n) => n.id === node.id)!;
  };

  return {
    sceneId: "default_studio",
    sceneName: "PCAgent Studio",
    versionLabel: "v3.0",
    background: "#424855",
    showGrid: false,
    wireframeAll: false,
    mode: "edit",
    domainMode: "physics",
    physicsInspectorOpen: false,
    tool: "select",
    leftTab: "agent",
    inspectorOpen: false,
    bottomDockOpen: false,
    overlayDrawer: null,
    nodes: createDefaultStudioNodes(),
    selectedIds: [],
    hoveredId: null,
    undoStack: [],
    redoStack: [],
    timeline: {
      activeRunId: null,
      frame: 0,
      totalFrames: 0,
      playing: true,
      speed: 1,
      dt: 1 / 30,
    },
    renders: [],
    activeRenderId: null,
    code: {
      filePath: null,
      fileName: "studio_scene.py",
      language: "python",
      content: DEFAULT_BPY_TEMPLATE,
      dirty: false,
    },
    statusBanner: null,
    viewportActions: null,

    setMode: (mode) => set({ mode, overlayDrawer: null, ...(mode !== "edit" && { tool: "select" as const }) }),
    setDomainMode: (domainMode) =>
      set((state) => {
        if (state.domainMode === domainMode) return state;
        if (domainMode === "medical") {
          return {
            domainMode,
            overlayDrawer: null,
            physicsInspectorOpen: state.inspectorOpen,
            inspectorOpen: true,
          };
        }
        return {
          domainMode,
          overlayDrawer: null,
          inspectorOpen: state.physicsInspectorOpen,
        };
      }),
    setTool: (tool) => set({ tool }),
    setLeftTab: (leftTab) => set({ leftTab }),
    setInspectorOpen: (inspectorOpen) => set({ inspectorOpen }),
    setBottomDockOpen: (bottomDockOpen) => set({ bottomDockOpen }),
    setOverlayDrawer: (overlayDrawer) => set({ overlayDrawer }),
    setShowGrid: (showGrid) => set({ showGrid }),
    setWireframeAll: (wireframeAll) => set({ wireframeAll }),
    setBackground: (background) => set({ background }),
    setSceneMeta: (patch) => set((s) => ({ ...s, ...patch })),
    setStatusBanner: (statusBanner) => set({ statusBanner }),
    setHoveredId: (hoveredId) => set({ hoveredId }),

    selectNodes: (ids) => set({ selectedIds: Array.from(new Set(ids)) }),
    toggleSelectNode: (id) =>
      set((s) => ({
        selectedIds: s.selectedIds.includes(id)
          ? s.selectedIds.filter((item) => item !== id)
          : [...s.selectedIds, id],
      })),
    clearSelection: () => set({ selectedIds: [] }),

    pushUndoSnapshot: (label) => pushSnapshot(label),

    undo: () => restoreHistory("undo"),
    redo: () => restoreHistory("redo"),

    addPrimitive: (primitiveType) => {
      pushSnapshot(`Add ${primitiveType}`);
      const count = get().nodes.filter((n) => n.primitiveType === primitiveType).length + 1;
      const labelMap: Record<StudioPrimitiveType, string> = {
        box: "Cube",
        sphere: "Sphere",
        plane: "Plane",
        cylinder: "Cylinder",
        torus: "Torus",
      };
      const node: StudioSceneNode = {
        id: makeId("prim"),
        name: `${labelMap[primitiveType]}_${count}`,
        kind: "primitive",
        primitiveType,
        visible: true,
        locked: false,
        position: [0, primitiveType === "plane" ? 0.01 : 0.45, 0],
        rotation: [0, 0, 0],
        scale: primitiveType === "plane" ? [1.2, 1.2, 1.2] : [0.5, 0.5, 0.5],
        material: {
          color: "#6b8afd",
          roughness: 0.35,
          metalness: 0.1,
          opacity: 1,
          wireframe: false,
        },
      };
      set((s) => ({ nodes: [...s.nodes, node], selectedIds: [node.id] }));
      return node;
    },

    addLight: (lightType) => {
      pushSnapshot(`Add ${lightType} light`);
      const count = get().nodes.filter((n) => n.kind === "light").length + 1;
      const node: StudioSceneNode = {
        id: makeId("light"),
        name: `${lightType[0].toUpperCase()}${lightType.slice(1)}Light_${count}`,
        kind: "light",
        visible: true,
        locked: false,
        position: [2.0, 3.0, 2.0],
        rotation: [-30, 35, 0],
        scale: [1, 1, 1],
        light: {
          lightType,
          color: "#ffffff",
          intensity: lightType === "directional" ? 2.0 : 3.0,
        },
      };
      set((s) => ({ nodes: [...s.nodes, node], selectedIds: [node.id] }));
      return node;
    },

    addCamera: () => {
      pushSnapshot("Add camera");
      const count = get().nodes.filter((n) => n.kind === "camera").length + 1;
      const node: StudioSceneNode = {
        id: makeId("cam"),
        name: `StudioCamera_${count}`,
        kind: "camera",
        visible: true,
        locked: false,
        position: [2.2, 1.4, 2.6],
        rotation: [-18, 40, 0],
        scale: [1, 1, 1],
        camera: { fov: 45, near: 0.05, far: 100 },
      };
      set((s) => ({ nodes: [...s.nodes, node], selectedIds: [node.id] }));
      return node;
    },

    addGlbNode: ({ name, sourceUrl, sourcePath, sourceRunId, ...display }) => {
      const existing = get().nodes.find((n) => n.kind === "glb" && (n.sourceUrl === sourceUrl || (sourcePath && n.sourcePath === sourcePath)));
      if (existing) return showAsset(existing, display);
      const node: StudioSceneNode = {
        id: makeId("glb"),
        name: name.replace(/\.(glb|gltf)$/i, ""),
        kind: "glb",
        visible: true,
        locked: false,
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        sourceUrl,
        sourcePath,
        sourceRunId,
      };
      return showAsset(node, display);
    },

    addNedoRolloutNode: ({ runId, name, modelId, ...display }) => {
      const existing = get().nodes.find((n) => n.kind === "nedo_rollout" && n.runId === runId);
      if (existing) return showAsset(existing, display);
      const node: StudioSceneNode = {
        id: makeId("nedo"),
        name: name || `NeDO_${runId.slice(0, 24)}`,
        kind: "nedo_rollout",
        visible: true,
        locked: false,
        position: [0, 0, 0],
        rotation: [0, 0, 0],
        scale: [1, 1, 1],
        runId,
        modelId,
        material: {
          color: "#dda849",
          roughness: 0.65,
          metalness: 0.05,
          opacity: 1,
          wireframe: false,
          doubleSide: true,
        },
      };
      return showAsset(node, display);
    },

    removeNode: (id) => {
      const target = get().nodes.find((n) => n.id === id);
      if (!target || target.locked) return;
      pushSnapshot(`Delete ${target.name}`);
      set((s) => ({
        nodes: s.nodes.filter((n) => n.id !== id),
        selectedIds: s.selectedIds.filter((sid) => sid !== id),
      }));
    },

    duplicateNode: (id) => {
      const src = get().nodes.find((n) => n.id === id);
      if (!src) return null;
      pushSnapshot(`Duplicate ${src.name}`);
      const copy: StudioSceneNode = {
        ...cloneNodes([src])[0],
        id: makeId(src.kind),
        name: `${src.name}_Copy`,
        position: [src.position[0] + 0.35, src.position[1], src.position[2]],
      };
      set((s) => ({ nodes: [...s.nodes, copy], selectedIds: [copy.id] }));
      return copy;
    },

    renameNode: (id, name) => {
      const trimmed = name.trim();
      if (!trimmed) return;
      pushSnapshot(`Rename to ${trimmed}`);
      set((s) => ({
        nodes: s.nodes.map((n) => (n.id === id ? { ...n, name: trimmed } : n)),
      }));
    },

    toggleNodeVisible: (id) => {
      pushSnapshot("Toggle visibility");
      set((s) => ({
        nodes: s.nodes.map((n) => (n.id === id ? { ...n, visible: !n.visible } : n)),
      }));
    },

    toggleNodeLocked: (id) => {
      set((s) => ({
        nodes: s.nodes.map((n) => (n.id === id ? { ...n, locked: !n.locked } : n)),
      }));
    },

    updateNodeTransform: (id, patch, commitUndo = false) => {
      if (commitUndo) pushSnapshot("Transform object");
      set((s) => ({
        nodes: s.nodes.map((n) =>
          n.id === id
            ? {
                ...n,
                ...(patch.position ? { position: [...patch.position] as Vec3Tuple } : {}),
                ...(patch.rotation ? { rotation: [...patch.rotation] as Vec3Tuple } : {}),
                ...(patch.scale ? { scale: [...patch.scale] as Vec3Tuple } : {}),
              }
            : n,
        ),
      }));
    },

    updateNodeMaterial: (id, patch, commitUndo = false) => {
      if (commitUndo) pushSnapshot("Edit material");
      set((s) => ({
        nodes: s.nodes.map((n) =>
          n.id === id
            ? {
                ...n,
                material: {
                  color: "#6b8afd",
                  roughness: 0.4,
                  metalness: 0.1,
                  opacity: 1,
                  wireframe: false,
                  ...n.material,
                  ...patch,
                },
              }
            : n,
        ),
      }));
    },

    updateNodeLight: (id, patch, commitUndo = false) => {
      if (commitUndo) pushSnapshot("Edit light");
      set((s) => ({
        nodes: s.nodes.map((n) =>
          n.id === id && n.light ? { ...n, light: { ...n.light, ...patch } } : n,
        ),
      }));
    },

    updateNodeCamera: (id, patch, commitUndo = false) => {
      if (commitUndo) pushSnapshot("Edit camera");
      set((s) => ({
        nodes: s.nodes.map((n) =>
          n.id === id && n.camera ? { ...n, camera: { ...n.camera, ...patch } } : n,
        ),
      }));
    },

    updateNodeMeshStats: (id, stats, material) => {
      const existing = get().nodes.find((n) => n.id === id);
      if (
        !existing ||
        ((existing.material || !material) && existing.meshStats?.vertices === stats.vertices &&
          existing.meshStats?.faces === stats.faces)
      ) {
        return;
      }
      set((s) => ({
        nodes: s.nodes.map((n) => (n.id === id ? { ...n, meshStats: stats, material: n.material ?? material } : n)),
      }));
    },

    loadSceneDocument: (doc) => {
      pushSnapshot(`Load scene ${doc.name}`);
      set({
        sceneId: doc.id,
        sceneName: doc.name,
        versionLabel: doc.versionLabel || "v1",
        background: doc.background || "#131419",
        showGrid: doc.showGrid ?? true,
        nodes: cloneNodes(doc.nodes),
        selectedIds: [],
      });
    },

    exportSceneDocument: () => {
      const s = get();
      return {
        schemaVersion: "pcagent.studio_scene/v1",
        id: s.sceneId,
        name: s.sceneName,
        versionLabel: s.versionLabel,
        updatedAt: new Date().toISOString(),
        background: s.background,
        showGrid: s.showGrid,
        nodes: cloneNodes(s.nodes),
      };
    },

    setTimelineState: (patch) => set((s) => ({ timeline: { ...s.timeline, ...patch } })),
    setRenders: (renders) => set({ renders }),
    addRenderItem: (item) =>
      set((s) => {
        const exists = s.renders.some((r) => r.filePath === item.filePath || r.id === item.id);
        const next = exists
          ? s.renders.map((r) => (r.filePath === item.filePath || r.id === item.id ? item : r))
          : [item, ...s.renders];
        return { renders: next, activeRenderId: item.id, bottomDockOpen: true };
      }),
    setActiveRenderId: (activeRenderId) => set({ activeRenderId }),
    setCodeState: (patch) => set((s) => ({ code: { ...s.code, ...patch } })),
    setViewportActions: (viewportActions) => set({ viewportActions }),
  };
});
