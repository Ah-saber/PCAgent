---
status: partially superseded by ADR-0006
date: 2026-12-12
---

# 0004 — Dual-Track Multi-Solver Routing Behind Physical Model IR and Strict Permissive License Boundary

We will route all four physical task Skills through a solver-agnostic `Physical Model` IR to a dual-track Solver layer: `Cloth` and `Elastic` target existing `NeDO` (`NeDO-Shell` / `NeDO-FEM`, Apache-2.0), while `Fluid` and `Plastic` target `RoboSimStudio` reference backends (`Genesis SPH` / `Newton ImplicitMPM`, Apache-2.0) until independently trained `NeDO-SPH` / `NeDO-MPM` solvers pass equivalent accuracy and stability gates. All upstream code integrated into PCAgent or its remote Skill environments must carry a permissive license (`MIT`, `Apache-2.0`, or `BSD`); unlicensed and non-commercial repositories are excluded from code integration.

## Considered Options

- **Force `Fluid` and `Plastic` into current `NeDO`**: Rejected because upstream `refs/nedo` only implements fixed-topology thin-shell and purely elastic Stable Neo-Hookean tetrahedral energies, lacking incompressible fluid projection and elastoplastic yield/plastic-deformation state evolution.
- **Allow non-commercial research repos (e.g., `MonoPhysics` under Inria 3DGS License) inside PCAgent Skills**: Rejected to keep PCAgent's codebase and deployable Skill environments clean under permissive licensing per `CONTEXT.md`; algorithmic ideas (such as progressive rollout horizons and automatic `dt` halving) may be re-implemented cleanly, and any academic-only baseline comparisons must remain isolated outside PCAgent.

## Consequences

- Phase-2 external code intake is strictly limited to vetted permissive repos (`PhysTwin` MIT, `Vid2Sim` MIT, `MASIV` MIT, plus optional CPU `LagrangeBench` MIT) alongside local `refs/nedo` and `refs/robosimstudio`.
- Unlicensed (`Gaussian-Garments`, `MPMAvatar`, `PhysGM`, `gradSim`, `AS-DiffMPM`) and non-commercial (`MonoPhysics`, `FreeGave`) repositories are never merged or installed as PCAgent Skill dependencies.
- `ComputeTarget` must support multiple isolated environments (`nedo`, `pcagent-inv`, `robosimstudio`) per physical GPU host rather than hardcoding a single NeDO environment.
