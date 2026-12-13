---
name: cloth-modeling
description: End-to-end Real2Sim cloth physical modeling, target-solver-in-the-loop NeDO-Shell CMA-ES calibration, and unseen-trajectory forward prediction on RTX 5090 Compute Targets. Use whenever the user provides cloth RGB-D / multi-view video / 3D track observations, asks to estimate cloth physical parameters (density, stretching tri_ke/tri_ka, bending edge_ke, friction), asks to verify missing observation items and confirm priors, or wants to simulate a calibrated cloth under new grasp/manipulation trajectories.
---

# Cloth Real2Sim Modeling & NeDO-Shell Calibration Skill

Use this Skill to guide PCAgent Harness workflows for the **Cloth** vertical slice (Real2Sim RGB-D observation → `Physical Model` IR with `Provenance` gate → hot single-process `NeDO-Shell` CMA-ES calibration → unseen-trajectory forward simulation).

## 1. Mandatory Invariants (Never Violate)

1. **Read-Only Observations**: Always archive incoming raw files via `pcagent_ingest_observation` into `pcagent_workspace/observations/<obs_id>/raw/`. Never modify raw observation files in place or overwrite an existing `observationId`.
2. **Surface Gaps Before Modeling — NEVER Auto-Inject Unconfirmed Priors**:
   - Always call `pcagent_validate_observation` (`task_type: "cloth"`) right after ingest.
   - Present every `hard_gap` (missing depth, missing camera calibration) and every `prior_eligible` gap (missing mass/area density, missing thickness, missing action/grasp trajectory) with its **physical risk** (especially mass-stiffness scale degeneracy $k / \rho$ when density is unmeasured).
   - **WAIT for explicit user confirmation** before writing any `provenance: "prior"` parameter. Only record confirmations (`pcagent_validate_observation` with `confirmations` or `pcagent_confirm_prior`) after the user explicitly approves the prior values or provides measured numbers.
3. **Immutable Versioned `Physical Model` IR**:
   - Every parameter carries `{ value, unit, provenance, source }` where `provenance` is one of `measured | prior | predicted | optimized`.
   - When the user later supplies a weighed mass or measured area density, upgrade via `pcagent_confirm_prior(mode="override_measured")` to create a new immutable version (`vN+1`) without mutating earlier versions.
4. **Dual Acceptance Gate for Calibration (`ADR-0003`)**:
   - Calibration runs execute in a single hot GPU process on the target host's `nedo` environment (explicit `CUDA_VISIBLE_DEVICES`, read-only `import nedo`, never touching `refs/nedo/`).
   - A calibration passes **only** when BOTH:
     1. Best calibrated observation error (Chamfer Distance / Tracked RMSE) **strictly improves** over the uncalibrated prior baseline; AND
     2. Best-candidate `NeDO` numerical diagnostics (`diagnoseInferRun`) has **zero `critical` cards**.
   - If either check fails, the run is marked `failed_validation`, diagnostic artifacts are preserved, and no `optimized` model version is promoted.
5. **Dual-Environment Host Isolation (`ADR-0004`)**:
   - Always inspect GPU availability and environment readiness with `gpu_preflight(target_id, gpu_id, env_key="nedo")` and `gpu_preflight(target_id, gpu_id, env_key="pcagent-inv")` before launching remote jobs. Pick an idle GPU explicitly and never interfere with other users' GPU processes.
6. **Zero Local Python & No Repo-Wide Source Grepping (Windows Harness Rule)**:
   - The local Windows host does **NOT** provide Python (`python` fails with exit code 49), and PCAgent Core is written in TypeScript under `code/pcagent/core/`.
   - **NEVER** run local `python` or repo-wide `grep` (especially without excluding `node_modules`/`refs/`) to inspect observations, `.npz`/`.npy` shapes, or validation rules.
   - Use `pcagent_validate_observation` directly — it returns detected modalities, zero-Python `.npz`/`rest_mesh.json` array shapes, all unconfirmed gaps + physical risks, AND all previously confirmed gaps with their original physical risks.
   - Use `nedo_inspect_asset(local_path)` directly for any `.npz`, `.npy`, `.yaml`, or `.pt` file inspection.

## 2. Standard 6-Stage Cloth Workflow

### Stage 1: Preflight & Observation Intake
1. Run `gpu_preflight(target_id, env_key="nedo")` (returns ALL GPUs on the host in one call) and `gpu_preflight(target_id, env_key="pcagent-inv")` when RGB-D extraction is needed.
2. Call `pcagent_ingest_observation(source_path, name, task_hint="cloth")` to archive raw inputs read-only with SHA-256 hashes.
3. Call `pcagent_validate_observation(observation_id, task_type="cloth")`.

### Stage 2: Missing-Item Disclosure & User Confirmation Gate
- If `blockingGaps` (`hard_gap`) is non-empty (e.g., missing depth or camera calibration): stop and request the missing modality or pre-aligned 3D tracks.
- If `priorEligibleGaps` is non-empty (e.g., `missing_density`, `missing_thickness`, `missing_action_trajectory`):
  - Explain the physical risk concisely (e.g., missing area density causes $k/\rho$ scale degeneracy so calibrated stiffness is only identifiable up to a global scale).
  - Offer concrete options: (a) user provides real weighed mass/area (`measured`), OR (b) user explicitly confirms a fabric reference prior from the table below (`prior`).
  - Once the user explicitly replies, record the confirmation via `pcagent_validate_observation(..., confirmations=[...])`.

