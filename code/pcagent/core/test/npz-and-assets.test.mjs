import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  buildZipBuffer,
  encodeNpyBuffer,
  inspectAsset,
  loadRolloutForPlayback,
  parseSimpleYaml,
  validateNedoYaml,
} from "../src/index.ts";

describe("NPZ/NPY reader, Rollout downsampling, and AssetInspector", () => {
  it("inspects garment.npz, tet.npz, yaml, valid/invalid .pt, and corrupt files", () => {
    const garmentNpz = buildZipBuffer({
      "rest.npy": encodeNpyBuffer(new Float32Array(12), [4, 3]),
      "triangles.npy": encodeNpyBuffer(new Int32Array([0, 1, 2, 0, 2, 3]), [2, 3]),
      "cloth_positions.npy": encodeNpyBuffer(new Float32Array(12), [4, 3]),
      "cloth_velocities.npy": encodeNpyBuffer(new Float32Array(12), [4, 3]),
      "component_id.npy": encodeNpyBuffer(new Int32Array([0, 0, 0, 0]), [4]),
    });
    const garmentSummary = inspectAsset("garment.npz", garmentNpz);
    assert.equal(garmentSummary.kind, "nedo_garment_npz");
    assert.equal(garmentSummary.valid, true);
    assert.equal(garmentSummary.metadata.vertices, 4);
    assert.equal(garmentSummary.metadata.faces, 2);

    const tetNpz = buildZipBuffer({
      "rest.npy": encodeNpyBuffer(new Float32Array(15), [5, 3]),
      "tets.npy": encodeNpyBuffer(new Int32Array([0, 1, 2, 3, 1, 2, 3, 4]), [2, 4]),
    });
    const tetSummary = inspectAsset("ball.npz", tetNpz);
    assert.equal(tetSummary.kind, "nedo_tet_npz");
    assert.equal(tetSummary.metadata.tets, 2);

    const yamlText = `
base_config: ../../config.yaml
material:
  density: 0.4
  tri_ke: 20.0
physics:
  dt: 0.003333
solver:
  iterations: 15
scene:
  type: cloth_sphere
  resolution: 21
`;
    const yamlSummary = inspectAsset("sphere.yaml", Buffer.from(yamlText, "utf8"));
    assert.equal(yamlSummary.kind, "nedo_yaml");
    assert.equal(yamlSummary.valid, true);
    assert.equal(yamlSummary.metadata.sceneType, "cloth_sphere");

    const fakePt = buildZipBuffer({
      "archive/data.pkl": Buffer.from("pickle-stub"),
      "archive/data/0": Buffer.alloc(64),
      "archive/data/1": Buffer.alloc(64),
    });
    const ptSummary = inspectAsset("2026-12-05.pt", fakePt);
    assert.equal(ptSummary.kind, "torch_checkpoint");
    assert.equal(ptSummary.valid, true);
    assert.equal(ptSummary.metadata.tensorStorageCount, 2);

    const corrupt = inspectAsset("broken.npz", Buffer.from("not-a-zip"));
    assert.equal(corrupt.valid, false);

    const obsTracksNpz = buildZipBuffer({
      "timestamps.npy": encodeNpyBuffer(new Float32Array(12), [12]),
      "cloth_points.npy": encodeNpyBuffer(new Float32Array(12 * 10 * 3), [12, 10, 3]),
      "pin_positions.npy": encodeNpyBuffer(new Float32Array(12 * 2 * 3), [12, 2, 3]),
    });
    const obsTracksSummary = inspectAsset("obs_tracks.npz", obsTracksNpz);
    assert.equal(obsTracksSummary.kind, "obs_tracks_npz");
    assert.equal(obsTracksSummary.valid, true);
    assert.equal(obsTracksSummary.warnings.length, 0);
    assert.match(obsTracksSummary.summaryText, /12 帧/);
    assert.match(obsTracksSummary.summaryText, /pin_positions=\[12×2×3\] float32/);

    const depthNpy = encodeNpyBuffer(new Float32Array(480 * 848), [480, 848]);
    const npySummary = inspectAsset("0.npy", depthNpy);
    assert.equal(npySummary.kind, "npy_array");
    assert.equal(npySummary.valid, true);
    assert.match(npySummary.summaryText, /480, 848/);
  });

  it("loads rollout.npz for Three.js playback and auto-downsamples over frame limit", () => {
    const frames = 20;
    const verts = 3;
    const pos = new Float32Array(frames * verts * 3);
    for (let f = 0; f < frames; f += 1) {
      pos[f * 9 + 1] = f * 0.1;
    }
    const rolloutBuf = buildZipBuffer({
      "positions.npy": encodeNpyBuffer(pos, [frames, verts, 3]),
      "body_positions.npy": encodeNpyBuffer(new Float32Array(frames * 3 * 3), [frames, 3, 3]),
      "faces.npy": encodeNpyBuffer(new Int32Array([0, 1, 2]), [1, 3]),
      "body_faces.npy": encodeNpyBuffer(new Int32Array([0, 1, 2]), [1, 3]),
      "component_id.npy": encodeNpyBuffer(new Int32Array([0, 0, 0]), [3]),
      "dt.npy": encodeNpyBuffer(new Float64Array([1 / 30]), [1]),
    });

    const full = loadRolloutForPlayback(rolloutBuf, { maxFrames: 50 });
    assert.equal(full.totalFrames, 20);
    assert.equal(full.returnedFrames, 20);
    assert.equal(full.downsampled, false);

    const sampled = loadRolloutForPlayback(rolloutBuf, { maxFrames: 5 });
    assert.equal(sampled.downsampled, true);
    assert.equal(sampled.frameStride, 4);
    assert.ok(sampled.returnedFrames <= 6);
    assert.ok(sampled.warning);
  });

  it("rejects invalid YAML settings like solver.dat=true in train mode or bad poisson_ratio", () => {
    const badTrain = parseSimpleYaml(`
solver:
  dat: true
train:
  steps: 100
  pool_size: 4
  batch_size: 8
`);
    const res = validateNedoYaml(badTrain, "train");
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes("solver.dat")));
    assert.ok(res.errors.some((e) => e.includes("batch_size")));

    const badPoisson = parseSimpleYaml(`
material:
  poisson_ratio: 0.55
scene:
  type: layered_beam
`);
    const res2 = validateNedoYaml(badPoisson, "infer");
    assert.equal(res2.valid, false);
    assert.ok(res2.errors.some((e) => e.includes("poisson_ratio")));
  });
});
