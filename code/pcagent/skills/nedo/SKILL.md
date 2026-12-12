---
name: nedo
description: Run end-to-end NeDO (Neural Deformable Optimizer) physical simulation workflows on remote NVIDIA RTX 5090 Compute Targets — including read-only GPU preflight, approval-gated environment setup, procedural and custom-asset inference, offscreen rendering, self-supervised training with --resume, and numerical health diagnostics. Use whenever the user asks to inspect GPU readiness, install/configure NeDO, tune cloth or tetrahedral elasticity parameters, run/monitor/cancel NeDO inference or training, or diagnose rollout metrics.
---

# NeDO Physical Simulation Skill

Use this Skill to guide PCAgent Harness workflows targeting the NeDO Solver (`https://github.com/zhojyu/nedo`, Apache-2.0) on remote Linux NVIDIA GPU Compute Targets.

## 1. Safety & Operational Invariants

1. **Always preflight first**: Before running inference, rendering, training, or proposing installation commands, call `gpu_preflight` on the chosen Compute Target and `gpu_id`. Never guess GPU availability, Python paths, or CUDA compatibility.
2. **Respect SSH execution mode (`auto` vs `ask`)**: Use `ssh_exec` for remote environment setup, repository cloning, and diagnostics. By default PCAgent runs in Pi **Auto** mode (normal commands execute automatically and are logged; destructive patterns like `killall`/`pkill -f` still escalate for human approval). If the user switches to **Ask** mode and rejects a command, accept the rejection and adjust without bypassing.
3. **Protect shared multi-GPU servers**: Always inspect per-GPU VRAM and active processes from `gpu_preflight`, pick an idle GPU explicitly via `gpu_id` (`CUDA_VISIBLE_DEVICES`), and NEVER attempt to stop or kill non-PCAgent GPU processes. Only cancel runs through `nedo_cancel_job` (exact recorded PID).
4. **Never overwrite historical Runs**: Every `nedo_submit_infer`, `nedo_submit_render`, or `nedo_submit_train` creates a fresh unique `run_id`. Record parameter changes clearly before launching.
5. **Be honest about diagnostic scope**: NeDO diagnostics (`result.json`, `metrics.jsonl`, `train.jsonl`) verify **numerical stability and solver health** (mesh distortion, bad-edge fraction, body penetration, collision buffer drops, training resets), NOT experimental ground-truth physical accuracy.

## 2. Target GPU Environment Standard (RTX 5090 / `sm_120`)

- **OS & GPU**: Linux x86_64 + NVIDIA GPU with CUDA 12.8+ driver (for RTX 5090 `sm_120`). Recommend >= 8 GiB free VRAM for inference and >= 12 GiB free VRAM for training.
- **Core Python Environment**: Python >= 3.12 (`torch` with verified `sm_120` CUDA kernel execution, `warp-lang >= 1.10` with CUDA init verified, `trimesh >= 5.1`, `numpy >= 2.0`, `scipy >= 1.14`, `PyYAML >= 6.0`).
  - Note: Upstream `environment.yml` lists `torch==2.14.1+cu126`; on RTX 5090 (`sm_120`), always verify real CUDA tensor execution via `gpu_preflight` and pick a CUDA 12.8+ compatible PyTorch/Warp wheel if `sm_120` fails.
  - Non-interactive SSH often lacks `conda` on `PATH` (for example on `benzhuang_5090#gpu`, conda lives under `/media/benzhuangzhang/work_disk/miniconda3/bin/conda`). Use full paths when proposing setup commands via `ssh_exec`.
  - If remote `git`/`pip`/`curl` fails with `Connection refused` to `127.0.0.1:...`, check whether remote `.bashrc` exported a stale proxy and prefix commands with `unset http_proxy https_proxy all_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY`.
- **Optional Render Packages (`ready_render`)**: `pyvista` and `imageio-ffmpeg` (plus `xvfb-run` or OSMesa/EGL for headless Linux). Even if `ready_render` is `WARN`, local browser Three.js 3D playback of `rollout.npz` still works!
- **Training Dependencies & Datasets (`ready_train`)**: `smplx >= 0.1.28`, plus four datasets placed next to `nedo/` under `../datasets/`:
  - `hood_data/`
  - `ccraft_data/`
  - `vto-dataset/`
  - `SMPL_python_v.1.1.0/` — **Requires manual registration and acceptance of non-commercial SMPL license at https://smpl.is.tue.mpg.de.** Never attempt to scrape or bypass SMPL registration; report the missing dataset clearly and guide the user.

## 3. Asset Tiers & Drag-and-Drop Uploads

