---
name: blender-studio
description: Blender 5.2 LTS 建模、材质灯光、Cycles/OptiX 渲染、2×2 多视角视觉自检、GLB 导出与 NeDO 物理仿真渲染规范（MIT）。Use when user mentions Blender 5.2、bpy 脚本、3D 建模/场景、Cycles/OptiX 渲染、材质/灯光/相机/构图、视觉自检、GLB 导出到 3D Studio、NeDO rollout 渲染，或本地 Blender MCP（blenderwright）。
---

# Blender 5.2 LTS Studio Workflow

Follow this workflow for headless RTX 5090 scene construction, Cycles/OptiX rendering, mandatory visual self-checking, NeDO rollout studio visualization, and Three.js GLB export. Consult [`REFERENCE.md`](REFERENCE.md) for the 12 detailed MIT studio recipes and Blender 5.2 API conventions.

## Mode Decision Tree

- **Headless RTX 5090 (`blender_*` tools)** — default for deterministic `bpy` scripts, high-sample Cycles/OptiX renders, NeDO `rollout.npz` rendering/MP4, and reproducible GLB export into Workbench 3D Studio.
- **Local Interactive Blender MCP (`blenderwright`)** — choose when the user already has Blender open locally and wants live viewport sculpting/editing via `.pi/mcp.json` (`uvx blenderwright`, direct `capture_viewport` tool).

## Core Guardrails

- **Coordinate conversion**: NeDO and Three.js/glTF use right-handed **Y-up** `(x, y, z)`; Blender uses **Z-up** `(x, -z, y)`. Going back via `export_scene.gltf(export_yup=True)` maps `(x, y, z)_Blender -> (x, z, -y)_glTF` cleanly.
- **RTX 5090 Cycles OptiX**: call `gpu_preflight(target_id)` first and pass an idle `gpu_id`. Run Cycles with `OPTIX` (fallback `CUDA` -> `CPU`), OpenImageDenoise (`CYCLES_OPENIMAGEDENOISE_MAX_THREADS=8`), and `AgX` view transform.
- **Zero external deps & pure data API**: use only Blender's bundled stdlib, `bpy`, `mathutils`, and `numpy`. Prefer `bpy.data.*` creation over interactive `bpy.ops` in headless scripts; check Principled BSDF socket names defensively for Blender 5.2 LTS.

## Mandatory VLM Visual Self-Check Loop

Execute these stages in order for every newly built or edited 3D scene before declaring completion:

### 1. Build Scene
1. Write a clean, self-contained `bpy` script (or reference an existing `.blend` / NeDO `rollout.npz`).
2. Run `blender_run_script(target_id, gpu_id, script_content=..., render_cycles=true, render_multiview=true, run_qa=true)` — or `blender_export_asset(..., rollout_npz_path=...)` / `source_run_id=...` for NeDO rollouts.
3. **Done when**: execution exits `0` and produces `qa_report.json` alongside rendered preview PNG(s).

### 2. Structural Scene QA
1. Inspect the QA summary returned by `blender_run_script` or call `blender_scene_qa`.
2. Verify `qa.ok == true`, non-zero `meshCount`, finite vertex coordinates (zero NaN/Inf), sensible world `bboxMin`/`bboxMax`, positive scale determinants, and active camera framing.
3. **Done when**: zero blocking `issues` remain and all actionable `warnings` are resolved.

### 3. 2×2 Multi-View Visual Inspection
1. Ensure a 2×2 studio contact sheet (`qa_multiview.png`: Top-Left 3/4 Hero, Top-Right Front, Bottom-Left Right Side, Bottom-Right Top-Down) is rendered via `blender_render_views` (or from Step 1).
2. **Inspect the returned image directly** for:
   - Axis/up-vector orientation errors (e.g., cloth lying sideways due to missing Y-up -> Z-up transform)
   - Floating meshes, ground clipping, or interpenetration
   - Blown highlights, crushed dark shadows, or missing contrast under `AgX`
   - Camera framing crops or overly distant framing
3. **Done when**: you can verify every angle in the 2×2 contact sheet is geometrically grounded, properly oriented, well-lit, and cleanly framed.

### 4. Iterate & Fix
1. Whenever Step 2 or Step 3 uncovers a defect, patch the `bpy` script (mesh transforms, modifiers, materials, 3-point Area lights, or camera lens/position) and re-run Steps 1–3.
2. **Done when**: both structural QA and 2×2 visual inspection pass without defects.

### 5. Export & Present in 3D Studio
1. Run `blender_export_asset` to export Three.js-ready `scene.glb` (excluding any studio backdrop mesh) plus final high-sample `render_cycles.png` (and optional `rollout_cycles.mp4` for NeDO trajectories).
2. Open the result in Workbench via `pcagent_workbench_control(action="load_scene", ...)` and/or `pcagent_workbench_control(action="show_render", ...)`.
3. **Done when**: `scene.glb` and final render are saved in `runs/<runId>/`, verified clean, and surfaced in 3D Studio.

## Reference Library

See [`REFERENCE.md`](REFERENCE.md) for the 12 distilled MIT studio workflows: scene/units, BMesh/procedural modeling, modifiers/cloth solidify, PBR Principled BSDF recipes, 3-point lighting & HDRI, camera/AgX framing, RTX 5090 OptiX config, 2×2 QA protocol, NeDO rollout-to-MP4 pipeline, glTF/GLB export, local `blenderwright` MCP tips, and Blender 5.2 troubleshooting.
