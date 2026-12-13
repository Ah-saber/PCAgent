import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApprovalGate,
  ComputeTargetStore,
  FakeTransportAdapter,
  NedoClothAdapter,
  NedoRunManager,
  ObservationStore,
  PhysicalModelStore,
  WorkbenchEventBus,
  WorkspaceAssetStore,
  branchClothTrajectory,
  inspectAsset,
  parseSimpleYaml,
  readNpzArrays,
  validateNedoYaml,
  validatePhysicalModelIR,
} from "../src/index.ts";
import { createPcagentExtension } from "../../extension/index.ts";

function sampleClothMesh() {
  return {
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
  };
}

describe("Issue 003 — Four-task PhysicalModelIR, Provenance gate & NedoClothAdapter", () => {
  it("validates all four physical task schemas and rejects illegal physical parameters", () => {
    const confirmedAt = "2026-12-12T10:00:00.000Z";
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-ir-4tasks-"));
    try {
      const store = new PhysicalModelStore(tmp);

      const cloth = store.create({
        slug: "cotton-square",
        taskType: "cloth",
        parameters: {
          density: { value: 0.25, unit: "kg/m^2", provenance: "prior", source: "user_confirmed_prior", userConfirmedAt: confirmedAt },
          tri_ke: { value: 15, unit: "N/m", provenance: "prior", source: "user_confirmed_prior", userConfirmedAt: confirmedAt },
          tri_ka: { value: 30, unit: "N/m", provenance: "prior", source: "user_confirmed_prior", userConfirmedAt: confirmedAt },
          edge_ke: { value: 0.002, unit: "N*m", provenance: "prior", source: "user_confirmed_prior", userConfirmedAt: confirmedAt },
          friction: { value: 0.6, unit: "1", provenance: "prior", source: "user_confirmed_prior", userConfirmedAt: confirmedAt },
        },
        geometry: { discretization: "tri_shell", mesh: sampleClothMesh() },
        boundary: { mode: "free_drop", groundHeight: 0 },
      });
      assert.equal(cloth.modelId, "pm_cloth_cotton-square_v1");

      const elastic = store.create({
        slug: "silicone-block",
        taskType: "elastic",
        parameters: {
          density: { value: 1100, unit: "kg/m^3", provenance: "measured", source: "lab_scale" },
          young_modulus: { value: 1.2e5, unit: "Pa", provenance: "predicted", source: "phystwin_init" },
          poisson_ratio: { value: 0.42, unit: "1", provenance: "prior", source: "user_confirmed_prior", userConfirmedAt: confirmedAt },
        },
        geometry: { discretization: "tet_mesh" },
        boundary: { mode: "free_drop" },
      });
      assert.equal(elastic.modelId, "pm_elastic_silicone-block_v1");

      const fluid = store.create({
        slug: "water-pour",
        taskType: "fluid",
        parameters: {
          density: { value: 1000, unit: "kg/m^3", provenance: "measured", source: "water_ref" },
          viscosity: { value: 0.001, unit: "Pa*s", provenance: "prior", source: "user_confirmed_prior", userConfirmedAt: confirmedAt },
        },
        geometry: { discretization: "particles" },
        boundary: { mode: "container" },
      });
      assert.equal(fluid.modelId, "pm_fluid_water-pour_v1");

      const plastic = store.create({
        slug: "soft-clay",
        taskType: "plastic",
        parameters: {
          density: { value: 1650, unit: "kg/m^3", provenance: "measured", source: "lab_scale" },
          young_modulus: { value: 8e4, unit: "Pa", provenance: "predicted", source: "mpm_init" },
          poisson_ratio: { value: 0.3, unit: "1", provenance: "prior", source: "user_confirmed_prior", userConfirmedAt: confirmedAt },
          yield_stress: { value: 2400, unit: "Pa", provenance: "prior", source: "user_confirmed_prior", userConfirmedAt: confirmedAt },
        },
        geometry: { discretization: "particles" },
        boundary: { mode: "body_collider" },
      });
      assert.equal(plastic.modelId, "pm_plastic_soft-clay_v1");

      // Invalid poisson_ratio (>= 0.5) MUST be rejected
      assert.throws(
        () =>
          store.create({
            slug: "bad-elastic",
            taskType: "elastic",
            parameters: {
              density: { value: 1000, unit: "kg/m^3", provenance: "measured", source: "lab" },
              young_modulus: { value: 1e5, unit: "Pa", provenance: "measured", source: "lab" },
              poisson_ratio: { value: 0.5, unit: "1", provenance: "measured", source: "lab" },
            },
            geometry: { discretization: "tet_mesh" },
            boundary: { mode: "free_drop" },
          }),
        /poisson_ratio/,
      );

      // Non-positive density/edge_ke MUST be rejected
      assert.throws(
        () =>
          store.create({
            slug: "bad-cloth",
            taskType: "cloth",
            parameters: {
              density: { value: 0, unit: "kg/m^2", provenance: "measured", source: "lab" },
              tri_ke: { value: 10, unit: "N/m", provenance: "measured", source: "lab" },
              tri_ka: { value: 20, unit: "N/m", provenance: "measured", source: "lab" },
              edge_ke: { value: -0.01, unit: "N*m", provenance: "measured", source: "lab" },
            },
            geometry: { discretization: "tri_shell" },
            boundary: { mode: "free_drop" },
          }),
        /density.*> 0/,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("strictly blocks unconfirmed prior parameters and preserves immutable versions on measured override", () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-ir-gate-"));
    try {
      const store = new PhysicalModelStore(tmp);

      // Unconfirmed prior MUST fail hard
      assert.throws(
        () =>
          store.create({
            slug: "unconfirmed-cloth",
            taskType: "cloth",
            parameters: {
              density: { value: 0.25, unit: "kg/m^2", provenance: "prior", source: "llm_guess" },
              tri_ke: { value: 10, unit: "N/m", provenance: "measured", source: "lab" },
              tri_ka: { value: 20, unit: "N/m", provenance: "measured", source: "lab" },
              edge_ke: { value: 0.001, unit: "N*m", provenance: "measured", source: "lab" },
            },
            geometry: { discretization: "tri_shell" },
            boundary: { mode: "free_drop" },
          }),
        /Provenance gate violation/,
      );

      // Linking an Observation with explicit user confirmation stamps userConfirmedAt automatically
      const obsDir = join(tmp, "obs_src");
      mkdirSync(obsDir, { recursive: true });
      writeFileSync(join(obsDir, "final_data.pkl"), "tracks");
      const obsStore = new ObservationStore(tmp);
      obsStore.ingest({ sourcePath: obsDir, observationId: "obs_gate_1", taskHint: "cloth" });
      const confirmedObs = obsStore.recordConfirmation("obs_gate_1", {
        gapId: "missing_density",
        field: "density",
        decision: "accept_prior",
        value: 0.25,
        unit: "kg/m^2",
        confirmedBy: "alice",
      });

      const v1 = store.create({
        slug: "towel",
        taskType: "cloth",
        parameters: {
          density: { value: 0.25, unit: "kg/m^2", provenance: "prior", source: "user_confirmed_prior" },
          tri_ke: { value: 12, unit: "N/m", provenance: "predicted", source: "init" },
          tri_ka: { value: 24, unit: "N/m", provenance: "predicted", source: "init" },
          edge_ke: { value: 0.002, unit: "N*m", provenance: "predicted", source: "init" },
        },
        geometry: { discretization: "tri_shell", mesh: sampleClothMesh() },
        boundary: { mode: "free_drop" },
        observation: confirmedObs,
      });
      assert.equal(v1.version, 1);
      assert.equal(v1.parameters.density.provenance, "prior");
      assert.ok(v1.parameters.density.userConfirmedAt);
      assert.equal(v1.parameters.density.confirmedBy, "alice");

      // Upgrading density with measured weight produces immutable v2 without mutating v1
      const v2 = store.overrideMeasured(v1.modelId, {
        density: { value: 0.31, unit: "kg/m^2", note: "Weighed on kitchen scale" },
      });
      assert.equal(v2.modelId, "pm_cloth_towel_v2");
      assert.equal(v2.lineage.parentModelId, v1.modelId);
      assert.equal(v2.parameters.density.provenance, "measured");
      assert.equal(v2.parameters.density.value, 0.31);

      const reloadedV1 = store.get(v1.modelId);
      assert.equal(reloadedV1?.parameters.density.provenance, "prior");
      assert.equal(reloadedV1?.parameters.density.value, 0.25);

      // Direct NedoClothAdapter also rejects tampered unconfirmed prior
      const tampered = structuredClone(v1);
      delete tampered.parameters.density.userConfirmedAt;
      const check = validatePhysicalModelIR(tampered);
      assert.equal(check.valid, false);
      assert.deepEqual(check.unconfirmedPriorFields, ["density"]);
      const adapter = new NedoClothAdapter();
      assert.throws(() => adapter.compile(tampered, join(tmp, "out_tampered")), /Provenance gate violation/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("deterministically compiles Cloth IR with grasp tracks into byte-valid garment.npz, body.npz, and plan.yaml", () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-nedo-compile-"));
    try {
      const store = new PhysicalModelStore(tmp);
      const confirmedAt = "2026-12-12T10:30:00.000Z";
      const model = store.create({
        slug: "grasp-cloth",
        taskType: "cloth",
        parameters: {
          density: { value: 0.28, unit: "kg/m^2", provenance: "measured", source: "scale" },
          tri_ke: { value: 18, unit: "N/m", provenance: "prior", source: "confirmed", userConfirmedAt: confirmedAt },
          tri_ka: { value: 36, unit: "N/m", provenance: "prior", source: "confirmed", userConfirmedAt: confirmedAt },
          edge_ke: { value: 0.004, unit: "N*m", provenance: "prior", source: "confirmed", userConfirmedAt: confirmedAt },
          friction: { value: 0.55, unit: "1", provenance: "prior", source: "confirmed", userConfirmedAt: confirmedAt },
        },
        geometry: { discretization: "tri_shell", mesh: sampleClothMesh() },
        boundary: {
          mode: "pinned_grasp",
          groundHeight: 0.0,
          timestamps: [0.0, 0.0333, 0.0667],
          attachmentStiffness: 1500,
          graspTracks: [
            {
              clothVertexId: 0,
              positions: [
                [-0.2, 0.4, -0.2],
                [-0.2, 0.48, -0.18],
                [-0.2, 0.56, -0.15],
              ],
            },
            {
              clothVertexId: 1,
              positions: [
                [0.2, 0.4, -0.2],
                [0.2, 0.48, -0.18],
                [0.2, 0.56, -0.15],
              ],
            },
          ],
        },
        solverDefaults: { dt: 1 / 300, iterations: 20, saveStride: 10, checkStride: 30 },
      });

      const outDir = join(tmp, "compiled_scene");
      const adapter = new NedoClothAdapter();
      const bundle = adapter.compile(model, outDir, {
        remoteBaseConfigPath: "/media/benzhuangzhang/work_disk/PCAgent/nedo/config.yaml",
      });
      assert.equal(bundle.solver, "nedo");
      assert.equal(bundle.files.length, 3);

      // Byte-level inspection with Phase-1 inspectAsset & npz-reader
      const garmentSummary = inspectAsset(join(outDir, "garment.npz"));
      assert.equal(garmentSummary.kind, "nedo_garment_npz");
      assert.equal(garmentSummary.valid, true);
      assert.equal(garmentSummary.metadata.vertices, 4);
      assert.equal(garmentSummary.metadata.faces, 2);
      assert.equal(garmentSummary.metadata.hasAttachments, true);

      const garmentArrays = readNpzArrays(readFileSync(join(outDir, "garment.npz")));
      assert.deepEqual(garmentArrays.get("cloth_vertex_ids")?.shape, [2]);
      assert.deepEqual(garmentArrays.get("body_vertex_ids")?.shape, [2, 3]);
      assert.deepEqual(garmentArrays.get("barycentric")?.shape, [2, 3]);
      assert.deepEqual(garmentArrays.get("local_offset")?.shape, [2, 3]);

      const bodySummary = inspectAsset(join(outDir, "body.npz"));
      assert.equal(bodySummary.kind, "nedo_body_npz");
      assert.equal(bodySummary.valid, true);
      assert.equal(bodySummary.metadata.frames, 3);
      // 4 ground vertices + 2 grasp tracks * 3 virtual gripper triangle vertices = 10 vertices, 2 + 2 = 4 faces
      assert.equal(bodySummary.metadata.vertices, 10);
      assert.equal(bodySummary.metadata.faces, 4);
      const bodyArrays = readNpzArrays(readFileSync(join(outDir, "body.npz")));
      assert.deepEqual(bodyArrays.get("body_triangles_without_hands")?.shape, [2, 3]);

      const planText = readFileSync(join(outDir, "plan.yaml"), "utf8");
      const planSummary = inspectAsset(join(outDir, "plan.yaml"));
      assert.equal(planSummary.kind, "nedo_yaml");
      assert.equal(planSummary.valid, true);
      const parsedPlan = parseSimpleYaml(planText);
      assert.equal(validateNedoYaml(parsedPlan, "infer").valid, true);
      assert.equal(parsedPlan.sequence, ".");
      assert.equal(parsedPlan.attachment_stiffness, 1500);
      assert.equal(parsedPlan.exclude_hand_contact, true);
      assert.equal(parsedPlan.material.density, 0.28);
      assert.equal(parsedPlan.material.friction, 0.55);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("exposes Pi Extension model creation, confirmation, listing, and compilation tools", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-model-ext-"));
    try {
      const modelStore = new PhysicalModelStore(tmp);
      const targetStore = new ComputeTargetStore(tmp);
      const transport = new FakeTransportAdapter();
      const runManager = new NedoRunManager(transport, targetStore, tmp);
      const tools = new Map();
      createPcagentExtension({
        transport,
        targetStore,
        runManager,
        approvalGate: new ApprovalGate(),
        assetStore: new WorkspaceAssetStore(tmp),
        observationStore: new ObservationStore(tmp),
        modelStore,
        workbenchBus: new WorkbenchEventBus(),
      })({
        registerTool(t) {
          tools.set(t.name, t);
        },
      });

      // Rejects unconfirmed prior via tool
      const failCreate = await tools.get("pcagent_create_model").execute("m0", {
        slug: "silk",
        task_type: "cloth",
        parameters: {
          density: { value: 0.15, unit: "kg/m^2", provenance: "prior", source: "guess" },
          tri_ke: { value: 10, unit: "N/m", provenance: "measured", source: "lab" },
          tri_ka: { value: 20, unit: "N/m", provenance: "measured", source: "lab" },
          edge_ke: { value: 0.001, unit: "N*m", provenance: "measured", source: "lab" },
        },
      });
      assert.equal(failCreate.isError, true);
      assert.match(failCreate.content[0].text, /Provenance gate/);

      // Succeeds with confirmed prior + mesh
      const okCreate = await tools.get("pcagent_create_model").execute("m1", {
        slug: "silk",
        task_type: "cloth",
        parameters: {
          density: { value: 0.15, unit: "kg/m^2", provenance: "prior", source: "confirmed", userConfirmedAt: "2026-12-12T10:00:00Z" },
          tri_ke: { value: 10, unit: "N/m", provenance: "predicted", source: "init" },
          tri_ka: { value: 20, unit: "N/m", provenance: "predicted", source: "init" },
          edge_ke: { value: 0.001, unit: "N*m", provenance: "predicted", source: "init" },
        },
        geometry: { discretization: "tri_shell", mesh: sampleClothMesh() },
        boundary: { mode: "free_drop", groundHeight: 0 },
      });
      assert.ok(!okCreate.isError);
      const v1Id = okCreate.details.model.modelId;

      const overrideRes = await tools.get("pcagent_confirm_prior").execute("m2", {
        model_id: v1Id,
        mode: "override_measured",
        updates: { density: { value: 0.18, unit: "kg/m^2" } },
      });
      assert.ok(!overrideRes.isError);
      const v2Id = overrideRes.details.model.modelId;

      const listRes = await tools.get("pcagent_list_models").execute("m3", { task_type: "cloth" });
      assert.ok(!listRes.isError);
      assert.match(listRes.content[0].text, new RegExp(v2Id));

      const compRes = await tools.get("pcagent_compile_model").execute("m4", { model_id: v2Id });
      assert.ok(!compRes.isError);
      assert.ok(existsSync(compRes.details.bundle.entryConfigPath));
      assert.match(compRes.content[0].text, /plan\.yaml/);
      assert.match(compRes.content[0].text, /garment\.npz/);

      // Branch procedural unseen trajectory with strain clamp & auto_compile in 1 tool call
      const branchRes = await tools.get("pcagent_branch_trajectory").execute("m5", {
        parent_model_id: v2Id,
        preset: "double_corner_pull",
        lift_height_m: 0.24,
        lateral_shift_m: 0.15, // intentionally excessive to trigger diagonal <=12% safety clamp
        pins_per_corner: 1,
        frames: 24,
        auto_compile: true,
      });
      assert.ok(!branchRes.isError, branchRes.content[0].text);
      const v3 = branchRes.details.model;
      assert.equal(v3.lineage.parentModelId, v2Id);
      assert.equal(v3.parameters.density.value, 0.18);
      assert.equal(v3.parameters.density.provenance, "measured");
      assert.equal(v3.boundary.mode, "pinned_grasp");
      assert.equal(v3.boundary.graspTracks.length, 2);
      assert.ok(branchRes.details.safetyNotes.length > 0, "Excessive double_corner_pull should emit safety clamp note");
      assert.ok(existsSync(branchRes.details.bundle.entryConfigPath));
      assert.match(branchRes.content[0].text, /Compiled NeDO bundle/);

      // Verify diagonal distance growth stays within 12% safety bound
      const [trackA, trackB] = v3.boundary.graspTracks;
      const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
      const startDist = dist(trackA.positions[0], trackB.positions[0]);
      const endDist = dist(trackA.positions[trackA.positions.length - 1], trackB.positions[trackB.positions.length - 1]);
      assert.ok(endDist <= startDist * 1.121, `Expected endDist (${endDist}) <= 1.12 * startDist (${startDist})`);

      // Direct core helper supports single_corner_lift, two_edge_lift, and free_drop
      const liftRes = branchClothTrajectory(modelStore, v2Id, { preset: "single_corner_lift", frames: 20, pinsPerCorner: 1 });
      assert.equal(liftRes.model.boundary.mode, "pinned_grasp");
      assert.equal(liftRes.pinnedVertexIds.length, 1);

      const edgeRes = branchClothTrajectory(modelStore, v2Id, { preset: "two_edge_lift", frames: 20, pinsPerCorner: 1 });
      assert.equal(edgeRes.model.boundary.mode, "pinned_grasp");
      assert.equal(edgeRes.pinnedVertexIds.length, 2);

      const dropRes = branchClothTrajectory(modelStore, v2Id, { preset: "free_drop", frames: 20, liftHeightM: 0.3 });
      assert.equal(dropRes.model.boundary.mode, "free_drop");
      assert.equal(dropRes.pinnedVertexIds.length, 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
