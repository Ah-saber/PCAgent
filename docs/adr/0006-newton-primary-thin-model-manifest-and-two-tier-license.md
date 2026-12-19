---
status: accepted
date: 2026-12-17
---

# 0006 — Newton Primary Mechanics Engine, Thin Physical Model Manifest, Two-Tier License Boundary, and Studio-Only UI

As PCAgent expands beyond single-object cloth calibration into general mechanics/dynamics (`Newton`), open interchange (`OpenUSD`), medical digital twins (`TumorTwin`), and external industrial/medical CAE software (via MCP/plugins), we adopt four cross-cutting decisions that partially supersede [ADR-0004](./0004-dual-track-multi-solver-ir-and-permissive-license-boundary.md) and refine [ADR-0005](./0005-spline-3d-studio-and-dual-blender-pipeline.md):

1. **`Newton` as Primary Mechanics Engine (Multi-Backend Solver Layer Retained)**: Standardize general mechanics and dynamics (scene loading, multi-physics forward solving, gradient/black-box optimization, and `SolverNeDO` neural training/inference) on `Newton`, keeping standalone `NeDO` as a transition baseline. Specialized non-mechanics solvers (such as `TumorTwin` reaction-diffusion PDEs) and external CAE software remain peer `Solver` backends rather than being forced into `Newton`.
2. **`Physical Model` as an Optional Thin Manifest (Native Payloads at the Boundary)**: Stop treating `Physical Model` as a monolithic schema intended to represent every geometry, constitutive law, or solver feature. Keep it as an optional, immutable 4-block governance manifest (`meta`, `payloads`, `parameters` with `Provenance`, `domainSpec` + `status`) required only for modeling, calibration, and reproducible multi-condition comparison (not for one-off renders or direct file runs). Keep rich native data in their native formats (`OpenUSD`, `URDF`, `NPZ`, `NIfTI`, `DICOM`, `VTK`) referenced via `payloads` and converted at import/export boundaries.
3. **Two-Tier License Boundary (Supersedes ADR-0004 Remote-Env Restriction)**: Keep all code inside the PCAgent repository (core, UI, adapters, tools, skills, helper scripts) strictly under permissive licenses (`MIT`, `Apache-2.0`, `BSD`, `ISC`). Allow out-of-process external runtimes—isolated remote Conda environments, local MCP servers, CLI binaries, and commercial SDKs (e.g., `TumorTwin`, `Blender`, `FEBio`, `SOFA`, `Ansys`)—when explicitly tagged with their license and usage restriction (e.g., `academic-only`) and removable without affecting core repository licensing.
4. **Spline 3D Studio as Sole Primary UI Baseline**: Retire the legacy chat-first classic split-screen layout as a maintained UI target. All current and future domains (including medical imaging slices, 3D isosurfaces, clinical timelines, and CAE field overlays) extend the single 3D Studio shell through fixed layout slots.

## Considered Options

- **Force every solver (including medical PDEs) inside `Newton`**: Rejected because biomedical reaction-diffusion PDE frameworks like `TumorTwin` cannot reuse rigid/soft-body mechanics solvers directly, incurring unnecessary reimplementation cost.
- **Replace `Physical Model` JSON with `OpenUSD` as the sole internal format**: Rejected because binding the lightweight local Windows Node.js Harness to heavy C++ `pxr` USD runtimes increases setup friction, breaks Phase-2 `Provenance` governance, and poorly represents medical voxel PDEs and treatment schedules.
- **Delete `Physical Model` entirely (keep only `Observation` and `Run`)**: Rejected because cross-solver `Provenance` confirmation gates (`measured` vs user-confirmed `prior` vs `optimized`) and immutable versioned reuse across multi-trajectory / multi-dose runs would be lost.
- **Retain `ADR-0004`'s ban on non-commercial remote environments**: Rejected because it blocks formally integrating academic-only and commercial scientific/medical tools (`TumorTwin`, `FEBio`, `Ansys`, `MATLAB`) even behind strict out-of-process boundaries.

## Consequences

- `ComputeTarget` environment records gain explicit license/usage metadata; core repository stays clean for permissive distribution.
- `PhysicalModelIR` evolves from v1 (scalar-only, single-geometry) to a backward-compatible thin manifest supporting `payloads`, `field_ref` parameters, and opaque `domainSpec` blocks.
- `AppShell.tsx`'s legacy classic split-screen toggle is scheduled for removal in Phase 4A, cutting duplicate UI maintenance in half.
- External professional software follows two explicit archetypes: native Harness pipelines (for paper/solver backends) vs MCP/plugin/headless-CLI integrations (for mature external software).
