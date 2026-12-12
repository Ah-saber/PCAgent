import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { diagnoseInferRun, diagnoseTrainRun } from "../src/index.ts";

describe("DiagnosticsEngine", () => {
  it("returns ok cards for healthy inference metrics", () => {
    const metrics = [
      JSON.stringify({ step: 60, edge_p99: 1.08, edge_max: 1.32, bad_edge_fraction: 0, body_max_depth_mm: 0.8, vt_dropped_last_query: 0, ee_dropped_last_query: 0 }),
      JSON.stringify({ step: 120, edge_p99: 1.12, edge_max: 1.45, bad_edge_fraction: 0, body_max_depth_mm: 1.1, vt_dropped_last_query: 0, ee_dropped_last_query: 0 }),
    ].join("\n");
    const report = diagnoseInferRun("infer_sphere_1", { status: "complete", steps: 120, total_steps: 120, seconds: 4.2 }, metrics);
    assert.equal(report.overall, "ok");
    assert.ok(report.cards.every((c) => c.severity === "ok"));
  });

  it("flags critical mesh distortion, body penetration, and collision buffer drops", () => {
    const metrics = JSON.stringify({
      step: 60,
      edge_p99: 3.1,
      edge_max: 8.4,
      bad_edge_fraction: 0.12,
      body_max_depth_mm: 14.5,
      vt_dropped_last_query: 250,
      ee_dropped_last_query: 12,
    });
    const report = diagnoseInferRun("infer_bad_1", { status: "complete", steps: 60, total_steps: 60 }, metrics);
    assert.equal(report.overall, "critical");
    assert.equal(report.cards.find((c) => c.id === "mesh_distortion")?.severity, "critical");
    assert.equal(report.cards.find((c) => c.id === "body_penetration")?.severity, "critical");
    assert.equal(report.cards.find((c) => c.id === "collision_buffer")?.severity, "critical");
  });

  it("diagnoses healthy and unstable training logs", () => {
    const goodTrain = [
      JSON.stringify({ step: 1, loss: 1.2, accepted: 8, resets: 0, learning_rate: 1e-4 }),
      JSON.stringify({ step: 100, loss: 0.45, accepted: 8, resets: 1, learning_rate: 9e-5 }),
    ].join("\n");
    const rGood = diagnoseTrainRun("train_good", goodTrain, "completed");
    assert.equal(rGood.overall, "ok");

    const badTrain = [
      JSON.stringify({ step: 1, loss: null, accepted: 0, resets: 1 }),
      JSON.stringify({ step: 10, loss: null, accepted: 0, resets: 8 }),
    ].join("\n");
    const rBad = diagnoseTrainRun("train_bad", badTrain, "running");
    assert.equal(rBad.overall, "critical");
  });
});
