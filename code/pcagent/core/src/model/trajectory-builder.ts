import type {
  ClothMeshSpec,
  GraspTrackSpec,
  PhysicalBoundarySpec,
  PhysicalModelIR,
} from "../types.ts";
import type { PhysicalModelStore } from "./model-store.ts";

export type ClothTrajectoryPreset =
  | "single_corner_lift"
  | "double_corner_pull"
  | "two_edge_lift"
  | "free_drop";

export type ClothCornerKey = "min_x_min_z" | "max_x_max_z" | "min_x_max_z" | "max_x_min_z";

export interface BranchClothTrajectorySpec {
  preset: ClothTrajectoryPreset;
  /** Optional display name for the new immutable model version. */
  name?: string;
  /** Number of trajectory frames (defaults to parent frame count or 116). */
  frames?: number;
  /** Frame rate in Hz (defaults to parent fps or 30). */
  fps?: number;
  /** Vertical lift height in meters (default: 0.28 single_corner_lift/two_edge_lift, 0.24 double_corner_pull, 0.25 free_drop). */
  liftHeightM?: number;
  /** Horizontal displacement magnitude in meters (default: 0.08 single_corner_lift, 0.025 per corner double_corner_pull, 0.04 two_edge_lift). */
  lateralShiftM?: number;
  /** Corner selector for `single_corner_lift` (default: "min_x_min_z"). */
  corner?: ClothCornerKey;
  /** Hold duration at end of trajectory in seconds (default: 0.5). */
  holdSeconds?: number;
  /** Optional ground height override in meters (defaults to parent boundary.groundHeight ?? 0). */
  groundHeight?: number;
  /** Number of vertices per grasped corner cluster (1..4, default: 2). */
  pinsPerCorner?: number;
  /** Optional attachment stiffness override (defaults to parent boundary.attachmentStiffness ?? 1000). */
  attachmentStiffness?: number;
  /** Optional lineage note. */
  note?: string;
}

export interface ClothTrajectoryPatchResult {
  name: string;
  boundary: PhysicalBoundarySpec;
  geometry: PhysicalModelIR["geometry"];
  solverDefaults: PhysicalModelIR["solverDefaults"];
  pinnedVertexIds: number[];
  frames: number;
  fps: number;
  safetyNotes: string[];
  summaryText: string;
}

export interface BranchClothTrajectoryResult {
  model: PhysicalModelIR;
  pinnedVertexIds: number[];
  frames: number;
  fps: number;
  safetyNotes: string[];
  summaryText: string;
}

function smootherstep(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return x * x * x * (x * (x * 6 - 15) + 10);
}

function clamp(val: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, val));
}

function inferParentFps(parent: PhysicalModelIR): number {
  const ts = parent.boundary.timestamps;
  if (Array.isArray(ts) && ts.length >= 2) {
    const dt = (ts[ts.length - 1] - ts[0]) / (ts.length - 1);
    if (Number.isFinite(dt) && dt > 1e-4 && dt < 1.0) {
      return Math.round(1 / dt);
    }
  }
  return 30;
}

function pickCornerCluster(
  vertices: number[][],
  targetX: number,
  targetZ: number,
  count: number,
  exclude: Set<number>,
): number[] {
  const scored: Array<{ idx: number; dist2: number }> = [];
  for (let i = 0; i < vertices.length; i += 1) {
    if (exclude.has(i)) continue;
    const dx = vertices[i][0] - targetX;
    const dz = vertices[i][2] - targetZ;
    scored.push({ idx: i, dist2: dx * dx + dz * dz });
  }
  scored.sort((a, b) => a.dist2 - b.dist2 || a.idx - b.idx);
  const picked = scored.slice(0, count).map((s) => s.idx);
  for (const idx of picked) exclude.add(idx);
  return picked;
}

