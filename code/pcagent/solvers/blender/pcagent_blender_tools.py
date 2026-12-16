#!/usr/bin/env python3
"""
PCAgent Headless Blender 5.2 LTS Helper & Studio Pipeline
=========================================================
Zero external pip dependencies: uses ONLY Python stdlib + bpy + mathutils + numpy
(all bundled inside official Blender 5.2 LTS Linux/Windows distributions).

Invocation:
  blender --background --factory-startup [scene.blend] \
      --python pcagent_blender_tools.py -- <subcommand> [args...]

Subcommands:
  env_report          Report Blender/Python version, Cycles GPU backends, GPUs, ffmpeg.
  run_script          Execute a user bpy script, run QA, render Cycles + 2x2 multiview, export GLB/.blend.
  qa_check            Audit scene geometry, transforms, normals/degeneracy, lights, camera framing.
  review_shots        Render 4 studio review views and stitch a pure-numpy 2x2 contact sheet PNG.
  render_cycles       Configure Cycles GPU (OptiX->CUDA->CPU) + AgX and render primary PNG.
  export_glb          Export scene to Three.js-ready glTF 2.0 binary (.glb).
  render_nedo_rollout Load NeDO rollout.npz, convert Y-up->Z-up, build studio cloth scene, render PNG/2x2/GLB/MP4.
"""

from __future__ import annotations

import argparse
import json
import math
import os
import runpy
import shutil
import subprocess
import sys
import tempfile
import traceback
from typing import Any, Dict, List, Optional, Sequence, Tuple

import bpy
import numpy as np
from mathutils import Vector

BACKDROP_OBJECT_NAME = "PCAGENT_StudioBackdrop"


def _ensure_parent_dir(path: str) -> str:
    abs_path = os.path.abspath(path)
    parent = os.path.dirname(abs_path)
    if parent:
        os.makedirs(parent, exist_ok=True)
    return abs_path


def _write_json(path: str, payload: Dict[str, Any]) -> str:
    abs_path = _ensure_parent_dir(path)
    with open(abs_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, indent=2, ensure_ascii=False)
    return abs_path


def parse_resolution(res_str: str) -> Tuple[int, int]:
    cleaned = (res_str or "1024x1024").strip().lower()
    if "x" in cleaned:
        parts = cleaned.split("x", 1)
        w = max(64, int(parts[0]))
        h = max(64, int(parts[1]))
        return w, h
    val = max(64, int(cleaned))
    return val, val


def nedo_yup_to_blender_zup(pts: np.ndarray) -> np.ndarray:
    """Explicitly convert NeDO/Three.js right-handed Y-up (x, y, z) to Blender Z-up (x, -z, y)."""
    arr = np.asarray(pts, dtype=np.float32)
    out = np.empty_like(arr)
    out[..., 0] = arr[..., 0]
    out[..., 1] = -arr[..., 2]
    out[..., 2] = arr[..., 1]
    return out


def _refresh_cycles_devices(prefs: Any) -> List[Any]:
    if hasattr(prefs, "refresh_devices"):
        try:
            prefs.refresh_devices()
        except Exception:
            pass
    if hasattr(prefs, "get_devices"):
        try:
            prefs.get_devices()
        except Exception:
            pass
    return list(getattr(prefs, "devices", []))


def probe_cycles_backends() -> Tuple[List[str], List[Dict[str, str]]]:
    available_backends: List[str] = []
    gpus: List[Dict[str, str]] = []
    seen_gpu_keys = set()

    try:
        cycles_addon = bpy.context.preferences.addons.get("cycles")
        if cycles_addon is None:
            return available_backends, gpus
        prefs = cycles_addon.preferences
    except Exception:
        return available_backends, gpus

    for backend in ("OPTIX", "CUDA", "HIP", "ONEAPI", "METAL"):
        try:
            prefs.compute_device_type = backend
        except Exception:
            continue
        devices = _refresh_cycles_devices(prefs)
        matched = [d for d in devices if getattr(d, "type", "") == backend]
        if matched:
            available_backends.append(backend)
            for dev in matched:
                key = (backend, getattr(dev, "name", "unknown"))
                if key not in seen_gpu_keys:
                    seen_gpu_keys.add(key)
                    gpus.append(
                        {
                            "name": str(getattr(dev, "name", "unknown")),
                            "type": str(getattr(dev, "type", backend)),
                            "backend": backend,
                        }
                    )

    return available_backends, gpus


def _configure_color_management(scene: Any) -> str:
    view_settings = getattr(scene, "view_settings", None)
    if view_settings is None:
        return "Standard"
    for transform in ("AgX", "Filmic", "Standard"):
        try:
            view_settings.view_transform = transform
            try:
                view_settings.look = "None"
            except Exception:
                pass
            return transform
        except Exception:
            continue
    return str(getattr(view_settings, "view_transform", "Standard"))


def configure_cycles_gpu(
    scene: Any,
    device_preference: str = "OPTIX",
    samples: int = 64,
    res_x: int = 1024,
    res_y: int = 1024,
) -> Dict[str, Any]:
    """Configure Cycles GPU rendering (OPTIX -> CUDA -> CPU fallback) and AgX view transform."""
    scene.render.engine = "CYCLES"
    scene.cycles.samples = max(1, int(samples))
    scene.cycles.use_denoising = True
    try:
        scene.cycles.denoiser = "OPENIMAGEDENOISE"
    except Exception:
        pass
    try:
        scene.cycles.use_adaptive_sampling = True
    except Exception:
        pass

    scene.render.resolution_x = max(64, int(res_x))
    scene.render.resolution_y = max(64, int(res_y))
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    try:
        scene.render.image_settings.color_mode = "RGBA"
    except Exception:
        pass

    view_transform = _configure_color_management(scene)

    pref = (device_preference or "OPTIX").strip().upper()
    if pref == "CPU":
        backend_order: List[str] = []
    elif pref == "CUDA":
        backend_order = ["CUDA", "OPTIX"]
    else:
        backend_order = ["OPTIX", "CUDA"]

    selected_backend = "CPU"
    selected_device = "CPU"
    gpu_names: List[str] = []

    try:
        cycles_addon = bpy.context.preferences.addons.get("cycles")
        prefs = cycles_addon.preferences if cycles_addon is not None else None
    except Exception:
        prefs = None

    if prefs is not None:
        for backend in backend_order:
            try:
                prefs.compute_device_type = backend
            except Exception:
                continue
            devices = _refresh_cycles_devices(prefs)
            matching_gpus = [d for d in devices if getattr(d, "type", "") == backend]
            if matching_gpus:
                for dev in devices:
                    try:
                        dev.use = getattr(dev, "type", "") == backend
                    except Exception:
                        pass
                scene.cycles.device = "GPU"
                selected_backend = backend
                selected_device = "GPU"
                gpu_names = [str(getattr(d, "name", "GPU")) for d in matching_gpus]
                break

        if selected_device != "GPU":
            try:
                prefs.compute_device_type = "NONE"
            except Exception:
                pass
            devices = _refresh_cycles_devices(prefs)
            for dev in devices:
                try:
                    dev.use = getattr(dev, "type", "") == "CPU"
                except Exception:
                    pass
            scene.cycles.device = "CPU"
    else:
        scene.cycles.device = "CPU"

    return {
        "engine": "CYCLES",
        "device": selected_device,
        "backend": selected_backend,
        "gpu_names": gpu_names,
        "view_transform": view_transform,
    }


