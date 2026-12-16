# Blender 5.2 LTS Studio Reference (MIT)

Consult these 12 concise studio workflows on demand when authoring `bpy` scripts, configuring Cycles/OptiX on RTX 5090 targets, rendering NeDO rollouts, or debugging visual/export issues.

## 1. Scene & Unit Setup

- Start cleanly with `--background --factory-startup`; clear default cube/light/camera via pure data removal (`bpy.data.objects.remove(obj, do_unlink=True)`) instead of `bpy.ops.object.select_all`.
- Keep SI metric units (`scene.unit_settings.system = "METRIC"`, `scale_length = 1.0`, 1 Blender unit = 1 meter).
- Blender world coordinates are right-handed **Z-up** (`+X` right, `-Y` front toward default viewer, `+Z` up). Place ground planes at `z = 0.0` unless matching an offset physical floor.

## 2. Procedural & BMesh Modeling

- Construct meshes with `bpy.data.meshes.new(name)` + `mesh.from_pydata(verts, edges, faces)` or `bmesh.new()` -> `bm.to_mesh(mesh)` -> `bm.free()`.
- Link objects directly to collections (`scene.collection.objects.link(obj)`) so scripts remain independent of viewport selection/mode state.
- Apply smooth shading in Blender 4.1+/5.2 via `mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))` followed by `mesh.update()`. Omit deprecated `mesh.use_auto_smooth`.

## 3. Modifiers & Cloth Solidify

- For thin shell geometry (NeDO cloth, sheets, paper), add a `SOLIDIFY` modifier (`thickness = 0.002`, `offset = 0.0`) so silhouette edges catch rim lighting cleanly without zero-thickness shading artifacts.
- Use `BEVEL` (`width = 0.003..0.01`, `segments = 2..3`) on hard-surface props to avoid razor-sharp CG edges; follow with `SUBSURF` (`levels = 1..2`, `render_levels = 2`) when smoother curvature is needed.
- Always keep positive object scales (`sx, sy, sz > 0`); apply non-uniform scales on source coordinates before bevel/solidify modifiers so thickness stays uniform.

## 4. PBR Principled BSDF Materials

Use Blender 4.x/5.2 Principled BSDF socket names defensively (`if name in bsdf.inputs:`):

| Material | `Base Color` (linear RGB) | `Metallic` | `Roughness` | Key Extras |
|---|---|---|---|---|
| Woven Fabric / Cloth | `(0.74, 0.39, 0.27, 1)` | `0.0` | `0.78–0.85` | `Sheen Weight = 0.65`, `Sheen Roughness = 0.45`, subtle `ShaderNodeTexNoise` -> `ShaderNodeBump` (`Strength = 0.06`) |
| Matte Studio Collider | `(0.14, 0.16, 0.19, 1)` | `0.15` | `0.50–0.58` | `Specular IOR Level = 0.45` |
| Brushed Metal | `(0.72, 0.74, 0.78, 1)` | `0.95` | `0.24–0.35` | `Anisotropic = 0.35` (if present) |
| Ceramic / Painted Prop | `(0.82, 0.80, 0.76, 1)` | `0.0` | `0.25–0.35` | `Coat Weight = 0.40`, `Coat Roughness = 0.08` |
| Matte Cyclorama Backdrop | `(0.045, 0.05, 0.06, 1)` | `0.0` | `0.88` | `Specular IOR Level = 0.15` |

## 5. 3-Point Studio Lighting & HDRI

- Scale light distances and sizes linearly with scene bounding-sphere radius `R`, and scale Area light `energy` proportionally to `R²` so lighting stays consistent from 10 cm tabletop props to 5 m rooms:
  - **Key Light** (warm ~5200K `(1.0, 0.94, 0.86)`): offset `(+1.7R, -1.9R, +2.0R)`, `size = 1.4R`, `energy = 160 * R²`.
  - **Fill Light** (cool ~7500K `(0.82, 0.90, 1.0)`): offset `(-2.1R, -1.2R, +1.2R)`, `size = 2.0R`, `energy = 65 * R²`.
  - **Rim Light** (neutral `(0.95, 0.97, 1.0)`): behind subject `(-0.6R, +2.2R, +1.7R)`, `size = 1.2R`, `energy = 110 * R²`.
- Keep world background subtle (`(0.03, 0.035, 0.045, 1.0)`, `Strength = 0.45–0.65`) when using studio lights, or connect an `.exr`/`.hdr` `ShaderNodeTexEnvironment` into World `Background.Color` for IBL reflections.

## 6. Camera Framing & AgX Color Management

- Frame any scene bounding sphere `(center, R)` deterministically with a 50–55 mm lens:
  - `fov = 2 * atan(sensor_width / (2 * lens))`
  - `dist = max(R / sin(fov / 2) * 1.35, 2.4 * R)`
  - Aim via `(center - cam_loc).to_track_quat("-Z", "Y").to_euler()`.
- Set `clip_start = min(0.01, R * 0.01)` and `clip_end = max(1000.0, R * 60.0)`.
- Configure `scene.view_settings.view_transform = "AgX"` (gracefully falling back to `"Filmic"` -> `"Standard"`) for natural highlight roll-off without color clipping.

## 7. Cycles OptiX GPU Configuration

