import test from "node:test";
import assert from "node:assert/strict";
import * as THREE from "three";
import {
  buildSelectionFrustum,
  normalizeScreenRect,
  selectObjectsInScreenRect,
} from "./frustum-select.ts";

function makeTopDownCamera() {
  const camera = new THREE.PerspectiveCamera(45, 1, 0.1, 100);
  camera.position.set(0, 6, 0);
  camera.up.set(0, 0, -1);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
  return camera;
}

test("1. Object completely inside marquee rect is hit with all vertices matched", () => {
  const camera = makeTopDownCamera();
  const sphere = new THREE.Mesh(
    new THREE.SphereGeometry(0.35, 16, 12),
    new THREE.MeshBasicMaterial(),
  );
  sphere.position.set(0, 0, 0);
  sphere.updateWorldMatrix(true, true);

  const hits = selectObjectsInScreenRect(
    camera,
    [{ nodeId: "sphere_1", name: "CenterSphere", kind: "primitive", object: sphere }],
    { x0: 0.3, y0: 0.3, x1: 0.7, y1: 0.7 },
  );

  assert.equal(hits.length, 1);
  assert.equal(hits[0].nodeId, "sphere_1");
  assert.equal(hits[0].name, "CenterSphere");
  assert.ok((hits[0].totalVertices ?? 0) > 0);
  assert.equal(hits[0].matchedVertices, hits[0].totalVertices);
  assert.ok(hits[0].matchedBboxMin);
  assert.ok(hits[0].matchedBboxMax);
});

test("2. Object completely outside marquee rect is not hit", () => {
  const camera = makeTopDownCamera();
  const box = new THREE.Mesh(
    new THREE.BoxGeometry(0.4, 0.4, 0.4),
    new THREE.MeshBasicMaterial(),
  );
  box.position.set(-1.8, 0, 1.8); // bottom-left quadrant of viewport
  box.updateWorldMatrix(true, true);

  const hits = selectObjectsInScreenRect(
    camera,
    [{ nodeId: "box_far", name: "FarCube", kind: "primitive", object: box }],
    { x0: 0.65, y0: 0.05, x1: 0.98, y1: 0.38 }, // top-right quadrant
  );

  assert.equal(hits.length, 0);
});

test("3. Cloth corner edge case: center outside marquee still hits and localizes corner vertices", () => {
  const camera = makeTopDownCamera();

  // Large 4x4m cloth mesh centered at (0,0,0), spanning [-2, 2] in X and Z
  const clothGeo = new THREE.PlaneGeometry(4, 4, 24, 24);
  clothGeo.rotateX(-Math.PI / 2);
  const cloth = new THREE.Mesh(clothGeo, new THREE.MeshBasicMaterial());
  cloth.position.set(0, 0, 0);
  cloth.updateWorldMatrix(true, true);

  const rect = { x0: 0.7, y0: 0.05, x1: 0.98, y1: 0.45 };

  // Verify the cloth center (0,0,0) is indeed OUTSIDE this sub-frustum
  const frustum = buildSelectionFrustum(camera, rect);
  assert.equal(
    frustum.containsPoint(new THREE.Vector3(0, 0, 0)),
    false,
    "Cloth bounding-sphere center (0,0,0) must be outside the top-right marquee",
  );

  const hits = selectObjectsInScreenRect(
    camera,
    [{ nodeId: "cloth_1", name: "DeformableCloth", kind: "nedo_rollout", object: cloth }],
    rect,
  );

  assert.equal(hits.length, 1, "Cloth must still be selected when only its corner is boxed");
  const hit = hits[0];
  assert.equal(hit.nodeId, "cloth_1");
  assert.ok(
    hit.totalVertices === 25 * 25,
    `Expected 625 cloth vertices, got ${hit.totalVertices}`,
  );
  assert.ok(
    (hit.matchedVertices ?? 0) > 0 && (hit.matchedVertices ?? 0) < (hit.totalVertices ?? 0),
    `Expected partial corner match (0 < matched < total), got ${hit.matchedVertices}/${hit.totalVertices}`,
  );
  assert.ok(hit.matchedBboxMin && hit.matchedBboxMax, "Matched corner bbox must be present");

  // Top-right corner in top-down view corresponds to +X (> 0.9) and -Z (< -0.2)
  assert.ok(
    hit.matchedBboxMin[0] > 0.85,
    `Expected matchedBboxMin.x > 0.85, got ${hit.matchedBboxMin[0]}`,
  );
  assert.ok(
    hit.matchedBboxMax[0] <= 2.001,
    `Expected matchedBboxMax.x <= 2.0, got ${hit.matchedBboxMax[0]}`,
  );
  assert.ok(
    hit.matchedBboxMin[2] >= -2.001,
    `Expected matchedBboxMin.z >= -2.0, got ${hit.matchedBboxMin[2]}`,
  );
  assert.ok(
    hit.matchedBboxMax[2] < -0.15,
    `Expected matchedBboxMax.z < -0.15, got ${hit.matchedBboxMax[2]}`,
  );
});

test("4. Reversed drag coordinates (x0 > x1 and y0 > y1) normalize cleanly", () => {
  const camera = makeTopDownCamera();
  const sphere = new THREE.Mesh(
    new THREE.SphereGeometry(0.3, 12, 10),
    new THREE.MeshBasicMaterial(),
  );
  sphere.position.set(1.2, 0, -1.2); // top-right quadrant
  sphere.updateWorldMatrix(true, true);

  const reversed = { x0: 0.95, y0: 0.45, x1: 0.65, y1: 0.05 };
  const normalized = normalizeScreenRect(reversed);
  assert.deepEqual(normalized, { x0: 0.65, y0: 0.05, x1: 0.95, y1: 0.45 });

  const forwardHits = selectObjectsInScreenRect(
    camera,
    [{ nodeId: "s_rev", name: "CornerSphere", kind: "primitive", object: sphere }],
    normalized,
  );
  const reversedHits = selectObjectsInScreenRect(
    camera,
    [{ nodeId: "s_rev", name: "CornerSphere", kind: "primitive", object: sphere }],
    reversed,
  );

  assert.equal(forwardHits.length, 1);
  assert.equal(reversedHits.length, 1);
  assert.equal(reversedHits[0].matchedVertices, forwardHits[0].matchedVertices);
});

test("5. OrthographicCamera and hidden object filtering behave properly", () => {
  const ortho = new THREE.OrthographicCamera(-3, 3, 3, -3, 0.1, 50);
  ortho.position.set(0, 5, 0);
  ortho.up.set(0, 0, -1);
  ortho.lookAt(0, 0, 0);
  ortho.updateMatrixWorld(true);
  ortho.updateProjectionMatrix();

  const visibleMesh = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5));
  visibleMesh.position.set(1.5, 0, -1.5);
  const hiddenMesh = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5));
  hiddenMesh.position.set(1.5, 0, -1.5);
  hiddenMesh.visible = false;

  const hits = selectObjectsInScreenRect(
    ortho,
    [
      { nodeId: "vis", name: "VisibleBox", kind: "primitive", object: visibleMesh },
      { nodeId: "hid", name: "HiddenBox", kind: "primitive", object: hiddenMesh },
    ],
    { x0: 0.6, y0: 0.1, x1: 0.95, y1: 0.45 },
  );

  assert.equal(hits.length, 1);
  assert.equal(hits[0].nodeId, "vis");
});
