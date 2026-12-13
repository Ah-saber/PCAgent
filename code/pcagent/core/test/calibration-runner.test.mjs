import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  ApprovalGate,
  CalibrationRunner,
  ComputeTargetStore,
  FakeTransportAdapter,
  NedoRunManager,
  ObservationStore,
  PhysicalModelStore,
  WorkbenchEventBus,
  WorkspaceAssetStore,
  buildZipBuffer,
  encodeNpyBuffer,
  parseCalibrationJsonl,
} from "../src/index.ts";
import { createPcagentExtension } from "../../extension/index.ts";

function createConfirmedClothModel(modelStore, slug = "towel") {
  const confirmedAt = "2026-12-12T10:00:00.000Z";
  return modelStore.create({
    slug,
    taskType: "cloth",
    parameters: {
      density: { value: 0.25, unit: "kg/m^2", provenance: "prior", source: "user_confirmed_prior", userConfirmedAt: confirmedAt },
      tri_ke: { value: 15, unit: "N/m", provenance: "prior", source: "user_confirmed_prior", userConfirmedAt: confirmedAt },
      tri_ka: { value: 30, unit: "N/m", provenance: "prior", source: "user_confirmed_prior", userConfirmedAt: confirmedAt },
      edge_ke: { value: 0.003, unit: "N*m", provenance: "prior", source: "user_confirmed_prior", userConfirmedAt: confirmedAt },
      friction: { value: 0.6, unit: "1", provenance: "prior", source: "user_confirmed_prior", userConfirmedAt: confirmedAt },
    },
    geometry: {
      discretization: "tri_shell",
      mesh: {
        restVertices: [
          [-0.2, 0.4, -0.2],
          [0.2, 0.4, -0.2],
          [0.2, 0.4, 0.2],
          [-0.2, 0.4, 0.2],
        ],
        triangles: [
          [0, 1, 2],
          [0, 2, 3],
        ],
      },
    },
    boundary: {
      mode: "pinned_grasp",
      groundHeight: 0.0,
      timestamps: [0.0, 0.1, 0.2],
      graspTracks: [
        {
          clothVertexId: 0,
          positions: [
            [-0.2, 0.4, -0.2],
            [-0.2, 0.5, -0.2],
            [-0.2, 0.6, -0.2],
          ],
        },
      ],
    },
  });
}

