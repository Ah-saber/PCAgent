import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApprovalGate,
  ComputeTargetStore,
  FakeTransportAdapter,
  NedoRunManager,
  ObservationStore,
  WorkbenchEventBus,
  WorkspaceAssetStore,
  buildZipBuffer,
  encodeNpyBuffer,
  ensureWorkspaceLayout,
  formatObservationValidationText,
  validateObservation,
} from "../src/index.ts";
import { createPcagentExtension } from "../../extension/index.ts";

describe("Issue 002 — 4-partition workspace, read-only ObservationStore, missing-item validator & Pi tools", () => {
  it("initializes 4-partition workspace layout backward-compatibly with Phase-1 runs", () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-ws4-"));
    try {
      // Simulate pre-existing Phase-1 run directory before ensureWorkspaceLayout
      mkdirSync(join(tmp, "runs", "infer_legacy_001"), { recursive: true });
      writeFileSync(join(tmp, "runs", "infer_legacy_001", "run.json"), '{"runId":"infer_legacy_001"}', "utf8");

      const spec = ensureWorkspaceLayout(tmp);
      assert.equal(spec.schemaVersion, "pcagent.workspace/v1");
      assert.ok(existsSync(spec.observationsDir));
      assert.ok(existsSync(spec.modelsDir));
      assert.ok(existsSync(spec.assetsDir));
      assert.ok(existsSync(spec.runsDir));
      assert.ok(existsSync(spec.manifestFiles.observations));
      assert.ok(existsSync(spec.manifestFiles.models));
      assert.ok(existsSync(join(tmp, "runs", "infer_legacy_001", "run.json")));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("ingests read-only multi-modal observations, refuses duplicate ID overwrite, and verifies raw integrity", () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-obs-store-"));
    try {
      const src = join(tmp, "src_phystwin_cloth");
      mkdirSync(join(src, "color", "0"), { recursive: true });
      mkdirSync(join(src, "color", "1"), { recursive: true });
      mkdirSync(join(src, "depth", "0"), { recursive: true });
      writeFileSync(join(src, "color", "0", "0.png"), Buffer.from([137, 80, 78, 71, 1]));
      writeFileSync(join(src, "color", "0", "1.png"), Buffer.from([137, 80, 78, 71, 2]));
      writeFileSync(join(src, "color", "1", "0.png"), Buffer.from([137, 80, 78, 71, 3]));
      writeFileSync(join(src, "depth", "0", "0.npy"), Buffer.from("depth0"));
      writeFileSync(join(src, "depth", "0", "1.npy"), Buffer.from("depth1"));
      writeFileSync(join(src, "calibrate.pkl"), Buffer.from("calib-bytes"));
      writeFileSync(join(src, "gripper_action.npy"), Buffer.from("action-bytes"));
      writeFileSync(join(src, "metadata.json"), JSON.stringify({ fps: 30, resolution: [848, 480], mass_kg: 0.12 }), "utf8");

      const ws = join(tmp, "workspace");
      const store = new ObservationStore(ws);
      const obs = store.ingest({
        sourcePath: src,
        observationId: "obs_cloth_demo",
        name: "PhysTwin Cloth Lift",
        taskHint: "cloth",
      });

      assert.equal(obs.observationId, "obs_cloth_demo");
      assert.equal(obs.readOnly, true);
      assert.equal(obs.modalities.rgbCameras, 2);
      assert.equal(obs.modalities.rgbFrameCount, 3);
      assert.equal(obs.modalities.depthCameras, 1);
      assert.equal(obs.modalities.depthFrameCount, 2);
      assert.equal(obs.modalities.hasCalibration, true);
      assert.equal(obs.modalities.hasActionTrajectory, true);
      assert.equal(obs.modalities.measuredMassKg, 0.12);
      assert.equal(obs.modalities.fps, 30);
      assert.deepEqual(obs.modalities.resolution, [848, 480]);
      assert.equal(obs.files.length, 8);
      assert.equal(store.verifyIntegrity("obs_cloth_demo").valid, true);

      // Refuses silent overwrite of existing observationId
      assert.throws(
        () =>
          store.ingest({
            sourcePath: src,
            observationId: "obs_cloth_demo",
          }),
        /cannot be overwritten/,
      );

      // Integrity check catches tampering if raw file is modified externally
      writeFileSync(join(obs.rawDir, "calibrate.pkl"), Buffer.from("tampered"));
      const check = store.verifyIntegrity("obs_cloth_demo");
      assert.equal(check.valid, false);
      assert.ok(check.mismatches.some((m) => m.includes("calibrate.pkl")));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("flags hard gaps and prior-eligible gaps with physical risks and transitions to ready after explicit confirmation", () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-obs-val-"));
    try {
      const ws = join(tmp, "workspace");
      const store = new ObservationStore(ws);

      // Case A: RGB-only video lacking depth, calibration, action, density
      const rgbOnlyDir = join(tmp, "rgb_only");
      mkdirSync(rgbOnlyDir, { recursive: true });
      writeFileSync(join(rgbOnlyDir, "clip.mp4"), Buffer.from("mp4-stub"));
      const obsA = store.ingest({ sourcePath: rgbOnlyDir, observationId: "obs_rgb_only", taskHint: "cloth" });
      const valA = validateObservation(obsA, "cloth");
      assert.equal(valA.readyForModeling, false);
      assert.ok(valA.blockingGaps.some((g) => g.id === "missing_depth"));
      assert.ok(valA.blockingGaps.some((g) => g.id === "missing_calibration"));
      assert.ok(valA.priorEligibleGaps.some((g) => g.id === "missing_density" && g.physicalRisk.includes("简并")));
      assert.ok(valA.priorEligibleGaps.some((g) => g.id === "missing_action_trajectory"));

      // Case B: Complete RGB-D + calibration + tracks, missing only density & thickness
      const rgbdDir = join(tmp, "rgbd_cloth");
      mkdirSync(join(rgbdDir, "color", "0"), { recursive: true });
      mkdirSync(join(rgbdDir, "depth", "0"), { recursive: true });
      writeFileSync(join(rgbdDir, "color", "0", "0.png"), Buffer.from("rgb"));
      writeFileSync(join(rgbdDir, "depth", "0", "0.npy"), Buffer.from("depth"));
      writeFileSync(join(rgbdDir, "calibrate.pkl"), Buffer.from("calib"));
      writeFileSync(join(rgbdDir, "final_data.pkl"), Buffer.from("tracks"));

      const obsB = store.ingest({ sourcePath: rgbdDir, observationId: "obs_rgbd_cloth", taskHint: "cloth" });
      const valB1 = validateObservation(obsB, "cloth");
      assert.equal(valB1.blockingGaps.length, 0);
      assert.equal(valB1.readyForModeling, false);
      assert.ok(valB1.priorEligibleGaps.some((g) => g.id === "missing_density"));
      assert.ok(valB1.priorEligibleGaps.some((g) => g.id === "missing_thickness"));

      // Explicit user confirmation of density prior + measured thickness unlocks modeling
      store.recordConfirmation("obs_rgbd_cloth", {
        gapId: "missing_density",
        field: "density",
        decision: "accept_prior",
        value: 0.25,
        unit: "kg/m^2",
        confirmedBy: "user",
      });
      const updatedObsB = store.recordConfirmation("obs_rgbd_cloth", {
        gapId: "missing_thickness",
        field: "thickness_m",
        decision: "provide_measured",
        value: 0.0012,
        unit: "m",
        confirmedBy: "user",
      });
      assert.equal(updatedObsB.modalities.measuredThicknessM, 0.0012);
      const valB2 = validateObservation(updatedObsB, "cloth");
      assert.equal(valB2.readyForModeling, true);
      assert.equal(valB2.missingItems.length, 0);
      assert.equal(store.verifyIntegrity("obs_rgbd_cloth").valid, true);

      // Verify elastic / fluid / plastic validation contracts also emit task-specific gaps
      const valFluid = validateObservation(obsB, "fluid");
      assert.ok(valFluid.priorEligibleGaps.some((g) => g.id === "missing_fluid_viscosity"));
      const valPlastic = validateObservation(obsB, "plastic");
      assert.ok(valPlastic.priorEligibleGaps.some((g) => g.id === "missing_yield_stress"));
      const valElastic = validateObservation(obsB, "elastic");
      assert.ok(valElastic.priorEligibleGaps.some((g) => g.id === "missing_density"));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("exposes Pi Extension observation tools cleanly", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-obs-ext-"));
    try {
      const sampleDir = join(tmp, "sample_obs");
      mkdirSync(join(sampleDir, "color", "0"), { recursive: true });
      mkdirSync(join(sampleDir, "depth", "0"), { recursive: true });
      writeFileSync(join(sampleDir, "color", "0", "0.png"), Buffer.from("rgb"));
      writeFileSync(join(sampleDir, "depth", "0", "0.npy"), Buffer.from("depth"));
      writeFileSync(join(sampleDir, "calibrate.pkl"), Buffer.from("calib"));
      writeFileSync(join(sampleDir, "final_data.pkl"), Buffer.from("tracks"));

      const ws = join(tmp, "ws");
      const observationStore = new ObservationStore(ws);
      const targetStore = new ComputeTargetStore(ws);
      const transport = new FakeTransportAdapter();
      const runManager = new NedoRunManager(transport, targetStore, ws);
      const tools = new Map();
      createPcagentExtension({
        transport,
        targetStore,
        runManager,
        approvalGate: new ApprovalGate(),
        assetStore: new WorkspaceAssetStore(ws),
        observationStore,
        workbenchBus: new WorkbenchEventBus(),
      })({
        registerTool(t) {
          tools.set(t.name, t);
        },
      });

      const ingestRes = await tools.get("pcagent_ingest_observation").execute("c1", {
        source_path: sampleDir,
        observation_id: "obs_ext_1",
        task_hint: "cloth",
      });
      assert.ok(!ingestRes.isError);
      assert.match(ingestRes.content[0].text, /obs_ext_1/);

      const listRes = await tools.get("pcagent_list_observations").execute("c2", { task_hint: "cloth" });
      assert.ok(!listRes.isError);
      assert.match(listRes.content[0].text, /obs_ext_1/);

      const valRes1 = await tools.get("pcagent_validate_observation").execute("c3", {
        observation_id: "obs_ext_1",
        task_type: "cloth",
      });
      assert.ok(!valRes1.isError);
      assert.match(valRes1.content[0].text, /missing_density/);
      assert.equal(valRes1.details.validation.readyForModeling, false);

      const valRes2 = await tools.get("pcagent_validate_observation").execute("c4", {
        observation_id: "obs_ext_1",
        task_type: "cloth",
        confirmations: [
          { gap_id: "missing_density", field: "density", decision: "accept_prior", value: 0.25, unit: "kg/m^2" },
          { gap_id: "missing_thickness", field: "thickness_m", decision: "accept_prior", value: 0.001, unit: "m" },
        ],
      });
      assert.ok(!valRes2.isError);
      assert.equal(valRes2.details.validation.readyForModeling, true);
      assert.equal(valRes2.details.validation.confirmedItems.length, 2);
      // Even after confirmation, tool text MUST still surface confirmed items and their original physical risks
      assert.match(valRes2.content[0].text, /missing_density/);
      assert.match(valRes2.content[0].text, /尺度简并/);
      assert.match(valRes2.content[0].text, /missing_thickness/);
      // Persisted on disk in observation.json
      const saved = JSON.parse(readFileSync(join(ws, "observations", "obs_ext_1", "observation.json"), "utf8"));
      assert.equal(saved.confirmations.length, 2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("detects embedded pin trajectories and frame counts from obs_tracks.npz and rest_mesh.json without Python", () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-obs-tracks-"));
    try {
      const src = join(tmp, "phystwin_tracks_obs");
      mkdirSync(src, { recursive: true });
      const frames = 24;
      const obsTracksBuf = buildZipBuffer({
        "timestamps.npy": encodeNpyBuffer(new Float32Array(frames), [frames]),
        "cloth_points.npy": encodeNpyBuffer(new Float32Array(frames * 16 * 3), [frames, 16, 3]),
        "tracked_points.npy": encodeNpyBuffer(new Float32Array(frames * 8 * 3), [frames, 8, 3]),
        "pin_vertex_ids.npy": encodeNpyBuffer(new Int32Array([0, 3]), [2]),
        "pin_positions.npy": encodeNpyBuffer(new Float32Array(frames * 2 * 3), [frames, 2, 3]),
      });
      writeFileSync(join(src, "obs_tracks.npz"), obsTracksBuf);
      writeFileSync(
        join(src, "rest_mesh.json"),
        JSON.stringify({
          restVertices: [
            [0, 0, 0],
            [1, 0, 0],
            [0, 1, 0],
            [1, 1, 0],
          ],
          triangles: [
            [0, 1, 2],
            [1, 3, 2],
          ],
          graspTracks: [{ clothVertexId: 0, positions: Array.from({ length: frames }, () => [0, 0, 0]) }],
        }),
        "utf8",
      );
      writeFileSync(join(src, "metadata.json"), JSON.stringify({ fps: 30, WH: [848, 480], frame_num: frames }), "utf8");

      const ws = join(tmp, "ws");
      const store = new ObservationStore(ws);
      const obs = store.ingest({
        sourcePath: src,
        observationId: "obs_tracks_rich",
        taskHint: "cloth",
      });

      assert.equal(obs.modalities.hasTracks, true);
      assert.equal(obs.modalities.hasActionTrajectory, true);
      assert.ok(obs.modalities.actionFiles.includes("obs_tracks.npz"));
      assert.ok(obs.modalities.actionFiles.includes("rest_mesh.json"));
      assert.equal(obs.modalities.trackFrameCount, frames);
      assert.deepEqual(obs.modalities.resolution, [848, 480]);

      const report = validateObservation(obs, "cloth");
      assert.equal(report.blockingGaps.length, 0);
      assert.ok(report.inspectedTracks && report.inspectedTracks.some((s) => s.includes("obs_tracks.npz") && s.includes("24 帧")));
      assert.ok(report.inspectedTracks && report.inspectedTracks.some((s) => s.includes("rest_mesh.json") && s.includes("4 顶点")));

      const text = formatObservationValidationText(obs, report);
      assert.match(text, /actionTrajectory=obs_tracks\.npz,rest_mesh\.json/);
      assert.match(text, /trackFrames=24/);
      assert.match(text, /cloth_points=\[24×16×3\] float32/);
      assert.match(text, /pin_positions=\[24×2×3\] float32/);
      assert.match(text, /missing_density/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