def _set_bsdf_input(bsdf: Any, names: Sequence[str], value: Any) -> bool:
    for name in names:
        if name in bsdf.inputs:
            try:
                bsdf.inputs[name].default_value = value
                return True
            except Exception:
                pass
    return False


def _ensure_world_background(scene: Any, color: Tuple[float, float, float, float], strength: float = 0.65) -> None:
    world = scene.world
    if world is None:
        world = bpy.data.worlds.new("PCAGENT_StudioWorld")
        scene.world = world
    try:
        world.use_nodes = True
    except Exception:
        pass
    nt = getattr(world, "node_tree", None)
    if nt is None:
        return
    bg = None
    for node in nt.nodes:
        if node.type == "BACKGROUND":
            bg = node
            break
    if bg is None:
        nt.nodes.clear()
        bg = nt.nodes.new("ShaderNodeBackground")
        out = nt.nodes.new("ShaderNodeOutputWorld")
        nt.links.new(bg.outputs["Background"], out.inputs["Surface"])
    # Do not overwrite if user connected an HDRI / Environment Texture to Background color
    if not bg.inputs["Color"].is_linked:
        bg.inputs["Color"].default_value = color
        bg.inputs["Strength"].default_value = strength


def compute_scene_bounds(
    scene: Any,
    exclude_names: Optional[Sequence[str]] = None,
) -> Optional[Tuple[List[float], List[float], Vector, float]]:
    excluded = set(exclude_names or ())
    mesh_objs = [
        obj
        for obj in scene.objects
        if obj.type == "MESH" and not obj.hide_render and obj.name not in excluded
    ]
    if not mesh_objs:
        mesh_objs = [obj for obj in scene.objects if obj.type == "MESH" and obj.name not in excluded]
    if not mesh_objs:
        return None

    depsgraph = bpy.context.evaluated_depsgraph_get()
    min_v = Vector((float("inf"), float("inf"), float("inf")))
    max_v = Vector((float("-inf"), float("-inf"), float("-inf")))
    found_any = False

    for obj in mesh_objs:
        try:
            eval_obj = obj.evaluated_get(depsgraph)
        except Exception:
            eval_obj = obj
        bbox = getattr(eval_obj, "bound_box", None)
        if not bbox:
            continue
        mw = eval_obj.matrix_world
        for corner in bbox:
            wc = mw @ Vector(corner)
            if not (math.isfinite(wc.x) and math.isfinite(wc.y) and math.isfinite(wc.z)):
                continue
            found_any = True
            min_v.x = min(min_v.x, wc.x)
            min_v.y = min(min_v.y, wc.y)
            min_v.z = min(min_v.z, wc.z)
            max_v.x = max(max_v.x, wc.x)
            max_v.y = max(max_v.y, wc.y)
            max_v.z = max(max_v.z, wc.z)

    if not found_any:
        return None

    center = (min_v + max_v) * 0.5
    radius = max((max_v - min_v).length * 0.5, 0.05)
    return (
        [round(min_v.x, 5), round(min_v.y, 5), round(min_v.z, 5)],
        [round(max_v.x, 5), round(max_v.y, 5), round(max_v.z, 5)],
        center,
        radius,
    )


def _aim_object_at(obj: Any, location: Vector, target: Vector) -> None:
    obj.location = location
    direction = target - location
    if direction.length < 1e-6:
        direction = Vector((0.0, 1.0, 0.0))
    rot_quat = direction.to_track_quat("-Z", "Y")
    obj.rotation_euler = rot_quat.to_euler()


def _create_area_light(
    scene: Any,
    name: str,
    location: Vector,
    target: Vector,
    energy: float,
    size: float,
    color: Tuple[float, float, float],
) -> Any:
    light_data = bpy.data.lights.new(name=name, type="AREA")
    light_data.energy = float(energy)
    light_data.color = color
    light_data.shape = "RECTANGLE"
    light_data.size = float(size)
    light_data.size_y = float(size * 0.75)
    light_obj = bpy.data.objects.new(name=name, object_data=light_data)
    scene.collection.objects.link(light_obj)
    _aim_object_at(light_obj, location, target)
    return light_obj


def _create_studio_lights(scene: Any, center: Vector, radius: float, prefix: str = "PCAGENT") -> List[Any]:
    scale = max(radius, 0.25)
    energy_scale = scale * scale
    created: List[Any] = []

    key = _create_area_light(
        scene,
        f"{prefix}_KeyLight",
        center + Vector((1.7 * scale, -1.9 * scale, 2.0 * scale)),
        center,
        energy=160.0 * energy_scale,
        size=1.4 * scale,
        color=(1.0, 0.94, 0.86),
    )
    fill = _create_area_light(
        scene,
        f"{prefix}_FillLight",
        center + Vector((-2.1 * scale, -1.2 * scale, 1.2 * scale)),
        center,
        energy=65.0 * energy_scale,
        size=2.0 * scale,
        color=(0.82, 0.90, 1.0),
    )
    rim = _create_area_light(
        scene,
        f"{prefix}_RimLight",
        center + Vector((-0.6 * scale, 2.2 * scale, 1.7 * scale)),
        center,
        energy=110.0 * energy_scale,
        size=1.2 * scale,
        color=(0.95, 0.97, 1.0),
    )
    created.extend([key, fill, rim])
    return created


def ensure_camera_and_lighting(
    scene: Any,
    force_camera: bool = False,
    force_lights: bool = False,
    prefix: str = "PCAGENT",
) -> Tuple[List[Any], List[str]]:
    bounds = compute_scene_bounds(scene, exclude_names=(BACKDROP_OBJECT_NAME,))
    if bounds is not None:
        _, _, center, radius = bounds
    else:
        center = Vector((0.0, 0.0, 0.0))
        radius = 1.0

    created: List[Any] = []
    notes: List[str] = []

    if force_camera or scene.camera is None:
        cam_data = bpy.data.cameras.new(name=f"{prefix}_StudioCamera")
        cam_data.lens = 50.0
        cam_data.clip_start = max(0.001, min(0.01, radius * 0.01))
        cam_data.clip_end = max(1000.0, radius * 60.0)
        cam_obj = bpy.data.objects.new(name=f"{prefix}_StudioCamera", object_data=cam_data)
        scene.collection.objects.link(cam_obj)

        fov = 2.0 * math.atan(cam_data.sensor_width / (2.0 * cam_data.lens))
        dist = max(radius / max(math.sin(fov * 0.5), 0.15) * 1.35, radius * 2.4)
        view_dir = Vector((0.64, -0.78, 0.42)).normalized()
        _aim_object_at(cam_obj, center + view_dir * dist, center)
        scene.camera = cam_obj
        created.append(cam_obj)
        notes.append("Auto-created framed studio camera (scene had no active camera)")

    has_lights = any(obj.type == "LIGHT" for obj in scene.objects)
    if force_lights or not has_lights:
        created.extend(_create_studio_lights(scene, center, radius, prefix=prefix))
        _ensure_world_background(scene, (0.04, 0.045, 0.055, 1.0), strength=0.65)
        notes.append("Auto-created 3-point studio lighting (scene had no explicit lights)")

    return created, notes


def _remove_objects(objs: Sequence[Any]) -> None:
    for obj in objs:
        if obj is None:
            continue
        data = getattr(obj, "data", None)
        obj_type = getattr(obj, "type", "")
        try:
            bpy.data.objects.remove(obj, do_unlink=True)
        except Exception:
            pass
        if data is not None:
            try:
                if obj_type == "CAMERA":
                    bpy.data.cameras.remove(data, do_unlink=True)
                elif obj_type == "LIGHT":
                    bpy.data.lights.remove(data, do_unlink=True)
                elif obj_type == "MESH":
                    bpy.data.meshes.remove(data, do_unlink=True)
            except Exception:
                pass