function makeLinearDisplacementTrack(
  vertexId: number,
  startPos: number[],
  delta: [number, number, number],
  frames: number,
  moveEndFraction = 0.78,
): GraspTrackSpec {
  const moveEnd = Math.max(1, Math.round((frames - 1) * moveEndFraction));
  const positions: number[][] = [];
  for (let f = 0; f < frames; f += 1) {
    const s = smootherstep(f / moveEnd);
    positions.push([
      Number((startPos[0] + delta[0] * s).toFixed(6)),
      Number((startPos[1] + delta[1] * s).toFixed(6)),
      Number((startPos[2] + delta[2] * s).toFixed(6)),
    ]);
  }
  return { clothVertexId: vertexId, positions };
}

/**
 * Deterministically builds a physically safe unseen cloth manipulation boundary & geometry patch
 * from an existing Cloth `PhysicalModelIR`, preserving all calibrated material parameters.
 */
export function buildClothTrajectoryPatch(
  parent: PhysicalModelIR,
  spec: BranchClothTrajectorySpec,
): ClothTrajectoryPatchResult {
  if (parent.taskType !== "cloth") {
    throw new Error(
      `buildClothTrajectoryPatch only supports cloth models (got "${parent.taskType}" for ${parent.modelId})`,
    );
  }
  const mesh = parent.geometry.mesh;
  if (!mesh || !Array.isArray(mesh.restVertices) || mesh.restVertices.length < 3) {
    throw new Error(`Parent model ${parent.modelId} does not contain an inline cloth mesh (geometry.mesh.restVertices)`);
  }

  const startVerts =
    Array.isArray(mesh.initialPositions) && mesh.initialPositions.length === mesh.restVertices.length
      ? mesh.initialPositions
      : mesh.restVertices;

  const frames = Math.max(16, Math.min(600, Math.floor(spec.frames ?? parent.boundary.timestamps?.length ?? 116)));
  const fps = Math.max(5, Math.min(120, Number(spec.fps ?? inferParentFps(parent))));
  const holdSeconds = Math.max(0, Math.min(5, Number(spec.holdSeconds ?? parent.solverDefaults?.holdSeconds ?? 0.5)));
  const groundHeight = Number(spec.groundHeight ?? parent.boundary.groundHeight ?? 0);
  const pinsPerCorner = Math.max(1, Math.min(4, Math.floor(spec.pinsPerCorner ?? 2)));
  const attachmentStiffness = Number(spec.attachmentStiffness ?? parent.boundary.attachmentStiffness ?? 1000);

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const v of startVerts) {
    if (v[0] < minX) minX = v[0];
    if (v[0] > maxX) maxX = v[0];
    if (v[1] < minY) minY = v[1];
    if (v[1] > maxY) maxY = v[1];
    if (v[2] < minZ) minZ = v[2];
    if (v[2] > maxZ) maxZ = v[2];
  }
  const spanX = Math.max(1e-3, maxX - minX);
  const spanZ = Math.max(1e-3, maxZ - minZ);
  const diagSpan = Math.hypot(spanX, spanZ);
  const centerX = (minX + maxX) * 0.5;
  const centerZ = (minZ + maxZ) * 0.5;

  const timestamps = Array.from({ length: frames }, (_, i) => Number((i / fps).toFixed(6)));
  const safetyNotes: string[] = [];

  // Ensure starting cloth sits cleanly on/above groundHeight
  const yLiftFloor = minY < groundHeight + 0.005 ? groundHeight + 0.005 - minY : 0;
  const basePositions = startVerts.map((v) => [v[0], Number((v[1] + yLiftFloor).toFixed(6)), v[2]]);

  const cornerTargets: Record<ClothCornerKey, [number, number]> = {
    min_x_min_z: [minX, minZ],
    max_x_max_z: [maxX, maxZ],
    min_x_max_z: [minX, maxZ],
    max_x_min_z: [maxX, minZ],
  };

  let boundary: PhysicalBoundarySpec;
  let nextMesh: ClothMeshSpec = {
    ...mesh,
    initialPositions: basePositions,
    initialVelocities: mesh.restVertices.map(() => [0, 0, 0]),
  };
  let pinnedVertexIds: number[] = [];
  let defaultName: string;

  if (spec.preset === "free_drop") {
    const dropHeight = clamp(Number(spec.liftHeightM ?? 0.25), 0.05, 1.2);
    const elevated = basePositions.map((v) => [v[0], Number((v[1] + dropHeight).toFixed(6)), v[2]]);
    nextMesh = { ...nextMesh, initialPositions: elevated };
    boundary = {
      mode: "free_drop",
      groundHeight,
      upAxis: parent.boundary.upAxis ?? "y",
      timestamps,
    };
    defaultName = `${parent.slug} — Free Drop (${dropHeight.toFixed(2)}m)`;
  } else if (spec.preset === "single_corner_lift") {
    const cornerKey: ClothCornerKey = spec.corner ?? "min_x_min_z";
    const [tx, tz] = cornerTargets[cornerKey];
    const used = new Set<number>();
    const cluster = pickCornerCluster(basePositions, tx, tz, pinsPerCorner, used);
    const liftH = clamp(Number(spec.liftHeightM ?? 0.28), 0.05, 0.8);
    const lateral = clamp(Number(spec.lateralShiftM ?? 0.08), -0.4, 0.4);
    // Shift diagonally toward opposite corner for natural drape & drag
    const dirX = centerX - tx;
    const dirZ = centerZ - tz;
    const dirNorm = Math.max(1e-6, Math.hypot(dirX, dirZ));
    const dx = (dirX / dirNorm) * lateral;
    const dz = (dirZ / dirNorm) * lateral;

    const graspTracks = cluster
      .slice()
      .sort((a, b) => a - b)
      .map((vid) => makeLinearDisplacementTrack(vid, basePositions[vid], [dx, liftH, dz], frames));
    pinnedVertexIds = graspTracks.map((g) => g.clothVertexId);
    boundary = {
      mode: "pinned_grasp",
      groundHeight,
      upAxis: parent.boundary.upAxis ?? "y",
      timestamps,
      graspTracks,
      attachmentStiffness,
    };
    defaultName = `${parent.slug} — Single-Corner Lift (${cornerKey}, +${liftH.toFixed(2)}m)`;
  } else if (spec.preset === "two_edge_lift") {
    const used = new Set<number>();
    const clusterA = pickCornerCluster(basePositions, minX, minZ, pinsPerCorner, used);
    const clusterB = pickCornerCluster(basePositions, maxX, minZ, pinsPerCorner, used);
    const liftH = clamp(Number(spec.liftHeightM ?? 0.28), 0.05, 0.8);
    const lateral = clamp(Number(spec.lateralShiftM ?? 0.04), -0.3, 0.3);
    // Rigidly translate both corners together so inter-corner distance stays constant (zero artificial stretch)
    const graspTracks = [...clusterA, ...clusterB]
      .sort((a, b) => a - b)
      .map((vid) => makeLinearDisplacementTrack(vid, basePositions[vid], [0, liftH, lateral], frames));
    pinnedVertexIds = graspTracks.map((g) => g.clothVertexId);
    boundary = {
      mode: "pinned_grasp",
      groundHeight,
      upAxis: parent.boundary.upAxis ?? "y",
      timestamps,
      graspTracks,
      attachmentStiffness,
    };
    defaultName = `${parent.slug} — Two-Edge Lift (+${liftH.toFixed(2)}m)`;
  } else if (spec.preset === "double_corner_pull") {
    const used = new Set<number>();
    const clusterA = pickCornerCluster(basePositions, minX, minZ, pinsPerCorner, used);
    const clusterB = pickCornerCluster(basePositions, maxX, maxZ, pinsPerCorner, used);
    const liftA = clamp(Number(spec.liftHeightM ?? 0.24), 0.05, 0.8);
    const liftB = Number((liftA * 0.88).toFixed(4)); // gentle 12% height tilt for realistic diagonal drape

    // Compute exact geometric strain guard so opposite-corner pulling never over-stretches the mesh (>12% diagonal elongation)
    const rawPull = Math.abs(Number(spec.lateralShiftM ?? 0.02));
    const maxSafeEndSpan = diagSpan * 1.12;
    const heightDiff = Math.abs(liftA - liftB);
    const maxSafeHorizontalSpan = Math.sqrt(Math.max(0, maxSafeEndSpan * maxSafeEndSpan - heightDiff * heightDiff));
    const maxSafePerCorner = Math.max(0, (maxSafeHorizontalSpan - diagSpan) * 0.5);
    const safePull = Math.min(rawPull, maxSafePerCorner);
    if (rawPull > maxSafePerCorner + 1e-4) {
      safetyNotes.push(
        `双角外拉单侧位移已从 ${(rawPull * 100).toFixed(1)} cm 安全限幅至 ${(safePull * 100).toFixed(1)} cm（布料对角跨度 ${(diagSpan * 100).toFixed(1)} cm，控制对角总伸长 ≤12% 以避免网格过度畸变）。`,
      );
    }

    const ux = (maxX - minX) / diagSpan;
    const uz = (maxZ - minZ) / diagSpan;
    const trackMap = new Map<number, GraspTrackSpec>();
    for (const vid of clusterA) {
      trackMap.set(vid, makeLinearDisplacementTrack(vid, basePositions[vid], [-ux * safePull, liftA, -uz * safePull], frames));
    }
    for (const vid of clusterB) {
      trackMap.set(vid, makeLinearDisplacementTrack(vid, basePositions[vid], [ux * safePull, liftB, uz * safePull], frames));
    }
    const graspTracks = Array.from(trackMap.keys())
      .sort((a, b) => a - b)
      .map((vid) => trackMap.get(vid)!);
    pinnedVertexIds = graspTracks.map((g) => g.clothVertexId);
    boundary = {
      mode: "pinned_grasp",
      groundHeight,
      upAxis: parent.boundary.upAxis ?? "y",
      timestamps,
      graspTracks,
      attachmentStiffness,
    };
    defaultName = `${parent.slug} — Double-Corner Diagonal Pull (+${liftA.toFixed(2)}m)`;
  } else {
    throw new Error(`Unsupported cloth trajectory preset: ${String(spec.preset)}`);
  }

  const solverDefaults: PhysicalModelIR["solverDefaults"] = {
    ...(parent.solverDefaults ?? {}),
    holdSeconds,
  };
  const geometry: PhysicalModelIR["geometry"] = {
    ...parent.geometry,
    mesh: nextMesh,
    vertexCount: nextMesh.restVertices.length,
    faceCount: nextMesh.triangles.length,
  };
  const name = spec.name?.trim() || defaultName;
  const summaryText = `preset=${spec.preset}, frames=${frames}@${fps}fps (+${holdSeconds}s hold), pins=[${pinnedVertexIds.join(",")}] (${pinnedVertexIds.length} verts), clothSpan=${spanX.toFixed(3)}x${spanZ.toFixed(3)}m`;

  return {
    name,
    boundary,
    geometry,
    solverDefaults,
    pinnedVertexIds,
    frames,
    fps,
    safetyNotes,
    summaryText,
  };
}