describe("Issue 004 — NeDO-Shell hot CMA-ES CalibrationRunner, acceptance gate & nedo_calibrate.py contract", () => {
  it("submits calibration on nedo env with explicit CUDA_VISIBLE_DEVICES, parses calibration.jsonl, and promotes optimized model on acceptance pass", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-calib-pass-"));
    try {
      const targetStore = new ComputeTargetStore(tmp);
      const modelStore = new PhysicalModelStore(tmp);
      const fake = new FakeTransportAdapter();
      const events = [];
      const runner = new CalibrationRunner(fake, targetStore, modelStore, tmp, {
        onRunChanged: (_run, ev) => events.push(ev),
      });

      const v1 = createConfirmedClothModel(modelStore, "cotton-towel");
      const obsTracks = join(tmp, "tracks.json");
      writeFileSync(obsTracks, JSON.stringify({ timestamps: [0, 0.1, 0.2], cloth_points: [] }), "utf8");

      const run = await runner.submitClothCalibration({
        targetId: "5090_media",
        gpuId: 1,
        modelId: v1.modelId,
        obsTracksPath: obsTracks,
        maxEvals: 16,
        runIdOverride: "calibrate_cotton_fixed",
      });

      assert.equal(run.kind, "calibrate");
      assert.equal(run.status, "running");
      assert.equal(run.gpuId, 1);
      assert.ok(run.remotePid && run.remotePid >= 41000);

      // Verify remote launch uses explicit CUDA_VISIBLE_DEVICES, nedo python, and uploaded inputs
      const spawn = fake.backgroundSpawns[0];
      assert.equal(spawn.spec.env?.CUDA_VISIBLE_DEVICES, "1");
      assert.equal(spawn.spec.cwd, "/mnt/bzzhang/PCAgent/nedo");
      assert.match(spawn.spec.command, /nedo\/bin\/python/);
      assert.match(spawn.spec.command, /nedo_calibrate\.py/);
      assert.match(spawn.spec.command, /--validation-mode 'full_sequence'/);
      assert.ok(fake.uploadedFiles.has(`${run.remoteRunDir}/inputs/nedo_calibrate.py`));
      assert.ok(fake.uploadedFiles.has(`${run.remoteRunDir}/inputs/model.json`));
      assert.ok(fake.uploadedFiles.has(`${run.remoteRunDir}/inputs/tracks.json`));

      // Refuses overwriting existing runId
      await assert.rejects(
        () =>
          runner.submitClothCalibration({
            targetId: "5090_media",
            modelId: v1.modelId,
            obsTracksPath: obsTracks,
            runIdOverride: "calibrate_cotton_fixed",
          }),
        /cannot be overwritten/,
      );

      // Seed remote calibration outputs (strict improvement + healthy NeDO metrics)
      const outDir = `${run.remoteRunDir}/output`;
      const calibJsonl = [
        JSON.stringify({
          evalIndex: 0,
          generation: 0,
          params: { density: 0.25, tri_ke: 15, tri_ka: 30, edge_ke: 0.003, friction: 0.6 },
          chamferMm: 28.4,
          trackedRmseMm: 22.0,
          objective: 25.2,
          elapsedSeconds: 1.1,
          isBaseline: true,
          isBest: true,
        }),
        JSON.stringify({
          evalIndex: 1,
          generation: 1,
          params: { density: 0.25, tri_ke: 32.5, tri_ka: 65.0, edge_ke: 0.0085, friction: 0.6 },
          chamferMm: 10.2,
          trackedRmseMm: 8.6,
          objective: 9.4,
          elapsedSeconds: 2.4,
          isBest: true,
        }),
      ].join("\n");
      const calibResult = {
        modelId: v1.modelId,
        validationMode: "full_sequence",
        optimizer: "cmaes",
        totalEvals: 2,
        priorBaseline: {
          params: { density: 0.25, tri_ke: 15, tri_ka: 30, edge_ke: 0.003, friction: 0.6 },
          chamferMm: 28.4,
          trackedRmseMm: 22.0,
          objective: 25.2,
        },
        bestCandidate: {
          params: { density: 0.25, tri_ke: 32.5, tri_ka: 65.0, edge_ke: 0.0085, friction: 0.6 },
          chamferMm: 10.2,
          trackedRmseMm: 8.6,
          objective: 9.4,
        },
      };
      const rolloutBuf = buildZipBuffer(
        {
          "positions.npy": encodeNpyBuffer(new Float32Array(36), [3, 4, 3]),
          "faces.npy": encodeNpyBuffer(new Int32Array([0, 1, 2, 0, 2, 3]), [2, 3]),
        },
        false,
      );
      fake.seedRemoteFile(`${outDir}/calibration.jsonl`, calibJsonl);
      fake.seedRemoteFile(`${outDir}/calibration_result.json`, JSON.stringify(calibResult));
      fake.seedRemoteFile(`${outDir}/result.json`, JSON.stringify({ status: "complete", steps: 60, total_steps: 60, seconds: 2.1 }));
      fake.seedRemoteFile(
        `${outDir}/metrics.jsonl`,
        JSON.stringify({ step: 60, edge_p99: 1.04, edge_max: 1.18, bad_edge_fraction: 0, vt_dropped_last_query: 0, ee_dropped_last_query: 0 }),
      );
      fake.seedRemoteFile(`${outDir}/plan.yaml`, "sequence: .\nmaterial:\n  density: 0.25\n");
      fake.seedRemoteFile(`${outDir}/rollout.npz`, rolloutBuf);

      fake.onCommand(/ALIVE=/, () => ({
        exitCode: 0,
        stdout: [
          "ALIVE=0",
          "EXIT=0",
          `SIZE:${outDir}/calibration.jsonl=${calibJsonl.length}`,
          `SIZE:${outDir}/calibration_result.json=300`,
          `SIZE:${outDir}/result.json=80`,
          `SIZE:${outDir}/metrics.jsonl=120`,
          `SIZE:${outDir}/plan.yaml=40`,
          `SIZE:${outDir}/rollout.npz=${rolloutBuf.length}`,
        ].join("\n"),
        stderr: "",
      }));

      const done = await runner.pollCalibration(run.runId);
      assert.equal(done.status, "completed");
      assert.equal(done.calibration?.acceptancePassed, true);
      assert.equal(done.calibration?.improvedOverBaseline, true);
      assert.equal(done.calibration?.diagnosticsPassed, true);
      assert.equal(done.calibration?.iterations.length, 2);
      assert.ok(done.calibration?.promotedModelId);
      assert.equal(done.artifacts.find((a) => a.name === "rollout.npz")?.cached, true);
      assert.ok(events.includes("completed"));

      // Verify promoted optimized PhysicalModelIR version was registered without mutating v1
      const v2 = modelStore.get(done.calibration.promotedModelId);
      assert.ok(v2);
      assert.equal(v2.version, 2);
      assert.equal(v2.lineage.parentModelId, v1.modelId);
      assert.equal(v2.lineage.sourceRunId, run.runId);
      assert.equal(v2.parameters.edge_ke.provenance, "optimized");
      assert.equal(v2.parameters.edge_ke.value, 0.0085);
      assert.equal(v2.parameters.tri_ke.provenance, "optimized");
      assert.equal(v2.parameters.tri_ke.value, 32.5);
      // Density was untouched so retains prior provenance
      assert.equal(v2.parameters.density.provenance, "prior");
      assert.equal(modelStore.get(v1.modelId)?.parameters.edge_ke.value, 0.003);

      // Idempotent second poll does NOT create a duplicate v3
      const doneAgain = await runner.pollCalibration(run.runId);
      assert.equal(doneAgain.calibration?.promotedModelId, v2.modelId);
      assert.equal(modelStore.list({ slug: "cotton-towel" }).length, 2);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("coalesces concurrent pollCalibration calls and prevents duplicate model promotion across instances", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-calib-race-"));
    try {
      const fake = new FakeTransportAdapter();
      const targetStore = new ComputeTargetStore(tmp);
      const modelStore = new PhysicalModelStore(tmp);
      const runner = new CalibrationRunner(fake, targetStore, modelStore, tmp);

      const v1 = createConfirmedClothModel(modelStore, "race-cloth");
      const obsTracks = join(tmp, "obs_tracks.json");
      writeFileSync(obsTracks, JSON.stringify({ timestamps: [0, 0.1, 0.2] }), "utf8");

      const run = await runner.submitClothCalibration({
        targetId: "media_5090_8",
        gpuId: 0,
        modelId: v1.modelId,
        obsTracksPath: obsTracks,
      });
      const outDir = `${run.remoteRunDir}/output`;
      const calibJsonl = [
        JSON.stringify({
          evalIndex: 0,
          generation: 0,
          params: { density: 0.25, tri_ke: 15, tri_ka: 30, edge_ke: 0.003, friction: 0.6 },
          chamferMm: 20.0,
          trackedRmseMm: 18.0,
          objective: 19.0,
          elapsedSeconds: 1.0,
          isBaseline: true,
        }),
        JSON.stringify({
          evalIndex: 1,
          generation: 1,
          params: { density: 0.25, tri_ke: 22, tri_ka: 44, edge_ke: 0.005, friction: 0.6 },
          chamferMm: 12.0,
          trackedRmseMm: 10.0,
          objective: 11.0,
          elapsedSeconds: 1.1,
          isBest: true,
        }),
      ].join("\n");
      const calibResult = {
        modelId: v1.modelId,
        validationMode: "full_sequence",
        optimizer: "cmaes",
        totalEvals: 2,
        priorBaseline: {
          params: { density: 0.25, tri_ke: 15, tri_ka: 30, edge_ke: 0.003, friction: 0.6 },
          chamferMm: 20.0,
          trackedRmseMm: 18.0,
          objective: 19.0,
        },
        bestCandidate: {
          params: { density: 0.25, tri_ke: 22, tri_ka: 44, edge_ke: 0.005, friction: 0.6 },
          chamferMm: 12.0,
          trackedRmseMm: 10.0,
          objective: 11.0,
        },
      };
      fake.seedRemoteFile(`${outDir}/calibration.jsonl`, calibJsonl);
      fake.seedRemoteFile(`${outDir}/calibration_result.json`, JSON.stringify(calibResult));
      fake.seedRemoteFile(`${outDir}/result.json`, JSON.stringify({ status: "complete", steps: 60, total_steps: 60, seconds: 1.5 }));
      fake.seedRemoteFile(
        `${outDir}/metrics.jsonl`,
        JSON.stringify({ step: 60, edge_p99: 1.05, edge_max: 1.15, bad_edge_fraction: 0, vt_dropped_last_query: 0, ee_dropped_last_query: 0 }),
      );

      let probeCount = 0;
      fake.onCommand(/ALIVE=/, async () => {
        probeCount += 1;
        await new Promise((r) => setTimeout(r, 25));
        return {
          exitCode: 0,
          stdout: [
            "ALIVE=0",
            "EXIT=0",
            `SIZE:${outDir}/calibration.jsonl=${calibJsonl.length}`,
            `SIZE:${outDir}/calibration_result.json=300`,
            `SIZE:${outDir}/result.json=80`,
            `SIZE:${outDir}/metrics.jsonl=120`,
          ].join("\n"),
          stderr: "",
        };
      });

      // Fire 5 simultaneous polls on the same runner (simulates agent wait_seconds + Workbench UI polling concurrently)
      const results = await Promise.all(Array.from({ length: 5 }, () => runner.pollCalibration(run.runId)));
      assert.equal(probeCount, 1, "Concurrent pollCalibration calls should coalesce into a single remote probe");
      const promotedIds = new Set(results.map((r) => r.calibration?.promotedModelId));
      assert.equal(promotedIds.size, 1);
      const [promotedId] = Array.from(promotedIds);
      assert.ok(promotedId);
      assert.equal(modelStore.list({ slug: "race-cloth" }).length, 2, "Must promote exactly ONE v2 model, not 5 duplicates");

      // Even a brand-new CalibrationRunner instance polling the same run with stale run.json (no promotedModelId) must reuse existing v2
      const staleRunPath = join(run.localRunDir, "run.json");
      const staleRecord = JSON.parse(readFileSync(staleRunPath, "utf8"));
      delete staleRecord.calibration.promotedModelId;
      staleRecord.status = "running";
      writeFileSync(staleRunPath, JSON.stringify(staleRecord, null, 2), "utf8");

      const runner2 = new CalibrationRunner(fake, targetStore, modelStore, tmp);
      const rePolled = await runner2.pollCalibration(run.runId);
      assert.equal(rePolled.calibration?.promotedModelId, promotedId);
      assert.equal(modelStore.list({ slug: "race-cloth" }).length, 2, "Idempotent disk guard must reuse existing promoted model");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("marks failed_validation without promoting a model when error fails to improve OR diagnostics are critical", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-calib-reject-"));
    try {
      const targetStore = new ComputeTargetStore(tmp);
      const modelStore = new PhysicalModelStore(tmp);
      const v1 = createConfirmedClothModel(modelStore, "reject-cloth");
      const obsTracks = join(tmp, "tracks.json");
      writeFileSync(obsTracks, JSON.stringify({ timestamps: [0, 0.1] }), "utf8");

      // Sub-case 1: Unimproved error (best >= baseline)
      const fake1 = new FakeTransportAdapter();
      const runner1 = new CalibrationRunner(fake1, targetStore, modelStore, tmp);
      const run1 = await runner1.submitClothCalibration({
        targetId: "benzhuang_5090",
        modelId: v1.modelId,
        obsTracksPath: obsTracks,
        runIdOverride: "calibrate_unimproved",
      });
      const out1 = `${run1.remoteRunDir}/output`;
      fake1.seedRemoteFile(
        `${out1}/calibration_result.json`,
        JSON.stringify({
          modelId: v1.modelId,
          validationMode: "full_sequence",
          optimizer: "powell",
          totalEvals: 4,
          priorBaseline: { params: { edge_ke: 0.003, tri_ke: 15 }, chamferMm: 18, trackedRmseMm: 18, objective: 18 },
          bestCandidate: { params: { edge_ke: 0.003, tri_ke: 15 }, chamferMm: 18, trackedRmseMm: 18, objective: 18 },
        }),
      );
      fake1.seedRemoteFile(`${out1}/result.json`, JSON.stringify({ status: "complete", steps: 30, total_steps: 30, seconds: 1.0 }));
      fake1.seedRemoteFile(
        `${out1}/metrics.jsonl`,
        JSON.stringify({ step: 30, edge_p99: 1.02, edge_max: 1.1, bad_edge_fraction: 0, vt_dropped_last_query: 0, ee_dropped_last_query: 0 }),
      );
      fake1.onCommand(/ALIVE=/, () => ({
        exitCode: 0,
        stdout: [
          "ALIVE=0",
          "EXIT=0",
          `SIZE:${out1}/calibration_result.json=200`,
          `SIZE:${out1}/result.json=60`,
          `SIZE:${out1}/metrics.jsonl=100`,
        ].join("\n"),
        stderr: "",
      }));

      const res1 = await runner1.pollCalibration(run1.runId);
      assert.equal(res1.status, "failed_validation");
      assert.equal(res1.calibration?.improvedOverBaseline, false);
      assert.equal(res1.calibration?.promotedModelId, undefined);
      assert.equal(modelStore.list({ slug: "reject-cloth" }).length, 1);

      // Sub-case 2: Error improved, BUT NeDO diagnostics show CRITICAL mesh explosion
      const fake2 = new FakeTransportAdapter();
      const runner2 = new CalibrationRunner(fake2, targetStore, modelStore, tmp);
      const run2 = await runner2.submitClothCalibration({
        targetId: "benzhuang_5090",
        modelId: v1.modelId,
        obsTracksPath: obsTracks,
        runIdOverride: "calibrate_critical_diag",
      });
      const out2 = `${run2.remoteRunDir}/output`;
      fake2.seedRemoteFile(
        `${out2}/calibration_result.json`,
        JSON.stringify({
          modelId: v1.modelId,
          validationMode: "full_sequence",
          optimizer: "cmaes",
          totalEvals: 8,
          priorBaseline: { params: { edge_ke: 0.003, tri_ke: 15 }, chamferMm: 25, trackedRmseMm: 25, objective: 25 },
          bestCandidate: { params: { edge_ke: 0.09, tri_ke: 190 }, chamferMm: 9, trackedRmseMm: 9, objective: 9 },
        }),
      );
      fake2.seedRemoteFile(`${out2}/result.json`, JSON.stringify({ status: "complete", steps: 30, total_steps: 30, seconds: 1.0 }));
      fake2.seedRemoteFile(
        `${out2}/metrics.jsonl`,
        JSON.stringify({ step: 30, edge_p99: 4.5, edge_max: 11.2, bad_edge_fraction: 0.25, vt_dropped_last_query: 0, ee_dropped_last_query: 0 }),
      );
      fake2.onCommand(/ALIVE=/, () => ({
        exitCode: 0,
        stdout: [
          "ALIVE=0",
          "EXIT=0",
          `SIZE:${out2}/calibration_result.json=200`,
          `SIZE:${out2}/result.json=60`,
          `SIZE:${out2}/metrics.jsonl=100`,
        ].join("\n"),
        stderr: "",
      }));

      const res2 = await runner2.pollCalibration(run2.runId);
      assert.equal(res2.status, "failed_validation");
      assert.equal(res2.calibration?.improvedOverBaseline, true);
      assert.equal(res2.calibration?.diagnosticsPassed, false);
      assert.equal(res2.calibration?.promotedModelId, undefined);
      assert.ok(res2.error?.includes("critical"));
      assert.equal(modelStore.list({ slug: "reject-cloth" }).length, 1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("passes holdout and cross_trajectory CLI flags, cancels exact PID safely, and wires Pi Extension calibration tools", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-calib-flags-"));
    try {
      const targetStore = new ComputeTargetStore(tmp);
      const modelStore = new PhysicalModelStore(tmp);
      const fake = new FakeTransportAdapter();
      const runner = new CalibrationRunner(fake, targetStore, modelStore, tmp);
      const runManager = new NedoRunManager(fake, targetStore, tmp);

      const v1 = createConfirmedClothModel(modelStore, "holdout-cloth");
      const obsTracks = join(tmp, "tracks.json");
      const crossTracks = join(tmp, "cross.json");
      writeFileSync(obsTracks, JSON.stringify({ timestamps: [0, 0.1, 0.2, 0.3] }), "utf8");
      writeFileSync(crossTracks, JSON.stringify({ timestamps: [0, 0.1, 0.2] }), "utf8");

      const holdoutRun = await runner.submitClothCalibration({
        targetId: "media_5090_8",
        gpuId: 4,
        modelId: v1.modelId,
        obsTracksPath: obsTracks,
        validationMode: "holdout",
        holdoutRatio: 0.25,
      });
      assert.match(fake.backgroundSpawns[0].spec.command, /--validation-mode 'holdout'/);
      assert.match(fake.backgroundSpawns[0].spec.command, /--holdout-ratio 0\.25/);

      const crossRun = await runner.submitClothCalibration({
        targetId: "media_5090_8",
        gpuId: 5,
        modelId: v1.modelId,
        obsTracksPath: obsTracks,
        validationMode: "cross_trajectory",
        crossTrajectoryPath: crossTracks,
      });
      assert.match(fake.backgroundSpawns[1].spec.command, /--validation-mode 'cross_trajectory'/);
      assert.match(fake.backgroundSpawns[1].spec.command, /--cross-trajectory/);
      assert.ok(fake.uploadedFiles.has(`${crossRun.remoteRunDir}/inputs/cross_cross.json`));

      // Safe exact-PID cancellation ONLY
      const cancelled = await runner.cancelCalibration(holdoutRun.runId);
      assert.equal(cancelled.status, "cancelled");
      assert.ok(fake.killedPids.includes(holdoutRun.remotePid));
      assert.ok(!fake.execCalls.some((c) => /\bkillall\b|\bpkill\s+-f\b/.test(c.command)));

      // Pi Extension tools work end-to-end
      const tools = new Map();
      createPcagentExtension({
        transport: fake,
        targetStore,
        runManager,
        approvalGate: new ApprovalGate(),
        assetStore: new WorkspaceAssetStore(tmp),
        observationStore: new ObservationStore(tmp),
        modelStore,
        calibrationRunner: runner,
        workbenchBus: new WorkbenchEventBus(),
      })({
        registerTool(t) {
          tools.set(t.name, t);
        },
      });
      assert.ok(tools.has("pcagent_submit_calibration"));
      assert.ok(tools.has("pcagent_calibration_status"));

      const submitRes = await tools.get("pcagent_submit_calibration").execute("cal1", {
        target_id: "media_5090_8",
        gpu_id: 2,
        model_id: v1.modelId,
        obs_tracks_path: obsTracks,
        max_evals: 12,
      });
      assert.ok(!submitRes.isError);
      const submittedId = submitRes.details.run.runId;

      fake.onCommand(/ALIVE=/, () => ({ exitCode: 0, stdout: "ALIVE=1\nEXIT=NONE\n", stderr: "" }));
      const stRes = await tools.get("pcagent_calibration_status").execute("cal2", { run_id: submittedId });
      assert.ok(!stRes.isError);
      assert.match(stRes.content[0].text, /status=running/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("verifies nedo_calibrate.py CLI contract, log10 mapping helpers, and JSONL parser", () => {
    const scriptPath = resolve("code/pcagent/solvers/nedo_calibrate.py");
    const src = readFileSync(scriptPath, "utf8");
    for (const token of [
      "--model-json",
      "--obs-tracks",
      "--weights",
      "--output",
      "--max-evals",
      "--validation-mode",
      "full_sequence",
      "holdout",
      "cross_trajectory",
      "unit_to_log10_params",
      "params_to_unit_log10",
      "Scene.procedural",
      "np.argsort(pin_ids)",
      "CMAEvolutionStrategy",
      "scipy.optimize",
      "calibration.jsonl",
      "calibration_result.json",
    ]) {
      assert.ok(src.includes(token), `nedo_calibrate.py missing expected contract token: ${token}`);
    }

    const parsed = parseCalibrationJsonl(
      '{"evalIndex":0,"generation":0,"params":{"edge_ke":0.002},"chamferMm":20.5,"trackedRmseMm":18.2,"objective":19.35,"elapsedSeconds":1.0,"isBaseline":true}\nnot-json-partial\n',
    );
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].isBaseline, true);
    assert.equal(parsed[0].chamferMm, 20.5);
  });
});