- Select an idle GPU via `gpu_preflight` and launch with `CUDA_VISIBLE_DEVICES=<gpu_id> CYCLES_OPENIMAGEDENOISE_MAX_THREADS=8`.
- In `bpy.context.preferences.addons["cycles"].preferences`, try `compute_device_type = "OPTIX"`, then `"CUDA"`, calling `refresh_devices()` / `get_devices()`, enabling matching GPU devices and disabling `"CPU"` so CPU tiles never stall RTX 5090 frames. Fall back cleanly to `scene.cycles.device = "CPU"` if no GPU is present.
- Enable `use_denoising = True`, `denoiser = "OPENIMAGEDENOISE"`, and `use_adaptive_sampling = True`. Use `32` samples for 2×2 QA checks, `64–96` samples for hero renders, and `32–48` samples per frame for MP4 sequences.

## 8. Multi-View 2×2 Visual QA Protocol

- `pcagent_blender_tools.py review_shots` renders 4 deterministic angles into temporary PNGs and stitches them with pure `bpy.data.images` + `numpy` (zero Pillow dependency):
  - **Top-Left**: 3/4 Hero Front-Right `(0.64, -0.78, 0.44)`
  - **Top-Right**: Front `(0.0, -1.0, 0.08)`
  - **Bottom-Left**: Right Side `(1.0, 0.0, 0.08)`
  - **Bottom-Right**: Top-Down Elevated `(0.0, -0.22, 0.975)`
- Remember Blender's `image.pixels` buffer stores row `0` at the **bottom**; save stitched sRGB buffers via `out_img.save()` (not `save_render`) to avoid double AgX tone-mapping.
- VLM inspection checklist: check orientation, ground contact, interpenetration, silhouette clarity, highlight/shadow balance, and camera framing.

## 9. NeDO `rollout.npz` -> Cycles + FFmpeg MP4 Pipeline

- `render_nedo_rollout` auto-detects cloth vertex keys (`positions`/`pos`/`cloth_pos`/`x`) and triangle keys (`faces`/`triangles`/`f`) plus optional collider keys (`body_positions`/`body_faces`).
- Explicitly convert NeDO right-handed Y-up `(x, y, z)` to Blender Z-up `(x, -z, y)` — determinant `+1` preserves winding order and normals.
- Build `NedoCloth` (smooth shading + `0.002 m` `SOLIDIFY` + woven fabric Principled BSDF), optional matte dark `NedoCollider`, curved cyclorama `PCAGENT_StudioBackdrop` below global `min_z - 0.005 m`, 3-point Area lights, and framed 55 mm camera.
- For `--render-video`, update vertex coordinates in-place per frame via `mesh.vertices.foreach_set("co", flat_f32)` + `mesh.update()`, then encode with `ffmpeg -y -framerate <fps> -i frame_%04d.png -c:v libx264 -preset fast -crf 18 -pix_fmt yuv420p -movflags +faststart rollout_cycles.mp4`.

## 10. glTF 2.0 / GLB Export for Three.js Web Studio

- Export with `bpy.ops.export_scene.gltf(filepath=..., export_format="GLB", export_apply=True, export_yup=True, export_materials="EXPORT")`.
- Exclude `PCAGENT_StudioBackdrop` via `use_selection=True` so Workbench 3D Studio orbits cleanly around the subject without an oversized studio wall.
- Keep PBR shader graphs wired into a single `Principled BSDF` (`Base Color`, `Metallic`, `Roughness`, `Normal`) — custom procedural-only multi-BSDF mixes do not bake automatically into glTF unless simplified or baked to textures.

## 11. Local Interactive MCP (`blenderwright`) Tips

- Copy `.pi/mcp.json.example` to `.pi/mcp.json` to connect the MIT-licensed `blenderwright` stdio server (`uvx blenderwright`) when running Blender GUI locally.
- Keep `exposure: "direct"` (or `toolExposure: { "capture_viewport": "direct" }`) so live viewport screenshots return directly to the VLM without extra wrapper calls.
- After interactive local edits, export `.glb` or save `.blend` into the project workspace so reproducible headless RTX 5090 renders stay aligned.

## 12. Common Pitfalls & Troubleshooting

- **Removed Blender 3.x APIs in 5.2 LTS**: never access `mesh.use_auto_smooth` or legacy Principled sockets (`Specular`, `Sheen`, `Clearcoat`); use `polygons.foreach_set("use_smooth", ...)` and Blender 4.x/5.2 names (`Specular IOR Level`, `Sheen Weight`, `Coat Weight`).
- **Headless `bpy.ops` context failures**: avoid `bpy.ops.mesh.primitive_*` or `bpy.ops.object.mode_set` inside complex scripts when `bpy.data` / `bmesh` achieves the same result without viewport context assumptions.
- **Black or blank renders**: inspect `qa_report.json` for missing active `scene.camera`, missing lights, camera inside geometry, or inverted camera aiming (`dot < 0.3`).
- **Inverted normals / inside-out GLB**: check `qa_report.json` warnings for negative object scale determinants (`sx * sy * sz < 0`) and ensure `(x, y, z) -> (x, -z, y)` (not `(x, z, y)`, which flips handedness!).
- **Washed-out or double-gamma 2×2 PNGs**: always write numpy-composited images with `img.colorspace_settings.name = "sRGB"` and `img.save()`, never `img.save_render()`.
