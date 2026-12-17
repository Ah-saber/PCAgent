import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { TransformControls } from "three/addons/controls/TransformControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { GLTFExporter } from "three/addons/exporters/GLTFExporter.js";
import { RoomEnvironment } from "three/addons/environments/RoomEnvironment.js";
import { EffectComposer } from "three/addons/postprocessing/EffectComposer.js";
import { RenderPass } from "three/addons/postprocessing/RenderPass.js";
import { OutlinePass } from "three/addons/postprocessing/OutlinePass.js";
import { OutputPass } from "three/addons/postprocessing/OutputPass.js";
import { ViewportGizmo } from "three-viewport-gizmo";

import type {
  StudioLightType,
  StudioMaterialProps,
  StudioMode,
  StudioNodeKind,
  StudioPrimitiveType,
  StudioSceneNode,
  StudioTimelineState,
  StudioTool,
  Vec3Tuple,
} from "./studio-store";
import {
  normalizeScreenRect,
  selectObjectsInScreenRect,
  type FrustumHitResult,
  type NormalizedScreenRect,
} from "./frustum-select";

/**
 * Matches `/api/pcagent/runs/${encodeURIComponent(runId)}/rollout` payload schema
 * (same contract as `PcagentRolloutViewer.tsx`).
 */
export interface RolloutPlaybackData {
  totalFrames: number;
  returnedFrames: number;
  frameStride: number;
  downsampled: boolean;
  warning?: string;
  dt: number;
  vertexCount: number;
  bodyVertexCount: number;
  faces: number[];
  bodyFaces: number[];
  componentId: number[];
  faceComponentId?: number[];
  positions: number[];
  bodyPositions: number[];
}

export interface StudioSceneSyncState {
  nodes: StudioSceneNode[];
  selectedIds: string[];
  tool: StudioTool;
  mode: StudioMode;
  background: string;
  showGrid: boolean;
  wireframeAll: boolean;
  timeline: StudioTimelineState;
}

export interface StudioTransformPatch {
  position: Vec3Tuple;
  rotation: Vec3Tuple;
  scale: Vec3Tuple;
}

export interface StudioPickResult {
  nodeId: string;
  name: string;
  kind: StudioNodeKind;
  point: Vec3Tuple;
  bboxMin: Vec3Tuple;
  bboxMax: Vec3Tuple;
}

export interface ViewportAnnotationArrow {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  label?: string;
}

export interface StudioSceneControllerOptions {
  container: HTMLElement;
  onSelectNodes?: (ids: string[]) => void;
  onTransformChange?: (nodeId: string, patch: StudioTransformPatch) => void;
  onTransformCommit?: (
    nodeId: string,
    patch: StudioTransformPatch,
    previous?: StudioTransformPatch,
  ) => void;
  onTimelineUpdate?: (patch: Partial<StudioTimelineState>) => void;
  onMeshStats?: (nodeId: string, stats: { vertices: number; faces: number }, material?: StudioMaterialProps) => void;
  onStatus?: (message: string | null) => void;
}

interface RolloutRuntime {
  runId: string;
  data: RolloutPlaybackData;
  clothGeo: THREE.BufferGeometry;
  clothMat: THREE.MeshStandardMaterial;
  clothMesh: THREE.Mesh;
  bodyGeo?: THREE.BufferGeometry;
  bodyMat?: THREE.MeshStandardMaterial;
  hasMultiComponent: boolean;
  currentFrame: number;
}

interface ManagedNodeEntry {
  nodeId: string;
  kind: StudioNodeKind;
  primitiveType?: StudioPrimitiveType;
  lightType?: StudioLightType;
  object: THREE.Object3D;
  lightHelper?: THREE.Object3D;
  cameraHelper?: THREE.Object3D;
  cameraFov?: number;
  loadedSourceUrl?: string;
  loadingSourceUrl?: string;
  loadedRunId?: string;
  loadingRunId?: string;
  rollout?: RolloutRuntime;
  meshStatsReported?: boolean;
}

interface CameraAnimation {
  startPos: THREE.Vector3;
  endPos: THREE.Vector3;
  startTarget: THREE.Vector3;
  endTarget: THREE.Vector3;
  startTime: number;
  durationMs: number;
}

function createStudioBackdrop(): THREE.CanvasTexture {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 512;
  const ctx = canvas.getContext("2d")!;
  const gradient = ctx.createRadialGradient(174, 200, 0, 242, 255, 370);
  gradient.addColorStop(0, "#93a7b8");
  gradient.addColorStop(0.5, "#526271");
  gradient.addColorStop(1, "#25252c");
  ctx.fillStyle = gradient;
  ctx.fillRect(0, 0, 512, 512);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

const DEFAULT_CAMERA_POS = new THREE.Vector3(2.4, 1.8, 3.0);
const DEFAULT_CAMERA_TARGET = new THREE.Vector3(0, 0.35, 0);

const DEFAULT_LIGHT_SIZE = 0.11;
const DEFAULT_POINT_DISTANCE = 24;
const DEFAULT_POINT_DECAY = 1.5;
const DEFAULT_SPOT_DISTANCE = 30;
const DEFAULT_SPOT_DECAY = 1.4;

const ROLLOUT_PALETTE = [
  0xdda849, 0x277da8, 0xa061a8, 0x409c7d, 0xda715e, 0x758abd,
  0xbfad78, 0xc58d68, 0x639cad, 0xb98095, 0x8da36a, 0xbe8752,
];

function round3(v: number): number {
  return Math.round(v * 1000) / 1000;
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

function safeScaleComponent(v: number): number {
  if (!Number.isFinite(v) || Math.abs(v) < 1e-4) {
    return v < 0 ? -1e-4 : 1e-4;
  }
  return v;
}

function readObjectTransform(obj: THREE.Object3D): StudioTransformPatch {
  return {
    position: [round3(obj.position.x), round3(obj.position.y), round3(obj.position.z)],
    rotation: [
      round2(THREE.MathUtils.radToDeg(obj.rotation.x)),
      round2(THREE.MathUtils.radToDeg(obj.rotation.y)),
      round2(THREE.MathUtils.radToDeg(obj.rotation.z)),
    ],
    scale: [
      round3(safeScaleComponent(obj.scale.x)),
      round3(safeScaleComponent(obj.scale.y)),
      round3(safeScaleComponent(obj.scale.z)),
    ],
  };
}

function disposeObjectResources(root: THREE.Object3D): void {
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry && typeof mesh.geometry.dispose === "function") {
      mesh.geometry.dispose();
    }
    const mat = mesh.material;
    if (Array.isArray(mat)) {
      for (const m of mat) disposeMaterial(m);
    } else if (mat) {
      disposeMaterial(mat);
    }
  });
}

function disposeMaterial(mat: THREE.Material): void {
  const rec = mat as unknown as Record<string, unknown>;
  for (const key of [
    "map",
    "normalMap",
    "roughnessMap",
    "metalnessMap",
    "aoMap",
    "emissiveMap",
    "alphaMap",
    "bumpMap",
    "envMap",
  ]) {
    const tex = rec[key];
    if (tex && typeof (tex as THREE.Texture).dispose === "function") {
      (tex as THREE.Texture).dispose();
    }
  }
  mat.dispose();
}

function createPrimitiveGeometry(type: StudioPrimitiveType): THREE.BufferGeometry {
  switch (type) {
    case "box":
      return new THREE.BoxGeometry(1, 1, 1);
    case "sphere":
      return new THREE.SphereGeometry(1, 48, 32);
    case "plane": {
      const geo = new THREE.PlaneGeometry(1, 1, 24, 24);
      geo.rotateX(-Math.PI / 2);
      return geo;
    }
    case "cylinder":
      return new THREE.CylinderGeometry(1, 1, 1, 48);
    case "torus":
      return new THREE.TorusGeometry(0.72, 0.24, 24, 64);
    default:
      return new THREE.BoxGeometry(1, 1, 1);
  }
}

