import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ComputeTargetStore,
  FakeTransportAdapter,
  NedoRunManager,
  buildZipBuffer,
  encodeNpyBuffer,
} from "../src/index.ts";

describe("NedoRunManager", () => {
  it("submits infer, refuses overwrite, auto-syncs lightweight logs, lazily caches large rollout with threshold warning, and safely cancels exact PID only", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-run-test-"));
    try {
      const store = new ComputeTargetStore(tmp);
      const fake = new FakeTransportAdapter();
      const manager = new NedoRunManager(fake, store, tmp, {
        largeArtifactThresholdBytes: 500, // small threshold to test warning
      });

      const yaml = `
base_config: ../../config.yaml
material:
  density: 0.4
scene:
  type: cloth_sphere
`;
      const run = await manager.submitInfer({
        targetId: "benzhuang_5090",
        gpuId: 0,
        caseName: "sphere-demo",
        configYaml: yaml,
        runIdOverride: "infer_sphere_fixed",
      });
      assert.equal(run.status, "running");
      assert.equal(run.gpuId, 0);
      assert.ok(run.remotePid && run.remotePid >= 41000);

      // Refuses overwriting existing run ID
      await assert.rejects(
        () =>
          manager.submitInfer({
            targetId: "benzhuang_5090",
            caseName: "sphere-demo",
            configYaml: yaml,
            runIdOverride: "infer_sphere_fixed",
          }),
        /cannot be overwritten/,
      );

      // Seed remote lightweight + large artifacts
      const outDir = `${run.remoteRunDir}/output`;
      fake.seedRemoteFile(`${outDir}/result.json`, JSON.stringify({ status: "complete", steps: 60, total_steps: 60, seconds: 2.5 }));
      fake.seedRemoteFile(
        `${outDir}/metrics.jsonl`,
        JSON.stringify({ step: 60, edge_p99: 1.05, edge_max: 1.2, bad_edge_fraction: 0, vt_dropped_last_query: 0, ee_dropped_last_query: 0 }),
      );
      const rolloutBuf = buildZipBuffer(
        {
          "positions.npy": encodeNpyBuffer(new Float32Array(200), [10, 2, 3]),
          "faces.npy": encodeNpyBuffer(new Int32Array([0, 1, 0]), [1, 3]),
        },
        false,
      );
      fake.seedRemoteFile(`${outDir}/rollout.npz`, rolloutBuf);

      fake.onCommand(/ALIVE=/, () => ({
        exitCode: 0,
        stdout: [
          "ALIVE=0",
          "EXIT=0",
          "WEIGHTS=",
          `SIZE:${outDir}/result.json=60`,
          `SIZE:${outDir}/metrics.jsonl=120`,
          `SIZE:${outDir}/rollout.npz=${rolloutBuf.length}`,
        ].join("\n"),
        stderr: "",
      }));

      const polled = await manager.getStatus(run.runId);
      assert.equal(polled.status, "completed");
      assert.equal(polled.diagnostics?.overall, "ok");
      // Lightweight synced automatically; heavy rollout NOT synced yet
      assert.equal(polled.artifacts.find((a) => a.name === "metrics.jsonl")?.cached, true);
      assert.equal(polled.artifacts.find((a) => a.name === "rollout.npz")?.cached, false);

      // Lazy on-demand sync triggers download + size warning
      fake.onCommand(/stat -c%s/, () => ({ exitCode: 0, stdout: `${rolloutBuf.length}\n`, stderr: "" }));
      const synced1 = await manager.syncArtifact(run.runId, "rollout.npz");
      assert.equal(synced1.downloadedNow, true);
      assert.ok(synced1.sizeWarning?.includes("阈值"));

      const synced2 = await manager.syncArtifact(run.runId, "rollout.npz");
      assert.equal(synced2.downloadedNow, false);

      // Cancel sends signal ONLY to exact recorded PID
      const cancelled = await manager.cancel(run.runId);
      assert.equal(cancelled.status, "cancelled");
      assert.ok(fake.killedPids.includes(run.remotePid));
      assert.ok(!fake.execCalls.some((c) => /\bkillall\b|\bpkill\s+-f\b/.test(c.command)));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("submits train with --steps and --resume, registers produced weights, and uploads custom assets", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-train-test-"));
    try {
      const store = new ComputeTargetStore(tmp);
      const fake = new FakeTransportAdapter();
      const manager = new NedoRunManager(fake, store, tmp);

      const trainRun = await manager.submitTrain({
        targetId: "5090_media",
        gpuId: 1,
        caseName: "smoke-train",
        steps: 50,
        resumeFrom: "/mnt/bzzhang/PCAgent/runs/prev/output/checkpoint.pt",
        runPrepareDataFirst: true,
      });
      const spawn = fake.backgroundSpawns[0];
      assert.equal(spawn.spec.env?.CUDA_VISIBLE_DEVICES, "1");
      assert.match(spawn.spec.command, /prepare_data\.py/);
      assert.match(spawn.spec.command, /--steps 50/);
      assert.match(spawn.spec.command, /--resume '\/mnt\/bzzhang\/PCAgent\/runs\/prev\/output\/checkpoint\.pt'/);

      const outDir = `${trainRun.remoteRunDir}/output`;
      fake.seedRemoteFile(`${outDir}/train.jsonl`, JSON.stringify({ step: 50, loss: 0.3, accepted: 8, resets: 0 }));
      fake.onCommand(/ALIVE=/, () => ({
        exitCode: 0,
        stdout: [
          "ALIVE=0",
          "EXIT=0",
          `WEIGHTS=${outDir}/weights_000050.pt,`,
          `SIZE:${outDir}/train.jsonl=80`,
        ].join("\n"),
        stderr: "",
      }));

      const done = await manager.getStatus(trainRun.runId);
      assert.equal(done.status, "completed");
      assert.equal(done.producedWeights?.length, 1);
      const registered = manager.listWeights("5090_media");
      assert.equal(registered.length, 1);
      assert.equal(registered[0].step, 50);

      // Upload custom asset during infer
      const localAsset = join(tmp, "custom.npz");
      writeFileSync(localAsset, "stub");
      const customInfer = await manager.submitInfer({
        targetId: "5090_media",
        caseName: "custom-mesh",
        remoteConfigPath: "examples/configs/sphere.yaml",
        weightsPath: registered[0].remotePath,
        uploadAssets: [{ localPath: localAsset }],
      });
      assert.ok(fake.uploadedFiles.has(`${customInfer.remoteRunDir}/inputs/custom.npz`));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
