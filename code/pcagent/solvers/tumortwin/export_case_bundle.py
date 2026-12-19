#!/usr/bin/env python3
"""Out-of-process TumorTwin showcase bundle exporter for PCAgent (MIT).

Runs exclusively inside an isolated remote `tumortwin` environment on a Compute Target.
No TumorTwin source code is vendored here; the upstream `tumortwin` package
(UT Austin Research License, academic-only / non-commercial) is imported at runtime.

Outputs a compact, read-only, Web-consumable showcase bundle:
  - manifest.json
  - slices/base/{axial,sagittal,coronal}/s_XXX.png
  - slices/vXX/{axial,sagittal,coronal}/s_XXX.png  (RGBA cellularity heatmap + ROI contour)
  - meshes/brain_shell.glb
  - meshes/tumor_roi_vXX.glb
  - meshes/tumor_pred_vXX.glb
"""

from __future__ import annotations

import argparse
import copy
import json
import math
import struct
import time
from datetime import datetime, timedelta
from pathlib import Path
from typing import Any

import nibabel as nib
import numpy as np
from matplotlib import colormaps
from PIL import Image
from scipy import ndimage
from skimage.measure import marching_cubes

LICENSE_INFO = {
    "spdxOrName": "UT Austin Research License (TumorTwin)",
    "usageRestriction": "academic-only",
    "source": "https://github.com/OncologyModelingGroup/TumorTwin",
}

DISCLAIMER_TEXT = (
    "仅限科研与教学展示，不可用于临床诊断或治疗决策。"
    "样例 HGG_demo_001 为公开脱敏合成/演示数据，底层求解器 TumorTwin 仅限学术非商用。"
)


def parse_iso_date(value: str) -> datetime:
    return datetime.fromisoformat(value.replace("Z", "+00:00")).replace(tzinfo=None)


def compute_smooth_normals(verts: np.ndarray, faces: np.ndarray) -> np.ndarray:
    normals = np.zeros_like(verts, dtype=np.float32)
    v0 = verts[faces[:, 0]]
    v1 = verts[faces[:, 1]]
    v2 = verts[faces[:, 2]]
    fn = np.cross(v1 - v0, v2 - v0)
    np.add.at(normals, faces[:, 0], fn)
    np.add.at(normals, faces[:, 1], fn)
    np.add.at(normals, faces[:, 2], fn)
    lens = np.linalg.norm(normals, axis=1, keepdims=True)
    normals = np.divide(normals, lens, out=np.zeros_like(normals), where=lens > 1e-8)
    return normals.astype(np.float32)


def write_glb(
    out_path: Path,
    verts: np.ndarray,
    faces: np.ndarray,
    rgba: tuple[float, float, float, float] = (0.85, 0.85, 0.88, 1.0),
    roughness: float = 0.45,
    metalness: float = 0.05,
    double_sided: bool = True,
) -> dict[str, int]:
    """Write a minimal valid binary glTF 2.0 (.glb) mesh with zero extra dependencies."""
    verts = np.ascontiguousarray(verts, dtype=np.float32)
    faces = np.ascontiguousarray(faces, dtype=np.uint32)
    normals = np.ascontiguousarray(compute_smooth_normals(verts, faces), dtype=np.float32)

    use_u16 = verts.shape[0] < 65535
    if use_u16:
        idx_arr = np.ascontiguousarray(faces.ravel(), dtype=np.uint16)
        idx_comp_type = 5123  # UNSIGNED_SHORT
    else:
        idx_arr = np.ascontiguousarray(faces.ravel(), dtype=np.uint32)
        idx_comp_type = 5125  # UNSIGNED_INT

    pos_bytes = verts.tobytes()
    nrm_bytes = normals.tobytes()
    idx_bytes = idx_arr.tobytes()

    def pad4(data: bytes, fill: bytes = b"\x00") -> bytes:
        rem = len(data) % 4
        return data if rem == 0 else data + fill * (4 - rem)

    pos_off = 0
    pos_padded = pad4(pos_bytes)
    nrm_off = len(pos_padded)
    nrm_padded = pad4(nrm_bytes)
    idx_off = nrm_off + len(nrm_padded)
    idx_padded = pad4(idx_bytes)
    bin_chunk = pos_padded + nrm_padded + idx_padded

    alpha_mode = "BLEND" if rgba[3] < 0.99 else "OPAQUE"
    gltf: dict[str, Any] = {
        "asset": {"version": "2.0", "generator": "PCAgent TumorTwinCaseExporter"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0, "name": out_path.stem}],
        "materials": [
            {
                "name": f"{out_path.stem}_mat",
                "doubleSided": double_sided,
                "alphaMode": alpha_mode,
                "pbrMetallicRoughness": {
                    "baseColorFactor": [float(c) for c in rgba],
                    "metallicFactor": float(metalness),
                    "roughnessFactor": float(roughness),
                },
            }
        ],
        "meshes": [
            {
                "name": out_path.stem,
                "primitives": [
                    {
                        "attributes": {"POSITION": 0, "NORMAL": 1},
                        "indices": 2,
                        "material": 0,
                        "mode": 4,
                    }
                ],
            }
        ],
        "buffers": [{"byteLength": len(bin_chunk)}],
        "bufferViews": [
            {"buffer": 0, "byteOffset": pos_off, "byteLength": len(pos_bytes), "target": 34962},
            {"buffer": 0, "byteOffset": nrm_off, "byteLength": len(nrm_bytes), "target": 34962},
            {"buffer": 0, "byteOffset": idx_off, "byteLength": len(idx_bytes), "target": 34963},
        ],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": int(verts.shape[0]),
                "type": "VEC3",
                "min": [float(x) for x in verts.min(axis=0)],
                "max": [float(x) for x in verts.max(axis=0)],
            },
            {
                "bufferView": 1,
                "componentType": 5126,
                "count": int(normals.shape[0]),
                "type": "VEC3",
            },
            {
                "bufferView": 2,
                "componentType": idx_comp_type,
                "count": int(idx_arr.size),
                "type": "SCALAR",
                "min": [int(idx_arr.min())],
                "max": [int(idx_arr.max())],
            },
        ],
    }

    json_bytes = pad4(json.dumps(gltf, separators=(",", ":")).encode("utf-8"), b" ")
    total_len = 12 + 8 + len(json_bytes) + 8 + len(bin_chunk)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("wb") as f:
        f.write(struct.pack("<4sII", b"glTF", 2, total_len))
        f.write(struct.pack("<I4s", len(json_bytes), b"JSON"))
        f.write(json_bytes)
        f.write(struct.pack("<I4s", len(bin_chunk), b"BIN\x00"))
        f.write(bin_chunk)

    return {"vertices": int(verts.shape[0]), "faces": int(faces.shape[0])}