function buildCameraFrustumHelper(fov: number): THREE.Group {
  const group = new THREE.Group();
  group.userData.excludeFromExport = true;
  group.userData.studioIgnoreVertexStats = true;

  // Compact camera body
  const bodyGeo = new THREE.BoxGeometry(0.24, 0.16, 0.3);
  const bodyMat = new THREE.MeshStandardMaterial({
    color: 0x3b82f6,
    roughness: 0.4,
    metalness: 0.3,
  });
  const body = new THREE.Mesh(bodyGeo, bodyMat);
  body.userData.excludeFromExport = true;
  body.userData.studioIgnoreVertexStats = true;
  group.add(body);

  // Frustum pyramid lines facing -Z
  const depth = 0.85;
  const halfH = Math.tan(THREE.MathUtils.degToRad(Math.max(15, Math.min(120, fov))) * 0.5) * depth;
  const halfW = halfH * (16 / 9);
  const o = new THREE.Vector3(0, 0, -0.15);
  const tl = new THREE.Vector3(-halfW, halfH, -depth);
  const tr = new THREE.Vector3(halfW, halfH, -depth);
  const br = new THREE.Vector3(halfW, -halfH, -depth);
  const bl = new THREE.Vector3(-halfW, -halfH, -depth);

  const verts = [
    o, tl, o, tr, o, br, o, bl,
    tl, tr, tr, br, br, bl, bl, tl,
  ];
  const lineGeo = new THREE.BufferGeometry().setFromPoints(verts);
  const lineMat = new THREE.LineBasicMaterial({ color: 0x60a5fa, transparent: true, opacity: 0.85 });
  const lines = new THREE.LineSegments(lineGeo, lineMat);
  lines.userData.excludeFromExport = true;
  lines.userData.studioIgnoreVertexStats = true;
  group.add(lines);

  return group;
}

function computeObjectMeshStats(root: THREE.Object3D): { vertices: number; faces: number } {
  let vertices = 0;
  let faces = 0;
  root.traverse((child) => {
    if (child.userData?.studioIgnoreVertexStats) return;
    if ((child as THREE.Mesh).isMesh) {
      const geo = (child as THREE.Mesh).geometry;
      const pos = geo?.getAttribute("position");
      if (pos) {
        vertices += pos.count;
        if (geo.index) {
          faces += Math.round(geo.index.count / 3);
        } else {
          faces += Math.round(pos.count / 3);
        }
      }
    }
  });
  return { vertices, faces };
}

// Ignore the support plane and collider when picking, outlining or framing the subject.
function modelSubject(entry: ManagedNodeEntry): THREE.Object3D {
  return entry.object.getObjectByName("NedoCloth") ?? entry.object.getObjectByName("HeroAsset") ?? entry.object;
}

function findOwningNodeId(obj: THREE.Object3D | null): string | null {
  let curr: THREE.Object3D | null = obj;
  while (curr) {
    if (typeof curr.userData?.nodeId === "string") {
      return curr.userData.nodeId;
    }
    curr = curr.parent;
  }
  return null;
}

/**
 * Imperative Three.js 0.187 studio 3D engine managing WebGL rendering, PBR environment,
 * OutlinePass selection glow, TransformControls (r187 getHelper), ViewportGizmo cube,
 * GLB import/export, 60fps NeDO cloth rollout playback, raycast picking, frustum selection,
 * and annotated viewport cropping for multimodal Agent feedback.
 */
export class StudioSceneController {
  private readonly container: HTMLElement;
  private readonly callbacks: Omit<StudioSceneControllerOptions, "container">;

  private readonly scene: THREE.Scene;
  private readonly camera: THREE.PerspectiveCamera;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly orbitControls: OrbitControls;
  private readonly transformControls: TransformControls;
  private readonly transformHelper: THREE.Object3D;
  private readonly composer: EffectComposer;
  private readonly renderPass: RenderPass;
  private readonly outlinePass: OutlinePass;
  private readonly outputPass: OutputPass;
  private readonly pmremGenerator: THREE.PMREMGenerator;
  private readonly envRenderTarget: THREE.WebGLRenderTarget;
  private readonly roomEnvironment: RoomEnvironment;
  private readonly gridHelper: THREE.GridHelper;
  private readonly shadowGround: THREE.Mesh;
  private readonly hemiLight: THREE.HemisphereLight;
  private readonly raycaster = new THREE.Raycaster();
  private readonly gltfLoader = new GLTFLoader();
  private viewportGizmo: ViewportGizmo | null = null;

  private readonly nodeEntries = new Map<string, ManagedNodeEntry>();
  private readonly abortControllers = new Set<AbortController>();
  private resizeObserver: ResizeObserver | null = null;

  private latestState: StudioSceneSyncState | null = null;
  private isSyncing = false;
  private pendingSyncState: StudioSceneSyncState | null = null;
  private rafId = 0;
  private lastTickMs = 0;
  private rolloutAccumMs = 0;
  private disposed = false;

  private isTransforming = false;
  private dragNodeId: string | null = null;
  private dragStartTransform: StudioTransformPatch | null = null;
  private dragDidChange = false;
  private lastTransformEndMs = 0;

  private cameraAnim: CameraAnimation | null = null;
  private dirty = true;
  private readonly invalidate = () => { this.dirty = true; };

  private readonly studioBackdrop = createStudioBackdrop();
  private composerFailed = false;

