"""Deterministic PhysTwin RGB-D -> PCAgent Cloth Observation & Rest-Mesh converter.

Transforms PhysTwin `final_data.pkl` + `metadata.json` from OpenCV/camera-world frame
(-Z up, table at z=0) into NeDO right-handed Y-up world frame (+Y up, ground at y=0) via
proper 90-deg X rotation (x' = x, y' = -z, z' = y; det(R) = +1).

Outputs:
  - `obs_tracks.npz`: `timestamps`, `cloth_points`, `tracked_points`, `tracked_vertex_ids`,
    `pin_vertex_ids`, `pin_positions` (directly consumable by `nedo_calibrate.py`)
  - `rest_mesh.json`: `ClothMeshSpec` + `PhysicalBoundarySpec` + summary metrics ready for
    `PhysicalModelIR` creation.
"""

from __future__ import annotations

import argparse
import json
import pickle
from pathlib import Path
from typing import Any

import numpy as np


def phystwin_to_nedo_yup(pts: np.ndarray) -> np.ndarray:
    """Right-handed proper rotation from PhysTwin (-Z up) to NeDO (+Y up)."""
    arr = np.asarray(pts, dtype=np.float32)
    out = np.empty_like(arr)
    out[..., 0] = arr[..., 0]
    out[..., 1] = -arr[..., 2]
    out[..., 2] = arr[..., 1]
    return out


def cluster_hands_2d(ctrl_f0: np.ndarray, n_hands: int) -> list[np.ndarray]:
    """Deterministic clustering of controller points into 1 or 2 hand groups."""
    if n_hands <= 1 or len(ctrl_f0) < 2:
        return [np.arange(len(ctrl_f0), dtype=np.int64)]
    # Project onto dominant principal axis of controller points at frame 0
    centered = ctrl_f0 - ctrl_f0.mean(axis=0, keepdims=True)
    _, _, vt = np.linalg.svd(centered, full_matrices=False)
    proj = centered @ vt[0]
    med = float(np.median(proj))
    idx_a = np.flatnonzero(proj <= med)
    idx_b = np.flatnonzero(proj > med)
    if len(idx_a) == 0 or len(idx_b) == 0:
        return [np.arange(len(ctrl_f0), dtype=np.int64)]
    return [idx_a, idx_b]


def build_rect_cloth_grid(
    x_min: float,
    x_max: float,
    z_min: float,
    z_max: float,
    y_height: float,
    resolution: int,
) -> tuple[np.ndarray, np.ndarray]:
    xs = np.linspace(x_min, x_max, resolution, dtype=np.float32)
    zs = np.linspace(z_min, z_max, resolution, dtype=np.float32)
    xx, zz = np.meshgrid(xs, zs, indexing="ij")
    yy = np.full_like(xx, y_height, dtype=np.float32)
    verts = np.stack((xx, yy, zz), axis=-1).reshape(-1, 3)

    a = np.arange(resolution * resolution, dtype=np.int32).reshape(resolution, resolution)[:-1, :-1].ravel()
    b = a + resolution
    tri1 = np.stack((a, b + 1, b), axis=1)
    tri2 = np.stack((a, a + 1, b + 1), axis=1)
    faces = np.concatenate((tri1, tri2), axis=0).astype(np.int32)
    return verts, faces


