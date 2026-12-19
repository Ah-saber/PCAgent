import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApprovalGate,
  BlenderRunner,
  ComputeTargetStore,
  FakeTransportAdapter,
  NedoRunManager,
  WorkbenchEventBus,
  WorkspaceAssetStore,
} from "../../core/src/index.ts";
import { createPcagentExtension } from "../index.ts";

function mountExtension(deps) {
  const tools = new Map();
  createPcagentExtension(deps)({
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
  });
  return tools;
}

describe("PiHarnessExtension tools & ssh_exec approval gate", () => {
  it("registers all expected tools and blocks ssh_exec unless explicitly approved", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-ext-test-"));
    try {
      const targetStore = new ComputeTargetStore(tmp);
      const transport = new FakeTransportAdapter();
      const runManager = new NedoRunManager(transport, targetStore, tmp);
      const approvalGate = new ApprovalGate({ defaultTimeoutMs: 5_000, defaultMode: "ask" });
      const assetStore = new WorkspaceAssetStore(tmp);
      const workbenchBus = new WorkbenchEventBus();
      const tools = mountExtension({ transport, targetStore, runManager, approvalGate, assetStore, workbenchBus });

      for (const name of [
        "pcagent_list_targets",
        "gpu_preflight",
        "ssh_exec",
        "nedo_inspect_asset",
        "nedo_submit_infer",
        "nedo_submit_render",
        "nedo_submit_train",
        "nedo_job_status",
        "nedo_cancel_job",
        "nedo_sync_artifact",
        "nedo_diagnose",
        "pcagent_list_assets",
        "pcagent_register_asset",
        "pcagent_workbench_control",
        "pcagent_control_medical_view",
      ]) {
        assert.ok(tools.has(name), `Missing registered tool: ${name}`);
      }

      // Verify read-only medical view control emits live SSE without polluting reconnect history
      const receivedMed = [];
      const unsubMed = workbenchBus.subscribe((ev) => {
        if (ev.action === "control_medical_view") receivedMed.push(ev);
      });
      const medRes = await tools.get("pcagent_control_medical_view").execute("call-med", {
        day: 210,
        layout: "quad",
        dock_tab: "tcc",
        overlay_opacity: 0.5,
        layers: [{ id: "brain_shell", opacity: 0.1 }],
      });
      unsubMed();
      assert.ok(!medRes.isError);
      assert.equal(receivedMed.length, 1);
      assert.equal(receivedMed[0].medicalView.day, 210);
      assert.equal(receivedMed[0].medicalView.dockTab, "tcc");
      assert.equal(receivedMed[0].medicalView.layers[0].opacity, 0.1);
      assert.equal(workbenchBus.getRecent(0).some((e) => e.action === "control_medical_view"), false);

      // 1. Rejected ssh_exec MUST NOT invoke transport.exec
      const sshTool = tools.get("ssh_exec");
      const rejectedCall = sshTool.execute("call-1", {
        target_id: "benzhuang_5090",
        command: "pip install pyvista",
        reason: "Install optional renderer",
      });
      await new Promise((r) => setTimeout(r, 15));
      const [pending1] = approvalGate.listPending();
      assert.ok(pending1);
      approvalGate.reject(pending1.id, "Wait until later");
      const rejectedRes = await rejectedCall;
      assert.equal(rejectedRes.isError, true);
      assert.equal(transport.execCalls.length, 0);

      // 2. Approved ssh_exec executes the exact approved command
      transport.setDefaultHandler(() => ({ exitCode: 0, stdout: "installed ok\n", stderr: "" }));
      const approvedCall = sshTool.execute("call-2", {
        target_id: "benzhuang_5090",
        command: "pip install pyvista",
        reason: "Install optional renderer",
      });
      await new Promise((r) => setTimeout(r, 15));
      const [pending2] = approvalGate.listPending();
      approvalGate.approve(pending2.id);
      const approvedRes = await approvedCall;
      assert.ok(!approvedRes.isError);
      assert.equal(transport.execCalls.length, 1);
      assert.equal(transport.execCalls[0].command, "pip install pyvista");

      // 3. Asset registration & Workbench control bus dispatch
      const sampleYaml = join(tmp, "demo.yaml");
      writeFileSync(sampleYaml, "material:\n  density: 0.4\nscene:\n  type: cloth_sphere\n", "utf8");
      const regRes = await tools.get("pcagent_register_asset").execute("call-3", {
        local_path: sampleYaml,
      });
      assert.ok(!regRes.isError);
      const listRes = await tools.get("pcagent_list_assets").execute("call-4", {});
      assert.ok(!listRes.isError);
      assert.match(listRes.content[0].text, /demo\.yaml/);

      const wbRes = await tools.get("pcagent_workbench_control").execute("call-5", {
        action: "open_file",
        file_path: sampleYaml,
        message: "Open demo config",
      });
      assert.ok(!wbRes.isError);
      const recent = workbenchBus.getRecent(0);
      assert.ok(recent.some((e) => e.action === "open_file" && e.filePath === sampleYaml));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("registers blender_* tools, returns inline PNG image blocks for VLM QA, and emits SSE load_scene/show_render", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "pcagent-ext-blender-"));
    try {
      const targetStore = new ComputeTargetStore(tmp);
      const transport = new FakeTransportAdapter();
      const runManager = new NedoRunManager(transport, targetStore, tmp);
      const approvalGate = new ApprovalGate({ defaultTimeoutMs: 5_000, defaultMode: "auto" });
      const workbenchBus = new WorkbenchEventBus();
      const blenderRunner = new BlenderRunner(transport, targetStore, tmp);
      const tools = mountExtension({
        transport,
        targetStore,
        runManager,
        approvalGate,
        blenderRunner,
        workbenchBus,
      });

      for (const name of [
        "blender_run_script",
        "blender_render_views",
        "blender_export_asset",
        "blender_scene_qa",
      ]) {
        assert.ok(tools.has(name), `Missing Blender Pi tool: ${name}`);
      }

      const tinyPng = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
        "base64",
      );
      transport.setDefaultHandler((_target, command) => {
        const match = command.match(/--out-dir['"]?\s+['"]?([^\s'"]+)/);
        if (match) {
          const outDir = match[1];
          transport.seedRemoteFile(`${outDir}/render_cycles.png`, tinyPng);
          transport.seedRemoteFile(`${outDir}/qa_multiview.png`, tinyPng);
          transport.seedRemoteFile(`${outDir}/scene.glb`, Buffer.from("glTF", "utf8"));
          transport.seedRemoteFile(
            `${outDir}/qa_report.json`,
            JSON.stringify({
              ok: true,
              objectCount: 3,
              meshCount: 1,
              lightCount: 1,
              cameraCount: 1,
              renderEngine: "CYCLES",
              device: "OPTIX",
              warnings: [],
              issues: [],
            }),
          );
          transport.seedRemoteFile(
            `${outDir}/result.json`,
            JSON.stringify({
              ok: true,
              action: "run_script",
              blender_version: "5.2.6 LTS",
              render_engine: "CYCLES",
              device: "OPTIX",
              outputs: {
                render_cycles: `${outDir}/render_cycles.png`,
                qa_multiview: `${outDir}/qa_multiview.png`,
                scene_glb: `${outDir}/scene.glb`,
                qa_report: `${outDir}/qa_report.json`,
              },
            }),
          );
        }
        return { exitCode: 0, stdout: "Blender 5.2.6 LTS ok\n", stderr: "" };
      });

      const res = await tools.get("blender_run_script").execute("call-b1", {
        target_id: "media_5090_8",
        gpu_id: 2,
        case_name: "ext-smoke",
        script_content: "import bpy\n",
      });
      assert.ok(!res.isError, `blender_run_script failed: ${JSON.stringify(res)}`);
      assert.equal(res.content[0].type, "text");
      const imageBlocks = res.content.filter((b) => b.type === "image");
      assert.ok(imageBlocks.length >= 1, "Expected inline PNG image block(s) for VLM visual self-check");
      assert.equal(imageBlocks[0].mimeType, "image/png");
      assert.ok(imageBlocks[0].data.length > 20);

      const events = workbenchBus.getRecent(0);
      assert.ok(events.some((e) => e.action === "load_scene" && e.scenePath?.endsWith("scene.glb")));
      assert.ok(events.some((e) => e.action === "show_render" && e.imagePath?.endsWith(".png")));
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
