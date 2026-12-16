import * as THREE from "three";

/**
 * Normalized viewport rectangle where (0, 0) is top-left and (1, 1) is bottom-right.
 */
export interface NormalizedScreenRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface FrustumSelectCandidate {
  nodeId: string;
  name: string;
  kind: string;
  object: THREE.Object3D;
}

export interface FrustumHitResult {
  nodeId: string;
  name: string;
  kind: string;
  bboxMin: [number, number, number];
  bboxMax: [number, number, number];
  matchedVertices?: number;
  totalVertices?: number;
  matchedBboxMin?: [number, number, number];
  matchedBboxMax?: [number, number, number];
}

const MIN_RECT_SPAN = 1e-4;
const MAX_SAMPLED_VERTICES = 20_000;

/**
 * Orders reversed drag coordinates and clamps them into [0, 1].
 */
export function normalizeScreenRect(rect: NormalizedScreenRect): NormalizedScreenRect {
  const clamp01 = (v: number) => Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
  const x0 = clamp01(Math.min(rect.x0, rect.x1));
  const x1 = clamp01(Math.max(rect.x0, rect.x1));
  const y0 = clamp01(Math.min(rect.y0, rect.y1));
  const y1 = clamp01(Math.max(rect.y0, rect.y1));
  return { x0, y0, x1, y1 };
}

function isObjectWorldVisible(object: THREE.Object3D): boolean {
  let curr: THREE.Object3D | null = object;
  while (curr) {
    if (!curr.visible) return false;
    curr = curr.parent;
  }
  return true;
}

function makeInwardPlane(
  a: THREE.Vector3,
  b: THREE.Vector3,
  c: THREE.Vector3,
  interiorPoint: THREE.Vector3,
): THREE.Plane {
  const plane = new THREE.Plane().setFromCoplanarPoints(a, b, c);
  if (plane.distanceToPoint(interiorPoint) < 0) {
    plane.negate();
  }
  return plane;
}

/**
 * Builds an exact 6-plane world-space THREE.Frustum from a normalized [0..1] viewport rectangle.
 * Works for both PerspectiveCamera and OrthographicCamera by unprojecting the 8 NDC corners
 * and orienting every plane inward toward the frustum interior center.
 */
export function buildSelectionFrustum(
  camera: THREE.Camera,
  rect: NormalizedScreenRect,
): THREE.Frustum {
  camera.updateMatrixWorld(true);
  if (
    "updateProjectionMatrix" in camera &&
    typeof (camera as THREE.PerspectiveCamera | THREE.OrthographicCamera).updateProjectionMatrix ===
      "function"
  ) {
    (camera as THREE.PerspectiveCamera | THREE.OrthographicCamera).updateProjectionMatrix();
  }

  const norm = normalizeScreenRect(rect);
  let ndcLeft = norm.x0 * 2 - 1;
  let ndcRight = norm.x1 * 2 - 1;
  let ndcTop = 1 - norm.y0 * 2;
  let ndcBottom = 1 - norm.y1 * 2;

  if (ndcRight - ndcLeft < MIN_RECT_SPAN) {
    const mid = (ndcLeft + ndcRight) * 0.5;
    ndcLeft = mid - MIN_RECT_SPAN * 0.5;
    ndcRight = mid + MIN_RECT_SPAN * 0.5;
  }
  if (ndcTop - ndcBottom < MIN_RECT_SPAN) {
    const mid = (ndcTop + ndcBottom) * 0.5;
    ndcBottom = mid - MIN_RECT_SPAN * 0.5;
    ndcTop = mid + MIN_RECT_SPAN * 0.5;
  }

  // Unproject all 8 sub-frustum corners (near z = -1, far z = +1) into world space
  const ntl = new THREE.Vector3(ndcLeft, ndcTop, -1).unproject(camera);
  const ntr = new THREE.Vector3(ndcRight, ndcTop, -1).unproject(camera);
  const nbl = new THREE.Vector3(ndcLeft, ndcBottom, -1).unproject(camera);
  const nbr = new THREE.Vector3(ndcRight, ndcBottom, -1).unproject(camera);

  const ftl = new THREE.Vector3(ndcLeft, ndcTop, 1).unproject(camera);
  const ftr = new THREE.Vector3(ndcRight, ndcTop, 1).unproject(camera);
  const fbl = new THREE.Vector3(ndcLeft, ndcBottom, 1).unproject(camera);
  const fbr = new THREE.Vector3(ndcRight, ndcBottom, 1).unproject(camera);

  // Average of the 8 vertices of a convex frustum is guaranteed strictly interior
  const center = new THREE.Vector3()
    .add(ntl)
    .add(ntr)
    .add(nbl)
    .add(nbr)
    .add(ftl)
    .add(ftr)
    .add(fbl)
    .add(fbr)
    .multiplyScalar(1 / 8);

  const leftPlane = makeInwardPlane(ntl, nbl, fbl, center);
  const rightPlane = makeInwardPlane(ntr, fbr, nbr, center);
  const topPlane = makeInwardPlane(ntl, ftl, ntr, center);
  const bottomPlane = makeInwardPlane(nbl, nbr, fbr, center);
  const nearPlane = makeInwardPlane(ntl, ntr, nbr, center);
  const farPlane = makeInwardPlane(ftl, fbr, ftr, center);

  return new THREE.Frustum(
    leftPlane,
    rightPlane,
    topPlane,
    bottomPlane,
    nearPlane,
    farPlane,
  );
}

