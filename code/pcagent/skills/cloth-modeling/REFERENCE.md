# Cloth Modeling Reference

Consult this reference on demand for fabric prior tables, CMA-ES calibration search spaces, dual-environment RGB-D extraction, and failure recovery.

## 1. Fabric Area-Density & Parameter Prior Table

Present these reference values to the user only as options for explicit confirmation (`provenance: "prior"`), or encourage weighed/measured overrides (`provenance: "measured"`):

| Fabric Family | Area Density (`density`, kg/m²) | Thickness (`thickness_m`, m) | Initial `tri_ke` (N/m) | Initial `tri_ka` (N/m) | Initial `edge_ke` (N·m) | Initial `friction` |
|---|---|---|---|---|---|---|
| Silk / Chiffon (light) | `0.08 – 0.14` | `0.0004` | `8.0` | `16.0` | `0.0003` | `0.4` |
| Cotton / T-shirt / Towel (medium) | `0.20 – 0.35` | `0.0010` | `15.0` | `30.0` | `0.0020` | `0.6` |
| NeDO Default Reference | `0.20` | `0.0010` | `10.0` | `20.0` | `0.0010` | `0.6` |
| Denim / Heavy Canvas | `0.38 – 0.55` | `0.0015` | `30.0` | `60.0` | `0.0080` | `0.7` |

## 2. Recommended CMA-ES Search Space & Validation Protocol

Optimize 2–3 homogeneous scalars in bounded $\log_{10}$ space while keeping `density` anchored and `tri_ka = 2 × tri_ke` coupled:

- `edge_ke` (bending stiffness): `[1e-4, 1e-1]` N·m
- `tri_ke` (in-plane stretch stiffness): `[1.0, 200.0]` N/m
- `friction` (optional 3rd dimension): `[0.1, 1.5]` — include only when noticeable tabletop/ground sliding occurs
- **Evaluation budget**: `max_evals = 12..32` (12–16 for quick demos, 20–32 for tighter convergence)
- **Validation mode**:
  - `full_sequence` (default): evaluates on the full observed sequence
  - `holdout` (`holdout_ratio=0.2`): temporal tail holdout when the user requests generalization check
  - `cross_trajectory` (`cross_trajectory_path`): held-out manipulation trajectory validation

## 3. Dual Acceptance Gate & Failure Recovery

Calibration passes (`status: "completed"`) and auto-promotes a single immutable `optimized` version only when BOTH hold:
1. Calibrated objective strictly improves over the uncalibrated prior baseline (`best < baseline`).
2. Best-candidate `nedo_diagnose` has zero `critical` cards.

When `status == "failed_validation"`:
- **No error improvement**: check whether grasp-pin indices/coordinates align with the observed trajectory, verify coordinate up-axis (`+Y` for NeDO), or widen parameter bounds / increase `max_evals`.
- **Critical mesh distortion (`bad_edge_fraction > 5%` or high `edge_max`)**: reduce `physics.dt` (e.g. halve `1/300` -> `1/600`), increase `solver.iterations`, or cap upper `tri_ke` bound.
- **Body penetration (`body_max_depth_mm > 3 mm`)**: verify `groundHeight` and `exclude_hand_contact: true` in compiled `plan.yaml`.

## 4. Raw RGB-D Observation Extraction (`pcagent-inv`)

- When an observation already contains `obs_tracks.npz` (`timestamps`, `cloth_points`, optional `tracked_points`, `pin_vertex_ids`, `pin_positions`) and `rest_mesh.json`, proceed directly to model creation and calibration.
- When starting from raw multi-view RGB-D frames without 3D tracks, inspect readiness with `gpu_preflight(target_id, env_key="pcagent-inv")` and run the MIT-licensed `PhysTwin` extraction pipeline (`Grounded-SAM2` + `CoTracker` + metric depth unprojection + Y-up conversion via `code/pcagent/solvers/phystwin_to_cloth_tracks.py`) on an idle GPU, keeping the `nedo` environment isolated.
