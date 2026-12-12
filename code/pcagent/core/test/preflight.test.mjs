import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_COMPUTE_TARGETS,
  FakeTransportAdapter,
  parsePreflightOutput,
  runGpuPreflight,
} from "../src/index.ts";

function buildMockProbeOutput(overrides = {}) {
  const py = JSON.stringify({
    python: "/media/benzhuangzhang/work_disk/miniconda3/envs/nedo/bin/python",
    version: "3.12.9",
    packages: {
      torch: "2.7.0+cu128",
      warp: "1.18.0",
      trimesh: "5.1.1",
      numpy: "2.2.0",
      scipy: "1.15.0",
      yaml: "6.0.2",
      pyvista: "pyvista" in overrides ? overrides.pyvista : "0.44.1",
      imageio_ffmpeg: "imageio_ffmpeg" in overrides ? overrides.imageio_ffmpeg : "0.6.0",
      smplx: "smplx" in overrides ? overrides.smplx : null,
    },
    cuda_ok: overrides.cuda_ok ?? true,
    cuda_error: overrides.cuda_error ?? null,
    cuda_device: "NVIDIA GeForce RTX 5090",
    cuda_cap: [12, 0],
    warp_ok: overrides.warp_ok ?? true,
    warp_error: overrides.warp_error ?? null,
  });

  return [
    "===PCAGENT_GPU===",
    "0, GPU-aaaa, NVIDIA GeForce RTX 5090, 12.0, 570.86, 32607, 1200, 31407, 2",
    "1, GPU-bbbb, NVIDIA GeForce RTX 5090, 12.0, 570.86, 32607, 29000, 3607, 98",
    "===PCAGENT_GPU_APPS===",
    "GPU-bbbb, 99123, /data/miniconda3/envs/VSR/bin/python, 28500",
    "===PCAGENT_FS===",
    `NEDO_DIR_EXISTS=${overrides.nedoDir ?? 1}`,
    `INFER_PY=${overrides.nedoDir ?? 1}`,
    `RENDER_PY=${overrides.nedoDir ?? 1}`,
    `TRAIN_PY=${overrides.nedoDir ?? 1}`,
    "WEIGHTS=/work/nedo/checkpoints/2026-12-05.pt,",
    "EXAMPLES_EXISTS=0",
    `DS_SMPL=${overrides.dsSmpl ?? 0}`,
    `DS_HOOD=${overrides.dsHood ?? 0}`,
    `DS_CCRAFT=${overrides.dsCcraft ?? 0}`,
    `DS_VTO=${overrides.dsVto ?? 0}`,
    "TMUX=1",
    "DISK_FREE_GB=420",
    "PY_CANDIDATE=/media/benzhuangzhang/work_disk/miniconda3/envs/nedo/bin/python",
    "PY_EXISTS=1",
    "===PCAGENT_PY===",
    "Warp 1.18.0 initialized:",
    py,
  ].join("\n");
}

describe("PreflightEngine (read-only GPU + NeDO 3-tier readiness)", () => {
  const target = DEFAULT_COMPUTE_TARGETS[1]; // dual 5090

  it("parses per-GPU VRAM, active processes, and 3-tier readiness with missing SMPL guidance", async () => {
    const fake = new FakeTransportAdapter();
    fake.setDefaultHandler(() => ({ exitCode: 0, stdout: buildMockProbeOutput(), stderr: "" }));

    const report = await runGpuPreflight(target, fake, 0);
    assert.equal(report.gpus.length, 2);
    assert.equal(report.gpus[1].processes.length, 1);
    assert.equal(report.gpus[1].processes[0].pid, 99123);
    assert.equal(report.readiness.ready_infer, "PASS");
    assert.equal(report.readiness.ready_render, "PASS");
    assert.equal(report.readiness.ready_train, "FAIL");

    const dsCheck = report.checks.find((c) => c.id === "train_datasets");
    assert.ok(dsCheck?.message.includes("SMPL_python_v.1.1.0"));
    assert.ok(dsCheck?.hint?.includes("手动注册"));
  });

  it("marks ready_infer FAIL when sm_120 PyTorch CUDA kernel execution fails", () => {
    const raw = buildMockProbeOutput({
      cuda_ok: false,
      cuda_error: "RuntimeError: CUDA error: no kernel image is available for execution on the device",
    });
    const report = parsePreflightOutput(target, 0, raw);
    assert.equal(report.readiness.ready_infer, "FAIL");
    assert.equal(report.readiness.ready_render, "FAIL");
    assert.equal(report.readiness.ready_train, "FAIL");
    const cudaCheck = report.checks.find((c) => c.id === "torch_cuda_sm120");
    assert.equal(cudaCheck?.severity, "FAIL");
    assert.ok(cudaCheck?.hint?.includes("sm_120"));
  });

  it("allows ready_infer PASS while ready_render is WARN when pyvista is absent", () => {
    const raw = buildMockProbeOutput({ pyvista: null, imageio_ffmpeg: null });
    const report = parsePreflightOutput(target, 0, raw);
    assert.equal(report.readiness.ready_infer, "PASS");
    assert.equal(report.readiness.ready_render, "WARN");
  });

  it("marks all 3 tiers PASS when datasets and smplx are present", () => {
    const raw = buildMockProbeOutput({
      smplx: "0.1.28",
      dsSmpl: 1,
      dsHood: 1,
      dsCcraft: 1,
      dsVto: 1,
    });
    const report = parsePreflightOutput(target, 0, raw);
    assert.equal(report.readiness.ready_infer, "PASS");
    assert.equal(report.readiness.ready_render, "PASS");
    assert.equal(report.readiness.ready_train, "PASS");
  });
});