1. **Zero-Asset Procedural Scenarios (Ready Out of the Box)** — Built into `nedo/examples/configs/` with bundled 462 KB weights (`checkpoints/2026-12-05.pt` or `2026-12-08.pt`):
   - `examples/configs/sphere.yaml` (`scene.type: cloth_sphere`): 5-layer cloth sheets dropping onto a rotating sphere.
   - `examples/configs/beam-mass-ratio.yaml` (`scene.type: layered_beam`): Hanging volumetric tetrahedral beam with 100:1 mass ratio.
   - `examples/configs/beam-stiffness-ratio.yaml` (`scene.type: layered_beam`): Cantilever tetrahedral beam with 100:1 stiffness ratio.
2. **Custom User Assets (Dragged into Chat Composer)**:
   - Call `nedo_inspect_asset` (or read the attached `AssetSummary` already injected by the chat composer).
   - **Cloth sequence**: requires both `garment.npz` (`rest`, `triangles`, `cloth_positions`, `cloth_velocities`, `component_id`) and `body.npz` (`vertices`, `body_triangles`, `timestamps`). Reference the uploaded `inputs/` directory via `sequence: ../inputs` inside `plan.yaml`.
   - **Tetrahedral mesh**: single `.npz` (`rest`/`vertices` + `tets`, optional `skin_tets`/`skin_weights`/`faces`) paired with `scene.type: squishy_ball` or `teapot`.
   - **Custom weights**: `.pt` checkpoint; pass via `weightsPath` or upload into `inputs/`.

## 4. Parameter Reference & Safe Ranges (SI Units)

- **Cloth Material (`material`)**:
  - `density` (kg/m^2): typical `0.1 - 1.0` (default `0.2`)
  - `tri_ke` (stretching stiffness, N/m): typical `5.0 - 40.0` (default `10.0`)
  - `tri_ka` (area stiffness): typical `10.0 - 60.0` (default `20.0`)
  - `edge_ke` (bending stiffness): typical `1e-5 - 1e-2` (default `1e-3`)
  - `friction` / `cloth_friction`: typical `0.1 - 1.2`
- **Tetrahedral Elasticity (`material`)**:
  - `density` (kg/m^3): typical `500 - 2000` (default `1000.0`)
  - `young_modulus` (Pa): typical `5e3 - 5e5`
  - `poisson_ratio`: strictly `(-1, 0.5)`, typical `0.25 - 0.45`
- **Physics & Solver**:
  - `physics.dt`: default `1/300` (`0.0033333`) for cloth, up to `1/120` (`0.0083333`) for stiff beams; avoid `> 0.05`.
  - `solver.iterations`: `5 - 30`; increase when mesh stretches excessively or penetrates.
  - `solver.dat`: inference-only (`true` helps prevent tunneling; MUST be `false` during training).

## 5. Numerical Diagnostics & Tuning Decision Tree

After any inference or training Run finishes (or mid-run), call `nedo_diagnose`:
- **`bad_edge_fraction > 1%` or `edge_p99 > 2.0` or `edge_max > 6.0`** → Reduce `physics.dt` (e.g., halve it), increase `solver.iterations` (e.g., `15 -> 30`), or verify `tri_ke`/`young_modulus` is not excessively stiff for the time step.
- **`body_max_depth_mm > 3.0 mm`** → Increase `physics.body_contact_stiffness`, increase `body_contact_radius` slightly, or enable `solver.dat: true`.
- **`vt_dropped_last_query > 0` or `ee_dropped_last_query > 0`** → Increase `solver.vt_buffer_size` / `ee_buffer_size` or `solver.graph_pair_reserve` so contacts are not dropped.
- **Training `resets / step > 5%` or non-finite loss** → Lower `lr_schedule` initial rate, ensure `solver.dat: false`, check `contact_ramp_steps`, or resume from the last healthy `checkpoint.pt` using `nedo_submit_train` with `resumeFrom`.

## 6. Unified Workspace & Workbench UI Control

1. **Unified Directory Layout (`pcagent_workspace/`)**:
   - All reusable inputs live in `pcagent_workspace/assets/{configs,meshes,weights,media,other}/` indexed by `assets/manifest.json`. Use `pcagent_list_assets` and `pcagent_register_asset` instead of scattering ad-hoc copies in random folders.
   - All simulation/render/training outputs live in immutable `pcagent_workspace/runs/<run_id>/` indexed by `runs/index.json`. When `nedo_job_status` detects `completed`, records (`plan.yaml`, `result.json`, `metrics.jsonl`, `run.log`) AND outputs (`rollout.npz`, `rollout.mp4` <= 150 MB) are synced locally automatically.
2. **Always Present Results in the Workbench (`pcagent_workbench_control`)**:
   - After an inference or render Run completes, call `nedo_job_status` (to sync files & diagnostics), then call `pcagent_workbench_control` (`action: "show_viewer"` or `"show_video"` with `run_id`, `show_video: true` when MP4 exists) so the user's right-side Workbench automatically opens to the 3D playback and/or MP4 video.
   - When the user asks to inspect or edit a config/result/source file, call `pcagent_workbench_control` (`action: "open_file"`, `file_path: "..."`) to open it directly in the Workbench editor tab.
