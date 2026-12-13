# NeDO Simulation & Diagnostics Reference

Consult this reference for RTX 5090 (`sm_120`) environment standards, zero-asset scene configs, custom asset layouts, SI parameter safe ranges, and numerical tuning decisions.

## 1. RTX 5090 (`sm_120`) Environment Standard

- **Core Python (`ready_infer`)**: Linux x86_64, CUDA 12.8+ driver, Python >= 3.12, `torch` with verified `sm_120` CUDA kernel execution, `warp-lang >= 1.10`, `trimesh >= 5.1`, `numpy >= 2.0`, `scipy >= 1.14`, `PyYAML >= 6.0`. Recommend >= 8 GiB free VRAM for inference and >= 12 GiB for training.
  - Upstream `environment.yml` lists `torch==2.14.1+cu126`; verify `sm_120` execution via `gpu_preflight` and install a CUDA 12.8+ wheel if `sm_120` fails.
  - Non-interactive SSH often omits `conda` from `PATH` (use full conda path such as `/data/home/bzzhang/miniconda3/bin/conda`).
  - If remote `git`/`pip`/`curl` hits `Connection refused` to `127.0.0.1`, clear stale proxy vars with `unset http_proxy https_proxy all_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY`.
- **Offscreen Render (`ready_render`)**: `pyvista`, `imageio-ffmpeg`, and `xvfb-run` or OSMesa/EGL. Local Three.js playback of `rollout.npz` works even if `ready_render` is `WARN`.
- **Training (`ready_train`)**: `smplx >= 0.1.28` plus `hood_data/`, `ccraft_data/`, `vto-dataset/`, and `SMPL_python_v.1.1.0/` under `../datasets/` next to `nedo/`. `SMPL_python_v.1.1.0/` requires manual registration at `https://smpl.is.tue.mpg.de`.

## 2. Asset Tiers & Required Layouts

1. **Zero-Asset Procedural Scenarios** (`nedo/examples/configs/`, weights `checkpoints/2026-12-05.pt` or `2026-12-08.pt`):
   - `examples/configs/sphere.yaml` (`cloth_sphere`): 5-layer cloth sheets dropping onto a rotating sphere.
   - `examples/configs/beam-mass-ratio.yaml` (`layered_beam`): hanging tet beam with 100:1 mass ratio.
   - `examples/configs/beam-stiffness-ratio.yaml` (`layered_beam`): cantilever tet beam with 100:1 stiffness ratio.
2. **Custom Cloth Sequence**: `garment.npz` (`rest`, `triangles`, `cloth_positions`, `cloth_velocities`, `component_id`, optional `cloth_vertex_ids`/`body_vertex_ids`) + `body.npz` (`vertices`, `body_triangles`, `timestamps`). Use `sequence: .` when uploaded alongside `plan.yaml` (or `sequence: ../inputs` per run layout).
3. **Custom Tet Mesh**: `.npz` containing `rest`/`vertices` + `tets` (optional `skin_tets`/`skin_weights`/`faces`) paired with `scene.type: squishy_ball` or `teapot`.

## 3. SI Parameter Safe Ranges

- **Cloth (`material`)**: `density` `0.1–1.0` kg/m² (default `0.2`), `tri_ke` `5.0–40.0` N/m (default `10.0`), `tri_ka` `10.0–60.0` N/m (default `20.0`), `edge_ke` `1e-5–1e-2` N·m (default `1e-3`), `friction` `0.1–1.2`.
- **Tet Elasticity (`material`)**: `density` `500–2000` kg/m³ (default `1000.0`), `young_modulus` `5e3–5e5` Pa, `poisson_ratio` strictly in `(-1, 0.5)` (typical `0.25–0.45`).
- **Physics & Solver**: `physics.dt` default `1/300` (`0.0033333`) for cloth, up to `1/120` for stiff beams (stay `<= 0.05`); `solver.iterations` `5–30`; `solver.dat` inference-only (`false` in training).

## 4. Numerical Diagnostics & Tuning Decision Tree

- **`bad_edge_fraction > 1%`, `edge_p99 > 2.0`, or `edge_max > 6.0`**: halve `physics.dt`, raise `solver.iterations` (`15 -> 30`), or reduce excessive `tri_ke`/`young_modulus`.
- **`body_max_depth_mm > 3.0 mm`**: raise `physics.body_contact_stiffness`, increase `body_contact_radius` slightly, or enable `solver.dat: true` (inference).
- **`vt_dropped_last_query > 0` or `ee_dropped_last_query > 0`**: increase `solver.vt_buffer_size`, `ee_buffer_size`, or `solver.graph_pair_reserve`.
- **Training `resets / step > 5%` or non-finite loss**: lower initial `lr_schedule`, ensure `solver.dat: false`, tune `contact_ramp_steps`, or resume from the last healthy `checkpoint.pt` via `resume_from`.
