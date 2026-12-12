---
status: accepted
date: 2026-12-12
---

# 0003 — Run Low-Dimensional Calibration Directly Around the Target Solver

We will perform explicit physical parameter Calibration directly around the target forward Solver using bounded, log-parameterized derivative-free optimization (CMA-ES / Brent) for low-dimensional homogeneous parameters (1–4 scalars, starting with `Cloth` on `NeDO-Shell`, then `Elastic` on `NeDO-FEM` and `Fluid` on `Genesis SPH`), while reusing upstream Real2Sim repositories (`PhysTwin`, `Vid2Sim`) strictly for observation extraction, tracking, and prior initialization. Only nonlinear multi-parameter elastoplastic calibration (`Plastic`) may optionally combine CMA-ES coarse search with a first-order differentiable MPM backend (`MASIV` Warp-MPM) when gradient refinement is needed.

## Considered Options

- **Run `PhysTwin`'s differentiable spring-mass optimization and map spring stiffnesses to `NeDO`**: Rejected because spring-mass per-edge stiffness has no exact closed-form equivalence to thin-shell continuum parameters (`tri_ke`, `tri_ka`, `edge_ke`), introducing model-mismatch error that requires re-calibration in `NeDO` anyway while maintaining a second heterogeneous simulator.
- **Make `NeDO` end-to-end differentiable for first-order gradient calibration**: Rejected for Phase 2 because `NeDO` inference is already fast enough (~1–2s per 60–120 calibration frames on RTX 5090) for 30–50 black-box CMA-ES evaluations in ~1–2 minutes without modifying upstream `refs/nedo` kernels or breaking CUDA graph execution.

## Consequences

- Zero constitutive mismatch between calibrated `Physical Model` parameters and forward `Solver` execution on `Cloth`, `Elastic`, and `Fluid`.
- Phase-2 `Calibration` scopes to homogeneous (or small-region) explicit parameters (1–4 dimensions) rather than dense per-edge spatially varying stiffness fields.
- Any `Solver` registered in PCAgent can immediately participate in `Calibration` as long as it accepts compiled IR inputs and returns rollout trajectories, keeping `refs/nedo/` clean and upstream-compatible.