def collect_qa_report(scene: Any, device_info: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Produce a BlenderQaSummary-compatible JSON audit of the active Blender scene."""
    warnings: List[str] = []
    issues: List[str] = []
    objects_summary: List[Dict[str, Any]] = []

    all_objs = list(scene.objects)
    mesh_objs = [o for o in all_objs if o.type == "MESH" and o.name != BACKDROP_OBJECT_NAME]
    light_objs = [o for o in all_objs if o.type == "LIGHT"]
    camera_objs = [o for o in all_objs if o.type == "CAMERA"]

    for obj in all_objs:
        loc = obj.matrix_world.translation
        entry: Dict[str, Any] = {
            "name": obj.name,
            "type": obj.type,
            "location": [round(float(loc.x), 4), round(float(loc.y), 4), round(float(loc.z), 4)],
        }

        if obj.type == "MESH" and obj.data is not None:
            mesh = obj.data
            n_verts = len(mesh.vertices)
            n_faces = len(mesh.polygons)
            entry["vertices"] = n_verts
            entry["faces"] = n_faces

            if obj.name != BACKDROP_OBJECT_NAME:
                if n_verts == 0:
                    warnings.append(f"Mesh '{obj.name}' has 0 vertices.")
                else:
                    coords = np.empty(n_verts * 3, dtype=np.float32)
                    mesh.vertices.foreach_get("co", coords)
                    if not np.all(np.isfinite(coords)):
                        bad_count = int(np.sum(~np.isfinite(coords)))
                        issues.append(f"Mesh '{obj.name}' contains {bad_count} NaN/Inf vertex coordinates.")

                sx, sy, sz = obj.scale.x, obj.scale.y, obj.scale.z
                if min(abs(sx), abs(sy), abs(sz)) < 1e-6:
                    warnings.append(f"Mesh '{obj.name}' has near-zero scale ({sx:.4g}, {sy:.4g}, {sz:.4g}).")
                if sx * sy * sz < 0.0:
                    warnings.append(
                        f"Mesh '{obj.name}' has negative scale determinant ({sx:.3g}, {sy:.3g}, {sz:.3g}); normals may be inverted."
                    )

                if 0 < n_faces <= 50000:
                    degenerate = sum(1 for poly in mesh.polygons if poly.area < 1e-12)
                    if degenerate > 0:
                        frac = degenerate / float(n_faces)
                        msg = f"Mesh '{obj.name}' has {degenerate}/{n_faces} degenerate zero-area faces ({frac * 100:.1f}%)."
                        if frac > 0.25:
                            issues.append(msg)
                        else:
                            warnings.append(msg)

        if len(objects_summary) < 200:
            objects_summary.append(entry)

    if len(mesh_objs) == 0:
        issues.append("Scene contains no mesh objects.")

    if len(light_objs) == 0:
        warnings.append("Scene has no explicit lights (relying on world shader only).")

    bounds = compute_scene_bounds(scene, exclude_names=(BACKDROP_OBJECT_NAME,))
    bbox_min: Optional[List[float]] = None
    bbox_max: Optional[List[float]] = None

    if bounds is not None:
        bbox_min, bbox_max, center, radius = bounds
    else:
        center = Vector((0.0, 0.0, 0.0))
        radius = 1.0

    if len(camera_objs) == 0 or scene.camera is None:
        warnings.append("No active camera configured on scene.")
    elif bounds is not None:
        cam = scene.camera
        cam_loc = cam.matrix_world.translation
        cam_fwd = (cam.matrix_world.to_3x3() @ Vector((0.0, 0.0, -1.0))).normalized()
        to_center = center - cam_loc
        dist = to_center.length
        if dist < 1e-4:
            warnings.append("Active camera is located directly at the scene bounding box center.")
        else:
            alignment = float(cam_fwd.dot(to_center.normalized()))
            if alignment < 0.3:
                warnings.append(
                    f"Active camera '{cam.name}' is not aimed toward scene bbox center (dot={alignment:.2f})."
                )
            if dist < radius * 0.55:
                warnings.append(
                    f"Active camera '{cam.name}' may be inside or too close to scene geometry (dist={dist:.3f}, radius={radius:.3f})."
                )

    render_engine = str(
        (device_info or {}).get("engine") or getattr(scene.render, "engine", "CYCLES")
    )
    device_label = str(
        (device_info or {}).get("backend")
        or (device_info or {}).get("device")
        or getattr(getattr(scene, "cycles", None), "device", "CPU")
    )

    qa: Dict[str, Any] = {
        "ok": len(issues) == 0,
        "objectCount": len(all_objs),
        "meshCount": len(mesh_objs),
        "lightCount": len(light_objs),
        "cameraCount": len(camera_objs),
        "renderEngine": render_engine,
        "device": device_label,
        "warnings": warnings,
        "issues": issues,
        "objects": objects_summary,
    }
    if bbox_min is not None and bbox_max is not None:
        qa["bboxMin"] = bbox_min
        qa["bboxMax"] = bbox_max

    return qa


def stitch_images_2x2(tile_paths: Sequence[str], out_path: str) -> str:
    """
    Composite 4 same-sized PNG images into a crisp 2x2 grid PNG using ONLY Blender + numpy.
    Order: [top-left, top-right, bottom-left, bottom-right].
    Note: Blender image pixel buffers store row 0 at the BOTTOM of the image.
    """
    if len(tile_paths) != 4:
        raise ValueError(f"stitch_images_2x2 expects 4 tile paths, got {len(tile_paths)}")

    loaded_imgs = []
    arrays = []
    try:
        for path in tile_paths:
            img = bpy.data.images.load(os.path.abspath(path), check_existing=False)
            loaded_imgs.append(img)
            w, h = int(img.size[0]), int(img.size[1])
            if w <= 0 or h <= 0:
                raise RuntimeError(f"Loaded empty review tile image: {path}")
            buf = np.empty(w * h * 4, dtype=np.float32)
            img.pixels.foreach_get(buf)
            arrays.append((w, h, buf.reshape((h, w, 4))))

        tile_w, tile_h = arrays[0][0], arrays[0][1]
        grid = np.zeros((tile_h * 2, tile_w * 2, 4), dtype=np.float32)
        grid[..., 3] = 1.0

        def _fit_tile(arr: np.ndarray) -> np.ndarray:
            ah, aw = arr.shape[0], arr.shape[1]
            if ah == tile_h and aw == tile_w:
                return arr
            ys = np.linspace(0, ah - 1, tile_h).astype(np.int32)
            xs = np.linspace(0, aw - 1, tile_w).astype(np.int32)
            return arr[np.ix_(ys, xs)]

        tl = _fit_tile(arrays[0][2])
        tr = _fit_tile(arrays[1][2])
        bl = _fit_tile(arrays[2][2])
        br = _fit_tile(arrays[3][2])

        # Blender row 0 is bottom: top row occupies [tile_h : 2*tile_h], bottom row [0 : tile_h]
        grid[tile_h : tile_h * 2, 0:tile_w, :] = tl
        grid[tile_h : tile_h * 2, tile_w : tile_w * 2, :] = tr
        grid[0:tile_h, 0:tile_w, :] = bl
        grid[0:tile_h, tile_w : tile_w * 2, :] = br

        # Subtle crisp 2px dark divider cross between quadrants
        divider_rgba = np.array([0.08, 0.09, 0.11, 1.0], dtype=np.float32)
        grid[max(0, tile_h - 1) : min(tile_h * 2, tile_h + 1), :, :] = divider_rgba
        grid[:, max(0, tile_w - 1) : min(tile_w * 2, tile_w + 1), :] = divider_rgba

        abs_out = _ensure_parent_dir(out_path)
        out_img = bpy.data.images.new(
            "PCAGENT_Multiview2x2",
            width=tile_w * 2,
            height=tile_h * 2,
            alpha=True,
        )
        try:
            try:
                out_img.colorspace_settings.name = "sRGB"
            except Exception:
                pass
            out_img.pixels.foreach_set(np.ascontiguousarray(grid, dtype=np.float32).ravel())
            out_img.filepath_raw = abs_out
            out_img.file_format = "PNG"
            out_img.save()
        finally:
            try:
                bpy.data.images.remove(out_img, do_unlink=True)
            except Exception:
                pass
        return abs_out
    finally:
        for img in loaded_imgs:
            try:
                bpy.data.images.remove(img, do_unlink=True)
            except Exception:
                pass


def render_review_multiview(
    scene: Any,
    out_path: str,
    samples: int = 32,
    tile_res: int = 512,
    device_preference: str = "OPTIX",
    exclude_names: Optional[Sequence[str]] = None,
) -> Tuple[str, Dict[str, Any]]:
    """Render 4 studio angles (3/4 Hero, Front, Right Side, Top-Down) and stitch into a 2x2 PNG."""
    orig_cam = scene.camera
    orig_res_x = scene.render.resolution_x
    orig_res_y = scene.render.resolution_y
    orig_samples = getattr(getattr(scene, "cycles", None), "samples", samples)
    orig_filepath = scene.render.filepath

    device_info = configure_cycles_gpu(
        scene,
        device_preference=device_preference,
        samples=samples,
        res_x=tile_res,
        res_y=tile_res,
    )

    excl = tuple(dict.fromkeys([BACKDROP_OBJECT_NAME, *(exclude_names or ())]))
    bounds = compute_scene_bounds(scene, exclude_names=excl)
    if bounds is not None:
        _, _, center, radius = bounds
    else:
        center = Vector((0.0, 0.0, 0.0))
        radius = 1.0

    temp_objs: List[Any] = []
    try:
        if not any(o.type == "LIGHT" for o in scene.objects):
            temp_objs.extend(_create_studio_lights(scene, center, radius, prefix="PCAGENT_Review"))
            _ensure_world_background(scene, (0.04, 0.045, 0.055, 1.0), strength=0.65)

        cam_data = bpy.data.cameras.new(name="PCAGENT_ReviewCam")
        cam_data.lens = 50.0
        cam_data.clip_start = max(0.001, min(0.01, radius * 0.01))
        cam_data.clip_end = max(1000.0, radius * 60.0)
        cam_obj = bpy.data.objects.new(name="PCAGENT_ReviewCam", object_data=cam_data)
        scene.collection.objects.link(cam_obj)
        temp_objs.append(cam_obj)
        scene.camera = cam_obj

        fov = 2.0 * math.atan(cam_data.sensor_width / (2.0 * cam_data.lens))
        dist = max(radius / max(math.sin(fov * 0.5), 0.15) * 1.32, radius * 2.3)

        # 4 deterministic review directions in Blender Z-up space:
        # [Top-Left: 3/4 Hero Front-Right, Top-Right: Front, Bottom-Left: Right Side, Bottom-Right: Top-Down Elevated]
        directions = [
            ("hero", Vector((0.64, -0.78, 0.44)).normalized()),
            ("front", Vector((0.0, -1.0, 0.08)).normalized()),
            ("right", Vector((1.0, 0.0, 0.08)).normalized()),
            ("top", Vector((0.0, -0.22, 0.975)).normalized()),
        ]

        with tempfile.TemporaryDirectory(prefix="pcagent_multiview_") as tmp_dir:
            tile_paths: List[str] = []
            for label, direction in directions:
                _aim_object_at(cam_obj, center + direction * dist, center)
                tile_file = os.path.join(tmp_dir, f"view_{label}.png")
                scene.render.filepath = tile_file
                bpy.ops.render.render(write_still=True)
                tile_paths.append(tile_file)

            stitched_path = stitch_images_2x2(tile_paths, out_path)
            return stitched_path, device_info
    finally:
        scene.camera = orig_cam
        scene.render.resolution_x = orig_res_x
        scene.render.resolution_y = orig_res_y
        scene.render.filepath = orig_filepath
        try:
            scene.cycles.samples = orig_samples
        except Exception:
            pass
        _remove_objects(temp_objs)


def export_scene_glb(out_path: str, exclude_backdrop: bool = True) -> str:
    abs_out = _ensure_parent_dir(out_path)
    backdrop = bpy.data.objects.get(BACKDROP_OBJECT_NAME) if exclude_backdrop else None
    prev_selected: List[Any] = []
    use_selection = False

    if backdrop is not None:
        use_selection = True
        for obj in bpy.context.scene.objects:
            try:
                if obj.select_get():
                    prev_selected.append(obj)
                obj.select_set(obj.name != BACKDROP_OBJECT_NAME)
            except Exception:
                pass

    try:
        kwargs: Dict[str, Any] = {
            "filepath": abs_out,
            "export_format": "GLB",
            "export_apply": True,
            "export_yup": True,
            "export_materials": "EXPORT",
            "use_selection": use_selection,
        }
        try:
            bpy.ops.export_scene.gltf(**kwargs)
        except TypeError:
            bpy.ops.export_scene.gltf(
                filepath=abs_out,
                export_format="GLB",
                use_selection=use_selection,
            )
    finally:
        if backdrop is not None:
            for obj in bpy.context.scene.objects:
                try:
                    obj.select_set(obj in prev_selected)
                except Exception:
                    pass

    return abs_out


def _execute_user_script(script_path: str) -> None:
    abs_script = os.path.abspath(script_path)
    if not os.path.isfile(abs_script):
        raise FileNotFoundError(f"User bpy script not found: {abs_script}")
    script_dir = os.path.dirname(abs_script)
    added_sys_path = False
    if script_dir and script_dir not in sys.path:
        sys.path.insert(0, script_dir)
        added_sys_path = True
    try:
        runpy.run_path(abs_script, run_name="__main__")
    finally:
        if added_sys_path:
            try:
                sys.path.remove(script_dir)
            except ValueError:
                pass


def _clear_scene_objects(scene: Any) -> None:
    objs = list(scene.objects)
    _remove_objects(objs)


def _create_fabric_material(name: str = "NedoFabricMat") -> Any:
    mat = bpy.data.materials.new(name=name)
    try:
        mat.use_nodes = True
    except Exception:
        pass
    nt = mat.node_tree
    bsdf = None
    for node in nt.nodes:
        if node.type == "BSDF_PRINCIPLED":
            bsdf = node
            break
    if bsdf is None:
        nt.nodes.clear()
        bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
        out = nt.nodes.new("ShaderNodeOutputMaterial")
        nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])

    # Warm woven terracotta-linen studio fabric that shows folds cleanly under AgX
    _set_bsdf_input(bsdf, ("Base Color",), (0.74, 0.39, 0.27, 1.0))
    _set_bsdf_input(bsdf, ("Metallic",), 0.0)
    _set_bsdf_input(bsdf, ("Roughness",), 0.80)
    _set_bsdf_input(bsdf, ("Specular IOR Level", "Specular"), 0.22)
    _set_bsdf_input(bsdf, ("Sheen Weight", "Sheen"), 0.65)
    _set_bsdf_input(bsdf, ("Sheen Roughness",), 0.45)

    try:
        tex_coord = nt.nodes.new("ShaderNodeTexCoord")
        noise = nt.nodes.new("ShaderNodeTexNoise")
        noise.inputs["Scale"].default_value = 90.0
        noise.inputs["Detail"].default_value = 6.0
        noise.inputs["Roughness"].default_value = 0.65
        bump = nt.nodes.new("ShaderNodeBump")
        bump.inputs["Strength"].default_value = 0.06
        bump.inputs["Distance"].default_value = 0.002
        nt.links.new(tex_coord.outputs["Object"], noise.inputs["Vector"])
        nt.links.new(noise.outputs["Fac"], bump.inputs["Height"])
        if "Normal" in bsdf.inputs:
            nt.links.new(bump.outputs["Normal"], bsdf.inputs["Normal"])
    except Exception:
        pass

    return mat


def _create_matte_collider_material(name: str = "NedoColliderMat") -> Any:
    mat = bpy.data.materials.new(name=name)
    try:
        mat.use_nodes = True
    except Exception:
        pass
    nt = mat.node_tree
    bsdf = next((n for n in nt.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is not None:
        _set_bsdf_input(bsdf, ("Base Color",), (0.14, 0.16, 0.19, 1.0))
        _set_bsdf_input(bsdf, ("Metallic",), 0.15)
        _set_bsdf_input(bsdf, ("Roughness",), 0.52)
        _set_bsdf_input(bsdf, ("Specular IOR Level", "Specular"), 0.45)
    return mat


def _create_studio_backdrop(scene: Any, center: Vector, radius: float, floor_z: float) -> Any:
    """Create a dark matte curved studio cyclorama beneath floor_z for clean studio shadows."""
    half_w = max(radius * 5.0, 2.5)
    front_y = center.y - max(radius * 4.5, 2.0)
    back_y = center.y + max(radius * 3.0, 1.5)
    curve_r = max(radius * 1.6, 0.8)
    top_z = floor_z + max(radius * 5.5, 2.5)

    profile: List[Tuple[float, float]] = [(front_y, floor_z), (back_y, floor_z)]
    n_arc = 10
    for i in range(1, n_arc + 1):
        theta = (math.pi * 0.5) * (i / float(n_arc))
        py = back_y + curve_r * math.sin(theta)
        pz = floor_z + curve_r * (1.0 - math.cos(theta))
        profile.append((py, pz))
    profile.append((back_y + curve_r, top_z))

    verts: List[Tuple[float, float, float]] = []
    faces: List[Tuple[int, int, int, int]] = []
    for py, pz in profile:
        verts.append((center.x - half_w, py, pz))
        verts.append((center.x + half_w, py, pz))
    for i in range(len(profile) - 1):
        i0 = i * 2
        faces.append((i0, i0 + 1, i0 + 3, i0 + 2))

    mesh = bpy.data.meshes.new(BACKDROP_OBJECT_NAME)
    mesh.from_pydata(verts, [], faces)
    if len(mesh.polygons) > 0:
        mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))
    mesh.update()

    obj = bpy.data.objects.new(BACKDROP_OBJECT_NAME, mesh)
    scene.collection.objects.link(obj)

    mat = bpy.data.materials.new(name="PCAGENT_BackdropMat")
    try:
        mat.use_nodes = True
    except Exception:
        pass
    bsdf = next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
    if bsdf is not None:
        _set_bsdf_input(bsdf, ("Base Color",), (0.045, 0.05, 0.06, 1.0))
        _set_bsdf_input(bsdf, ("Roughness",), 0.88)
        _set_bsdf_input(bsdf, ("Specular IOR Level", "Specular"), 0.15)
    obj.data.materials.append(mat)
    return obj


def _pick_npz_array(npz: Any, candidate_keys: Sequence[str]) -> Optional[np.ndarray]:
    for key in candidate_keys:
        if key in npz.files:
            return np.asarray(npz[key])
    return None


def _build_mesh_object(scene: Any, name: str, verts_zup: np.ndarray, faces: np.ndarray, material: Any) -> Tuple[Any, Any]:
    mesh = bpy.data.meshes.new(name)
    mesh.from_pydata(verts_zup.tolist(), [], faces.astype(np.int32).tolist())
    if len(mesh.polygons) > 0:
        mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))
    mesh.update()

    obj = bpy.data.objects.new(name, mesh)
    scene.collection.objects.link(obj)
    if material is not None:
        obj.data.materials.append(material)
    return obj, mesh


# ---------------------------------------------------------------------------
# Subcommand Handlers
# ---------------------------------------------------------------------------


def cmd_env_report(args: argparse.Namespace) -> int:
    backends, gpus = probe_cycles_backends()
    payload: Dict[str, Any] = {
        "ok": True,
        "blender_version": str(getattr(bpy.app, "version_string", "unknown")),
        "blender_version_tuple": list(getattr(bpy.app, "version", ())),
        "python_version": sys.version.split()[0],
        "cycles_backends": backends,
        "gpus": gpus,
        "ffmpeg_path": shutil.which("ffmpeg"),
    }
    if args.out:
        _write_json(args.out, payload)
    print(json.dumps(payload, ensure_ascii=False))
    return 0


def cmd_run_script(args: argparse.Namespace) -> int:
    out_dir = os.path.abspath(args.out_dir) if args.out_dir else None
    if out_dir:
        os.makedirs(out_dir, exist_ok=True)

    _execute_user_script(args.script)

    scene = bpy.context.scene
    res_x, res_y = parse_resolution(args.res)
    device_info = configure_cycles_gpu(
        scene,
        device_preference=args.device,
        samples=args.samples,
        res_x=res_x,
        res_y=res_y,
    )

    outputs: Dict[str, str] = {}
    qa = collect_qa_report(scene, device_info)

    if args.render_out:
        _, auto_notes = ensure_camera_and_lighting(scene)
        for note in auto_notes:
            if note not in qa["warnings"]:
                qa["warnings"].append(note)
        abs_render = _ensure_parent_dir(args.render_out)
        scene.render.filepath = abs_render
        bpy.ops.render.render(write_still=True)
        outputs["render_cycles"] = abs_render

    if args.multiview_out:
        stitched, _ = render_review_multiview(
            scene,
            args.multiview_out,
            samples=max(16, min(args.samples, 48)),
            tile_res=512,
            device_preference=args.device,
        )
        outputs["qa_multiview"] = stitched

    if args.export_glb:
        outputs["scene_glb"] = export_scene_glb(args.export_glb)

    if args.save_blend:
        abs_blend = _ensure_parent_dir(args.save_blend)
        bpy.ops.wm.save_as_mainfile(filepath=abs_blend)
        outputs["scene_blend"] = abs_blend

    if args.qa_out:
        outputs["qa_report"] = _write_json(args.qa_out, qa)

    result = {
        "ok": True,
        "action": "run_script",
        "blender_version": str(getattr(bpy.app, "version_string", "unknown")),
        "render_engine": device_info["engine"],
        "device": device_info["backend"],
        "device_info": device_info,
        "samples": int(args.samples),
        "resolution": [res_x, res_y],
        "outputs": outputs,
        "qa": qa,
    }
    if out_dir:
        _write_json(os.path.join(out_dir, "result.json"), result)
    print(json.dumps(result, ensure_ascii=False))
    return 0


def cmd_qa_check(args: argparse.Namespace) -> int:
    if args.script:
        _execute_user_script(args.script)

    scene = bpy.context.scene
    qa = collect_qa_report(scene)
    abs_qa = _write_json(args.out, qa)

    result = {
        "ok": True,
        "action": "scene_qa",
        "blender_version": str(getattr(bpy.app, "version_string", "unknown")),
        "render_engine": qa.get("renderEngine", "CYCLES"),
        "device": qa.get("device", "CPU"),
        "outputs": {"qa_report": abs_qa},
        "qa": qa,
    }
    if args.out_dir:
        _write_json(os.path.join(os.path.abspath(args.out_dir), "result.json"), result)
    print(json.dumps(result, ensure_ascii=False))
    return 0


def cmd_review_shots(args: argparse.Namespace) -> int:
    if args.script:
        _execute_user_script(args.script)

    scene = bpy.context.scene
    outputs: Dict[str, str] = {}
    stitched, device_info = render_review_multiview(
        scene,
        args.out,
        samples=args.samples,
        tile_res=args.tile_res,
        device_preference=args.device,
    )
    outputs["qa_multiview"] = stitched

    if args.render_out:
        hero_w, hero_h = parse_resolution(args.hero_res)
        configure_cycles_gpu(
            scene,
            device_preference=args.device,
            samples=max(args.samples, 48),
            res_x=hero_w,
            res_y=hero_h,
        )
        ensure_camera_and_lighting(scene)
        abs_hero = _ensure_parent_dir(args.render_out)
        scene.render.filepath = abs_hero
        bpy.ops.render.render(write_still=True)
        outputs["render_cycles"] = abs_hero

    qa = collect_qa_report(scene, device_info)
    if args.qa_out:
        outputs["qa_report"] = _write_json(args.qa_out, qa)

    result = {
        "ok": True,
        "action": "render_views",
        "blender_version": str(getattr(bpy.app, "version_string", "unknown")),
        "render_engine": device_info["engine"],
        "device": device_info["backend"],
        "device_info": device_info,
        "samples": int(args.samples),
        "resolution": [int(args.tile_res) * 2, int(args.tile_res) * 2],
        "outputs": outputs,
        "qa": qa,
    }
    if args.out_dir:
        _write_json(os.path.join(os.path.abspath(args.out_dir), "result.json"), result)
    print(json.dumps(result, ensure_ascii=False))
    return 0


def cmd_render_cycles(args: argparse.Namespace) -> int:
    if args.script:
        _execute_user_script(args.script)

    scene = bpy.context.scene
    res_x, res_y = parse_resolution(args.res)
    device_info = configure_cycles_gpu(
        scene,
        device_preference=args.device,
        samples=args.samples,
        res_x=res_x,
        res_y=res_y,
    )
    ensure_camera_and_lighting(scene)

    abs_out = _ensure_parent_dir(args.out)
    scene.render.filepath = abs_out
    bpy.ops.render.render(write_still=True)

    qa = collect_qa_report(scene, device_info)
    outputs: Dict[str, str] = {"render_cycles": abs_out}
    if args.qa_out:
        outputs["qa_report"] = _write_json(args.qa_out, qa)

    result = {
        "ok": True,
        "action": "render_cycles",
        "blender_version": str(getattr(bpy.app, "version_string", "unknown")),
        "render_engine": device_info["engine"],
        "device": device_info["backend"],
        "device_info": device_info,
        "samples": int(args.samples),
        "resolution": [res_x, res_y],
        "outputs": outputs,
        "qa": qa,
    }
    if args.out_dir:
        _write_json(os.path.join(os.path.abspath(args.out_dir), "result.json"), result)
    print(json.dumps(result, ensure_ascii=False))
    return 0


def cmd_export_glb(args: argparse.Namespace) -> int:
    if args.script:
        _execute_user_script(args.script)

    scene = bpy.context.scene
    outputs: Dict[str, str] = {}
    outputs["scene_glb"] = export_scene_glb(args.out)

    device_info: Optional[Dict[str, Any]] = None
    if args.render_out:
        res_x, res_y = parse_resolution(args.res)
        device_info = configure_cycles_gpu(
            scene,
            device_preference=args.device,
            samples=args.samples,
            res_x=res_x,
            res_y=res_y,
        )
        ensure_camera_and_lighting(scene)
        abs_render = _ensure_parent_dir(args.render_out)
        scene.render.filepath = abs_render
        bpy.ops.render.render(write_still=True)
        outputs["render_cycles"] = abs_render

    if args.multiview_out:
        stitched, mv_info = render_review_multiview(
            scene,
            args.multiview_out,
            samples=max(16, min(args.samples, 48)),
            tile_res=512,
            device_preference=args.device,
        )
        outputs["qa_multiview"] = stitched
        if device_info is None:
            device_info = mv_info

    qa = collect_qa_report(scene, device_info)
    if args.qa_out:
        outputs["qa_report"] = _write_json(args.qa_out, qa)

    result = {
        "ok": True,
        "action": "export_asset",
        "blender_version": str(getattr(bpy.app, "version_string", "unknown")),
        "render_engine": (device_info or {}).get("engine", qa.get("renderEngine", "CYCLES")),
        "device": (device_info or {}).get("backend", qa.get("device", "CPU")),
        "outputs": outputs,
        "qa": qa,
    }
    if args.out_dir:
        _write_json(os.path.join(os.path.abspath(args.out_dir), "result.json"), result)
    print(json.dumps(result, ensure_ascii=False))
    return 0


def cmd_render_nedo_rollout(args: argparse.Namespace) -> int:
    out_dir = os.path.abspath(args.out_dir)
    os.makedirs(out_dir, exist_ok=True)
    npz_path = os.path.abspath(args.npz)
    if not os.path.isfile(npz_path):
        raise FileNotFoundError(f"NeDO rollout NPZ not found: {npz_path}")

    with np.load(npz_path, allow_pickle=False) as data:
        npz_keys = list(data.files)
        raw_pos = _pick_npz_array(data, ("positions", "pos", "cloth_pos", "x", "vertices", "verts"))
        raw_faces = _pick_npz_array(data, ("faces", "triangles", "f", "tris", "cloth_faces"))
        raw_body_pos = _pick_npz_array(
            data, ("body_positions", "body_pos", "collider_positions", "obstacle_positions")
        )
        raw_body_faces = _pick_npz_array(
            data, ("body_faces", "body_triangles", "collider_faces", "obstacle_faces")
        )

    if raw_pos is None or raw_faces is None:
        raise ValueError(
            f"rollout.npz missing required cloth position/face keys (found keys: {npz_keys})"
        )

    if raw_pos.ndim == 2:
        raw_pos = raw_pos[None, :, :]
    if raw_pos.ndim != 3 or raw_pos.shape[-1] != 3:
        raise ValueError(f"Expected cloth positions of shape (T, N, 3), got {raw_pos.shape}")

    if raw_faces.ndim == 3:
        raw_faces = raw_faces[0]
    if raw_faces.ndim != 2 or raw_faces.shape[-1] < 3:
        raise ValueError(f"Expected faces of shape (F, 3), got {raw_faces.shape}")

    num_frames = int(raw_pos.shape[0])
    cloth_zup = nedo_yup_to_blender_zup(raw_pos)

    body_zup: Optional[np.ndarray] = None
    body_faces: Optional[np.ndarray] = None
    if raw_body_pos is not None and raw_body_faces is not None:
        if raw_body_pos.ndim == 2:
            raw_body_pos = raw_body_pos[None, :, :]
        if raw_body_faces.ndim == 3:
            raw_body_faces = raw_body_faces[0]
        if raw_body_pos.ndim == 3 and raw_body_pos.shape[-1] == 3 and raw_body_faces.ndim == 2:
            body_zup = nedo_yup_to_blender_zup(raw_body_pos)
            body_faces = raw_body_faces[:, :3].astype(np.int32)

    req_frame = int(args.frame)
    frame_idx = (num_frames + req_frame) if req_frame < 0 else req_frame
    frame_idx = max(0, min(num_frames - 1, frame_idx))

    scene = bpy.context.scene
    _clear_scene_objects(scene)

    fabric_mat = _create_fabric_material("NedoFabricMat")
    cloth_obj, cloth_mesh = _build_mesh_object(
        scene,
        "NedoCloth",
        cloth_zup[frame_idx],
        raw_faces[:, :3],
        fabric_mat,
    )
    solidify = cloth_obj.modifiers.new(name="ClothThickness", type="SOLIDIFY")
    solidify.thickness = 0.002
    solidify.offset = 0.0

    body_obj = None
    body_mesh = None
    if body_zup is not None and body_faces is not None:
        body_frame_idx = min(frame_idx, body_zup.shape[0] - 1)
        collider_mat = _create_matte_collider_material("NedoColliderMat")
        body_obj, body_mesh = _build_mesh_object(
            scene,
            "NedoCollider",
            body_zup[body_frame_idx],
            body_faces,
            collider_mat,
        )

    # Frame hero camera & lights tightly on the cloth subject (not a huge 4m ground collider slab!)
    cloth_frame_pts = cloth_zup[frame_idx].reshape(-1, 3)
    finite_cloth = cloth_frame_pts[np.all(np.isfinite(cloth_frame_pts), axis=-1)]
    if finite_cloth.shape[0] > 0:
        min_xyz = finite_cloth.min(axis=0)
        max_xyz = finite_cloth.max(axis=0)
        center = Vector(((min_xyz + max_xyz) * 0.5).tolist())
        radius = max(float(np.linalg.norm(max_xyz - min_xyz)) * 0.5, 0.08)
        floor_z = float(min_xyz[2]) - 0.006
    else:
        center = Vector((0.0, 0.0, 0.0))
        radius = 0.5
        floor_z = -0.01

    multiview_excludes: List[str] = []
    if body_zup is not None and body_obj is not None:
        body_pts = body_zup[min(frame_idx, body_zup.shape[0] - 1)].reshape(-1, 3)
        finite_body = body_pts[np.all(np.isfinite(body_pts), axis=-1)]
        if finite_body.shape[0] > 0:
            b_min = finite_body.min(axis=0)
            b_max = finite_body.max(axis=0)
            b_span = float(np.linalg.norm(b_max - b_min)) * 0.5
            if b_span > radius * 2.5:
                # Oversized ground plane collider: keep visible for grounding shadows, but exclude from camera framing
                multiview_excludes.append("NedoCollider")
                floor_z = float(b_min[2]) - 0.005

    solidify.thickness = max(0.0012, min(0.004, radius * 0.012))

    _create_studio_backdrop(scene, center, max(radius * 2.5, 0.6), floor_z)
    _create_studio_lights(scene, center, radius, prefix="PCAGENT")
    _ensure_world_background(scene, (0.025, 0.028, 0.036, 1.0), strength=0.45)

    cam_data = bpy.data.cameras.new(name="PCAGENT_StudioCamera")
    cam_data.lens = 55.0
    cam_data.clip_start = max(0.001, min(0.01, radius * 0.01))
    cam_data.clip_end = max(1000.0, radius * 80.0)
    cam_obj = bpy.data.objects.new(name="PCAGENT_StudioCamera", object_data=cam_data)
    scene.collection.objects.link(cam_obj)
    fov = 2.0 * math.atan(cam_data.sensor_width / (2.0 * cam_data.lens))
    dist = max(radius / max(math.sin(fov * 0.5), 0.15) * 1.28, radius * 2.2)
    cam_dir = Vector((0.28, -0.92, 0.28)).normalized()
    _aim_object_at(cam_obj, center + cam_dir * dist, center)
    scene.camera = cam_obj

    res_x, res_y = parse_resolution(args.res)
    device_info = configure_cycles_gpu(
        scene,
        device_preference=args.device,
        samples=args.samples,
        res_x=res_x,
        res_y=res_y,
    )

    outputs: Dict[str, str] = {}

    render_path = os.path.join(out_dir, "render_cycles.png")
    scene.render.filepath = render_path
    bpy.ops.render.render(write_still=True)
    outputs["render_cycles"] = render_path

    multiview_target = args.multiview_out or os.path.join(out_dir, "qa_multiview.png")
    stitched, _ = render_review_multiview(
        scene,
        multiview_target,
        samples=max(16, min(args.samples, 48)),
        tile_res=512,
        device_preference=args.device,
        exclude_names=multiview_excludes,
    )
    outputs["qa_multiview"] = stitched

    glb_target = args.export_glb or os.path.join(out_dir, "scene.glb")
    outputs["scene_glb"] = export_scene_glb(glb_target, exclude_backdrop=True)

    if args.save_blend:
        abs_blend = _ensure_parent_dir(args.save_blend)
        bpy.ops.wm.save_as_mainfile(filepath=abs_blend)
        outputs["scene_blend"] = abs_blend

    qa = collect_qa_report(scene, device_info)
    qa_target = args.qa_out or os.path.join(out_dir, "qa_report.json")
    outputs["qa_report"] = _write_json(qa_target, qa)

    ffmpeg_bin = shutil.which("ffmpeg")
    video_warning: Optional[str] = None
    if args.render_video and num_frames > 1:
        if ffmpeg_bin is None:
            video_warning = "ffmpeg not found on PATH; skipped MP4 encoding."
            qa["warnings"].append(video_warning)
            _write_json(qa_target, qa)
        else:
            # Re-apply render settings after multiview pass
            configure_cycles_gpu(
                scene,
                device_preference=args.device,
                samples=max(16, min(args.samples, 48)),
                res_x=res_x,
                res_y=res_y,
            )
            scene.camera = cam_obj
            with tempfile.TemporaryDirectory(prefix="pcagent_frames_") as frames_dir:
                for f_idx in range(num_frames):
                    flat_cloth = np.ascontiguousarray(cloth_zup[f_idx], dtype=np.float32).ravel()
                    cloth_mesh.vertices.foreach_set("co", flat_cloth)
                    cloth_mesh.update()
                    if body_mesh is not None and body_zup is not None and body_zup.shape[0] > 1:
                        b_idx = min(f_idx, body_zup.shape[0] - 1)
                        flat_body = np.ascontiguousarray(body_zup[b_idx], dtype=np.float32).ravel()
                        body_mesh.vertices.foreach_set("co", flat_body)
                        body_mesh.update()
                    frame_png = os.path.join(frames_dir, f"frame_{f_idx:04d}.png")
                    scene.render.filepath = frame_png
                    bpy.ops.render.render(write_still=True)

                mp4_out = os.path.join(out_dir, "rollout_cycles.mp4")
                ff_cmd = [
                    ffmpeg_bin,
                    "-y",
                    "-framerate",
                    str(max(1, int(args.fps))),
                    "-i",
                    os.path.join(frames_dir, "frame_%04d.png"),
                    "-c:v",
                    "libx264",
                    "-preset",
                    "fast",
                    "-crf",
                    "18",
                    "-pix_fmt",
                    "yuv420p",
                    "-movflags",
                    "+faststart",
                    mp4_out,
                ]
                proc = subprocess.run(ff_cmd, capture_output=True, text=True)
                if proc.returncode == 0 and os.path.isfile(mp4_out):
                    outputs["rollout_mp4"] = mp4_out
                else:
                    video_warning = f"ffmpeg exited {proc.returncode}: {proc.stderr.strip()[:400]}"
                    qa["warnings"].append(video_warning)
                    _write_json(qa_target, qa)

    result: Dict[str, Any] = {
        "ok": True,
        "action": "render_nedo_rollout",
        "blender_version": str(getattr(bpy.app, "version_string", "unknown")),
        "render_engine": device_info["engine"],
        "device": device_info["backend"],
        "device_info": device_info,
        "samples": int(args.samples),
        "resolution": [res_x, res_y],
        "frame_count": num_frames,
        "rendered_frame": frame_idx,
        "coordinate_transform": "nedo_yup_to_blender_zup:(x,-z,y)",
        "outputs": outputs,
        "qa": qa,
    }
    if video_warning:
        result["video_warning"] = video_warning

    _write_json(os.path.join(out_dir, "result.json"), result)
    print(json.dumps(result, ensure_ascii=False))
    return 0


# ---------------------------------------------------------------------------
# CLI Entrypoint
# ---------------------------------------------------------------------------


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="pcagent_blender_tools.py",
        description="PCAgent headless Blender 5.2 LTS studio automation CLI.",
    )
    sub = parser.add_subparsers(dest="subcommand", required=True)

    p_env = sub.add_parser("env_report", help="Inspect Blender/Cycles GPU environment.")
    p_env.add_argument("--out", default=None, help="Optional JSON output path.")

    p_run = sub.add_parser("run_script", help="Execute a user bpy script and capture outputs.")
    p_run.add_argument("--script", required=True, help="Path to user Python/bpy script.")
    p_run.add_argument("--out-dir", default=None, help="Output directory for result.json.")
    p_run.add_argument("--save-blend", default=None, help="Optional .blend save path.")
    p_run.add_argument("--render-out", default=None, help="Optional primary Cycles PNG path.")
    p_run.add_argument("--multiview-out", default=None, help="Optional 2x2 QA multiview PNG path.")
    p_run.add_argument("--export-glb", default=None, help="Optional GLB export path.")
    p_run.add_argument("--qa-out", default=None, help="Optional QA report JSON path.")
    p_run.add_argument("--samples", type=int, default=64)
    p_run.add_argument("--res", default="1024x1024")
    p_run.add_argument("--device", default="OPTIX", choices=["OPTIX", "CUDA", "CPU"])

    p_qa = sub.add_parser("qa_check", help="Run structural & framing QA audit on active scene.")
    p_qa.add_argument("--out", required=True, help="QA report JSON output path.")
    p_qa.add_argument("--script", default=None, help="Optional bpy script to run before QA.")
    p_qa.add_argument("--out-dir", default=None, help="Optional directory for result.json.")

    p_rev = sub.add_parser("review_shots", help="Render 4-view 2x2 contact sheet PNG.")
    p_rev.add_argument("--out", required=True, help="Output path for 2x2 contact sheet PNG.")
    p_rev.add_argument("--script", default=None, help="Optional bpy script to run before rendering.")
    p_rev.add_argument("--samples", type=int, default=32)
    p_rev.add_argument("--tile-res", type=int, default=512)
    p_rev.add_argument("--device", default="OPTIX", choices=["OPTIX", "CUDA", "CPU"])
    p_rev.add_argument("--render-out", default=None, help="Optional hero Cycles render PNG path.")
    p_rev.add_argument("--hero-res", default="1024x1024")
    p_rev.add_argument("--qa-out", default=None, help="Optional QA report JSON path.")
    p_rev.add_argument("--out-dir", default=None, help="Optional directory for result.json.")

    p_rc = sub.add_parser("render_cycles", help="Configure Cycles GPU + AgX and render PNG.")
    p_rc.add_argument("--out", required=True, help="Output PNG path.")
    p_rc.add_argument("--script", default=None, help="Optional bpy script to run before rendering.")
    p_rc.add_argument("--samples", type=int, default=96)
    p_rc.add_argument("--res", default="1280x720")
    p_rc.add_argument("--device", default="OPTIX", choices=["OPTIX", "CUDA", "CPU"])
    p_rc.add_argument("--qa-out", default=None, help="Optional QA report JSON path.")
    p_rc.add_argument("--out-dir", default=None, help="Optional directory for result.json.")

    p_glb = sub.add_parser("export_glb", help="Export glTF 2.0 binary (.glb).")
    p_glb.add_argument("--out", required=True, help="Output .glb path.")
    p_glb.add_argument("--script", default=None, help="Optional bpy script to run before exporting.")
    p_glb.add_argument("--render-out", default=None, help="Optional Cycles PNG render path.")
    p_glb.add_argument("--multiview-out", default=None, help="Optional 2x2 multiview PNG path.")
    p_glb.add_argument("--qa-out", default=None, help="Optional QA report JSON path.")
    p_glb.add_argument("--samples", type=int, default=64)
    p_glb.add_argument("--res", default="1024x1024")
    p_glb.add_argument("--device", default="OPTIX", choices=["OPTIX", "CUDA", "CPU"])
    p_glb.add_argument("--out-dir", default=None, help="Optional directory for result.json.")

    p_nedo = sub.add_parser("render_nedo_rollout", help="Render NeDO rollout.npz in Cycles studio.")
    p_nedo.add_argument("--npz", required=True, help="Path to NeDO rollout.npz.")
    p_nedo.add_argument("--out-dir", required=True, help="Directory for rendered studio outputs.")
    p_nedo.add_argument("--frame", type=int, default=-1, help="Keyframe index (default -1 = last frame).")
    p_nedo.add_argument("--samples", type=int, default=64)
    p_nedo.add_argument("--res", default="1280x720")
    p_nedo.add_argument("--render-video", action="store_true", help="Render full MP4 rollout via ffmpeg.")
    p_nedo.add_argument("--fps", type=int, default=24)
    p_nedo.add_argument("--export-glb", default=None, help="Optional explicit .glb path.")
    p_nedo.add_argument("--multiview-out", default=None, help="Optional explicit 2x2 PNG path.")
    p_nedo.add_argument("--qa-out", default=None, help="Optional explicit QA JSON path.")
    p_nedo.add_argument("--save-blend", default=None, help="Optional .blend save path.")
    p_nedo.add_argument("--device", default="OPTIX", choices=["OPTIX", "CUDA", "CPU"])

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    if argv is None:
        if "--" in sys.argv:
            raw_args = sys.argv[sys.argv.index("--") + 1 :]
        else:
            raw_args = []
    else:
        raw_args = list(argv)

    parser = build_parser()
    args = parser.parse_args(raw_args)

    dispatch = {
        "env_report": cmd_env_report,
        "run_script": cmd_run_script,
        "qa_check": cmd_qa_check,
        "review_shots": cmd_review_shots,
        "render_cycles": cmd_render_cycles,
        "export_glb": cmd_export_glb,
        "render_nedo_rollout": cmd_render_nedo_rollout,
    }

    try:
        return dispatch[args.subcommand](args)
    except Exception as exc:
        err_payload = {
            "ok": False,
            "action": args.subcommand,
            "error": f"{type(exc).__name__}: {exc}",
            "traceback": traceback.format_exc(),
        }
        out_dir = getattr(args, "out_dir", None)
        if out_dir:
            try:
                _write_json(os.path.join(os.path.abspath(out_dir), "result.json"), err_payload)
            except Exception:
                pass
        sys.stderr.write(err_payload["traceback"])
        print(json.dumps(err_payload, ensure_ascii=False))
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