def extract_surface_glb(
    volume: np.ndarray,
    level: float,
    sigma: float,
    zooms: tuple[float, float, float],
    center_mm: np.ndarray,
    scale_mm: float,
    out_path: Path,
    rgba: tuple[float, float, float, float],
    roughness: float = 0.42,
    step_size: int = 1,
) -> dict[str, int] | None:
    vol = np.asarray(volume, dtype=np.float32)
    if sigma > 0:
        vol = ndimage.gaussian_filter(vol, sigma=sigma)
    # Pad by 1 voxel of zeros so surfaces touching the crop/volume edge close cleanly
    padded = np.pad(vol, 1, mode="constant", constant_values=0.0)
    if padded.max() <= level or padded.min() >= level:
        return None
    verts, faces, _, _ = marching_cubes(padded, level=level, spacing=zooms, step_size=step_size)
    # Remove the 1-voxel pad offset in mm
    verts = verts - np.array(zooms, dtype=np.float32)
    # Convert anatomical RAS-like (x, y, z) -> Three.js Y-up right-handed (x, z, -y)
    rel = (verts - center_mm) / scale_mm
    verts_yup = np.stack([rel[:, 0], rel[:, 2], -rel[:, 1]], axis=1).astype(np.float32)
    # Preserve outward winding under det=+1 rotation (x, z, -y)
    return write_glb(out_path, verts_yup, faces, rgba=rgba, roughness=roughness)


def pick_slice_indices(
    mask_1d: np.ndarray,
    total: int,
    target_count: int,
    anchor: int,
) -> tuple[list[int], int]:
    nz = np.flatnonzero(mask_1d)
    lo = int(nz[0]) if nz.size else 0
    hi = int(nz[-1]) if nz.size else total - 1
    span = hi - lo + 1
    if span <= target_count:
        idxs = list(range(lo, hi + 1))
    else:
        idxs = sorted({int(round(v)) for v in np.linspace(lo, hi, target_count)})
    anchor = max(0, min(total - 1, anchor))
    if anchor not in idxs:
        idxs.append(anchor)
        idxs.sort()
    default_pos = int(np.argmin([abs(i - anchor) for i in idxs]))
    return idxs, default_pos


def extract_2d(vol: np.ndarray, axis: int, idx: int) -> np.ndarray:
    """Return 2D slice oriented upright for display (row 0 = top)."""
    if axis == 2:  # axial: (x, y) -> transpose so y is vertical, flip so anterior up
        return np.flipud(vol[:, :, idx].T)
    if axis == 0:  # sagittal: (y, z) -> transpose so z is vertical, flip so superior up
        return np.flipud(vol[idx, :, :].T)
    # coronal: (x, z) -> transpose so z is vertical, flip so superior up
    return np.flipud(vol[:, idx, :].T)


def physical_target_size(shape: tuple[int, int, int], zooms: tuple[float, float, float], axis: int, px_per_mm: float = 2.0) -> tuple[int, int]:
    sx, sy, sz = shape[0] * zooms[0], shape[1] * zooms[1], shape[2] * zooms[2]
    if axis == 2:
        w, h = sx * px_per_mm, sy * px_per_mm
    elif axis == 0:
        w, h = sy * px_per_mm, sz * px_per_mm
    else:
        w, h = sx * px_per_mm, sz * px_per_mm
    return max(64, int(round(w))), max(64, int(round(h)))


