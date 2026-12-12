import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ApprovalGate,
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
      ]) {
        assert.ok(tools.has(name), `Missing registered tool: ${name}`);
      }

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
});