def convert_phystwin_case(
    case_dir: Path,
    output_dir: Path,
    *,
    grid_resolution: int = 21,
    n_hands: int = 2,
    pins_per_hand: int = 2,
    cloud_samples: int = 256,
    frame_stride: int = 1,
    max_frames: int = 0,
) -> dict[str, Any]:
    output_dir.mkdir(parents=True, exist_ok=True)
    meta_path = case_dir / "metadata.json"
    meta = json.loads(meta_path.read_text(encoding="utf-8")) if meta_path.exists() else {}
    fps = float(meta.get("fps", 30.0))

    with (case_dir / "final_data.pkl").open("rb") as fh:
        raw = pickle.load(fh)

    obj_all = phystwin_to_nedo_yup(raw["object_points"])        # [T, N_obs, 3]
    ctrl_all = phystwin_to_nedo_yup(raw["controller_points"])   # [T, N_ctrl, 3]
    vis_all = np.asarray(raw["object_visibilities"], dtype=bool)

    total_raw_frames = len(obj_all)
    frame_ids = np.arange(0, total_raw_frames, max(1, frame_stride), dtype=np.int64)
    if max_frames > 0:
        frame_ids = frame_ids[:max_frames]

    obj = obj_all[frame_ids]
    ctrl = ctrl_all[frame_ids]
    vis = vis_all[frame_ids]
    timestamps = (frame_ids - frame_ids[0]).astype(np.float32) / np.float32(fps)

    # Frame-0 robust bounding box of visible cloth points for rest shell mesh
    f0_mask = vis[0] & (np.linalg.norm(obj[0], axis=-1) > 1e-6)
    p0_vis = obj[0, f0_mask]
    x_min, x_max = np.percentile(p0_vis[:, 0], [1.5, 98.5])
    z_min, z_max = np.percentile(p0_vis[:, 2], [1.5, 98.5])
    y_rest = float(max(np.median(p0_vis[:, 1]), 0.005))

    rest_verts, triangles = build_rect_cloth_grid(
        float(x_min), float(x_max), float(z_min), float(z_max), y_rest, grid_resolution
    )

    # Identify hand clusters and map each hand to its nearest cloth vertices + rigid delta trajectory
    hand_groups = cluster_hands_2d(ctrl[0], n_hands)
    pin_vertex_ids_list: list[int] = []
    pin_positions_cols: list[np.ndarray] = []
    used_pins: set[int] = set()

    for grp in hand_groups:
        hand_traj = ctrl[:, grp, :].mean(axis=1)  # [T, 3]
        hand_delta = hand_traj - hand_traj[0:1]   # [T, 3]
        # Nearest rest cloth vertices to hand projection on the cloth plane
        hand_xz = np.array([hand_traj[0, 0], y_rest, hand_traj[0, 2]], dtype=np.float32)
        dists = np.linalg.norm(rest_verts - hand_xz[None, :], axis=-1)
        picked = 0
        for vid in np.argsort(dists):
            ivid = int(vid)
            if ivid in used_pins:
                continue
            used_pins.add(ivid)
            pin_vertex_ids_list.append(ivid)
            # Clamp pin Y >= 0.003 m to stay strictly above ground plane y=0
            traj = rest_verts[ivid][None, :] + hand_delta
            traj[:, 1] = np.maximum(traj[:, 1], 0.003)
            pin_positions_cols.append(traj.astype(np.float32))
            picked += 1
            if picked >= pins_per_hand:
                break

    pin_vertex_ids = np.asarray(pin_vertex_ids_list, dtype=np.int32)
    pin_positions = np.stack(pin_positions_cols, axis=1)  # [T, P, 3]
    # Keep pin arrays canonically sorted by ascending vertex ID to match NeDO boolean pin_mask indexing
    pin_order = np.argsort(pin_vertex_ids)
    pin_vertex_ids = pin_vertex_ids[pin_order]
    pin_positions = pin_positions[:, pin_order, :]

    # Sample clean visible 3D cloth point clouds per frame for Chamfer Distance
    T = len(frame_ids)
    cloth_points = np.zeros((T, cloud_samples, 3), dtype=np.float32)
    for t in range(T):
        valid_pts = obj[t, vis[t] & (np.linalg.norm(obj[t], axis=-1) > 1e-6)]
        if len(valid_pts) == 0:
            valid_pts = p0_vis
        idx = np.linspace(0, len(valid_pts) - 1, cloud_samples, dtype=np.int64)
        cloth_points[t] = valid_pts[idx]

    # Select well-tracked observed points (visible >= 85% of frames & never zeroed) and associate to nearest rest vertices
    non_zero = np.linalg.norm(obj, axis=-1) > 1e-6
    good_obs_mask = (vis & non_zero).mean(axis=0) >= 0.85
    good_obs_ids = np.flatnonzero(good_obs_mask)
    if len(good_obs_ids) > 64:
        good_obs_ids = good_obs_ids[np.linspace(0, len(good_obs_ids) - 1, 64, dtype=np.int64)]

    tracked_vertex_ids_list: list[int] = []
    tracked_obs_cols: list[np.ndarray] = []
    for obs_id in good_obs_ids:
        # Fill any brief occluded gap linearly from last valid position
        traj = obj[:, obs_id, :].copy()
        ok = vis[:, obs_id] & (np.linalg.norm(traj, axis=-1) > 1e-6)
        if not ok[0]:
            continue
        last_ok = traj[0].copy()
        for t in range(1, T):
            if ok[t]:
                last_ok = traj[t].copy()
            else:
                traj[t] = last_ok
        vid = int(np.argmin(np.linalg.norm(rest_verts - traj[0][None, :], axis=-1)))
        tracked_vertex_ids_list.append(vid)
        tracked_obs_cols.append(traj.astype(np.float32))

    tracked_vertex_ids = np.asarray(tracked_vertex_ids_list, dtype=np.int32)
    tracked_points = (
        np.stack(tracked_obs_cols, axis=1)
        if tracked_obs_cols
        else np.zeros((T, 0, 3), dtype=np.float32)
    )

    npz_path = output_dir / "obs_tracks.npz"
    np.savez(
        npz_path,
        timestamps=timestamps,
        cloth_points=cloth_points,
        tracked_points=tracked_points,
        tracked_vertex_ids=tracked_vertex_ids,
        pin_vertex_ids=pin_vertex_ids,
        pin_positions=pin_positions,
    )

    grasp_tracks = [
        {
            "clothVertexId": int(pin_vertex_ids[k]),
            "positions": np.round(pin_positions[:, k, :], 6).tolist(),
        }
        for k in range(len(pin_vertex_ids))
    ]
    mesh_payload = {
        "sourceCase": case_dir.name,
        "fps": fps,
        "numFrames": T,
        "durationSeconds": float(timestamps[-1] - timestamps[0]),
        "clothSpanMeters": [round(float(x_max - x_min), 4), round(float(z_max - z_min), 4)],
        "groundHeight": 0.0,
        "upAxis": "y",
        "mesh": {
            "restVertices": np.round(rest_verts, 6).tolist(),
            "triangles": triangles.tolist(),
        },
        "boundary": {
            "mode": "pinned_grasp",
            "groundHeight": 0.0,
            "upAxis": "y",
            "timestamps": np.round(timestamps, 6).tolist(),
            "graspTracks": grasp_tracks,
            "attachmentStiffness": 1500.0,
        },
        "stats": {
            "restVertices": int(len(rest_verts)),
            "triangles": int(len(triangles)),
            "pinCount": int(len(pin_vertex_ids)),
            "trackedCount": int(len(tracked_vertex_ids)),
            "cloudSamplesPerFrame": int(cloud_samples),
        },
    }
    mesh_path = output_dir / "rest_mesh.json"
    mesh_path.write_text(json.dumps(mesh_payload, indent=2), encoding="utf-8")
    return mesh_payload


def main() -> None:
    parser = argparse.ArgumentParser(description="Convert PhysTwin final_data.pkl to PCAgent Cloth IR + obs_tracks.npz")
    parser.add_argument("--case-dir", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path)
    parser.add_argument("--grid-resolution", type=int, default=21)
    parser.add_argument("--n-hands", type=int, default=2)
    parser.add_argument("--pins-per-hand", type=int, default=2)
    parser.add_argument("--cloud-samples", type=int, default=256)
    parser.add_argument("--frame-stride", type=int, default=1)
    parser.add_argument("--max-frames", type=int, default=0)
    args = parser.parse_args()
    summary = convert_phystwin_case(
        args.case_dir,
        args.output_dir,
        grid_resolution=args.grid_resolution,
        n_hands=args.n_hands,
        pins_per_hand=args.pins_per_hand,
        cloud_samples=args.cloud_samples,
        frame_stride=args.frame_stride,
        max_frames=args.max_frames,
    )
    print(json.dumps(summary["stats"], indent=2))
    print("Cloth span (m):", summary["clothSpanMeters"], "duration (s):", round(summary["durationSeconds"], 3))


if __name__ == "__main__":
    main()
