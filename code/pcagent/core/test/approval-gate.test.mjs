import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { ApprovalGate, isHighRiskRemoteCommand } from "../src/index.ts";

describe("ApprovalGate (Pi Auto mode + Ask mode + high-risk escalation)", () => {
  it("auto-approves normal commands immediately in default auto mode while escalating high-risk commands", async () => {
    const gate = new ApprovalGate({ defaultTimeoutMs: 5_000 });
    assert.equal(gate.getMode(), "auto");

    const normal = await gate.requestApproval({
      targetId: "benzhuang_5090",
      sshAlias: "benzhuang_5090#gpu",
      cwd: "/media/benzhuangzhang/work_disk/PCAgent",
      command: "git clone https://github.com/zhojyu/nedo.git",
      reason: "Install NeDO repository",
    });
    assert.equal(normal.status, "approved");
    assert.equal(gate.listPending().length, 0);

    assert.equal(isHighRiskRemoteCommand("killall python"), true);
    assert.equal(isHighRiskRemoteCommand("pkill -f train.py"), true);

    const riskyPromise = gate.requestApproval({
      targetId: "benzhuang_5090",
      sshAlias: "benzhuang_5090#gpu",
      cwd: "/tmp",
      command: "killall python",
      reason: "dangerous",
    });
    assert.equal(gate.listPending().length, 1);
    gate.reject(gate.listPending()[0].id, "Never kill other GPU jobs");
    assert.equal((await riskyPromise).status, "rejected");
  });

  it("blocks every command in ask mode until explicitly approved, rejected, or timed out", async () => {
    const gate = new ApprovalGate({ defaultTimeoutMs: 5_000, defaultMode: "ask" });
    const pendingPromise = gate.requestApproval({
      targetId: "benzhuang_5090",
      sshAlias: "benzhuang_5090#gpu",
      cwd: "/media/benzhuangzhang/work_disk/PCAgent",
      command: "pip install pyvista",
      reason: "Install optional renderer",
    });

    const pending = gate.listPending();
    assert.equal(pending.length, 1);
    gate.approve(pending[0].id, "Looks safe");
    const decision = await pendingPromise;
    assert.equal(decision.status, "approved");
    assert.equal(decision.decisionNote, "Looks safe");

    const p2 = gate.requestApproval({
      targetId: "benzhuang_5090",
      sshAlias: "benzhuang_5090#gpu",
      cwd: "/tmp",
      command: "echo hi",
      reason: "timeout test",
      timeoutMs: 30,
    });
    assert.equal((await p2).status, "timed_out");
  });
});
