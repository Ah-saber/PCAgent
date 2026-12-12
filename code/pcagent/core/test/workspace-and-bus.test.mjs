import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ComputeTargetStore,
  FakeTransportAdapter,
  NedoRunManager,
  WorkbenchEventBus,
  WorkspaceAssetStore,
  migrateLegacyStateDir,
} from "../src/index.ts";

describe("WorkspaceAssetStore, Migration & WorkbenchEventBus", () => {
  it("creates unified workspace layout, ingests & deduplicates assets, and removes them cleanly", () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-ws-test-"));
    try {
      const store = new WorkspaceAssetStore(tmp);
      assert.equal(store.spec.schemaVersion, "pcagent.workspace/v1");
      assert.ok(existsSync(store.spec.manifestFiles.workspace));
      assert.ok(existsSync(store.spec.manifestFiles.assets));

      const yamlBuf = Buffer.from("material:\n  density: 0.4\nscene:\n  type: cloth_sphere\n", "utf8");
      const first = store.ingestAsset({
        fileName: "sphere_custom.yaml",
        buffer: yamlBuf,
        source: "workbench_upload",
      });
      assert.equal(first.category, "configs");
      assert.equal(first.summary.kind, "nedo_yaml");
      assert.ok(existsSync(first.localPath));

      // Duplicate content + filename returns existing record without creating a copy
      const dup = store.ingestAsset({
        fileName: "sphere_custom.yaml",
        buffer: yamlBuf,
        source: "chat_drop",
      });
      assert.equal(dup.assetId, first.assetId);
      assert.equal(store.listAssets().length, 1);

      assert.equal(store.removeAsset(first.assetId, true), true);
      assert.equal(store.listAssets().length, 0);
      assert.equal(existsSync(first.localPath), false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("migrates valid legacy runs, rewrites local paths, and cleans empty orphan folders", () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-migrate-test-"));
    try {
      const legacy = join(tmp, "legacy");
      const target = join(tmp, "pcagent_workspace");
      const validRunDir = join(legacy, "runs", "infer_demo_1");
      const orphanDir = join(legacy, "runs", "infer_orphan_empty");
      mkdirSync(validRunDir, { recursive: true });
      mkdirSync(orphanDir, { recursive: true });

      writeFileSync(join(validRunDir, "plan.yaml"), "scene:\n  type: cloth_sphere\n", "utf8");
      writeFileSync(
        join(validRunDir, "run.json"),
        JSON.stringify({
          runId: "infer_demo_1",
          kind: "infer",
          targetId: "media_5090_8",
          sshAlias: "media_5090_8#gpu",
          gpuId: 0,
          caseName: "demo",
          status: "completed",
          createdAt: "2026-12-12T00:00:00Z",
          remoteRunDir: "/remote/runs/infer_demo_1",
          localRunDir: validRunDir,
          artifacts: [
            {
              name: "plan.yaml",
              remotePath: "/remote/runs/infer_demo_1/output/plan.yaml",
              localPath: join(validRunDir, "plan.yaml"),
              cached: true,
              kind: "config",
            },
          ],
        }),
        "utf8",
      );

      const res = migrateLegacyStateDir(legacy, target);
      assert.deepEqual(res.migratedRuns, ["infer_demo_1"]);
      assert.equal(res.cleanedOrphans, 1);
      assert.equal(existsSync(orphanDir), false);
      assert.ok(existsSync(join(target, "runs", "infer_demo_1", "run.json")));
      assert.ok(existsSync(join(target, "runs", "infer_demo_1", "plan.yaml")));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("cleans up localRunDir if spawnBackground fails and emits workbench events on bus", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-bus-test-"));
    try {
      const store = new ComputeTargetStore(tmp);
      const fake = new FakeTransportAdapter();
      fake.spawnBackground = async () => {
        throw new Error("simulated spawn failure");
      };
      const manager = new NedoRunManager(fake, store, tmp);
      await assert.rejects(
        () =>
          manager.submitInfer({
            targetId: "media_5090_8",
            caseName: "fail-case",
            remoteConfigPath: "examples/configs/sphere.yaml",
            runIdOverride: "infer_fail_cleanup",
          }),
        /simulated spawn failure/,
      );
      assert.equal(existsSync(join(tmp, "runs", "infer_fail_cleanup")), false);

      const bus = new WorkbenchEventBus();
      const received = [];
      const unsub = bus.subscribe((ev) => received.push(ev));
      const e1 = bus.emit({ action: "show_video", runId: "r1", showVideo: true, message: "done" });
      assert.equal(e1.seq, 1);
      assert.equal(received.length, 1);
      assert.equal(bus.getRecent(0).length, 1);
      unsub();
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