/**
 * Branch a new immutable Cloth `PhysicalModelIR` version from `parentModelId`, inheriting its calibrated
 * parameters and mesh while replacing `boundary` with a safe procedural unseen manipulation trajectory.
 */
export function branchClothTrajectory(
  modelStore: PhysicalModelStore,
  parentModelId: string,
  spec: BranchClothTrajectorySpec,
): BranchClothTrajectoryResult {
  const parent = modelStore.get(parentModelId);
  if (!parent) {
    throw new Error(`Parent PhysicalModelIR not found: ${parentModelId}`);
  }
  const patch = buildClothTrajectoryPatch(parent, spec);
  const noteParts = [
    spec.note?.trim() || `Branched unseen trajectory (${patch.summaryText}) from ${parent.modelId}`,
    ...patch.safetyNotes,
  ];
  const model = modelStore.createNewVersion(parent.modelId, {
    name: patch.name,
    geometry: patch.geometry,
    boundary: patch.boundary,
    solverDefaults: patch.solverDefaults,
    note: noteParts.join(" | "),
  });
  return {
    model,
    pinnedVertexIds: patch.pinnedVertexIds,
    frames: patch.frames,
    fps: patch.fps,
    safetyNotes: patch.safetyNotes,
    summaryText: patch.summaryText,
  };
}