  constructor(options: StudioSceneControllerOptions) {
    this.container = options.container;
    this.callbacks = {
      onSelectNodes: options.onSelectNodes,
      onTransformChange: options.onTransformChange,
      onTransformCommit: options.onTransformCommit,
      onTimelineUpdate: options.onTimelineUpdate,
      onMeshStats: options.onMeshStats,
      onStatus: options.onStatus,
    };

    const width = Math.max(1, this.container.clientWidth || 960);
    const height = Math.max(1, this.container.clientHeight || 600);

    // Scene & Camera
    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color("#131419");

    this.camera = new THREE.PerspectiveCamera(45, width / height, 0.02, 200);
    this.camera.position.copy(DEFAULT_CAMERA_POS);
    this.camera.lookAt(DEFAULT_CAMERA_TARGET);

    // WebGLRenderer with ACES Filmic + soft PCF shadows
    this.renderer = new THREE.WebGLRenderer({
      antialias: true,
      powerPreference: "high-performance",
      preserveDrawingBuffer: false,
    });
    this.container.addEventListener("pointermove", this.invalidate);
    this.container.addEventListener("pointerleave", this.invalidate);
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.setSize(width, height, false);
    this.renderer.domElement.style.width = "100%";
    this.renderer.domElement.style.height = "100%";
    this.renderer.domElement.style.display = "block";
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.05;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    this.container.appendChild(this.renderer.domElement);

    // Studio IBL environment via PMREMGenerator + RoomEnvironment
    this.pmremGenerator = new THREE.PMREMGenerator(this.renderer);
    this.pmremGenerator.compileEquirectangularShader();
    this.roomEnvironment = new RoomEnvironment();
    this.envRenderTarget = this.pmremGenerator.fromScene(this.roomEnvironment, 0.04);
    this.scene.environment = this.envRenderTarget.texture;
    this.scene.environmentIntensity = 0.65;

    // Soft ambient hemisphere fill light
    this.hemiLight = new THREE.HemisphereLight(0xdce8ff, 0x1b1e28, 0.48);
    this.hemiLight.userData.isStudioSystem = true;
    this.scene.add(this.hemiLight);

    // Subtle dark studio grid
    this.gridHelper = new THREE.GridHelper(12, 24, 0x2a2d38, 0x1e2028);
    this.gridHelper.userData.isStudioSystem = true;
    const gridMaterials = Array.isArray(this.gridHelper.material)
      ? this.gridHelper.material
      : [this.gridHelper.material];
    for (const gm of gridMaterials) {
      gm.transparent = true;
      gm.opacity = 0.72;
      gm.depthWrite = false;
    }
    this.scene.add(this.gridHelper);

    // Subtle shadow-receiving ground plane
    const groundGeo = new THREE.PlaneGeometry(24, 24);
    groundGeo.rotateX(-Math.PI / 2);
    const groundMat = new THREE.ShadowMaterial({ color: 0x05060a, opacity: 0.34 });
    this.shadowGround = new THREE.Mesh(groundGeo, groundMat);
    this.shadowGround.position.y = -0.001;
    this.shadowGround.receiveShadow = true;
    this.shadowGround.userData.isStudioSystem = true;
    this.scene.add(this.shadowGround);

    // OrbitControls with damping
    this.orbitControls = new OrbitControls(this.camera, this.renderer.domElement);
    this.orbitControls.addEventListener("change", this.invalidate);
    this.orbitControls.enableDamping = true;
    this.orbitControls.dampingFactor = 0.08;
    this.orbitControls.target.copy(DEFAULT_CAMERA_TARGET);
    this.orbitControls.minDistance = 0.15;
    this.orbitControls.maxDistance = 120;
    this.orbitControls.update();
    this.orbitControls.addEventListener("start", () => {
      this.cameraAnim = null;
    });

    // TransformControls (Three.js r187: MUST add via getHelper()!)
    this.transformControls = new TransformControls(this.camera, this.renderer.domElement);
    this.transformControls.setSize(0.85);
    this.transformHelper = this.transformControls.getHelper();
    this.transformHelper.userData.isStudioSystem = true;
    this.scene.add(this.transformHelper);

    this.transformControls.addEventListener("change", this.invalidate);
    this.transformControls.addEventListener("dragging-changed", (event) => {
      const dragging = Boolean(event.value);
      this.orbitControls.enabled = !dragging;
      if (dragging) {
        this.isTransforming = true;
        this.dragDidChange = false;
        const attached = this.transformControls.object;
        if (attached) {
          this.dragNodeId = findOwningNodeId(attached);
          this.dragStartTransform = readObjectTransform(attached);
        } else {
          this.dragNodeId = null;
          this.dragStartTransform = null;
        }
      } else {
        this.isTransforming = false;
        this.lastTransformEndMs = performance.now();
        const attached = this.transformControls.object;
        if (this.dragDidChange && this.dragNodeId && attached) {
          const finalPatch = readObjectTransform(attached);
          this.callbacks.onTransformCommit?.(
            this.dragNodeId,
            finalPatch,
            this.dragStartTransform ?? undefined,
          );
        }
        this.dragNodeId = null;
        this.dragStartTransform = null;
        this.dragDidChange = false;
      }
    });

    this.transformControls.addEventListener("objectChange", () => {
      if (!this.isTransforming || !this.dragNodeId) return;
      const attached = this.transformControls.object;
      if (!attached) return;
      attached.scale.set(
        safeScaleComponent(attached.scale.x),
        safeScaleComponent(attached.scale.y),
        safeScaleComponent(attached.scale.z),
      );
      this.dragDidChange = true;
      this.callbacks.onTransformChange?.(this.dragNodeId, readObjectTransform(attached));
    });

    // Post-processing: EffectComposer + RenderPass + OutlinePass + OutputPass
    const renderTarget = new THREE.WebGLRenderTarget(width, height, {
      samples: this.renderer.capabilities.isWebGL2 ? 4 : 0,
      type: THREE.HalfFloatType,
    });
    this.composer = new EffectComposer(this.renderer, renderTarget);
    this.composer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.composer.setSize(width, height);

    this.renderPass = new RenderPass(this.scene, this.camera);
    this.composer.addPass(this.renderPass);

    this.outlinePass = new OutlinePass(new THREE.Vector2(width, height), this.scene, this.camera);
    this.outlinePass.edgeStrength = 3.2;
    this.outlinePass.edgeGlow = 0.45;
    this.outlinePass.edgeThickness = 1.6;
    this.outlinePass.pulsePeriod = 0;
    this.outlinePass.visibleEdgeColor.set("#4f8cff");
    this.outlinePass.hiddenEdgeColor.set("#1d3b75");
    this.composer.addPass(this.outlinePass);

    this.outputPass = new OutputPass();
    this.composer.addPass(this.outputPass);

    // Axis handle stays out of the selection toolbar.
    try {
      const gizmo = new ViewportGizmo(this.camera, this.renderer, {
        container: this.container,
        type: "sphere",
        size: 72,
        placement: "bottom-right",
        offset: { right: 12, bottom: 12 },
        background: { enabled: true, color: 0x171719, opacity: 0.65 },
      });
      gizmo.attachControls(
        this.orbitControls as unknown as Parameters<ViewportGizmo["attachControls"]>[0],
      );
      this.viewportGizmo = gizmo;
    } catch {
      this.viewportGizmo = null;
    }

    // ResizeObserver watching container
    if (typeof ResizeObserver !== "undefined") {
      this.resizeObserver = new ResizeObserver(() => {
        this.handleResize();
      });
      this.resizeObserver.observe(this.container);
    }

    this.lastTickMs = performance.now();
    this.rafId = requestAnimationFrame(this.tick);
  }

  public getDomElement(): HTMLCanvasElement {
    return this.renderer.domElement;
  }

  public isGizmoActive(): boolean {
    if (this.isTransforming || this.transformControls.dragging || this.transformControls.axis !== null) {
      return true;
    }
    return performance.now() - this.lastTransformEndMs < 140;
  }

  public setOrbitEnabled(enabled: boolean): void {
    this.orbitControls.enabled = enabled && !this.isTransforming;
  }

  private handleResize(): void {
    if (this.disposed) return;
    const { clientWidth: width, clientHeight: height } = this.container;
    if (!width || !height) return;
    this.invalidate();

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    // Use the same limiting axis as focusObject when the inspector narrows the canvas.
    const aspect = width / height;
    const ratio = Math.min(1, this.camera.aspect) / Math.min(1, aspect);
    if (ratio !== 1) {
      const adjust = (position: THREE.Vector3, target: THREE.Vector3) =>
        position.sub(target).multiplyScalar(ratio).add(target);
      adjust(this.camera.position, this.orbitControls.target);
      if (this.cameraAnim) {
        adjust(this.cameraAnim.startPos, this.cameraAnim.startTarget);
        adjust(this.cameraAnim.endPos, this.cameraAnim.endTarget);
      }
    }
    this.camera.aspect = aspect;
    this.camera.updateProjectionMatrix();

    this.renderer.setPixelRatio(dpr);
    this.renderer.setSize(width, height, false);
    this.composer.setPixelRatio(dpr);
    this.composer.setSize(width, height);
    this.outlinePass.resolution.set(width, height);

    if (this.viewportGizmo) {
      try {
        this.viewportGizmo.update();
      } catch {
        // Ignore headless gizmo resize failures
      }
    }
  }

  public syncFromState(state: StudioSceneSyncState): void {
    if (this.disposed) return;
    if (this.isSyncing) {
      this.pendingSyncState = state;
      return;
    }
    this.isSyncing = true;
    try {
      let current: StudioSceneSyncState | null = state;
      while (current && !this.disposed) {
        this.pendingSyncState = null;
        this.applySyncState(current);
        current = this.pendingSyncState;
      }
    } finally {
      this.isSyncing = false;
      this.pendingSyncState = null;
    }
  }

  private applySyncState(state: StudioSceneSyncState): void {
    if (this.disposed) return;
    const previous = this.latestState;
    this.latestState = state;
    this.invalidate();
    // Playback updates geometry, without reapplying every material, light and gizmo.
    if (previous && state.nodes === previous.nodes && state.selectedIds === previous.selectedIds &&
        state.tool === previous.tool && state.mode === previous.mode &&
        state.showGrid === previous.showGrid && state.wireframeAll === previous.wireframeAll &&
        state.background === previous.background) {
      this.syncTimeline(state);
      return;
    }
    if (previous?.background !== state.background) {
      this.scene.background = state.background === "#424855"
        ? this.studioBackdrop : new THREE.Color(state.background);
    }
    this.gridHelper.visible = state.showGrid && state.mode === "edit";
    this.shadowGround.visible = true;

    // 1. Remove deleted nodes
    const incomingIds = new Set(state.nodes.map((n) => n.id));
    for (const [id, entry] of this.nodeEntries) {
      if (!incomingIds.has(id)) {
        if (this.transformControls.object === entry.object) {
          this.transformControls.detach();
        }
        this.scene.remove(entry.object);
        disposeObjectResources(entry.object);
        this.nodeEntries.delete(id);
      }
    }

    // 2. Create or update nodes
    for (const node of state.nodes) {
      let entry = this.nodeEntries.get(node.id);
      const needsRebuild =
        !entry ||
        entry.kind !== node.kind ||
        (node.kind === "primitive" && entry.primitiveType !== (node.primitiveType ?? "box")) ||
        (node.kind === "light" && entry.lightType !== (node.light?.lightType ?? "directional"));

      if (needsRebuild) {
        if (entry) {
          if (this.transformControls.object === entry.object) {
            this.transformControls.detach();
          }
          this.scene.remove(entry.object);
          disposeObjectResources(entry.object);
          this.nodeEntries.delete(node.id);
        }
        entry = this.createNodeEntry(node);
        this.nodeEntries.set(node.id, entry);
        this.scene.add(entry.object);
      }

      if (entry) {
        this.updateNodeEntry(entry, node, state);
      }
    }

    // 3. Reconcile OutlinePass selected objects
    const outlined: THREE.Object3D[] = [];
    for (const sid of state.selectedIds) {
      const entry = this.nodeEntries.get(sid);
      if (!entry || !entry.object.visible) continue;
      if (state.mode === "preview") {
        continue;
      }
      outlined.push(modelSubject(entry));
    }
    this.outlinePass.selectedObjects = outlined;

    // 4. Reconcile TransformControls attachment
    const isTransformTool =
      state.tool === "translate" || state.tool === "rotate" || state.tool === "scale";
    if (state.mode === "edit" && isTransformTool && state.selectedIds.length === 1) {
      const selNode = state.nodes.find((n) => n.id === state.selectedIds[0]);
      const entry = selNode ? this.nodeEntries.get(selNode.id) : undefined;
      if (selNode && entry && !selNode.locked && selNode.visible) {
        this.transformControls.setMode(state.tool as "translate" | "rotate" | "scale");
        if (this.transformControls.object !== entry.object) {
          this.transformControls.attach(entry.object);
        }
      } else {
        this.transformControls.detach();
      }
    } else if (!this.isTransforming) {
      this.transformControls.detach();
    }

    this.syncTimeline(state);
  }

