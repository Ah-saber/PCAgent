import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BlenderRunner,
  DEFAULT_REMOTE_BLENDER_BIN,
  probeRemoteBlender,
  resolveRemoteBlenderBin,
} from "../src/blender/blender-runner.ts";
import { ComputeTargetStore } from "../src/config/targets.ts";
import { FakeTransportAdapter } from "../src/transport/fake-transport.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, "..", "..", "..", "..");
const HELPER_SCRIPT_PATH = resolve(TEST_DIR, "..", "..", "solvers", "blender", "pcagent_blender_tools.py");

// Minimal valid 1x1 PNG binary header + IHDR/IDAT/IEND
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const TINY_GLB = Buffer.from("glTF\x02\x00\x00\x00\x0c\x00\x00\x00", "binary");

describe("BlenderRunner & pcagent_blender_tools", () => {
  it("resolveRemoteBlenderBin picks target.environments.blender.blenderBin and falls back to DEFAULT_REMOTE_BLENDER_BIN", () => {
    const baseTarget = {
      id: "custom_5090",
      name: "Custom 5090",
      sshAlias: "custom_5090#gpu",
      remoteWorkRoot: "/data/home/user/PCAgent",
      remoteNedoDir: "/data/home/user/PCAgent/nedo",
      defaultGpuId: 0,
    };

    assert.equal(resolveRemoteBlenderBin(baseTarget), DEFAULT_REMOTE_BLENDER_BIN);

    const withBlenderBin = {
      ...baseTarget,
      environments: {
        blender: {
          key: "blender",
          blenderBin: "/opt/blender-5.2.0-linux-x64/blender",
        },
      },
    };
    assert.equal(resolveRemoteBlenderBin(withBlenderBin), "/opt/blender-5.2.0-linux-x64/blender");

    const withPythonBinEndingInBlender = {
      ...baseTarget,
      environments: {
        blender: {
          key: "blender",
          pythonBin: "/srv/blender-5.2/blender",
        },
      },
    };
    assert.equal(resolveRemoteBlenderBin(withPythonBinEndingInBlender), "/srv/blender-5.2/blender");
  });

  it("runScript uploads helper + user script, sets CUDA_VISIBLE_DEVICES, downloads artifacts, indexes run, and returns base64 PNG", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-blender-run-"));
    try {
      const store = new ComputeTargetStore(tmp);
      const fake = new FakeTransportAdapter();
      const events = [];
      const runner = new BlenderRunner(fake, store, tmp, {
        onRunChanged: (run, event) => events.push({ runId: run.runId, event, status: run.status }),
      });

      const runId = "blender_studio_vase_fixed";
      const target = store.get("media_5090_8");
      assert.ok(target);
      const remoteOutDir = `${target.remoteWorkRoot}/runs/${runId}/output`;

      const qaPayload = {
        ok: true,
        objectCount: 5,
        meshCount: 1,
        lightCount: 3,
        cameraCount: 1,
        renderEngine: "CYCLES",
        device: "OPTIX",
        bboxMin: [-0.25, -0.25, 0.0],
        bboxMax: [0.25, 0.25, 0.6],
        warnings: [],
        issues: [],
        objects: [{ name: "StudioVase", type: "MESH", vertices: 512, faces: 510, location: [0, 0, 0.3] }],
      };

      const resultPayload = {
        ok: true,
        action: "run_script",
        blender_version: "5.2.0 LTS",
        render_engine: "CYCLES",
        device: "OPTIX",
        samples: 64,
        resolution: [1024, 1024],
        outputs: {
          render_cycles: `${remoteOutDir}/render_cycles.png`,
          qa_multiview: `${remoteOutDir}/qa_multiview.png`,
          scene_glb: `${remoteOutDir}/scene.glb`,
          qa_report: `${remoteOutDir}/qa_report.json`,
        },
        qa: qaPayload,
      };

      fake.onCommand(/--python .*pcagent_blender_tools\.py.*run_script/, () => {
        fake.seedRemoteFile(`${remoteOutDir}/render_cycles.png`, TINY_PNG);
        fake.seedRemoteFile(`${remoteOutDir}/qa_multiview.png`, TINY_PNG);
        fake.seedRemoteFile(`${remoteOutDir}/scene.glb`, TINY_GLB);
        fake.seedRemoteFile(`${remoteOutDir}/qa_report.json`, JSON.stringify(qaPayload));
        fake.seedRemoteFile(`${remoteOutDir}/result.json`, JSON.stringify(resultPayload));
        return {
          exitCode: 0,
          stdout: `Blender 5.2.0\n${JSON.stringify(resultPayload)}\n`,
          stderr: "",
        };
      });

      const userScript = "import bpy\nbpy.ops.mesh.primitive_uv_sphere_add(radius=0.25)\n";
      const run = await runner.runScript({
        targetId: "media_5090_8",
        gpuId: 3,
        caseName: "studio-vase",
        scriptContent: userScript,
        samples: 64,
        resolution: [1024, 1024],
        device: "OPTIX",
        runIdOverride: runId,
      });

      assert.equal(run.kind, "blender");
      assert.equal(run.status, "completed");
      assert.equal(run.gpuId, 3);
      assert.equal(run.exitCode, 0);

      // Verify helper script and user script were uploaded
      const remoteInputsDir = `${target.remoteWorkRoot}/runs/${runId}/inputs`;
      assert.ok(fake.uploadedFiles.has(`${remoteInputsDir}/pcagent_blender_tools.py`));
      assert.equal(fake.getRemoteText(`${remoteInputsDir}/user_script.py`), userScript);

      // Verify headless Blender invocation command
      const blenderCall = fake.execCalls.find((c) => c.command.includes("run_script"));
      assert.ok(blenderCall, "expected headless blender run_script exec call");
      assert.match(blenderCall.command, /CUDA_VISIBLE_DEVICES=3\b/);
      assert.match(blenderCall.command, /CYCLES_OPENIMAGEDENOISE_MAX_THREADS=8/);
      assert.match(blenderCall.command, /--background\s+--factory-startup\s+--python\s+/);
      assert.match(blenderCall.command, /--\s+'run_script'/);

      // Verify BlenderRunSummary & artifacts
      assert.ok(run.blender);
      assert.equal(run.blender.action, "run_script");
      assert.equal(run.blender.blenderVersion, "5.2.0 LTS");
      assert.equal(run.blender.renderEngine, "CYCLES");
      assert.equal(run.blender.device, "OPTIX");
      assert.equal(run.blender.qa?.ok, true);
      assert.equal(run.blender.qa?.meshCount, 1);
      assert.ok(run.blender.primaryImagePath && existsSync(run.blender.primaryImagePath));
      assert.ok(run.blender.multiviewImagePath && existsSync(run.blender.multiviewImagePath));
      assert.ok(run.blender.glbPath && existsSync(run.blender.glbPath));

      const kinds = new Set(run.artifacts.map((a) => a.kind));
      assert.ok(kinds.has("blender_render"));
      assert.ok(kinds.has("blender_multiview"));
      assert.ok(kinds.has("glb_asset"));
      assert.ok(kinds.has("qa_report"));
      assert.ok(kinds.has("bpy_script"));
      assert.ok(kinds.has("log"));

      // Verify runs/index.json registration & non-overwrite guard
      const indexIds = JSON.parse(readFileSync(join(tmp, "runs", "index.json"), "utf8"));
      assert.ok(indexIds.includes(runId));
      assert.equal(runner.listBlenderRuns().length, 1);
      await assert.rejects(
        () =>
          runner.runScript({
            targetId: "media_5090_8",
            scriptContent: userScript,
            runIdOverride: runId,
          }),
        /cannot be overwritten/,
      );

      // Verify readImageAsBase64 returns valid base64 PNG
      const img = runner.readImageAsBase64(run.blender.primaryImagePath);
      assert.ok(img);
      assert.equal(img.mimeType, "image/png");
      assert.equal(Buffer.from(img.data, "base64").equals(TINY_PNG), true);

      // Verify lifecycle callbacks fired
      assert.deepEqual(
        events.map((e) => e.event),
        ["submitted", "completed"],
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("exportAsset with rolloutNpzPath constructs render_nedo_rollout with --npz and --export-glb", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-blender-nedo-"));
    try {
      const store = new ComputeTargetStore(tmp);
      const fake = new FakeTransportAdapter();
      const runner = new BlenderRunner(fake, store, tmp);

      const localNpz = join(tmp, "rollout.npz");
      writeFileSync(localNpz, Buffer.from("PK\x03\x04fake-npz-data"));

      const runId = "blender_nedo_cloth_fixed";
      const target = store.get("benzhuang_5090");
      assert.ok(target);
      const remoteOutDir = `${target.remoteWorkRoot}/runs/${runId}/output`;

      fake.onCommand(/render_nedo_rollout/, () => {
        fake.seedRemoteFile(`${remoteOutDir}/render_cycles.png`, TINY_PNG);
        fake.seedRemoteFile(`${remoteOutDir}/qa_multiview.png`, TINY_PNG);
        fake.seedRemoteFile(`${remoteOutDir}/scene.glb`, TINY_GLB);
        fake.seedRemoteFile(`${remoteOutDir}/rollout_cycles.mp4`, Buffer.from("fake-mp4"));
        fake.seedRemoteFile(
          `${remoteOutDir}/qa_report.json`,
          JSON.stringify({
            ok: true,
            objectCount: 6,
            meshCount: 2,
            lightCount: 3,
            cameraCount: 1,
            renderEngine: "CYCLES",
            device: "OPTIX",
            warnings: [],
            issues: [],
          }),
        );
        fake.seedRemoteFile(
          `${remoteOutDir}/result.json`,
          JSON.stringify({
            ok: true,
            action: "render_nedo_rollout",
            blender_version: "5.2.0 LTS",
            render_engine: "CYCLES",
            device: "OPTIX",
            samples: 48,
            resolution: [1280, 720],
          }),
        );
        return { exitCode: 0, stdout: "", stderr: "" };
      });

      const run = await runner.exportAsset({
        targetId: "benzhuang_5090",
        gpuId: 0,
        caseName: "cloth-drop",
        rolloutNpzPath: localNpz,
        frame: 45,
        samples: 48,
        resolution: [1280, 720],
        renderVideo: true,
        exportGlb: true,
        runIdOverride: runId,
      });

      assert.equal(run.status, "completed");
      assert.equal(run.blender?.action, "render_nedo_rollout");
      assert.ok(run.blender?.glbPath && existsSync(run.blender.glbPath));
      assert.ok(run.blender?.mp4Path && existsSync(run.blender.mp4Path));

      const cmd = fake.execCalls.find((c) => c.command.includes("render_nedo_rollout"))?.command ?? "";
      assert.match(cmd, /'render_nedo_rollout'/);
      assert.match(cmd, /'--npz'\s+'[^']*rollout\.npz'/);
      assert.match(cmd, /'--export-glb'\s+'[^']*scene\.glb'/);
      assert.match(cmd, /'--frame'\s+'45'/);
      assert.match(cmd, /'--render-video'/);
      assert.ok(fake.uploadedFiles.has(`${target.remoteWorkRoot}/runs/${runId}/inputs/rollout.npz`));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("sceneQa parses BlenderQaSummary and flags issues when ok is false", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-blender-qa-"));
    try {
      const store = new ComputeTargetStore(tmp);
      const fake = new FakeTransportAdapter();
      const runner = new BlenderRunner(fake, store, tmp);

      const runId = "blender_qa_broken_fixed";
      const target = store.get("5090_media");
      assert.ok(target);
      const remoteOutDir = `${target.remoteWorkRoot}/runs/${runId}/output`;

      const badQa = {
        ok: false,
        objectCount: 2,
        meshCount: 1,
        lightCount: 0,
        cameraCount: 0,
        renderEngine: "CYCLES",
        device: "CPU",
        warnings: ["No active camera configured on scene.", "Scene has no explicit lights (relying on world shader only)."],
        issues: ["Mesh 'BrokenCloth' contains 12 NaN/Inf vertex coordinates."],
        objects: [{ name: "BrokenCloth", type: "MESH", vertices: 100, faces: 162, location: [0, 0, 0] }],
      };

      fake.onCommand(/qa_check/, () => {
        fake.seedRemoteFile(`${remoteOutDir}/qa_report.json`, JSON.stringify(badQa));
        fake.seedRemoteFile(
          `${remoteOutDir}/result.json`,
          JSON.stringify({ ok: true, action: "scene_qa", blender_version: "5.2.0 LTS", qa: badQa }),
        );
        return { exitCode: 0, stdout: "", stderr: "" };
      });

      const run = await runner.sceneQa({
        targetId: "5090_media",
        gpuId: 1,
        caseName: "broken-mesh",
        scriptContent: "# broken scene\n",
        runIdOverride: runId,
      });

      assert.equal(run.status, "completed");
      assert.equal(run.blender?.action, "scene_qa");
      assert.equal(run.blender?.qa?.ok, false);
      assert.equal(run.blender?.qa?.issues.length, 1);
      assert.match(run.blender?.qa?.issues[0] ?? "", /NaN\/Inf/);
      assert.equal(run.blender?.qa?.warnings.length, 2);
      assert.equal(run.blender?.qa?.cameraCount, 0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("probeRemoteBlender runs env_report and parses JSON after Blender startup banner", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-blender-probe-"));
    try {
      const store = new ComputeTargetStore(tmp);
      const fake = new FakeTransportAdapter();
      const target = store.get("media_5090_8");
      assert.ok(target);

      fake.onCommand(/env_report/, () => ({
        exitCode: 0,
        stdout: [
          "Blender 5.2.0 (hash abc123 built 2026-06-01)",
          JSON.stringify({
            ok: true,
            blender_version: "5.2.0 LTS",
            python_version: "3.11.11",
            cycles_backends: ["OPTIX", "CUDA"],
            gpus: [{ name: "NVIDIA GeForce RTX 5090", type: "OPTIX", backend: "OPTIX" }],
            ffmpeg_path: "/usr/bin/ffmpeg",
          }),
        ].join("\n"),
        stderr: "",
      }));

      const report = await probeRemoteBlender(fake, target, 2);
      assert.equal(report.ok, true);
      assert.equal(report.blenderVersion, "5.2.0 LTS");
      assert.deepEqual(report.cyclesBackends, ["OPTIX", "CUDA"]);
      assert.equal(report.gpus[0]?.name, "NVIDIA GeForce RTX 5090");
      assert.equal(report.ffmpegPath, "/usr/bin/ffmpeg");
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("pcagent_blender_tools.py contains Y-up->Z-up transform, Cycles OPTIX setup, all 7 subcommands, and repo skill/MCP artifacts stay consistent", () => {
    assert.ok(existsSync(HELPER_SCRIPT_PATH), `missing ${HELPER_SCRIPT_PATH}`);
    const pyText = readFileSync(HELPER_SCRIPT_PATH, "utf8");

    // Y-up (x, y, z) -> Z-up (x, -z, y) conversion
    assert.match(pyText, /def nedo_yup_to_blender_zup/);
    assert.match(pyText, /out\[\.\.\.,\s*1\]\s*=\s*-arr\[\.\.\.,\s*2\]/);
    assert.match(pyText, /out\[\.\.\.,\s*2\]\s*=\s*arr\[\.\.\.,\s*1\]/);

    // Cycles OPTIX + CUDA/CPU fallback + AgX
    assert.match(pyText, /def configure_cycles_gpu/);
    assert.match(pyText, /"OPTIX"/);
    assert.match(pyText, /"CUDA"/);
    assert.match(pyText, /"AgX"/);

    // All 7 required subcommands
    for (const subcmd of [
      "env_report",
      "run_script",
      "qa_check",
      "review_shots",
      "render_cycles",
      "export_glb",
      "render_nedo_rollout",
    ]) {
      assert.match(pyText, new RegExp(`add_parser\\("${subcmd}"`));
    }

    // Valid .pi/mcp.json.example with MIT blenderwright preset
    const mcpExamplePath = join(REPO_ROOT, ".pi", "mcp.json.example");
    assert.ok(existsSync(mcpExamplePath), "missing .pi/mcp.json.example");
    const mcpJson = JSON.parse(readFileSync(mcpExamplePath, "utf8"));
    assert.equal(mcpJson.mcpServers?.blenderwright?.command, "uvx");
    assert.deepEqual(mcpJson.mcpServers?.blenderwright?.args, ["blenderwright"]);
    assert.equal(mcpJson.mcpServers?.blenderwright?.exposure, "direct");

    // Curated blender-studio skill mirrors are byte-identical
    for (const fileName of ["SKILL.md", "REFERENCE.md"]) {
      const srcPath = join(REPO_ROOT, "code", "pcagent", "skills", "blender-studio", fileName);
      const mirrorPath = join(REPO_ROOT, ".agents", "skills", "blender-studio", fileName);
      assert.ok(existsSync(srcPath), `missing ${srcPath}`);
      assert.ok(existsSync(mirrorPath), `missing ${mirrorPath}`);
      assert.equal(readFileSync(srcPath, "utf8"), readFileSync(mirrorPath, "utf8"));
    }
  });
});