/**
 * Selects all visible candidate objects whose world-space bounding box intersects the
 * marquee frustum, and refines mesh/deformable cloth hits with per-vertex frustum membership
 * so the Agent receives exact 3D sub-region coordinates of partially boxed meshes.
 */
export function selectObjectsInScreenRect(
  camera: THREE.Camera,
  candidates: ReadonlyArray<FrustumSelectCandidate>,
  rect: NormalizedScreenRect,
): FrustumHitResult[] {
  const frustum = buildSelectionFrustum(camera, rect);
  const hits: FrustumHitResult[] = [];
  const tmpWorldPos = new THREE.Vector3();
  const tmpVertex = new THREE.Vector3();

  for (const candidate of candidates) {
    const obj = candidate.object;
    if (!obj || !isObjectWorldVisible(obj)) continue;

    obj.updateWorldMatrix(true, true);
    const worldBox = new THREE.Box3().setFromObject(obj);

    if (worldBox.isEmpty()) {
      obj.getWorldPosition(tmpWorldPos);
      if (!frustum.containsPoint(tmpWorldPos)) continue;
      worldBox.setFromCenterAndSize(tmpWorldPos, new THREE.Vector3(0.05, 0.05, 0.05));
    } else if (!frustum.intersectsBox(worldBox)) {
      continue;
    }

    const result: FrustumHitResult = {
      nodeId: candidate.nodeId,
      name: candidate.name,
      kind: candidate.kind,
      bboxMin: [worldBox.min.x, worldBox.min.y, worldBox.min.z],
      bboxMax: [worldBox.max.x, worldBox.max.y, worldBox.max.z],
    };

    // Collect visible mesh geometries to compute sub-region vertex hits
    const meshes: THREE.Mesh[] = [];
    let totalVertices = 0;
    obj.traverse((child) => {
      if (!child.visible) return;
      if (child.userData?.studioIgnoreVertexStats) return;
      if ((child as THREE.Mesh).isMesh) {
        const mesh = child as THREE.Mesh;
        const pos = mesh.geometry?.getAttribute("position");
        if (pos && pos.count > 0) {
          meshes.push(mesh);
          totalVertices += pos.count;
        }
      }
    });

    if (totalVertices > 0) {
      const stride = totalVertices > MAX_SAMPLED_VERTICES
        ? Math.ceil(totalVertices / MAX_SAMPLED_VERTICES)
        : 1;
      let sampledTotal = 0;
      let sampledMatched = 0;
      const matchedBox = new THREE.Box3();

      for (const mesh of meshes) {
        const pos = mesh.geometry.getAttribute("position");
        if (!pos) continue;
        const matWorld = mesh.matrixWorld;
        for (let i = 0; i < pos.count; i += stride) {
          sampledTotal += 1;
          tmpVertex.fromBufferAttribute(pos, i).applyMatrix4(matWorld);
          if (frustum.containsPoint(tmpVertex)) {
            sampledMatched += 1;
            matchedBox.expandByPoint(tmpVertex);
          }
        }
      }

      const estimatedMatched =
        stride === 1
          ? sampledMatched
          : sampledMatched === 0
            ? 0
            : Math.max(1, Math.min(totalVertices, Math.round((sampledMatched / sampledTotal) * totalVertices)));

      result.totalVertices = totalVertices;
      result.matchedVertices = estimatedMatched;

      if (!matchedBox.isEmpty()) {
        result.matchedBboxMin = [matchedBox.min.x, matchedBox.min.y, matchedBox.min.z];
        result.matchedBboxMax = [matchedBox.max.x, matchedBox.max.y, matchedBox.max.z];
      }
    }

    hits.push(result);
  }

  return hits;
}