### Stage 3: Fabric Area-Density & Parameter Prior Reference (Use ONLY After User Confirmation)
| Fabric Family | Typical Area Density (`density`, kg/m²) | Thickness (`m`) | Initial `tri_ke` (N/m) | Initial `tri_ka` (N/m) | Initial `edge_ke` (N·m) | Initial `friction` |
|---|---|---|---|---|---|---|
| Silk / Chiffon (light) | `0.08 – 0.14` | `0.0004` | `8.0` | `16.0` | `0.0003` | `0.4` |
| Cotton / T-shirt / Towel (medium) | `0.20 – 0.35` | `0.0010` | `15.0` | `30.0` | `0.0020` | `0.6` |
| NeDO Default Reference | `0.20` | `0.0010` | `10.0` | `20.0` | `0.0010` | `0.6` |
| Denim / Heavy Canvas | `0.38 – 0.55` | `0.0015` | `30.0` | `60.0` | `0.0080` | `0.7` |

### Stage 4: 3D Observation Extraction (`pcagent-inv` Frontend) & Initial IR Creation
- If the observation already contains extracted 3D point clouds / tracked trajectories (e.g. PhysTwin `final_data.pkl` or `tracks.npz`/`tracks.json`), convert directly to standard `obs_tracks` (`timestamps`, `cloth_points`, optional `tracked_points`, `pin_vertex_ids`, `pin_positions`) and build the rest triangulated cloth mesh.
- Otherwise run the MIT-licensed `PhysTwin` RGB-D extraction pipeline inside `pcagent-inv` (`Grounded-SAM2` + `CoTracker` + metric depth unprojection + surface mesh extraction) on an idle GPU.
- Call `pcagent_create_model(slug, task_type="cloth", observation_id=..., parameters=..., geometry={ discretization: "tri_shell", mesh: ... }, boundary={ mode: "pinned_grasp" | "free_drop", groundHeight, timestamps, graspTracks })`.

### Stage 5: Hot Single-Process `NeDO-Shell` CMA-ES Calibration
- Recommended bounded log10 search space (2–3 homogeneous scalars; keep `tri_ka / tri_ke` ratio coupled and `density` anchored):
  - `edge_ke`: `[1e-4, 1e-1]` N·m (bending stiffness)
  - `tri_ke`: `[1.0, 200.0]` N/m (in-plane stretch stiffness)
  - Optional 3rd parameter `friction`: `[0.1, 1.5]` (include only when noticeable tabletop/ground sliding occurs)
- Default evaluation protocol: `validation_mode="full_sequence"` (`max_evals=16..32`). Use `validation_mode="holdout"` (`holdout_ratio=0.2`) or `"cross_trajectory"` when the user explicitly requests holdout generalization testing.
- Submit via `pcagent_submit_calibration(...)`, immediately call `pcagent_workbench_control(action="show_calibration", run_id=...)` so the user can watch live convergence in the Workbench's **参数估计** cockpit, then monitor via `pcagent_calibration_status(run_id, wait_seconds=60)` (no shell `sleep`!).
- Inspect the result:
  - If `status == "completed"`: call `pcagent_workbench_control(action="show_calibration", run_id=..., message=...)` so the parameter diff table, error deltas, and acceptance gate appear automatically; report the newly promoted `optimized` `modelId` and baseline-vs-calibrated Chamfer/RMSE reduction, and offer 3D/MP4 playback or unseen-trajectory prediction.
  - If `status == "failed_validation"`: call `pcagent_workbench_control(action="show_calibration", run_id=..., message=...)`, report exact rejection reasons (unimproved error or critical NeDO diagnostics), inspect `metrics.jsonl` / `calibration.jsonl`, and propose widening bounds, reducing `physics.dt`, or verifying grasp-pin alignment before re-running.

### Stage 6: Unseen-Trajectory Forward Prediction
- Call `pcagent_branch_trajectory(parent_model_id=<promoted_optimized_model>, preset="single_corner_lift" | "double_corner_pull" | "two_edge_lift" | "free_drop", auto_compile=true)` to branch a new immutable `PhysicalModelIR` version with physically safe strain bounds AND deterministically compile `garment.npz`, `body.npz`, and `plan.yaml` in one tool call. **NEVER** grep PCAgent source code or hand-write `.scratch` scripts to construct unseen cloth trajectories.
- Submit forward simulation via `nedo_submit_infer` (passing the returned `plan.yaml` as `config_yaml` and the returned `garment.npz` + `body.npz` in `upload_assets`), monitor with `nedo_job_status(wait_seconds=120)`, render optional MP4 via `nedo_submit_render`, diagnose via `nedo_diagnose`, and open the interactive 3D/MP4 viewer via `pcagent_workbench_control(action="show_viewer", run_id=..., show_video=true)`.
