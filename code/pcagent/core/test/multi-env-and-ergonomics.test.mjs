import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApprovalGate,
  ComputeTargetStore,
  DEFAULT_COMPUTE_TARGETS,
  FakeTransportAdapter,
  NedoRunManager,
  WorkbenchEventBus,
  WorkspaceAssetStore,
  buildReadOnlyPreflightScript,
  formatPreflightSummary,
  parsePreflightOutput,
  resolveRemotePythonCandidate,
  resolveTargetEnvironment,
  rewriteBaseConfigInYaml,
  runGpuPreflight,
} from "../src/index.ts";
import { createPcagentExtension } from "../../extension/index.ts";

describe("Issue 001 — Multi-env ComputeTarget, all-GPU preflight summary, YAML base_config rewrite & bounded polling", () => {
  it("keeps legacy ComputeTarget without environments 100% backward-compatible", () => {
    const legacyTarget = {
      id: "legacy_5090",
      name: "Legacy 5090",
      sshAlias: "legacy#gpu",
      remoteWorkRoot: "/work/PCAgent",
      remoteNedoDir: "/work/PCAgent/nedo",
      condaBin: "/opt/miniconda3/bin/conda",
      condaEnv: "nedo",
      defaultGpuId: 0,
    };

    const nedoEnv = resolveTargetEnvironment(legacyTarget);
    assert.equal(nedoEnv.key, "nedo");
    assert.equal(nedoEnv.condaEnv, "nedo");
    assert.equal(nedoEnv.repoDir, "/work/PCAgent/nedo");
    assert.equal(nedoEnv.pythonBin, "/opt/miniconda3/envs/nedo/bin/python");
    assert.equal(resolveRemotePythonCandidate(legacyTarget), "/opt/miniconda3/envs/nedo/bin/python");

    const invEnv = resolveTargetEnvironment(legacyTarget, "pcagent-inv");
    assert.equal(invEnv.key, "pcagent-inv");
    assert.equal(invEnv.pythonBin, "/opt/miniconda3/envs/pcagent-inv/bin/python");
    assert.equal(invEnv.repoDir, "/work/PCAgent/PhysTwin");
  });

  it("resolves multi-environment targets and parses pcagent-inv preflight probes", async () => {
    const target = DEFAULT_COMPUTE_TARGETS[2]; // 8-GPU host
    const invSpec = resolveTargetEnvironment(target, "pcagent-inv");
    assert.equal(invSpec.condaEnv, "pcagent-inv");
    assert.equal(invSpec.repoDir, "/data/home/bzzhang/PCAgent/PhysTwin");

    const script = buildReadOnlyPreflightScript(target, 3, "pcagent-inv");
    assert.match(script, /PHYSTWIN_PROCESS=/);
    assert.match(script, /open3d/);
    assert.match(script, /CUDA_VISIBLE_DEVICES=3/);

    const py = JSON.stringify({
      python: invSpec.pythonBin,
      version: "3.10.14",
      packages: {
        torch: "2.7.0+cu128",
        cv2: "4.10.0",
        open3d: "0.18.0",
        trimesh: "4.5.0",
        numpy: "1.26.4",
        scipy: "1.14.0",
        warp: "1.7.0",
        cma: "4.0.0",
        sam2: null,
        cotracker: null,
      },
      cuda_ok: true,
      cuda_error: null,
      cuda_device: "NVIDIA GeForce RTX 5090",
      cuda_cap: [12, 0],
      warp_ok: true,
      warp_error: null,
    });

    const gpuLines = Array.from({ length: 8 }, (_, idx) =>
      `${idx}, GPU-${idx}, NVIDIA GeForce RTX 5090, 12.0, 570.86, 32607, ${idx === 1 ? 28000 : 120}, ${idx === 1 ? 4607 : 32487}, ${idx === 1 ? 95 : 0}`,
    );

    const raw = [
      "===PCAGENT_GPU===",
      ...gpuLines,
      "===PCAGENT_GPU_APPS===",
      "GPU-1, 55112, python, 27500",
      "===PCAGENT_FS===",
      "ENV_KEY=pcagent-inv",
      `REPO_DIR=${invSpec.repoDir}`,
      "REPO_DIR_EXISTS=1",
      "PHYSTWIN_PROCESS=1",
      "TMUX=1",
      `PY_CANDIDATE=${invSpec.pythonBin}`,
      "PY_EXISTS=1",
      "===PCAGENT_PY===",
      py,
    ].join("\n");

    const fake = new FakeTransportAdapter();
    fake.setDefaultHandler(() => ({ exitCode: 0, stdout: raw, stderr: "" }));
    const report = await runGpuPreflight(target, fake, 3, { envKey: "pcagent-inv" });

    assert.equal(report.envKey, "pcagent-inv");
    assert.equal(report.environmentReady, "PASS");
    assert.equal(report.gpus.length, 8);
    assert.equal(report.resolvedRepoDir, invSpec.repoDir);

    const summary = formatPreflightSummary(report);
    assert.match(summary, /All GPUs \(8\):/);
    for (let i = 0; i < 8; i += 1) {
      assert.ok(summary.includes(`GPU ${i}:`), `Summary missing GPU ${i}`);
    }
    assert.match(summary, /GPU 1:.*1 procs/);
    assert.match(summary, /GPU 0:.*IDLE/);

    // Also verify missing pcagent-inv repo/python produces FAIL cleanly
    const missingReport = parsePreflightOutput(
      target,
      0,
      [
        "===PCAGENT_GPU===",
        gpuLines[0],
        "===PCAGENT_GPU_APPS===",
        "===PCAGENT_FS===",
        "ENV_KEY=pcagent-inv",
        `REPO_DIR=${invSpec.repoDir}`,
        "REPO_DIR_EXISTS=0",
        "PHYSTWIN_PROCESS=0",
        "TMUX=1",
        "===PCAGENT_PY===",
        '{"missing":true}',
      ].join("\n"),
      "2026-12-12T00:00:00Z",
      "pcagent-inv",
    );
    assert.equal(missingReport.environmentReady, "FAIL");
  });

  it("rewrites relative or missing base_config while preserving absolute paths and material fields", () => {
    const remoteBase = "/media/benzhuangzhang/work_disk/PCAgent/nedo/config.yaml";

    const relYaml = [
      "base_config: ../../config.yaml",
      "material:",
      "  density: 0.35",
      "  tri_ke: 18.5",
      "scene:",
      "  type: cloth_sphere",
    ].join("\n");
    const rewrittenRel = rewriteBaseConfigInYaml(relYaml, remoteBase);
    assert.match(rewrittenRel, /^base_config: \/media\/benzhuangzhang\/work_disk\/PCAgent\/nedo\/config\.yaml/m);
    assert.match(rewrittenRel, /density: 0\.35/);
    assert.match(rewrittenRel, /tri_ke: 18\.5/);

    const missingYaml = ["material:", "  density: 0.4", "scene:", "  type: cloth_sphere"].join("\n");
    const rewrittenMissing = rewriteBaseConfigInYaml(missingYaml, remoteBase);
    assert.ok(rewrittenMissing.startsWith(`base_config: ${remoteBase}\n`));
    assert.match(rewrittenMissing, /density: 0\.4/);

    const absYaml = ["base_config: /custom/shared/config.yaml", "scene:", "  type: cloth_sphere"].join("\n");
    const rewrittenAbs = rewriteBaseConfigInYaml(absYaml, remoteBase);
    assert.equal(rewrittenAbs, absYaml);
  });

  it("auto-rewrites base_config and resolves uploaded inputs/<weights>.pt during submitInfer", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-issue001-infer-"));
    try {
      const store = new ComputeTargetStore(tmp);
      const fake = new FakeTransportAdapter();
      const manager = new NedoRunManager(fake, store, tmp);

      const localWeight = join(tmp, "custom_w.pt");
      writeFileSync(localWeight, "PT");

      const run = await manager.submitInfer({
        targetId: "benzhuang_5090",
        caseName: "custom-yaml-rewrite",
        configYaml: "material:\n  density: 0.25\nscene:\n  type: cloth_sphere\n",
        weightsPath: "inputs/custom_w.pt",
        uploadAssets: [{ localPath: localWeight, remoteRelativeName: "custom_w.pt" }],
      });

      const uploadedYaml = readFileSync(join(run.localRunDir, "plan_input.yaml"), "utf8");
      assert.match(
        uploadedYaml,
        /^base_config: \/media\/benzhuangzhang\/work_disk\/PCAgent\/nedo\/config\.yaml/m,
      );
      assert.match(uploadedYaml, /density: 0\.25/);
      assert.equal(run.weightsPath, `${run.remoteRunDir}/inputs/custom_w.pt`);
      assert.match(
        fake.backgroundSpawns[0].spec.command,
        new RegExp(`--weights '${run.remoteRunDir.replace(/\//g, "\\/")}\\/inputs\\/custom_w\\.pt'`),
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports bounded server-side wait_seconds polling with early terminal exit and AbortSignal", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-issue001-poll-"));
    try {
      const store = new ComputeTargetStore(tmp);
      const fake = new FakeTransportAdapter();
      const manager = new NedoRunManager(fake, store, tmp);

      const run = await manager.submitInfer({
        targetId: "benzhuang_5090",
        caseName: "poll-test",
        remoteConfigPath: "examples/configs/sphere.yaml",
      });

      let pollCount = 0;
      fake.onCommand(/ALIVE=/, () => {
        pollCount += 1;
        if (pollCount < 3) {
          return { exitCode: 0, stdout: "ALIVE=1\nEXIT=NONE\nWEIGHTS=\n", stderr: "" };
        }
        return { exitCode: 0, stdout: "ALIVE=0\nEXIT=0\nWEIGHTS=\n", stderr: "" };
      });

      const t0 = Date.now();
      const finalRun = await manager.waitForStatus(run.runId, { waitSeconds: 10, pollIntervalMs: 50 });
      const elapsed = Date.now() - t0;
      assert.equal(finalRun.status, "completed");
      assert.equal(pollCount, 3);
      assert.ok(elapsed < 3000, `Expected early stop on terminal state, took ${elapsed}ms`);

      // Test AbortSignal interrupts a still-running job promptly (fresh transport)
      const fake2 = new FakeTransportAdapter();
      const manager2 = new NedoRunManager(fake2, store, tmp);
      const run2 = await manager2.submitInfer({
        targetId: "benzhuang_5090",
        caseName: "poll-abort-test",
        remoteConfigPath: "examples/configs/sphere.yaml",
      });
      let mode = "always_running";
      let extPoll = 0;
      fake2.onCommand(/ALIVE=/, () => {
        if (mode === "always_running") {
          return { exitCode: 0, stdout: "ALIVE=1\nEXIT=NONE\nWEIGHTS=\n", stderr: "" };
        }
        extPoll += 1;
        return {
          exitCode: 0,
          stdout: extPoll >= 2 ? "ALIVE=0\nEXIT=0\nWEIGHTS=\n" : "ALIVE=1\nEXIT=NONE\nWEIGHTS=\n",
          stderr: "",
        };
      });
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 80);
      const t1 = Date.now();
      const abortedRun = await manager2.waitForStatus(run2.runId, {
        waitSeconds: 30,
        pollIntervalMs: 500,
        signal: ac.signal,
      });
      assert.equal(abortedRun.status, "running");
      assert.ok(Date.now() - t1 < 1500, "AbortSignal did not stop waitForStatus promptly");

      // Verify Pi Extension tools pass through env_key and wait_seconds
      const tools = new Map();
      createPcagentExtension({
        transport: fake2,
        targetStore: store,
        runManager: manager2,
        approvalGate: new ApprovalGate(),
        assetStore: new WorkspaceAssetStore(tmp),
        workbenchBus: new WorkbenchEventBus(),
      })({
        registerTool(t) {
          tools.set(t.name, t);
        },
      });

      mode = "finish_on_second";
      const statusRes = await tools.get("nedo_job_status").execute("call-wait", {
        run_id: run2.runId,
        wait_seconds: 5,
      });
      assert.ok(!statusRes.isError);
      assert.match(statusRes.content[0].text, /status=completed/);

      // Verify gpu_preflight Pi tool lists every GPU in text summary
      fake2.onCommand(/PCAGENT_GPU/, () => ({
        exitCode: 0,
        stdout: [
          "===PCAGENT_GPU===",
          "0, GPU-0, NVIDIA GeForce RTX 5090, 12.0, 570.86, 32607, 100, 32507, 0",
          "1, GPU-1, NVIDIA GeForce RTX 5090, 12.0, 570.86, 32607, 25000, 7607, 90",
          "===PCAGENT_GPU_APPS===",
          "GPU-1, 7777, python, 24000",
          "===PCAGENT_FS===",
          "ENV_KEY=pcagent-inv",
          "REPO_DIR=/mnt/bzzhang/PCAgent/PhysTwin",
          "REPO_DIR_EXISTS=1",
          "PHYSTWIN_PROCESS=1",
          "TMUX=1",
          "===PCAGENT_PY===",
          JSON.stringify({
            python: "/data/zhangbenzhuang/miniconda3/envs/pcagent-inv/bin/python",
            version: "3.10.14",
            packages: { torch: "2.7.0", cv2: "4.10", open3d: "0.18", trimesh: "4.5", numpy: "1.26", scipy: "1.14" },
            cuda_ok: true,
            cuda_device: "NVIDIA GeForce RTX 5090",
            cuda_cap: [12, 0],
          }),
        ].join("\n"),
        stderr: "",
      }));
      const pfRes = await tools.get("gpu_preflight").execute("call-pf", {
        target_id: "5090_media",
        gpu_id: 0,
        env_key: "pcagent-inv",
      });
      assert.ok(!pfRes.isError);
      assert.match(pfRes.content[0].text, /All GPUs \(2\):/);
      assert.match(pfRes.content[0].text, /GPU 0:/);
      assert.match(pfRes.content[0].text, /GPU 1:/);
      assert.match(pfRes.content[0].text, /env=pcagent-inv/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
