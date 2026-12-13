---
name: cloth-modeling
description: 布料物理建模、观测缺失项核查、参数估计（CMA-ES 校准）与新轨迹预测规范，含织物面密度/厚度先验表、刚度搜索推荐区间、双门槛验收标准与异常处理。Use when user mentions 观测包/obs_、布料/cloth、缺失物理量、先验确认/实测覆盖、物理模型版本/pm_cloth、参数估计/校准/CMA-ES，或基于校准模型生成新轨迹预测（单角提拉、双角斜拉等）。
---

# Cloth Real2Sim Modeling & Calibration

Follow these ordered stages for cloth observation intake, physical modeling, in-the-loop NeDO-Shell CMA-ES calibration, and unseen-trajectory prediction. Consult [`REFERENCE.md`](REFERENCE.md) for fabric prior tables, recommended search bounds, RGB-D extraction (`pcagent-inv`), and `failed_validation` recovery.

## Core Principles

- **Read-only observations**: archive raw inputs with `pcagent_ingest_observation`; validate with `pcagent_validate_observation` and inspect local `.npz`/`.npy`/`.yaml`/`.pt` files with `nedo_inspect_asset` (Windows runs pure Node inspection).
- **Explicit prior confirmation**: disclose every missing physical quantity and its risk (especially $k/\rho$ mass-stiffness scale degeneracy when density is unmeasured), then wait for explicit user confirmation before writing `prior` values.
- **Immutable model lineage**: create new versions (`v1 -> v2 -> ...`) rather than mutating earlier ones; upgrade later weighed/measured values via `pcagent_confirm_prior(mode="override_measured")`.
- **Idle-GPU selection**: run `gpu_preflight(target_id, env_key="nedo")` first and pass an explicit idle `gpu_id`.

## Workflow

### 1. Observation Intake & Missing-Item Disclosure
1. Call `pcagent_list_observations` (or `pcagent_ingest_observation` for a new local directory).
2. Call `pcagent_validate_observation(observation_id, task_type="cloth")`.
3. Present detected modalities, `.npz`/`rest_mesh.json` track dimensions, unconfirmed `hard_gap` / `prior_eligible` items with physical risks, and any previously confirmed priors with their residual risk.
4. **Done when**: either `hard_gap` items are requested from the user, or the user has explicitly confirmed priors / supplied measured values and you recorded them via `pcagent_validate_observation(..., confirmations=[...])`.

### 2. Physical Model Baseline
1. Call `pcagent_list_models(task_type="cloth")` to check existing versions before creating a duplicate.
2. If a new baseline is needed, read [`REFERENCE.md`](REFERENCE.md) for fabric prior defaults and `pcagent-inv` RGB-D extraction, then call `pcagent_create_model(slug, task_type="cloth", observation_id=..., parameters=..., geometry=..., boundary=...)`.
3. **Done when**: a validated `pm_cloth_<slug>_v<N>` model exists with all `prior` fields stamped by user confirmation.

### 3. NeDO-Shell CMA-ES Parameter Estimation
1. Call `gpu_preflight(target_id, env_key="nedo")` and choose an idle GPU.
2. Check [`REFERENCE.md`](REFERENCE.md) for recommended log10 search bounds (`edge_ke`, `tri_ke`, optional `friction`) and validation modes.
3. Call `pcagent_submit_calibration` using an **absolute** local `obs_tracks_path` (from `pcagent_validate_observation`'s raw dir).
4. Immediately call `pcagent_workbench_control(action="show_calibration", run_id=...)` so the user watches live convergence in the **参数估计** tab.
5. Wait via `pcagent_calibration_status(run_id, wait_seconds=120)`, then run `nedo_diagnose(run_id)` and refresh `pcagent_workbench_control(action="show_calibration", run_id=..., message=...)`.
6. **Done when**:
   - `completed`: report baseline vs. calibrated Chamfer/RMSE/Objective, promoted `optimized` modelId, and numerical health cards.
   - `failed_validation`: report exact rejection reasons and propose concrete adjustments from [`REFERENCE.md`](REFERENCE.md).

### 4. Unseen-Trajectory Forward Prediction
1. Call `pcagent_branch_trajectory(parent_model_id=<optimized_model>, preset="single_corner_lift" | "double_corner_pull" | "two_edge_lift" | "free_drop", auto_compile=true)` to branch a physically strain-bounded model version and compile `garment.npz`, `body.npz`, and `plan.yaml` in one step.
2. Call `gpu_preflight(target_id, env_key="nedo")` to pick an idle GPU, then `nedo_submit_infer` with the returned `plan.yaml` (`config_yaml`) and `garment.npz` + `body.npz` (`upload_assets`).
3. Wait with `nedo_job_status(run_id, wait_seconds=120)`, verify health with `nedo_diagnose(run_id)`, render MP4 via `nedo_submit_render(parent_run_id=run_id)` + `nedo_job_status(render_run_id, wait_seconds=120)`.
4. Open the result with `pcagent_workbench_control(action="show_viewer", run_id=infer_run_id, show_video=true)`.
5. **Done when**: inference and render complete, `nedo_diagnose` results are reported, and the 3D + MP4 viewer is open in the Workbench.