  private syncTimeline(state: StudioSceneSyncState): void {
    for (const entry of this.nodeEntries.values()) {
      if (!entry.rollout || !entry.object.visible) continue;
      const isActive = state.timeline.activeRunId === entry.rollout.runId;
      if (isActive && state.timeline.totalFrames !== entry.rollout.data.returnedFrames) {
        this.callbacks.onTimelineUpdate?.({
          totalFrames: entry.rollout.data.returnedFrames,
          dt: entry.rollout.data.dt || 1 / 30,
        });
      }
      if (isActive && entry.rollout.currentFrame !== state.timeline.frame) {
        this.applyRolloutFrame(entry.rollout, state.timeline.frame);
      }
    }
  }

  private createNodeEntry(node: StudioSceneNode): ManagedNodeEntry {
    if (node.kind === "primitive") {
      const primType: StudioPrimitiveType = node.primitiveType ?? "box";
      const geo = createPrimitiveGeometry(primType);
      const mat = new THREE.MeshStandardMaterial({
        color: node.material?.color ?? "#6b8afd",
        roughness: node.material?.roughness ?? 0.35,
        metalness: node.material?.metalness ?? 0.1,
        opacity: node.material?.opacity ?? 1,
        transparent: (node.material?.opacity ?? 1) < 0.999,
        wireframe: Boolean(node.material?.wireframe),
        side:
          node.material?.doubleSide || primType === "plane"
            ? THREE.DoubleSide
            : THREE.FrontSide,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.name = node.name;
      mesh.userData.nodeId = node.id;

      const stats = computeObjectMeshStats(mesh);
      queueMicrotask(() => {
        if (!this.disposed) {
          this.callbacks.onMeshStats?.(node.id, stats);
        }
      });

      return {
        nodeId: node.id,
        kind: node.kind,
        primitiveType: primType,
        object: mesh,
        meshStatsReported: true,
      };
    }

    if (node.kind === "light") {
      const lightType: StudioLightType = node.light?.lightType ?? "directional";
      const group = new THREE.Group();
      group.name = node.name;
      group.userData.nodeId = node.id;

      const color = node.light?.color ?? "#ffffff";
      const intensity = node.light?.intensity ?? 2.0;

      if (lightType === "directional") {
        const light = new THREE.DirectionalLight(color, intensity);
        light.castShadow = true;
        light.shadow.mapSize.set(1024, 1024);
        light.shadow.camera.near = 0.1;
        light.shadow.camera.far = 30;
        const d = 5;
        light.shadow.camera.left = -d;
        light.shadow.camera.right = d;
        light.shadow.camera.top = d;
        light.shadow.camera.bottom = -d;
        light.shadow.bias = -0.0005;
        light.target.position.set(0, 0, -2);
        group.add(light);
        group.add(light.target);
      } else if (lightType === "spot") {
        const light = new THREE.SpotLight(
          color,
          intensity * 6,
          node.light?.distance ?? DEFAULT_SPOT_DISTANCE,
          Math.PI / 5,
          0.35,
          node.light?.decay ?? DEFAULT_SPOT_DECAY,
        );
        light.castShadow = true;
        light.shadow.mapSize.set(1024, 1024);
        light.shadow.bias = -0.0005;
        light.target.position.set(0, 0, -2);
        group.add(light);
        group.add(light.target);
      } else {
        const light = new THREE.PointLight(
          color,
          intensity * 4,
          node.light?.distance ?? DEFAULT_POINT_DISTANCE,
          node.light?.decay ?? DEFAULT_POINT_DECAY,
        );
        group.add(light);
      }

      // Clickable studio light-bulb helper sphere + halo ring
      const helperGroup = new THREE.Group();
      helperGroup.userData.excludeFromExport = true;
      helperGroup.userData.studioIgnoreVertexStats = true;

      const bulb = new THREE.Mesh(
        new THREE.SphereGeometry(DEFAULT_LIGHT_SIZE, 16, 12),
        new THREE.MeshBasicMaterial({ color }),
      );
      bulb.userData.excludeFromExport = true;
      bulb.userData.studioIgnoreVertexStats = true;
      bulb.userData.isLightBulb = true;
      helperGroup.add(bulb);

      const halo = new THREE.Mesh(
        new THREE.RingGeometry(0.15, 0.175, 24),
        new THREE.MeshBasicMaterial({
          color,
          side: THREE.DoubleSide,
          transparent: true,
          opacity: 0.65,
        }),
      );
      halo.userData.excludeFromExport = true;
      halo.userData.studioIgnoreVertexStats = true;
      helperGroup.add(halo);

      group.add(helperGroup);

      return {
        nodeId: node.id,
        kind: node.kind,
        lightType,
        object: group,
        lightHelper: helperGroup,
      };
    }

    if (node.kind === "camera") {
      const group = new THREE.Group();
      group.name = node.name;
      group.userData.nodeId = node.id;

      const fov = node.camera?.fov ?? 45;
      const helper = buildCameraFrustumHelper(fov);
      group.add(helper);

      return {
        nodeId: node.id,
        kind: node.kind,
        object: group,
        cameraHelper: helper,
        cameraFov: fov,
      };
    }

    // glb, nedo_rollout, mesh, group all mount into a root Group
    const group = new THREE.Group();
    group.name = node.name;
    group.userData.nodeId = node.id;

    return {
      nodeId: node.id,
      kind: node.kind,
      object: group,
    };
  }

  private updateNodeEntry(
    entry: ManagedNodeEntry,
    node: StudioSceneNode,
    state: StudioSceneSyncState,
  ): void {
    entry.object.name = node.name;
    entry.object.visible = node.visible;

    // Do not fight TransformControls while actively dragging this node
    if (!(this.isTransforming && this.dragNodeId === node.id)) {
      entry.object.position.set(node.position[0], node.position[1], node.position[2]);
      entry.object.rotation.set(
        THREE.MathUtils.degToRad(node.rotation[0]),
        THREE.MathUtils.degToRad(node.rotation[1]),
        THREE.MathUtils.degToRad(node.rotation[2]),
        "XYZ",
      );
      entry.object.scale.set(
        safeScaleComponent(node.scale[0]),
        safeScaleComponent(node.scale[1]),
        safeScaleComponent(node.scale[2]),
      );
    }

    // Primitive material update
    if (node.kind === "primitive" && (entry.object as THREE.Mesh).isMesh) {
      const mesh = entry.object as THREE.Mesh;
      const mat = mesh.material as THREE.MeshStandardMaterial;
      if (mat && node.material) {
        this.applyMaterialProps(mat, node.material, state.wireframeAll, entry.primitiveType === "plane");
      } else if (mat) {
        mat.wireframe = state.wireframeAll;
      }
    }

    // Light updates
    if (node.kind === "light") {
      const colorHex = node.light?.color ?? "#ffffff";
      const intensity = node.light?.intensity ?? 2.0;
      for (const child of entry.object.children) {
        if (child instanceof THREE.DirectionalLight) {
          child.color.set(colorHex);
          child.intensity = intensity;
        } else if (child instanceof THREE.SpotLight) {
          child.color.set(colorHex);
          child.intensity = intensity * 6;
          child.distance = Math.max(1, node.light?.distance ?? DEFAULT_SPOT_DISTANCE);
          child.decay = Math.max(0, node.light?.decay ?? DEFAULT_SPOT_DECAY);
        } else if (child instanceof THREE.PointLight) {
          child.color.set(colorHex);
          child.intensity = intensity * 4;
          child.distance = Math.max(1, node.light?.distance ?? DEFAULT_POINT_DISTANCE);
          child.decay = Math.max(0, node.light?.decay ?? DEFAULT_POINT_DECAY);
        }
      }
      if (entry.lightHelper) {
        entry.lightHelper.visible = state.mode === "edit";
        const size = Math.max(0.02, node.light?.size ?? DEFAULT_LIGHT_SIZE);
        entry.lightHelper.scale.setScalar(size / DEFAULT_LIGHT_SIZE);
        entry.lightHelper.traverse((c) => {
          if ((c as THREE.Mesh).isMesh) {
            const bm = (c as THREE.Mesh).material as THREE.MeshBasicMaterial;
            bm?.color?.set(colorHex);
          }
        });
      }
    }

    // Camera frustum helper updates
    if (node.kind === "camera") {
      const nextFov = node.camera?.fov ?? 45;
      if (entry.cameraFov !== nextFov) {
        if (entry.cameraHelper) {
          entry.object.remove(entry.cameraHelper);
          disposeObjectResources(entry.cameraHelper);
        }
        entry.cameraHelper = buildCameraFrustumHelper(nextFov);
        entry.object.add(entry.cameraHelper);
        entry.cameraFov = nextFov;
      }
      if (entry.cameraHelper) {
        entry.cameraHelper.visible = state.mode === "edit";
      }
    }

    // GLB loading (never re-fetch already-loaded or in-flight URLs!)
    if (node.kind === "glb" && node.sourceUrl) {
      if (entry.loadedSourceUrl !== node.sourceUrl && entry.loadingSourceUrl !== node.sourceUrl) {
        this.loadGlbForEntry(entry, node.sourceUrl, node.material, state.wireframeAll);
      } else if (entry.loadedSourceUrl === node.sourceUrl) {
        this.applyWireframeAndMaterialOverride(entry.object, node.material, state.wireframeAll);
      }
    }

    // NeDO rollout loading (never re-fetch already-loaded or in-flight runIds!)
    if (node.kind === "nedo_rollout" && node.runId) {
      if (entry.loadedRunId !== node.runId && entry.loadingRunId !== node.runId) {
        this.loadNedoRolloutForEntry(entry, node);
      } else if (entry.rollout) {
        if (node.material) {
          const mat = entry.rollout.clothMat;
          if (!entry.rollout.hasMultiComponent) {
            mat.color.set(node.material.color);
          } else {
            // Allow tinting even on multi-component meshes when user edits color away from default
            mat.color.set(node.material.color === "#dda849" ? "#ffffff" : node.material.color);
          }
          mat.roughness = node.material.roughness;
          mat.metalness = node.material.metalness;
          mat.opacity = node.material.opacity;
          mat.transparent = node.material.opacity < 0.999;
          mat.wireframe = Boolean(node.material.wireframe || state.wireframeAll);
          mat.side = node.material.doubleSide === false ? THREE.FrontSide : THREE.DoubleSide;
        } else {
          entry.rollout.clothMat.wireframe = state.wireframeAll;
        }
      }
    }
  }

  private applyMaterialProps(
    mat: THREE.MeshStandardMaterial,
    props: StudioMaterialProps,
    wireframeAll: boolean,
    forceDoubleSide = false,
  ): void {
    try {
      mat.color.set(props.color);
    } catch {
      // ignore malformed hex mid-edit
    }
    mat.roughness = props.roughness;
    mat.metalness = props.metalness;
    mat.opacity = props.opacity;
    mat.transparent = props.opacity < 0.999;
    mat.wireframe = Boolean(props.wireframe || wireframeAll);
    mat.side = props.doubleSide || forceDoubleSide ? THREE.DoubleSide : THREE.FrontSide;
  }

  private applyWireframeAndMaterialOverride(
    root: THREE.Object3D,
    matProps: StudioMaterialProps | undefined,
    wireframeAll: boolean,
  ): StudioMaterialProps | undefined {
    const surfaces = new Set<THREE.MeshStandardMaterial>();
    root.traverse((child) => {
      if (!(child instanceof THREE.Mesh)) return;
      const mats = Array.isArray(child.material) ? child.material : [child.material];
      for (const m of mats) {
        if (m instanceof THREE.MeshStandardMaterial) {
          if (child.name !== "NedoCollider" && child.name !== "StudioFloor") {
            surfaces.add(m);
            if (matProps) this.applyMaterialProps(m, matProps, wireframeAll);
          }
          m.wireframe = wireframeAll || (surfaces.has(m) && Boolean(matProps?.wireframe));
        }
      }
    });
    // A single PBR surface can be edited without flattening a multi-material asset.
    if (surfaces.size !== 1) return;
    const [m] = surfaces;
    return {
      color: "#" + m.color.getHexString(), roughness: m.roughness, metalness: m.metalness,
      opacity: m.opacity, doubleSide: m.side === THREE.DoubleSide, wireframe: matProps?.wireframe ?? false,
    };
  }

  private loadGlbForEntry(
    entry: ManagedNodeEntry,
    sourceUrl: string,
    matProps: StudioMaterialProps | undefined,
    wireframeAll: boolean,
  ): void {
    entry.loadingSourceUrl = sourceUrl;
    this.callbacks.onStatus?.(`正在加载 GLB 模型…`);

    this.gltfLoader.load(
      sourceUrl,
      (gltf) => {
        if (this.disposed || this.nodeEntries.get(entry.nodeId) !== entry) {
          disposeObjectResources(gltf.scene);
          return;
        }
        // Clear any previous model children
        while (entry.object.children.length > 0) {
          const prev = entry.object.children[0];
          entry.object.remove(prev);
          disposeObjectResources(prev);
        }

        const model = gltf.scene;
        model.traverse((child) => {
          if ((child as THREE.Mesh).isMesh) {
            child.castShadow = true;
            child.receiveShadow = true;
          }
        });
        entry.object.add(model);
        entry.loadedSourceUrl = sourceUrl;
        entry.loadingSourceUrl = undefined;

        const material = this.applyWireframeAndMaterialOverride(model, matProps, wireframeAll);
        const stats = computeObjectMeshStats(entry.object);
        entry.meshStatsReported = true;
        this.callbacks.onMeshStats?.(entry.nodeId, stats, material);
        this.callbacks.onStatus?.(null);
        if (entry.object.visible && (!this.latestState?.selectedIds.length || this.latestState.selectedIds.includes(entry.nodeId))) {
          this.focusObject(entry.nodeId);
        }
      },
      undefined,
      (err) => {
        if (this.disposed) return;
        entry.loadingSourceUrl = undefined;
        const msg = err instanceof Error ? err.message : "GLB 加载失败";
        this.callbacks.onStatus?.(`GLB 加载失败：${msg}`);
      },
    );
  }

  private loadNedoRolloutForEntry(entry: ManagedNodeEntry, node: StudioSceneNode): void {
    const runId = node.runId;
    if (!runId) return;

    entry.loadingRunId = runId;
    this.callbacks.onStatus?.(`正在拉取 NeDO 3D 物理轨迹 (${runId.slice(0, 20)})…`);

    const ac = new AbortController();
    this.abortControllers.add(ac);

    fetch(`/api/pcagent/runs/${encodeURIComponent(runId)}/rollout`, { signal: ac.signal })
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) throw new Error(json?.error ?? `HTTP ${res.status}`);
        return json.payload as RolloutPlaybackData;
      })
      .then((data) => {
        if (this.disposed || this.nodeEntries.get(entry.nodeId) !== entry) return;
        if (!data || data.returnedFrames === 0 || data.vertexCount === 0) {
          throw new Error("rollout.npz 不包含有效网格帧");
        }

        while (entry.object.children.length > 0) {
          const prev = entry.object.children[0];
          entry.object.remove(prev);
          disposeObjectResources(prev);
        }

        // Cloth geometry
        const clothGeo = new THREE.BufferGeometry();
        const initialPos = new Float32Array(data.vertexCount * 3);
        for (let i = 0; i < initialPos.length; i += 1) {
          initialPos[i] = data.positions[i] ?? 0;
        }
        clothGeo.setAttribute("position", new THREE.BufferAttribute(initialPos, 3));
        clothGeo.setIndex(data.faces);

        const uniqueComponents = new Set<number>();
        for (let v = 0; v < data.vertexCount; v += 1) {
          uniqueComponents.add(data.componentId[v] ?? 0);
        }
        const hasMultiComponent = uniqueComponents.size > 1;

        if (hasMultiComponent) {
          const colors = new Float32Array(data.vertexCount * 3);
          const tmpColor = new THREE.Color();
          for (let v = 0; v < data.vertexCount; v += 1) {
            const comp = data.componentId[v] ?? 0;
            tmpColor.setHex(ROLLOUT_PALETTE[Math.abs(comp) % ROLLOUT_PALETTE.length]);
            colors[v * 3] = tmpColor.r;
            colors[v * 3 + 1] = tmpColor.g;
            colors[v * 3 + 2] = tmpColor.b;
          }
          clothGeo.setAttribute("color", new THREE.BufferAttribute(colors, 3));
        }

        clothGeo.computeVertexNormals();
        clothGeo.computeBoundingBox();
        clothGeo.computeBoundingSphere();

        const matProps = node.material;
        const clothMat = new THREE.MeshStandardMaterial({
          color: hasMultiComponent ? "#ffffff" : (matProps?.color ?? "#dda849"),
          vertexColors: hasMultiComponent,
          roughness: matProps?.roughness ?? 0.62,
          metalness: matProps?.metalness ?? 0.06,
          opacity: matProps?.opacity ?? 1,
          transparent: (matProps?.opacity ?? 1) < 0.999,
          wireframe: Boolean(matProps?.wireframe || this.latestState?.wireframeAll),
          side: THREE.DoubleSide,
        });

        const clothMesh = new THREE.Mesh(clothGeo, clothMat);
        clothMesh.name = `${node.name}_Cloth`;
        clothMesh.castShadow = true;
        clothMesh.receiveShadow = true;
        entry.object.add(clothMesh);

        // Optional collider body mesh
        let bodyGeo: THREE.BufferGeometry | undefined;
        let bodyMat: THREE.MeshStandardMaterial | undefined;
        if (data.bodyVertexCount > 0 && data.bodyFaces.length > 0) {
          bodyGeo = new THREE.BufferGeometry();
          const bodyInit = new Float32Array(data.bodyVertexCount * 3);
          for (let i = 0; i < bodyInit.length; i += 1) {
            bodyInit[i] = data.bodyPositions[i] ?? 0;
          }
          bodyGeo.setAttribute("position", new THREE.BufferAttribute(bodyInit, 3));
          bodyGeo.setIndex(data.bodyFaces);
          bodyGeo.computeVertexNormals();
          bodyGeo.computeBoundingBox();
          bodyGeo.computeBoundingSphere();

          bodyMat = new THREE.MeshStandardMaterial({
            color: 0x94a3b8,
            roughness: 0.68,
            metalness: 0.12,
            transparent: true,
            opacity: 0.85,
            side: THREE.DoubleSide,
          });
          const bodyMesh = new THREE.Mesh(bodyGeo, bodyMat);
          bodyMesh.name = `${node.name}_Collider`;
          bodyMesh.castShadow = true;
          bodyMesh.receiveShadow = true;
          entry.object.add(bodyMesh);
        }

        entry.rollout = {
          runId,
          data,
          clothGeo,
          clothMat,
          clothMesh,
          bodyGeo,
          bodyMat,
          hasMultiComponent,
          currentFrame: 0,
        };
        entry.loadedRunId = runId;
        entry.loadingRunId = undefined;
        entry.meshStatsReported = true;

        this.callbacks.onMeshStats?.(entry.nodeId, {
          vertices: data.vertexCount,
          faces: Math.round(data.faces.length / 3),
        });
        if (entry.object.visible && this.latestState?.timeline.activeRunId === runId) {
          this.syncTimeline(this.latestState);
          this.callbacks.onStatus?.(data.warning ?? null);
          this.focusObject(entry.nodeId);
        }
      })
      .catch((err) => {
        if (this.disposed || ac.signal.aborted) return;
        entry.loadingRunId = undefined;
        const msg = err instanceof Error ? err.message : String(err);
        this.callbacks.onStatus?.(`NeDO 轨迹加载失败：${msg}`);
      })
      .finally(() => {
        this.abortControllers.delete(ac);
      });
  }

  private applyRolloutFrame(rt: RolloutRuntime, frameIdx: number): void {
    const { data, clothGeo, bodyGeo } = rt;
    if (data.returnedFrames <= 0) return;
    const clamped = Math.max(0, Math.min(data.returnedFrames - 1, Math.floor(frameIdx)));
    rt.currentFrame = clamped;

    const posAttr = clothGeo.getAttribute("position") as THREE.BufferAttribute;
    const arr = posAttr.array as Float32Array;
    const base = clamped * data.vertexCount * 3;
    for (let i = 0; i < arr.length; i += 1) {
      arr[i] = data.positions[base + i] ?? 0;
    }
    posAttr.needsUpdate = true;
    clothGeo.computeVertexNormals();
    clothGeo.computeBoundingBox();
    clothGeo.computeBoundingSphere();

    if (bodyGeo && data.bodyVertexCount > 0) {
      const bAttr = bodyGeo.getAttribute("position") as THREE.BufferAttribute;
      const bArr = bAttr.array as Float32Array;
      const bBase = clamped * data.bodyVertexCount * 3;
      for (let i = 0; i < bArr.length; i += 1) {
        bArr[i] = data.bodyPositions[bBase + i] ?? 0;
      }
      bAttr.needsUpdate = true;
      bodyGeo.computeVertexNormals();
      bodyGeo.computeBoundingBox();
      bodyGeo.computeBoundingSphere();
    }
  }

  public pickAtClientPoint(clientX: number, clientY: number): StudioPickResult | null {
    const rect = this.renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    const ndc = new THREE.Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    );

    this.raycaster.setFromCamera(ndc, this.camera);

    const pickables: THREE.Object3D[] = [];
    const mode = this.latestState?.mode ?? "edit";
    for (const entry of this.nodeEntries.values()) {
      if (!entry.object.visible) continue;
      if (mode === "preview" && (entry.kind === "light" || entry.kind === "camera")) continue;
      pickables.push(modelSubject(entry));
    }

    const intersections = this.raycaster.intersectObjects(pickables, true);
    for (const hit of intersections) {
      const nodeId = findOwningNodeId(hit.object);
      if (!nodeId) continue;
      const entry = this.nodeEntries.get(nodeId);
      if (!entry) continue;
      const box = new THREE.Box3().setFromObject(modelSubject(entry));
      const min: Vec3Tuple = box.isEmpty()
        ? [hit.point.x, hit.point.y, hit.point.z]
        : [round3(box.min.x), round3(box.min.y), round3(box.min.z)];
      const max: Vec3Tuple = box.isEmpty()
        ? [hit.point.x, hit.point.y, hit.point.z]
        : [round3(box.max.x), round3(box.max.y), round3(box.max.z)];
      return {
        nodeId,
        name: entry.object.name || nodeId,
        kind: entry.kind,
        point: [round3(hit.point.x), round3(hit.point.y), round3(hit.point.z)],
        bboxMin: min,
        bboxMax: max,
      };
    }

    return null;
  }

  public boxSelectNormalized(rect: NormalizedScreenRect): FrustumHitResult[] {
    const mode = this.latestState?.mode ?? "edit";
    const candidates: Array<{
      nodeId: string;
      name: string;
      kind: string;
      object: THREE.Object3D;
    }> = [];

    for (const entry of this.nodeEntries.values()) {
      if (!entry.object.visible) continue;
      if (mode === "preview" && (entry.kind === "light" || entry.kind === "camera")) continue;
      candidates.push({
        nodeId: entry.nodeId,
        name: entry.object.name || entry.nodeId,
        kind: entry.kind,
        object: modelSubject(entry),
      });
    }

    return selectObjectsInScreenRect(this.camera, candidates, rect);
  }

  public renderOnce(includeGizmo = true): void {
    if (this.disposed) return;
    if (!this.composerFailed) {
      try {
        this.composer.render();
      } catch {
        this.composerFailed = true;
        this.renderer.render(this.scene, this.camera);
      }
    } else {
      this.renderer.render(this.scene, this.camera);
    }

    if (includeGizmo && this.viewportGizmo) {
      try {
        this.renderer.autoClear = false;
        this.renderer.clearDepth();
        this.viewportGizmo.render();
        this.renderer.autoClear = true;
      } catch {
        this.renderer.autoClear = true;
      }
    }
  }

  /**
   * Synchronously renders the current frame, crops to the selection rect (with slight context padding,
   * or full viewport when rect is null), burns in the blue dashed selection border and optional
   * annotation arrows/labels, and returns a crisp PNG File ready to send to the Agent.
   */
  public async captureAnnotatedCrop(
    rect: NormalizedScreenRect | null,
    annotations?: ViewportAnnotationArrow[],
  ): Promise<File | null> {
    if (this.disposed) return null;

    // Render cleanly without the orientation cube before synchronous WebGL readback
    this.renderOnce(false);

    const srcCanvas = this.renderer.domElement;
    const sw = srcCanvas.width;
    const sh = srcCanvas.height;
    if (sw <= 0 || sh <= 0) {
      this.renderOnce(true);
      return null;
    }

    const norm = rect ? normalizeScreenRect(rect) : null;
    const padX = norm ? Math.max(0.04, (norm.x1 - norm.x0) * 0.14) : 0;
    const padY = norm ? Math.max(0.04, (norm.y1 - norm.y0) * 0.14) : 0;

    const cropNormX0 = norm ? Math.max(0, norm.x0 - padX) : 0;
    const cropNormY0 = norm ? Math.max(0, norm.y0 - padY) : 0;
    const cropNormX1 = norm ? Math.min(1, norm.x1 + padX) : 1;
    const cropNormY1 = norm ? Math.min(1, norm.y1 + padY) : 1;

    const sx = Math.floor(cropNormX0 * sw);
    const sy = Math.floor(cropNormY0 * sh);
    const cropW = Math.max(16, Math.ceil((cropNormX1 - cropNormX0) * sw));
    const cropH = Math.max(16, Math.ceil((cropNormY1 - cropNormY0) * sh));

    // Target resolution: upscale small crops slightly for VLM readability, cap large frames at 1440px
    const maxDim = Math.max(cropW, cropH);
    let scale = 1;
    if (maxDim < 520) {
      scale = Math.min(2, 520 / maxDim);
    } else if (maxDim > 1440) {
      scale = 1440 / maxDim;
    }

    const outW = Math.max(32, Math.round(cropW * scale));
    const outH = Math.max(32, Math.round(cropH * scale));

    const outCanvas = document.createElement("canvas");
    outCanvas.width = outW;
    outCanvas.height = outH;
    const ctx = outCanvas.getContext("2d");
    if (!ctx) {
      this.renderOnce(true);
      return null;
    }

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(srcCanvas, sx, sy, cropW, cropH, 0, 0, outW, outH);

    // Restore gizmo on screen immediately after synchronous copy
    this.renderOnce(true);

    const mapNormX = (nx: number) => ((nx - cropNormX0) / Math.max(1e-5, cropNormX1 - cropNormX0)) * outW;
    const mapNormY = (ny: number) => ((ny - cropNormY0) / Math.max(1e-5, cropNormY1 - cropNormY0)) * outH;

    // Burn in crisp blue dashed selection border when rect is provided
    if (norm) {
      const bx0 = mapNormX(norm.x0);
      const by0 = mapNormY(norm.y0);
      const bw = Math.max(2, mapNormX(norm.x1) - bx0);
      const bh = Math.max(2, mapNormY(norm.y1) - by0);

      ctx.save();
      ctx.fillStyle = "rgba(79, 140, 255, 0.08)";
      ctx.fillRect(bx0, by0, bw, bh);

      ctx.lineWidth = Math.max(2, Math.round(outW / 320));
      ctx.strokeStyle = "#4f8cff";
      ctx.setLineDash([8, 5]);
      ctx.strokeRect(bx0, by0, bw, bh);
      ctx.setLineDash([]);

      // Bright corner brackets
      const cornerLen = Math.min(16, bw * 0.25, bh * 0.25);
      ctx.lineWidth = Math.max(2.5, Math.round(outW / 240));
      ctx.strokeStyle = "#93c5fd";
      ctx.beginPath();
      // TL
      ctx.moveTo(bx0, by0 + cornerLen);
      ctx.lineTo(bx0, by0);
      ctx.lineTo(bx0 + cornerLen, by0);
      // TR
      ctx.moveTo(bx0 + bw - cornerLen, by0);
      ctx.lineTo(bx0 + bw, by0);
      ctx.lineTo(bx0 + bw, by0 + cornerLen);
      // BR
      ctx.moveTo(bx0 + bw, by0 + bh - cornerLen);
      ctx.lineTo(bx0 + bw, by0 + bh);
      ctx.lineTo(bx0 + bw - cornerLen, by0 + bh);
      // BL
      ctx.moveTo(bx0 + cornerLen, by0 + bh);
      ctx.lineTo(bx0, by0 + bh);
      ctx.lineTo(bx0, by0 + bh - cornerLen);
      ctx.stroke();
      ctx.restore();
    }

    // Burn in optional annotation arrows + labels
    if (annotations && annotations.length > 0) {
      for (const arrow of annotations) {
        const ax0 = mapNormX(arrow.x0);
        const ay0 = mapNormY(arrow.y0);
        const ax1 = mapNormX(arrow.x1);
        const ay1 = mapNormY(arrow.y1);
        const dx = ax1 - ax0;
        const dy = ay1 - ay0;
        const len = Math.hypot(dx, dy);
        if (len < 6) continue;

        const angle = Math.atan2(dy, dx);
        const headLen = Math.max(12, Math.min(22, len * 0.28));
        const headAngle = Math.PI / 6;

        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";

        // Dark outer casing for readability against bright meshes
        ctx.strokeStyle = "rgba(9, 10, 15, 0.85)";
        ctx.lineWidth = 6;
        ctx.beginPath();
        ctx.moveTo(ax0, ay0);
        ctx.lineTo(ax1 - Math.cos(angle) * (headLen * 0.65), ay1 - Math.sin(angle) * (headLen * 0.65));
        ctx.stroke();

        // Warm red-orange arrow shaft
        ctx.strokeStyle = "#f97316";
        ctx.lineWidth = 3.2;
        ctx.beginPath();
        ctx.moveTo(ax0, ay0);
        ctx.lineTo(ax1 - Math.cos(angle) * (headLen * 0.65), ay1 - Math.sin(angle) * (headLen * 0.65));
        ctx.stroke();

        // Filled arrowhead
        ctx.fillStyle = "#ef4444";
        ctx.strokeStyle = "rgba(9, 10, 15, 0.85)";
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(ax1, ay1);
        ctx.lineTo(
          ax1 - headLen * Math.cos(angle - headAngle),
          ay1 - headLen * Math.sin(angle - headAngle),
        );
        ctx.lineTo(
          ax1 - headLen * Math.cos(angle + headAngle),
          ay1 - headLen * Math.sin(angle + headAngle),
        );
        ctx.closePath();
        ctx.fill();
        ctx.stroke();

        if (arrow.label?.trim()) {
          const text = arrow.label.trim();
          ctx.font = "600 13px ui-sans-serif, system-ui, sans-serif";
          const tw = ctx.measureText(text).width;
          const px = Math.max(8, Math.min(outW - tw - 18, ax0 - tw * 0.5));
          const py = Math.max(22, Math.min(outH - 8, ay0 - 10));
          ctx.fillStyle = "rgba(15, 16, 22, 0.88)";
          ctx.fillRect(px - 6, py - 15, tw + 12, 20);
          ctx.strokeStyle = "#f97316";
          ctx.lineWidth = 1;
          ctx.strokeRect(px - 6, py - 15, tw + 12, 20);
          ctx.fillStyle = "#fff7ed";
          ctx.fillText(text, px, py);
        }
        ctx.restore();
      }
    }

    const blob = await new Promise<Blob | null>((resolve) => {
      outCanvas.toBlob((b) => resolve(b), "image/png");
    });
    if (!blob) return null;
    return new File([blob], "viewport-selection.png", { type: "image/png" });
  }

  public focusObject(nodeId?: string): void {
    const box = new THREE.Box3();
    const targetIds: string[] = [];

    if (nodeId && this.nodeEntries.has(nodeId)) {
      targetIds.push(nodeId);
    } else if (this.latestState && this.latestState.selectedIds.length > 0) {
      targetIds.push(...this.latestState.selectedIds);
    } else {
      for (const entry of this.nodeEntries.values()) {
        if (!entry.object.visible) continue;
        if (entry.kind === "light" || entry.kind === "camera") continue;
        targetIds.push(entry.nodeId);
      }
    }

    for (const id of targetIds) {
      const entry = this.nodeEntries.get(id);
      if (!entry) continue;
      entry.object.updateWorldMatrix(true, true);
      const subject = entry.rollout?.clothMesh ?? modelSubject(entry);
      box.expandByObject(subject, true);
    }

    if (box.isEmpty()) {
      this.resetCamera();
      return;
    }

    const center = new THREE.Vector3();
    const size = new THREE.Vector3();
    box.getCenter(center);
    box.getSize(size);

    const radius = Math.max(size.length() * 0.5, 0.05);
    const halfFovRad = THREE.MathUtils.degToRad(this.camera.fov * 0.5);
    const limitingFov = Math.atan(Math.tan(halfFovRad) * Math.min(1, this.camera.aspect));
    const distance = THREE.MathUtils.clamp(radius / Math.sin(limitingFov) * 1.03, 0.16, 100);

    const viewDir = new THREE.Vector3().subVectors(this.camera.position, this.orbitControls.target);
    const focused = targetIds.length === 1 ? this.nodeEntries.get(targetIds[0]) : undefined;
    if (focused?.object.getObjectByName("NedoCloth")) {
      // Frame the fabric face-on, independently of the simulation ground extent.
      viewDir.set(-0.72, 0.32, 1).applyQuaternion(focused.object.quaternion);
    }
    if (viewDir.lengthSq() < 1e-6) {
      viewDir.set(0.58, 0.42, 0.7);
    }
    viewDir.normalize();

    const endPos = center.clone().addScaledVector(viewDir, distance);
    this.startCameraTransition(endPos, center);
  }

  public resetCamera(): void {
    this.startCameraTransition(DEFAULT_CAMERA_POS.clone(), DEFAULT_CAMERA_TARGET.clone());
  }

  public setCameraPreset(preset: "perspective" | "front" | "top" | "right"): void {
    const target = this.orbitControls.target.clone();
    const dist = Math.max(0.16, this.camera.position.distanceTo(target));
    const dir = new THREE.Vector3();

    switch (preset) {
      case "front":
        dir.set(0, 0, 1);
        break;
      case "top":
        dir.set(0, 1, 0.001).normalize();
        break;
      case "right":
        dir.set(1, 0, 0);
        break;
      case "perspective":
      default:
        dir.set(0.58, 0.42, 0.7).normalize();
        break;
    }

    const endPos = target.clone().addScaledVector(dir, dist);
    this.startCameraTransition(endPos, target);
  }

  private startCameraTransition(endPos: THREE.Vector3, endTarget: THREE.Vector3): void {
    this.cameraAnim = {
      startPos: this.camera.position.clone(),
      endPos,
      startTarget: this.orbitControls.target.clone(),
      endTarget,
      startTime: performance.now(),
      durationMs: 260,
    };
  }

  public async exportGlb(): Promise<Blob> {
    const exportRoot = new THREE.Group();
    exportRoot.name = "PCAgentStudioScene";

    for (const entry of this.nodeEntries.values()) {
      if (!entry.object.visible) continue;
      if (entry.kind === "light" || entry.kind === "camera") continue;

      entry.object.updateWorldMatrix(true, true);
      const cloned = entry.object.clone(true);
      const toRemove: THREE.Object3D[] = [];
      cloned.traverse((child) => {
        if (child.userData?.excludeFromExport) {
          toRemove.push(child);
        }
      });
      for (const rem of toRemove) {
        rem.parent?.remove(rem);
      }
      exportRoot.add(cloned);
    }

    const exporter = new GLTFExporter();
    const result = await exporter.parseAsync(exportRoot, { binary: true, onlyVisible: true });
    if (result instanceof ArrayBuffer) {
      return new Blob([result], { type: "model/gltf-binary" });
    }
    return new Blob([JSON.stringify(result)], { type: "model/gltf+json" });
  }

  private readonly tick = (now: number): void => {
    if (this.disposed) return;
    this.rafId = requestAnimationFrame(this.tick);

    const deltaMs = Math.min(100, Math.max(0, now - this.lastTickMs));
    this.lastTickMs = now;

    if (this.latestState?.mode === "code" || document.hidden) return;
    // Smooth camera preset / focus transition
    if (this.cameraAnim) {
      const t = Math.min(1, (now - this.cameraAnim.startTime) / this.cameraAnim.durationMs);
      const eased = 1 - Math.pow(1 - t, 3);
      this.camera.position.lerpVectors(this.cameraAnim.startPos, this.cameraAnim.endPos, eased);
      this.orbitControls.target.lerpVectors(
        this.cameraAnim.startTarget,
        this.cameraAnim.endTarget,
        eased,
      );
      if (t >= 1) {
        this.cameraAnim = null;
      }
    }

    // 60fps NeDO rollout playback directly on GPU BufferAttributes
    const tl = this.latestState?.timeline;
    if (tl?.playing) {
      let activeRt: RolloutRuntime | null = null;
      for (const entry of this.nodeEntries.values()) {
        if (!entry.rollout || !entry.object.visible) continue;
        if (!tl.activeRunId || tl.activeRunId === entry.rollout.runId) {
          activeRt = entry.rollout;
          break;
        }
      }
      if (activeRt && activeRt.data.returnedFrames > 1) {
        const frameIntervalMs = Math.max(16, (activeRt.data.dt || 1 / 30) * 1000);
        this.rolloutAccumMs += deltaMs * Math.max(0.1, tl.speed || 1);
        if (this.rolloutAccumMs >= frameIntervalMs) {
          const steps = Math.floor(this.rolloutAccumMs / frameIntervalMs);
          this.rolloutAccumMs %= frameIntervalMs;
          const nextFrame = (activeRt.currentFrame + steps) % activeRt.data.returnedFrames;
          this.applyRolloutFrame(activeRt, nextFrame);
          this.callbacks.onTimelineUpdate?.({ frame: nextFrame });
        }
      }
    }

    this.orbitControls.update();
    if (this.dirty || this.cameraAnim || this.viewportGizmo?.animating) {
      this.dirty = false;
      this.renderOnce(true);
    }
  };

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    cancelAnimationFrame(this.rafId);
    this.container.removeEventListener("pointermove", this.invalidate);
    this.container.removeEventListener("pointerleave", this.invalidate);
    this.studioBackdrop.dispose();

    for (const ac of this.abortControllers) {
      ac.abort();
    }
    this.abortControllers.clear();

    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }

    if (this.viewportGizmo) {
      try {
        this.viewportGizmo.detachControls();
        this.viewportGizmo.dispose();
      } catch {
        // Ignore gizmo cleanup issues
      }
      this.viewportGizmo = null;
    }

    this.transformControls.detach();
    this.scene.remove(this.transformHelper);
    this.transformControls.dispose();

    this.orbitControls.dispose();

    for (const entry of this.nodeEntries.values()) {
      this.scene.remove(entry.object);
      disposeObjectResources(entry.object);
    }
    this.nodeEntries.clear();

    this.scene.remove(this.gridHelper);
    disposeObjectResources(this.gridHelper);
    this.scene.remove(this.shadowGround);
    disposeObjectResources(this.shadowGround);

    this.outlinePass.dispose();
    this.composer.dispose();
    this.envRenderTarget.dispose();
    this.roomEnvironment.dispose();
    this.pmremGenerator.dispose();

    this.renderer.dispose();
    if (this.renderer.domElement.parentNode === this.container) {
      this.container.removeChild(this.renderer.domElement);
    }
  }
}