def group_treatment_events(
    records: list[dict[str, Any]],
    t0: datetime,
    event_type: str,
    prefix: str,
    unit: str,
    max_gap_days: int,
) -> list[dict[str, Any]]:
    if not records:
        return []
    parsed = sorted(
        ((parse_iso_date(r["time"]) - t0).total_seconds() / 86400.0, float(r["dose"]))
        for r in records
    )
    groups: list[list[tuple[float, float]]] = [[parsed[0]]]
    for day, dose in parsed[1:]:
        if day - groups[-1][-1][0] <= max_gap_days:
            groups[-1].append((day, dose))
        else:
            groups.append([(day, dose)])

    events: list[dict[str, Any]] = []
    for gi, grp in enumerate(groups, start=1):
        d_start = int(round(grp[0][0]))
        d_end = int(round(grp[-1][0]))
        total_dose = sum(x[1] for x in grp)
        count = len(grp)
        if event_type == "radiotherapy":
            label = f"放疗 {total_dose:.0f} {unit}" if len(groups) == 1 else f"放疗 #{gi}"
            summary = f"第 {d_start}–{d_end} 天 · 共 {count} 次 · 累计 {total_dose:.0f} {unit}"
        else:
            if len(groups) == 1:
                tag = "化疗"
            elif gi == 1 and (d_end - d_start) >= 20:
                tag = "同步 TMZ"
            elif (int(round(groups[0][-1][0])) - int(round(groups[0][0][0]))) >= 20:
                tag = f"辅助 C{gi - 1}"
            else:
                tag = f"化疗 C{gi}"
            dose_str = f"{total_dose / 1000:.2f} g" if unit == "mg" and total_dose >= 1000 else f"{total_dose:.0f} {unit}"
            label = tag
            summary = f"第 {d_start}–{d_end} 天 · {count} 次 · 累计 {dose_str} ({unit})"
        events.append(
            {
                "id": f"{event_type}_{gi}",
                "day": d_start,
                "endDay": d_end,
                "type": event_type,
                "label": label,
                "summary": summary,
            }
        )
    return events


def paste_cropped_to_full(cropped: np.ndarray, full_shape: tuple[int, int, int], bbox: Any) -> np.ndarray:
    out = np.zeros(full_shape, dtype=np.float32)
    arr = np.asarray(cropped, dtype=np.float32)
    if arr.shape == full_shape:
        return arr
    if bbox is not None:
        if isinstance(bbox, (list, tuple)) and len(bbox) == 3 and all(isinstance(x, slice) for x in bbox):
            out[bbox[0], bbox[1], bbox[2]] = arr
            return out
        if isinstance(bbox, (list, tuple)) and len(bbox) == 6:
            x0, x1, y0, y1, z0, z1 = [int(v) for v in bbox]
            out[x0:x1, y0:y1, z0:z1] = arr
            return out
        if isinstance(bbox, (list, tuple)) and len(bbox) == 3 and all(isinstance(x, (list, tuple)) and len(x) == 2 for x in bbox):
            (x0, x1), (y0, y1), (z0, z1) = bbox
            out[x0:x1, y0:y1, z0:z1] = arr
            return out
    # Fallback: pad/slice from origin if bbox shape matches
    xs = min(full_shape[0], arr.shape[0])
    ys = min(full_shape[1], arr.shape[1])
    zs = min(full_shape[2], arr.shape[2])
    out[:xs, :ys, :zs] = arr[:xs, :ys, :zs]
    return out


def align_bbox_by_brainmask(cropped_mask: np.ndarray, full_mask: np.ndarray, bbox: Any) -> Any:
    """Verify crop_bounding_box maps cropped_mask onto full_mask; fallback to exact search if needed."""
    cm = (np.asarray(cropped_mask) > 0.5)
    fm = (np.asarray(full_mask) > 0.5)
    if bbox is not None:
        try:
            test = paste_cropped_to_full(cm.astype(np.float32), fm.shape, bbox) > 0.5
            overlap = int((test & fm).sum())
            if overlap >= 0.99 * int(cm.sum()):
                return bbox
        except Exception:
            pass
    # Search exact integer shift along axes where shape differs
    cx, cy, cz = cm.shape
    fx, fy, fz = fm.shape
    best_score = -1
    best_sl = (slice(0, cx), slice(0, cy), slice(0, cz))
    for dx in range(fx - cx + 1):
        for dy in range(fy - cy + 1):
            for dz in range(fz - cz + 1):
                sub = fm[dx : dx + cx, dy : dy + cy, dz : dz + cz]
                if np.array_equal(sub, cm):
                    return (slice(dx, dx + cx), slice(dy, dy + cy), slice(dz, dz + cz))
                score = int((sub == cm).sum())
                if score > best_score:
                    best_score = score
                    best_sl = (slice(dx, dx + cx), slice(dy, dy + cy), slice(dz, dz + cz))
    return best_sl


