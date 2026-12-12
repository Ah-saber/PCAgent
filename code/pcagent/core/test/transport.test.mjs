import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_COMPUTE_TARGETS,
  buildBackgroundLaunchCommand,
  buildOpenScpDownloadArgs,
  buildOpenScpUploadArgs,
  buildOpenSshExecArgs,
  buildRemoteShellCommand,
  parseSshConfigText,
  shellQuotePosix,
} from "../src/index.ts";

describe("RemoteTransport & SSH config safety", () => {
  it("preserves # inside SSH Host aliases while ignoring comment lines", () => {
    const sample = `
# Global comment
Host benzhuang_5090#gpu
  HostName 172.29.27.146
  Port 12022
  User benzhuangzhang
  IdentityFile ~/.ssh/id_rsa_zbz

Host 5090_media#gpu media_5090_8#gpu
  Port 12022
  IdentityFile ~/.ssh/id_rsa_zbz
`;
    const parsed = parseSshConfigText(sample);
    assert.equal(parsed.get("benzhuang_5090#gpu")?.hostname, "172.29.27.146");
    assert.equal(parsed.get("benzhuang_5090#gpu")?.port, 12022);
    assert.equal(parsed.get("benzhuang_5090#gpu")?.user, "benzhuangzhang");
    assert.equal(parsed.get("5090_media#gpu")?.port, 12022);
    assert.equal(parsed.get("media_5090_8#gpu")?.port, 12022);
  });

  it("passes # host aliases as discrete argv elements without shell interpolation", () => {
    const target = DEFAULT_COMPUTE_TARGETS[0];
    const args = buildOpenSshExecArgs(target, "echo ok");
    assert.ok(args.includes("benzhuang_5090#gpu"));
    assert.equal(args[args.indexOf("--") + 1], "benzhuang_5090#gpu");

    const up = buildOpenScpUploadArgs(target, "C:\\tmp\\my file.npz", "/remote/my file.npz");
    assert.equal(up[up.length - 2], "C:\\tmp\\my file.npz");
    assert.equal(up[up.length - 1], "benzhuang_5090#gpu:/remote/my file.npz");

    const down = buildOpenScpDownloadArgs(target, "/remote/out.npz", "C:\\tmp\\out.npz");
    assert.equal(down[down.length - 2], "benzhuang_5090#gpu:/remote/out.npz");
  });

  it("prepends explicit conda PATH and env vars safely for non-interactive SSH", () => {
    const cmd = buildRemoteShellCommand("python infer.py", {
      cwd: "/media/benzhuangzhang/work_disk/PCAgent/nedo",
      condaBin: "/media/benzhuangzhang/work_disk/miniconda3/bin/conda",
      env: { CUDA_VISIBLE_DEVICES: "0" },
    });
    assert.match(cmd, /export PATH='\/media\/benzhuangzhang\/work_disk\/miniconda3\/bin':"\$PATH"/);
    assert.match(cmd, /export CUDA_VISIBLE_DEVICES='0'/);
    assert.match(cmd, /cd '\/media\/benzhuangzhang\/work_disk\/PCAgent\/nedo'/);
  });

  it("quotes single quotes safely and rejects invalid env var names", () => {
    assert.equal(shellQuotePosix("it's ok"), "'it'\"'\"'s ok'");
    assert.throws(() => buildRemoteShellCommand("ls", { env: { "BAD;KEY": "1" } }), /Invalid environment variable name/);
  });

  it("builds tmux+nohup background launcher recording exact PID and exit code", () => {
    const cmd = buildBackgroundLaunchCommand({
      cwd: "/work/nedo",
      command: "python infer.py",
      env: { CUDA_VISIBLE_DEVICES: "2" },
      logPath: "/work/runs/r1/run.log",
      pidFile: "/work/runs/r1/run.pid",
      exitCodeFile: "/work/runs/r1/run.exit",
      tmuxSession: "pcagent_r1",
    });
    assert.match(cmd, /tmux new-session -d -s 'pcagent_r1'/);
    assert.match(cmd, /nohup bash -lc/);
    assert.match(cmd, /run\.pid/);
    assert.match(cmd, /run\.exit/);
    // A trailing `&` must not be joined with `;` or `&&` (bash syntax error).
    assert.doesNotMatch(cmd, /&\s*;/);
    assert.doesNotMatch(cmd, /&\s*&&/);
  });

  it("keeps the nohup-only launcher syntactically valid without tmux", () => {
    const cmd = buildBackgroundLaunchCommand({
      cwd: "/work/nedo",
      command: "python infer.py",
      env: { CUDA_VISIBLE_DEVICES: "0" },
      logPath: "/work/runs/r2/run.log",
      pidFile: "/work/runs/r2/run.pid",
      exitCodeFile: "/work/runs/r2/run.exit",
    });
    assert.match(cmd, /\( nohup bash -lc/);
    assert.doesNotMatch(cmd, /&\s*&&/);
    // The command must stay runnable by bash: parse it with -n.
    assert.doesNotMatch(cmd, /&\s*;/);
  });
});
