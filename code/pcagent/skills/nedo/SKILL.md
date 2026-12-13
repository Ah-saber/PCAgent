---
name: nedo
description: NeDO 物理仿真、RTX 5090 预检与环境配置、离屏渲染、自监督训练及数值体检规范，含 SI 参数安全范围、零资产样例列表、sm_120 环境标准与异常调参决策树。Use when user mentions NeDO、GPU 预检/挑空闲卡、安装/配置仿真环境、运行正向推理/渲染 MP4、训练/--resume、检查 .npz/.yaml/.pt 资产，或排查网格畸变/穿透/碰撞缓冲溢出。
---

# NeDO Physical Simulation Workflow

Follow these steps for GPU preflight, remote environment setup, inference, offscreen rendering, training, and diagnostics on Linux RTX 5090 Compute Targets. Consult [`REFERENCE.md`](REFERENCE.md) for `sm_120` environment requirements, zero-asset configs, SI parameter ranges, and the diagnostic tuning tree.

## Core Principles

- **Preflight before remote action**: run `gpu_preflight(target_id)` before inference, rendering, training, or setup commands; select an idle GPU explicitly via `gpu_id`.
- **Shared-server safety**: use `ssh_exec` for remote setup (respecting `auto` vs. `ask` approval mode) and `nedo_cancel_job` for exact-PID cancellation.
- **Pure-Node local inspection**: inspect local `.npz`, `.npy`, `.yaml`, and `.pt` files with `nedo_inspect_asset`, and index reusable inputs in `pcagent_workspace/assets/` via `pcagent_register_asset` / `pcagent_list_assets`.
- **Honest diagnostic scope**: `nedo_diagnose` evaluates numerical solver health (distortion, penetration, buffer drops, training resets), not experimental ground-truth physical accuracy.

## Workflows

### 1. GPU Preflight & Environment Setup
1. Call `pcagent_list_targets` if the target alias is unknown, then `gpu_preflight(target_id, gpu_id)`.
2. If `ready_infer`, `ready_render`, or `ready_train` reports `FAIL`/`WARN`, check [`REFERENCE.md`](REFERENCE.md) for RTX 5090 (`sm_120`) dependencies, conda paths, proxy clearing, and SMPL licensing before proposing `ssh_exec` commands.
3. **Done when**: target GPU availability and required readiness tier (`ready_infer` / `ready_render` / `ready_train`) are verified `PASS`.

### 2. Inference & Offscreen Rendering
1. Inspect any custom local asset with `nedo_inspect_asset` (consult [`REFERENCE.md`](REFERENCE.md) for required `.npz` keys and SI parameter ranges).
2. Call `nedo_submit_infer(target_id, gpu_id, case_name, ...)` using either `remote_config_path` (zero-asset example) or custom `config_yaml` + `upload_assets`.
3. Wait with `nedo_job_status(run_id, wait_seconds=120)`, then evaluate numerical health with `nedo_diagnose(run_id)`.
4. If video is requested and `ready_render` is `PASS`, call `nedo_submit_render(parent_run_id=run_id)` and wait with `nedo_job_status(render_run_id, wait_seconds=120)`.
5. Present results in the Workbench via `pcagent_workbench_control(action="show_viewer", run_id=infer_run_id, show_video=<true_if_mp4>)`.
6. **Done when**: inference (and optional render) finish, `nedo_diagnose` cards are summarized (using [`REFERENCE.md`](REFERENCE.md) if any `warn`/`critical` card appears), and the Workbench viewer is open.

### 3. Self-Supervised Training
1. Verify `ready_train == PASS` via `gpu_preflight` (missing SMPL datasets require manual user registration — see [`REFERENCE.md`](REFERENCE.md)).
2. Call `nedo_submit_train(target_id, gpu_id, case_name, steps=..., resume_from=...)` with `solver.dat: false`.
3. Monitor via `nedo_job_status(run_id, wait_seconds=120)`, diagnose via `nedo_diagnose(run_id)`, and open the run card with `pcagent_workbench_control(action="show_run", run_id=run_id)`.
4. **Done when**: training completes or pauses cleanly, produced weights/checkpoints are reported, and reset/loss stability is checked.