def main() -> None:
    parser = argparse.ArgumentParser(description="Export a real TumorTwin showcase bundle for PCAgent.")
    parser.add_argument("--case-dir", required=True, help="Path to TumorTwin case directory (e.g. input_files/HGG_demo_001)")
    parser.add_argument("--out-dir", required=True, help="Output directory for the showcase bundle")
    parser.add_argument("--n-iter", type=int, default=8, help="Number of Levenberg-Marquardt calibration iterations")
    parser.add_argument("--n-calib-visits", type=int, default=5, help="Number of initial visits used for calibration")
    parser.add_argument("--slices-per-axis", type=int, default=26, help="Target number of exported slices per orthogonal axis")
    parser.add_argument("--device", default="cuda", help="Torch device (cuda or cpu)")
    args = parser.parse_args()

    t_start = time.time()
    case_dir = Path(args.case_dir).resolve()
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    json_candidates = sorted(case_dir.glob("*.json"))
    if not json_candidates:
        raise FileNotFoundError(f"No patient JSON found in {case_dir}")
    info_path = json_candidates[0]
    raw_info = json.loads(info_path.read_text(encoding="utf-8"))
    case_id = str(raw_info.get("patient", case_dir.name))

    # Runtime-only import from isolated TumorTwin environment (academic-only)
    import torch
    from tumortwin.models import ReactionDiffusion3D
    from tumortwin.optimizers import LMoptimizer, LMoptions
    from tumortwin.postprocessing import compute_total_cell_count
    from tumortwin.preprocessing import ADC_to_cellularity, compute_carrying_capacity
    from tumortwin.solvers import TorchDiffEqSolver, TorchDiffEqSolverOptions
    from tumortwin.types import ChemotherapySpecification, CropSettings, CropTarget, RadiotherapySpecification
    from tumortwin.types.hgg_data import HGGPatientData
    from tumortwin.utils import daterange, days_since_first

    device = torch.device(args.device if (args.device == "cuda" and torch.cuda.is_available()) else "cpu")
    print(f"[export] case={case_id} device={device} n_iter={args.n_iter}", flush=True)

    # 1. Load full-brain NIfTI volumes for clean anatomical display
    def load_nifti(rel_tpl: str) -> tuple[np.ndarray, tuple[float, float, float]]:
        rel = rel_tpl.replace("{$image_dir}/", "").replace("{$image_dir}", "")
        img = nib.load(str(case_dir / rel))
        zooms = tuple(float(z) for z in img.header.get_zooms()[:3])
        return np.asarray(img.get_fdata(), dtype=np.float32), zooms

    t1_post, zooms = load_nifti(raw_info["T1_post"])
    brainmask, _ = load_nifti(raw_info["brainmask"])
    brain_bin = brainmask > 0.5
    full_shape = t1_post.shape

    roi_enh_vols: list[np.ndarray] = []
    roi_nonenh_vols: list[np.ndarray] = []
    for v in raw_info["visits"]:
        re_vol, _ = load_nifti(v["roi_enhance"])
        rne_vol, _ = load_nifti(v["roi_nonenhance"])
        roi_enh_vols.append(re_vol > 0.5)
        roi_nonenh_vols.append(rne_vol > 0.5)

    # 2. Load cropped TumorTwin dataset & run real LM calibration + multi-dose forecasts
    crop_settings = CropSettings(crop_to=CropTarget.ROI_ENHANCE, padding=10, visit_index=-1)
    patient_data = HGGPatientData.from_file(info_path, image_dir=case_dir, crop_settings=crop_settings)
    raw_bbox = getattr(patient_data, "crop_bounding_box", None)
    aligned_bbox = align_bbox_by_brainmask(patient_data.brainmask_image.array, brainmask, raw_bbox)
    print(f"[export] full_shape={full_shape} cropped_shape={patient_data.brainmask_image.array.shape} bbox={aligned_bbox}", flush=True)

    measured_maps = [
        ADC_to_cellularity(v.adc_image, v.roi_enhance_image, v.roi_nonenhance_image)
        for v in patient_data.visits
    ]
    carrying_capacity = compute_carrying_capacity(patient_data.brainmask_image)

    prior_d, prior_k, prior_alpha, prior_ct_sens = 0.025, 0.05, 0.025, 0.5
    base_rt = RadiotherapySpecification(
        alpha=prior_alpha,
        alpha_beta_ratio=10,
        times=[r.time for r in patient_data.radiotherapy],
        doses=[r.dose for r in patient_data.radiotherapy],
    )
    base_ct = ChemotherapySpecification(
        sensitivity=prior_ct_sens,
        decay_rate=9.2420,
        times=[c.time for c in patient_data.chemotherapy],
        doses=list(c.dose for c in patient_data.chemotherapy),
    )

    def build_solver(d_val: float, k_val: float, a_val: float, cs_val: float, ct_doses: list[float] | None = None, adjoint: bool = True) -> TorchDiffEqSolver:
        rt_spec = copy.deepcopy(base_rt)
        rt_spec.alpha = a_val
        ct_spec = copy.deepcopy(base_ct)
        ct_spec.sensitivity = cs_val
        if ct_doses is not None:
            ct_spec.doses = list(ct_doses)
        model = ReactionDiffusion3D(
            k=torch.tensor(k_val, requires_grad=adjoint, device=device),
            d=torch.tensor(d_val, requires_grad=adjoint, device=device),
            theta=torch.tensor(1.0, requires_grad=False, device=device),
            patient_data=patient_data,
            initial_time=patient_data.visits[0].time,
            chemotherapy_specifications=[ct_spec],
            radiotherapy_specification=rt_spec,
        )
        opts = TorchDiffEqSolverOptions(step_size=timedelta(days=0.5), use_adjoint=adjoint, device=device, method="rk4")
        return TorchDiffEqSolver(model, opts)

    u0 = torch.from_numpy(measured_maps[0].array)
    visit_times = [v.time for v in patient_data.visits]
    n_calib = max(2, min(args.n_calib_visits, len(visit_times)))
    target_times = visit_times[:n_calib]
    target_sol = torch.stack([torch.from_numpy(m.array) for m in measured_maps[:n_calib]])

    calib_solver = build_solver(prior_d, prior_k, prior_alpha, prior_ct_sens, adjoint=True)

    def update_and_predict(params: torch.Tensor) -> torch.Tensor:
        d_p, k_p, a_p, cs_p = torch.nn.Parameter(params)
        calib_solver.model.d = torch.nn.Parameter(d_p)
        calib_solver.model.k = torch.nn.Parameter(k_p)
        calib_solver.model.radiotherapy_specification.alpha = torch.nn.Parameter(a_p)
        calib_solver.model.chemotherapy_specifications[0].sensitivity = torch.nn.Parameter(cs_p)
        _, pred = calib_solver.solve(timepoints=target_times, u_initial=u0)
        return pred

    init_guess = torch.tensor((prior_d, prior_k, prior_alpha, prior_ct_sens))
    bounds = torch.tensor(((0.0, 2.0), (0.0, 0.5), (0.001, 0.1), (0.0, 1.0)))
    optim = LMoptimizer(model=update_and_predict, initial_guess=init_guess, bounds=bounds, y_data=target_sol, options=LMoptions())

    print(f"[export] running LM calibration ({args.n_iter} steps on first {n_calib} visits)...", flush=True)
    for step in range(args.n_iter):
        optim.step()
        err_now = float(optim.error[-1])
        print(f"  iter {step + 1}/{args.n_iter}: error={err_now:.4f}", flush=True)

    best_params = [float(x) for x in optim.parameters[-1].detach().cpu().tolist()]
    opt_d, opt_k, opt_alpha, opt_ct_sens = best_params
    calib_loss = [{"iteration": i, "loss": round(float(e), 4)} for i, e in enumerate(optim.error)]
    print(f"[export] best params: d={opt_d:.5f} k={opt_k:.5f} alpha={opt_alpha:.5f} ct_sens={opt_ct_sens:.5f}", flush=True)

    # 3. Full-horizon forward predictions (prior, calibrated baseline, and multi-dose adjuvant TMZ)
    # Use a 5-day reporting grid + exact visit times so curves are smooth and fast
    t0_dt = visit_times[0]
    total_days = int(round((visit_times[-1] - t0_dt).total_seconds() / 86400.0))
    grid_times_set = {t0_dt + timedelta(days=d) for d in range(0, total_days + 1, 5)}
    grid_times_set.update(visit_times)
    grid_times = sorted(grid_times_set)
    grid_days = [round(float(days_since_first(t, t0_dt)), 1) for t in grid_times]
    visit_day_vals = [int(round(float(days_since_first(t, t0_dt)))) for t in visit_times]

    def tcc_scalar(field: np.ndarray | torch.Tensor) -> float:
        if isinstance(field, torch.Tensor):
            f_arr = field.detach().cpu()
        else:
            f_arr = torch.from_numpy(np.asarray(field, dtype=np.float32))
        cc = carrying_capacity.detach().cpu() if isinstance(carrying_capacity, torch.Tensor) else carrying_capacity
        val = compute_total_cell_count(f_arr, cc)
        return float(val.detach().cpu().item() if isinstance(val, torch.Tensor) else val)

    def run_tcc(d_v: float, k_v: float, a_v: float, cs_v: float, ct_doses: list[float] | None = None) -> tuple[list[dict[str, float]], np.ndarray]:
        with torch.no_grad():
            slv = build_solver(d_v, k_v, a_v, cs_v, ct_doses=ct_doses, adjoint=False)
            _, preds = slv.solve(timepoints=grid_times, u_initial=u0)
            preds_np = preds.detach().cpu().numpy()
        pts = [{"day": grid_days[i], "value": round(tcc_scalar(preds_np[i]) / 1e9, 4)} for i in range(len(grid_days))]
        return pts, preds_np

    measured_tcc = [
        {"day": float(visit_day_vals[i]), "value": round(tcc_scalar(measured_maps[i].array) / 1e9, 4)}
        for i in range(len(measured_maps))
    ]

    raw_ct_mg = [float(c.dose) for c in patient_data.chemotherapy]
    # ChemotherapySpecification normalizes doses by max(dose) inside __init__; scale normalized values directly.
    norm_ct_doses = [float(x) for x in base_ct.doses]
    # First 49 doses correspond to concurrent RT+TMZ; remaining are adjuvant 5/28 cycles (per HGG_Demo)
    split_idx = 49 if len(norm_ct_doses) > 49 else 0

    def scale_adjuvant_norm(mult: float) -> list[float]:
        return norm_ct_doses[:split_idx] + [d * mult for d in norm_ct_doses[split_idx:]]

    def scale_adjuvant_mg(mult: float) -> list[float]:
        return raw_ct_mg[:split_idx] + [d * mult for d in raw_ct_mg[split_idx:]]

    print("[export] running prior & multi-dose forward forecasts...", flush=True)
    prior_pts, _ = run_tcc(prior_d, prior_k, prior_alpha, prior_ct_sens)
    cal_base_pts, cal_base_preds = run_tcc(opt_d, opt_k, opt_alpha, opt_ct_sens, scale_adjuvant_norm(1.0))
    dose_0_pts, _ = run_tcc(opt_d, opt_k, opt_alpha, opt_ct_sens, scale_adjuvant_norm(0.0))
    dose_50_pts, _ = run_tcc(opt_d, opt_k, opt_alpha, opt_ct_sens, scale_adjuvant_norm(0.5))
    dose_150_pts, _ = run_tcc(opt_d, opt_k, opt_alpha, opt_ct_sens, scale_adjuvant_norm(1.5))

    def fmt_g(doses: list[float]) -> str:
        return f"{sum(doses) / 1000:.1f}g"

    tcc_series = [
        {"id": "measured", "label": "MRI 观测 (前5次校准)", "color": "#f4f4f5", "style": "points", "points": measured_tcc},
        {"id": "prior", "label": "初始先验预测", "color": "#71717a", "style": "dashed", "points": prior_pts},
        {"id": "dose_0", "label": f"无辅助 TMZ ({fmt_g(scale_adjuvant_mg(0.0))})", "color": "#f97316", "style": "solid", "points": dose_0_pts},
        {"id": "dose_50", "label": f"50% 辅助 TMZ ({fmt_g(scale_adjuvant_mg(0.5))})", "color": "#facc15", "style": "solid", "points": dose_50_pts},
        {"id": "baseline", "label": f"100% 标准方案 ({fmt_g(raw_ct_mg)})", "color": "#38bdf8", "style": "solid", "points": cal_base_pts},
        {"id": "dose_150", "label": f"150% 强化 TMZ ({fmt_g(scale_adjuvant_mg(1.5))})", "color": "#34d399", "style": "solid", "points": dose_150_pts},
    ]

    # Map calibrated predictions at exact visit indices back to full brain grid
    time_to_grid_idx = {t: i for i, t in enumerate(grid_times)}
    pred_full_visits: list[np.ndarray] = []
    meas_full_visits: list[np.ndarray] = []
    for vi, vt in enumerate(visit_times):
        gi = time_to_grid_idx[vt]
        pf = np.clip(paste_cropped_to_full(cal_base_preds[gi], full_shape, aligned_bbox), 0.0, 1.0) * brain_bin
        mf = np.clip(paste_cropped_to_full(measured_maps[vi].array, full_shape, aligned_bbox), 0.0, 1.0) * brain_bin
        pred_full_visits.append(pf)
        meas_full_visits.append(mf)

    # 4. Compute shared anatomical normalization for 3D GLB meshes
    brain_coords = np.argwhere(brain_bin) * np.array(zooms, dtype=np.float32)
    center_mm = brain_coords.mean(axis=0).astype(np.float32)
    extent_mm = brain_coords.max(axis=0) - brain_coords.min(axis=0)
    scale_mm = float(extent_mm.max() / 2.0)  # fit nicely inside ~2.0 Three.js units

    print("[export] generating 3D GLB meshes...", flush=True)
    meshes_dir = out_dir / "meshes"
    brain_glb = meshes_dir / "brain_shell.glb"
    brain_stats = extract_surface_glb(
        brain_bin.astype(np.float32),
        level=0.5,
        sigma=1.1,
        zooms=zooms,
        center_mm=center_mm,
        scale_mm=scale_mm,
        out_path=brain_glb,
        rgba=(0.78, 0.83, 0.90, 0.16),
        roughness=0.55,
        step_size=1,
    )
    print(f"  brain_shell.glb: {brain_stats}", flush=True)

    # 5. Export base MRI orthogonal slices (T1_post normalized within brain mask)
    mid_roi = roi_enh_vols[len(roi_enh_vols) // 2]
    if mid_roi.any():
        tumor_centroid = np.argwhere(mid_roi).mean(axis=0)
    else:
        tumor_centroid = np.array(full_shape) / 2.0
    anchor_xyz = [int(round(c)) for c in tumor_centroid]

    brain_vals = t1_post[brain_bin]
    p_lo, p_hi = float(np.percentile(brain_vals, 1.0)), float(np.percentile(brain_vals, 99.3))
    t1_norm = np.clip((t1_post - p_lo) / max(p_hi - p_lo, 1e-5), 0.0, 1.0) * brain_bin
    t1_u8 = (t1_norm * 255.0).astype(np.uint8)

    axis_specs = [("axial", 2), ("sagittal", 0), ("coronal", 1)]
    sampled_indices: dict[str, list[int]] = {}
    default_slice_pos: dict[str, int] = {}
    base_slice_paths: dict[str, list[str]] = {}
    target_sizes: dict[str, tuple[int, int]] = {}

    for axis_name, ax in axis_specs:
        other_axes = tuple(i for i in range(3) if i != ax)
        mask_1d = brain_bin.any(axis=other_axes)
        idxs, def_pos = pick_slice_indices(mask_1d, full_shape[ax], args.slices_per_axis, anchor_xyz[ax])
        sampled_indices[axis_name] = idxs
        default_slice_pos[axis_name] = def_pos
        target_sizes[axis_name] = physical_target_size(full_shape, zooms, ax, px_per_mm=2.0)

        rel_list: list[str] = []
        base_dir = out_dir / "slices" / "base" / axis_name
        base_dir.mkdir(parents=True, exist_ok=True)
        for s_idx in idxs:
            sl2d = extract_2d(t1_u8, ax, s_idx)
            im = Image.fromarray(sl2d, mode="L").resize(target_sizes[axis_name], Image.Resampling.BICUBIC)
            fname = f"s_{s_idx:03d}.png"
            im.save(base_dir / fname, optimize=True)
            rel_list.append(f"slices/base/{axis_name}/{fname}")
        base_slice_paths[axis_name] = rel_list

    # 6. Export per-visit overlay slices + per-visit 3D tumor meshes
    cmap = colormaps["inferno"]
    visits_manifest: list[dict[str, Any]] = []
    voxel_vol_cm3 = float(zooms[0] * zooms[1] * zooms[2]) / 1000.0

    for vi in range(len(visit_times)):
        v_tag = f"v{vi + 1:02d}"
        day = visit_day_vals[vi]
        roi_e = roi_enh_vols[vi]
        pred_u = pred_full_visits[vi]
        meas_u = meas_full_visits[vi]
        # Combine calibrated prediction heatmap with measured ROI contour
        field_u = np.maximum(pred_u, meas_u * 0.85)
        roi_vol_cm3 = round(float(roi_e.sum()) * voxel_vol_cm3, 1)

        roi_glb = meshes_dir / f"tumor_roi_{v_tag}.glb"
        pred_glb = meshes_dir / f"tumor_pred_{v_tag}.glb"
        roi_stats = extract_surface_glb(
            roi_e.astype(np.float32),
            level=0.5,
            sigma=0.75,
            zooms=zooms,
            center_mm=center_mm,
            scale_mm=scale_mm,
            out_path=roi_glb,
            rgba=(0.96, 0.25, 0.37, 0.82),
            roughness=0.32,
        )
        pred_stats = extract_surface_glb(
            pred_u,
            level=0.22,
            sigma=0.85,
            zooms=zooms,
            center_mm=center_mm,
            scale_mm=scale_mm,
            out_path=pred_glb,
            rgba=(0.22, 0.74, 0.97, 0.34),
            roughness=0.40,
        )

        meshes_entry: list[dict[str, Any]] = []
        if brain_stats:
            meshes_entry.append(
                {
                    "id": "brain_shell",
                    "name": "脑部解剖壳层",
                    "role": "anatomy",
                    "url": "meshes/brain_shell.glb",
                    "color": "#cbd5e1",
                    "opacity": 0.16,
                    "visible": True,
                    "stats": brain_stats,
                }
            )
        if roi_stats:
            meshes_entry.append(
                {
                    "id": "tumor_roi",
                    "name": "增强病灶 ROI (观测)",
                    "role": "tumor_roi",
                    "url": f"meshes/tumor_roi_{v_tag}.glb",
                    "color": "#f43f5e",
                    "opacity": 0.82,
                    "visible": True,
                    "stats": roi_stats,
                }
            )
        if pred_stats:
            meshes_entry.append(
                {
                    "id": "tumor_pred",
                    "name": "PDE 预测边界 (u≥0.22)",
                    "role": "tumor_pred",
                    "url": f"meshes/tumor_pred_{v_tag}.glb",
                    "color": "#38bdf8",
                    "opacity": 0.34,
                    "visible": True,
                    "stats": pred_stats,
                }
            )

        slices_entry: dict[str, dict[str, Any]] = {}
        for axis_name, ax in axis_specs:
            ov_dir = out_dir / "slices" / v_tag / axis_name
            ov_dir.mkdir(parents=True, exist_ok=True)
            tw, th = target_sizes[axis_name]
            items: list[dict[str, Any]] = []
            for pos, s_idx in enumerate(sampled_indices[axis_name]):
                u2d = extract_2d(field_u, ax, s_idx)
                r2d = extract_2d(roi_e, ax, s_idx)
                rel_base = base_slice_paths[axis_name][pos]
                rel_ov: str | None = None
                if (u2d > 0.06).any() or r2d.any():
                    rgba_f = cmap(np.clip(u2d, 0.0, 1.0))  # (H, W, 4) float in 0..1
                    alpha = np.where(u2d > 0.06, np.clip((u2d - 0.06) / 0.75 * 0.78, 0.12, 0.78), 0.0)
                    rgba_u8 = (rgba_f * 255.0).astype(np.uint8)
                    rgba_u8[..., 3] = (alpha * 255.0).astype(np.uint8)
                    # Resize smooth heatmap first, then draw crisp 1-2px ROI contour at target resolution
                    ov_im = Image.fromarray(rgba_u8, mode="RGBA").resize((tw, th), Image.Resampling.BILINEAR)
                    if r2d.any():
                        r_up = np.asarray(
                            Image.fromarray((r2d.astype(np.uint8) * 255), mode="L").resize((tw, th), Image.Resampling.NEAREST)
                        ) > 127
                        edge = r_up & (~ndimage.binary_erosion(r_up, iterations=2))
                        ov_arr = np.asarray(ov_im).copy()
                        ov_arr[edge] = [56, 224, 255, 240]  # crisp cyan contour for observed enhancing ROI
                        ov_im = Image.fromarray(ov_arr, mode="RGBA")
                    fname = f"s_{s_idx:03d}.png"
                    ov_im.save(ov_dir / fname, optimize=True)
                    rel_ov = f"slices/{v_tag}/{axis_name}/{fname}"
                items.append(
                    {
                        "index": s_idx,
                        "mm": round(s_idx * zooms[ax], 1),
                        "image": rel_base,
                        **({"overlay": rel_ov} if rel_ov else {}),
                    }
                )
            slices_entry[axis_name] = {
                "defaultIndex": default_slice_pos[axis_name],
                "totalVoxels": int(full_shape[ax]),
                "spacingMm": round(zooms[ax], 2),
                "items": items,
            }

        visits_manifest.append(
            {
                "visitId": v_tag,
                "label": f"V{vi + 1}",
                "date": raw_info["visits"][vi]["time"][:10],
                "day": day,
                "usedForCalibration": vi < n_calib,
                "roiVolumeCm3": roi_vol_cm3,
                "measuredTccBillion": measured_tcc[vi]["value"],
                "slices": slices_entry,
                "meshes": meshes_entry,
            }
        )
        print(f"  visit {v_tag} (day {day:3d}): roi={roi_vol_cm3} cm3, meshes={len(meshes_entry)}", flush=True)

    # 7. Group clinical events (RT + CT)
    t0_raw = parse_iso_date(raw_info["visits"][0]["time"])
    events = group_treatment_events(raw_info.get("radiotherapy", []), t0_raw, "radiotherapy", "RT", "Gy", max_gap_days=4)
    events += group_treatment_events(raw_info.get("chemotherapy", []), t0_raw, "chemotherapy", "TMZ", "mg", max_gap_days=4)
    events.sort(key=lambda e: (e["day"], e["type"]))

    # 8. Assemble manifest
    parameters = [
        {
            "key": "d",
            "label": "肿瘤扩散系数 D",
            "unit": "mm²/day",
            "value": round(opt_d, 5),
            "priorValue": prior_d,
            "provenance": "optimized",
            "bounds": [0.0, 2.0],
        },
        {
            "key": "k",
            "label": "肿瘤增殖率 k",
            "unit": "1/day",
            "value": round(opt_k, 5),
            "priorValue": prior_k,
            "provenance": "optimized",
            "bounds": [0.0, 0.5],
        },
        {
            "key": "alpha",
            "label": "放疗敏感度 α",
            "unit": "1/Gy",
            "value": round(opt_alpha, 5),
            "priorValue": prior_alpha,
            "provenance": "optimized",
            "bounds": [0.001, 0.1],
        },
        {
            "key": "ct_sens",
            "label": "化疗敏感度 β_ct",
            "unit": "1/day",
            "value": round(opt_ct_sens, 5),
            "priorValue": prior_ct_sens,
            "provenance": "optimized",
            "bounds": [0.0, 1.0],
        },
        {
            "key": "alpha_beta_ratio",
            "label": "放疗 α/β 比值",
            "unit": "Gy",
            "value": 10.0,
            "priorValue": 10.0,
            "provenance": "prior",
        },
        {
            "key": "theta",
            "label": "归一化承载上限 θ",
            "unit": "u/θ",
            "value": 1.0,
            "priorValue": 1.0,
            "provenance": "prior",
        },
        {
            "key": "rt_total",
            "label": "累计放疗剂量",
            "unit": "Gy",
            "value": round(sum(float(r["dose"]) for r in raw_info.get("radiotherapy", [])), 1),
            "provenance": "measured",
        },
        {
            "key": "ct_total",
            "label": "累计 TMZ 化疗剂量",
            "unit": "mg",
            "value": round(sum(raw_ct_mg), 1),
            "provenance": "measured",
        },
    ]

    manifest = {
        "schemaVersion": "pcagent.medical_bundle/v1",
        "caseId": case_id,
        "title": "高级别胶质瘤 (HGG) 纵向数字孪生",
        "subtitle": "反应-扩散 3D PDE 校准与多剂量放化疗预测",
        "modality": "MRI (T1-post + ADC)",
        "solver": "TumorTwin · ReactionDiffusion3D (RK4)",
        "volumeShape": list(full_shape),
        "spacingMm": [round(z, 2) for z in zooms],
        "calibrationVisits": n_calib,
        "calibrationEndDay": visit_day_vals[n_calib - 1],
        "defaultVisitIndex": 0,  # V1 (day 0, baseline pre-treatment scan with full 3-layer meshes)
        "license": LICENSE_INFO,
        "disclaimer": DISCLAIMER_TEXT,
        "scalarField": {
            "name": "肿瘤细胞密度 (Cellularity)",
            "unit": "u/θ",
            "min": 0.0,
            "max": 1.0,
            "palette": "inferno",
        },
        "visits": visits_manifest,
        "events": events,
        "parameters": parameters,
        "curves": {
            "calibrationLoss": calib_loss,
            "tccUnit": "×10⁹ cells",
            "tccSeries": tcc_series,
        },
        "exportedAt": datetime.utcnow().isoformat(timespec="seconds") + "Z",
    }

    (out_dir / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

    total_bytes = sum(p.stat().st_size for p in out_dir.rglob("*") if p.is_file())
    file_count = sum(1 for p in out_dir.rglob("*") if p.is_file())
    elapsed = time.time() - t_start
    print(
        json.dumps(
            {
                "ok": True,
                "caseId": case_id,
                "outDir": str(out_dir),
                "files": file_count,
                "sizeMB": round(total_bytes / (1024 * 1024), 2),
                "elapsedSec": round(elapsed, 1),
                "lossStart": calib_loss[0]["loss"],
                "lossEnd": calib_loss[-1]["loss"],
                "bestParams": {"d": opt_d, "k": opt_k, "alpha": opt_alpha, "ct_sens": opt_ct_sens},
            },
            ensure_ascii=False,
        ),
        flush=True,
    )


if __name__ == "__main__":
    main()
