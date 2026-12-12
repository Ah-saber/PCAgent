"""Standalone single-process hot CMA-ES Cloth calibration runner for NeDO-Shell.

Strictly read-only consumer of upstream `nedo` (never modifies `refs/nedo/`).
Loads LearnedOptimizer weights and compiles NVIDIA Warp kernels ONCE per GPU process,
evaluates candidate homogeneous cloth material parameters in bounded log10 space
(2-3D: edge_ke, tri_ke, optional friction), streams per-evaluation metrics to
`calibration.jsonl`, and exports standard NeDO replayable artifacts (`rollout.npz`,
`metrics.jsonl`, `result.json`, `plan.yaml`, `calibration_result.json`).
"""

from __future__ import annotations

import argparse
from dataclasses import replace
import json
import math
from pathlib import Path
import time
from typing import Any

import numpy as np


DEFAULT_PARAM_SPECS = [
    {"name": "edge_ke", "min": 1e-4, "max": 1e-1},
    {"name": "tri_ke", "min": 1.0, "max": 200.0},
]


def unit_to_log10_params(
    u: np.ndarray,
    specs: list[dict[str, Any]],
) -> dict[str, float]:
    """Map normalized [0, 1]^d vector to physical values via bounded log10 interpolation."""
    out: dict[str, float] = {}
    for idx, spec in enumerate(specs):
        lo = float(spec["min"])
        hi = float(spec["max"])
        clipped = float(np.clip(u[idx], 0.0, 1.0))
        if lo > 0.0 and hi > lo:
            val = 10.0 ** (math.log10(lo) + clipped * (math.log10(hi) - math.log10(lo)))
        else:
            val = lo + clipped * (hi - lo)
        out[str(spec["name"])] = float(val)
    return out


def params_to_unit_log10(
    values: dict[str, float],
    specs: list[dict[str, Any]],
) -> np.ndarray:
    """Map physical parameter values into normalized [0, 1]^d log10 search coordinates."""
    coords = []
    for spec in specs:
        name = str(spec["name"])
        lo = float(spec["min"])
        hi = float(spec["max"])
        raw = float(values.get(name, spec.get("initial", math.sqrt(max(lo, 1e-12) * max(hi, 1e-12)))))
        raw = min(max(raw, lo), hi)
        if lo > 0.0 and hi > lo:
            u = (math.log10(raw) - math.log10(lo)) / (math.log10(hi) - math.log10(lo))
        else:
            u = (raw - lo) / max(hi - lo, 1e-12)
        coords.append(float(np.clip(u, 0.0, 1.0)))
    return np.asarray(coords, dtype=np.float64)


def load_obs_tracks(path: Path) -> dict[str, Any]:
    """Load 3D observation tracks from `.npz` or `.json`."""
    if path.suffix.lower() == ".json":
        raw = json.loads(path.read_text(encoding="utf-8"))
        out: dict[str, Any] = {}
        for k, v in raw.items():
            if isinstance(v, list):
                out[k] = np.asarray(v, dtype=np.float32)
            else:
                out[k] = v
        if "tracked_vertex_ids" in out:
            out["tracked_vertex_ids"] = np.asarray(out["tracked_vertex_ids"], dtype=np.int64)
        if "pin_vertex_ids" in out:
            out["pin_vertex_ids"] = np.asarray(out["pin_vertex_ids"], dtype=np.int64)
        return out

    with np.load(path, allow_pickle=False) as data:
        return {k: np.array(data[k]) for k in data.files}


def compute_chamfer_mm(pred_pts: np.ndarray, obs_pts: np.ndarray, max_points: int = 512) -> float:
    """Symmetric 3D Chamfer distance (mean L2 bidirectional nearest neighbor) in millimeters."""
    if pred_pts.size == 0 or obs_pts.size == 0:
        return 0.0
    p = pred_pts
    q = obs_pts
    if len(p) > max_points:
        p = p[np.linspace(0, len(p) - 1, max_points, dtype=np.int64)]
    if len(q) > max_points:
        q = q[np.linspace(0, len(q) - 1, max_points, dtype=np.int64)]
    diff = p[:, None, :] - q[None, :, :]
    dist2 = np.sum(diff * diff, axis=-1)
    d_pq = np.sqrt(np.maximum(dist2.min(axis=1), 0.0)).mean()
    d_qp = np.sqrt(np.maximum(dist2.min(axis=0), 0.0)).mean()
    return float(0.5 * (d_pq + d_qp) * 1000.0)


def split_frame_indices(
    num_frames: int,
    validation_mode: str,
    holdout_ratio: float,
) -> tuple[list[int], list[int]]:
    """Return (fit_indices, val_indices) according to full_sequence | holdout | cross_trajectory."""
    all_idx = list(range(num_frames))
    if validation_mode == "holdout" and num_frames >= 4:
        ratio = min(max(float(holdout_ratio), 0.05), 0.5)
        split = max(2, int(round(num_frames * (1.0 - ratio))))
        split = min(split, num_frames - 1)
        return all_idx[:split], all_idx[split:]
    return all_idx, []


def build_ground_mesh(ground_y: float, half_extent: float = 2.0) -> tuple[np.ndarray, np.ndarray]:
    verts = np.asarray(
        [
            [-half_extent, ground_y, -half_extent],
            [half_extent, ground_y, -half_extent],
            [half_extent, ground_y, half_extent],
            [-half_extent, ground_y, half_extent],
        ],
        dtype=np.float32,
    )
    faces = np.asarray([[0, 2, 1], [0, 3, 2]], dtype=np.int64)
    return verts, faces


def run_calibration(args: argparse.Namespace) -> dict[str, Any]:
    import torch
    import yaml
    from infer import RolloutRecorder, compute_metrics
    from nedo.config import inference_weights, load_checkpoint, load_config, resolve_device
    from nedo.model import ModelBuilder
    from nedo.nn.network import LearnedOptimizer
    from nedo.scene import Scene
    from nedo.solver.solver import Solver
    from nedo.state import Control, State

    started_all = time.monotonic()
    out_dir = Path(args.output).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    model_ir = json.loads(Path(args.model_json).read_text(encoding="utf-8"))
    obs = load_obs_tracks(Path(args.obs_tracks))
    cross_obs = load_obs_tracks(Path(args.cross_trajectory)) if args.cross_trajectory else None

    if args.params_json and Path(args.params_json).exists():
        param_specs = json.loads(Path(args.params_json).read_text(encoding="utf-8"))
    else:
        param_specs = list(DEFAULT_PARAM_SPECS)

    base_config_path = Path(args.base_config).resolve()
    base_config = load_config(base_config_path)
    solver_defaults = model_ir.get("solverDefaults") or {}
    dt = float(solver_defaults.get("dt", base_config.physics.dt))
    iterations = int(solver_defaults.get("iterations", base_config.solver.iterations))
    save_stride = int(solver_defaults.get("saveStride", 10))
    check_stride = int(solver_defaults.get("checkStride", 30))

    config = replace(
        base_config,
        physics=replace(base_config.physics, dt=dt),
        solver=replace(base_config.solver, iterations=iterations),
    )

    device = resolve_device()
    weights = inference_weights(load_checkpoint(Path(args.weights).resolve()))
    network = LearnedOptimizer(**weights["config"]["network"]).to(device).eval()
    network.load_state_dict(weights["network"])

    # Extract cloth mesh from IR
    mesh = (model_ir.get("geometry") or {}).get("mesh") or {}
    rest_np = np.asarray(mesh["restVertices"], dtype=np.float32)
    faces_np = np.asarray(mesh["triangles"], dtype=np.int64)
    init_pos_np = np.asarray(mesh.get("initialPositions", rest_np), dtype=np.float32)
    init_vel_np = np.asarray(mesh.get("initialVelocities", np.zeros_like(rest_np)), dtype=np.float32)
    components_np = np.asarray(mesh.get("componentIds", np.zeros(len(rest_np), dtype=np.int32)), dtype=np.int32)

    boundary = model_ir.get("boundary") or {}
    ground_y = float(boundary.get("groundHeight", 0.0))
    ground_verts_np, ground_faces_np = build_ground_mesh(ground_y)
    ground_verts_t = torch.as_tensor(ground_verts_np, dtype=torch.float32, device=device)
    ground_faces_t = torch.as_tensor(ground_faces_np, dtype=torch.long, device=device)

    rest_t = torch.as_tensor(rest_np, dtype=torch.float32, device=device)
    faces_t = torch.as_tensor(faces_np, dtype=torch.long, device=device)
    init_pos_t = torch.as_tensor(init_pos_np, dtype=torch.float32, device=device)
    init_vel_t = torch.as_tensor(init_vel_np, dtype=torch.float32, device=device)

    def build_scene_for_obs(obs_bundle: dict[str, Any]) -> tuple[Scene, np.ndarray]:
        ts = np.asarray(
            obs_bundle.get("timestamps", boundary.get("timestamps", [0.0, 1.0])),
            dtype=np.float64,
        )
        if ts.ndim != 1 or len(ts) < 2:
            ts = np.array([0.0, 1.0], dtype=np.float64)

        pin_ids = None
        pin_pos = None
        if "pin_vertex_ids" in obs_bundle and "pin_positions" in obs_bundle:
            pin_ids = np.asarray(obs_bundle["pin_vertex_ids"], dtype=np.int64)
            pin_pos = np.asarray(obs_bundle["pin_positions"], dtype=np.float32)
        elif boundary.get("graspTracks"):
            tracks = boundary["graspTracks"]
            pin_ids = np.asarray([int(tr["clothVertexId"]) for tr in tracks], dtype=np.int64)
            pin_pos = np.stack([np.asarray(tr["positions"], dtype=np.float32) for tr in tracks], axis=1)

        pin_mask = None
        pins_at = None
        if pin_ids is not None and len(pin_ids) > 0 and pin_pos is not None:
            # CRITICAL: NeDO boolean `pin_mask` indexes vertices in strictly ascending index order.
            # Always sort `pin_ids` ascending and permute `pin_pos` identically so pin targets never swap corners!
            order = np.argsort(pin_ids)
            pin_ids = pin_ids[order]
            pin_pos = pin_pos[:, order, :]
            pin_mask = torch.zeros(len(rest_np), dtype=torch.bool, device=device)
            pin_mask[torch.as_tensor(pin_ids, dtype=torch.long, device=device)] = True
            pin_pos_t = torch.as_tensor(pin_pos, dtype=torch.float32, device=device)
            t0 = float(ts[0])

            def _pins_fn(t: float, _ts=ts, _t0=t0, _pin_pos=pin_pos_t) -> torch.Tensor:
                if len(_pin_pos) == 1:
                    return _pin_pos[0]
                query = _t0 + float(t)
                idx = min(max(int(np.searchsorted(_ts, query, side="right")) - 1, 0), len(_ts) - 2)
                span = float(_ts[idx + 1] - _ts[idx])
                frac = 0.0 if span <= 0.0 else min(max((query - float(_ts[idx])) / span, 0.0), 1.0)
                return torch.lerp(_pin_pos[idx], _pin_pos[idx + 1], frac)

            pins_at = _pins_fn

        scene = Scene.procedural(
            rest=rest_t,
            faces=faces_t,
            positions=init_pos_t.clone(),
            velocity=init_vel_t.clone(),
            components=components_np,
            body_faces=ground_faces_t,
            times=ts,
            body_at=lambda _t: ground_verts_t,
            pin_mask=pin_mask,
            pins_at=pins_at,
            device=device,
        )
        return scene, ts

    primary_scene, primary_ts = build_scene_for_obs(obs)
    cross_scene_pair = build_scene_for_obs(cross_obs) if cross_obs is not None else None

    ir_params = model_ir.get("parameters") or {}
    base_density = float(ir_params.get("density", {}).get("value", config.material.density))
    base_tri_ke = float(ir_params.get("tri_ke", {}).get("value", config.material.tri_ke))
    base_tri_ka = float(ir_params.get("tri_ka", {}).get("value", config.material.tri_ka))
    base_edge_ke = float(ir_params.get("edge_ke", {}).get("value", config.material.edge_ke))
    base_friction = float(ir_params.get("friction", {}).get("value", config.material.friction))
    ka_to_ke_ratio = base_tri_ka / max(base_tri_ke, 1e-8)

    prior_map = {
        "density": base_density,
        "tri_ke": base_tri_ke,
        "tri_ka": base_tri_ka,
        "edge_ke": base_edge_ke,
        "friction": base_friction,
    }

    def materialize_params(candidate: dict[str, float]) -> dict[str, float]:
        merged = dict(prior_map)
        merged.update(candidate)
        if "tri_ke" in candidate and "tri_ka" not in candidate:
            merged["tri_ka"] = float(merged["tri_ke"] * ka_to_ke_ratio)
        return merged

    def simulate_and_score(
        candidate_params: dict[str, float],
        scene: Scene,
        ts: np.ndarray,
        obs_bundle: dict[str, Any],
        frame_indices: list[int],
        record_outputs: bool = False,
    ) -> dict[str, Any]:
        full = materialize_params(candidate_params)
        mat = replace(
            config.material,
            density=full["density"],
            tri_ke=full["tri_ke"],
            tri_ka=full["tri_ka"],
            edge_ke=full["edge_ke"],
            friction=full["friction"],
        )
        model = ModelBuilder(
            scene.rest,
            scene.faces,
            pinned=scene.pin_mask,
            stitches=(scene.stitch_indices, scene.stitch_ratios),
        ).build(mat, config.physics, filter_rings=config.solver.filter_rings)
        solver = Solver(
            model,
            network,
            scene.body_faces,
            config=config.solver,
            prescribe_pins=scene.prescribe_before_step,
        )

        state = State(scene.positions.clone(), scene.velocity.clone())
        total_steps = max(1, int(np.floor(float(ts[-1] - ts[0]) / dt + 1e-7)))
        obs_steps = [int(round(float(ts[i] - ts[0]) / dt)) for i in range(len(ts))]
        step_to_obs_idx = {s: idx for idx, s in enumerate(obs_steps)}

        obs_cloud = obs_bundle.get("cloth_points")
        obs_tracked = obs_bundle.get("tracked_points")
        tracked_ids = obs_bundle.get("tracked_vertex_ids")

        recorder = None
        metrics_rows: list[dict[str, Any]] = []
        if record_outputs:
            max_frames = 1 + (total_steps + save_stride - 1) // save_stride
            recorder = RolloutRecorder(max_frames, state.positions.shape, ground_verts_t.shape)
            recorder.record(0, state.positions, ground_verts_t)

        t_eval_start = time.monotonic()
        sim_frames: dict[int, np.ndarray] = {}
        if 0 in step_to_obs_idx:
            sim_frames[step_to_obs_idx[0]] = state.positions.detach().cpu().numpy()

        previous_body = scene.body_at(0.0)
        failure = None
        try:
            for step in range(1, total_steps + 1):
                t_now = step * dt
                body = scene.body_at(t_now)
                pins = scene.pins_at(t_now).to(device) if solver.has_pins else None
                ctrl = Control(previous_body, body, pins, None)
                previous_body = body
                measure = record_outputs and (step % check_stride == 0 or step == total_steps)
                with torch.no_grad():
                    terms = solver.step_many(state, [ctrl], compute_last_energy=measure)
                if step in step_to_obs_idx:
                    sim_frames[step_to_obs_idx[step]] = state.positions.detach().cpu().numpy()
                if recorder is not None and (step % save_stride == 0 or step == total_steps):
                    recorder.record(state.frame, state.positions, body)
                if measure:
                    row = compute_metrics(
                        state, model, solver, None, body, terms, dt, time.monotonic() - t_eval_start
                    )
                    metrics_rows.append(row)
        except Exception as exc:
            failure = f"{type(exc).__name__}: {exc}"

        chamfers: list[float] = []
        rmses: list[float] = []
        for fi in frame_indices:
            pred = sim_frames.get(fi)
            if pred is None:
                continue
            if obs_cloud is not None and fi < len(obs_cloud):
                chamfers.append(compute_chamfer_mm(pred, np.asarray(obs_cloud[fi], dtype=np.float32)))
            if obs_tracked is not None and fi < len(obs_tracked):
                obs_tr = np.asarray(obs_tracked[fi], dtype=np.float32)
                pred_tr = pred[tracked_ids] if tracked_ids is not None else pred[: len(obs_tr)]
                n = min(len(pred_tr), len(obs_tr))
                if n > 0:
                    err = np.linalg.norm(pred_tr[:n] - obs_tr[:n], axis=-1)
                    rmses.append(float(np.sqrt(np.mean(err * err)) * 1000.0))

        chamfer_mm = float(np.mean(chamfers)) if chamfers else (float(np.mean(rmses)) if rmses else 1e6)
        rmse_mm = float(np.mean(rmses)) if rmses else chamfer_mm
        # Check numerical health of final simulated mesh so CMA-ES prefers physically healthy solutions
        max_edge_ratio = float(model.edge_ratios(state.positions).max().item()) if failure is None else 999.0
        bad_edge_frac = float((model.edge_ratios(state.positions) > 4.0).float().mean().item()) if failure is None else 1.0
        stability_penalty = 0.0
        if not math.isfinite(max_edge_ratio) or max_edge_ratio > 5.0 or bad_edge_frac > 0.02:
            stability_penalty = 500.0 + 50.0 * min(max_edge_ratio, 50.0)
        objective = float(0.5 * chamfer_mm + 0.5 * rmse_mm + stability_penalty) if failure is None else 1e9

        if record_outputs and recorder is not None:
            result_json = {
                "case": model_ir.get("modelId", "calibration"),
                "weights": str(Path(args.weights).resolve()),
                "steps": state.frame,
                "total_steps": total_steps,
                "status": "failed" if failure else "complete",
                "failure": failure,
                "seconds": round(time.monotonic() - t_eval_start, 3),
            }
            recorder.save(
                out_dir,
                faces=faces_t,
                body_faces=ground_faces_t,
                components=components_np,
                dt=dt,
                save_stride=save_stride,
                result=result_json,
            )
            with (out_dir / "metrics.jsonl").open("w", encoding="utf-8") as fh:
                for row in metrics_rows:
                    fh.write(json.dumps(row) + "\n")
            plan_payload = {
                "base_config": str(base_config_path),
                "sequence": ".",
                "material": {
                    "density": full["density"],
                    "tri_ke": full["tri_ke"],
                    "tri_ka": full["tri_ka"],
                    "edge_ke": full["edge_ke"],
                    "friction": full["friction"],
                },
                "physics": {"dt": dt},
                "solver": {"iterations": iterations},
                "save_stride": save_stride,
                "check_stride": check_stride,
            }
            (out_dir / "plan.yaml").write_text(yaml.safe_dump(plan_payload, sort_keys=False), encoding="utf-8")

        return {
            "params": full,
            "chamferMm": round(chamfer_mm, 4),
            "trackedRmseMm": round(rmse_mm, 4),
            "objective": round(objective, 4),
            "elapsedSeconds": round(time.monotonic() - started_all, 3),
            "failure": failure,
        }

    fit_indices, val_indices = split_frame_indices(len(primary_ts), args.validation_mode, args.holdout_ratio)
    jsonl_path = out_dir / "calibration.jsonl"
    iterations_log: list[dict[str, Any]] = []

    def log_eval(entry: dict[str, Any]) -> None:
        iterations_log.append(entry)
        with jsonl_path.open("a", encoding="utf-8") as fh:
            fh.write(json.dumps(entry) + "\n")
        print(json.dumps(entry), flush=True)

    # 1. Always evaluate uncalibrated prior baseline first (evalIndex = 0)
    u0 = params_to_unit_log10(prior_map, param_specs)
    baseline_cand = unit_to_log10_params(u0, param_specs)
    baseline_res = simulate_and_score(baseline_cand, primary_scene, primary_ts, obs, fit_indices)
    best_record = {
        "evalIndex": 0,
        "generation": 0,
        "params": baseline_res["params"],
        "chamferMm": baseline_res["chamferMm"],
        "trackedRmseMm": baseline_res["trackedRmseMm"],
        "objective": baseline_res["objective"],
        "elapsedSeconds": baseline_res["elapsedSeconds"],
        "isBaseline": True,
        "isBest": True,
    }
    log_eval(best_record)

    eval_counter = 1
    max_evals = max(2, int(args.max_evals))
    optimizer_used = "cmaes"

    try:
        import cma  # type: ignore

        opts: dict[str, Any] = {
            "bounds": [0.0, 1.0],
            "seed": int(args.seed),
            "maxfevals": max_evals - 1,
            "verbose": -9,
        }
        if args.population_size and int(args.population_size) >= 2:
            opts["popsize"] = int(args.population_size)
        es = cma.CMAEvolutionStrategy(u0.tolist(), 0.25, opts)
        generation = 1
        while not es.stop() and eval_counter < max_evals:
            solutions = es.ask()
            fitnesses = []
            for sol in solutions:
                if eval_counter >= max_evals:
                    fitnesses.append(best_record["objective"])
                    continue
                cand = unit_to_log10_params(np.asarray(sol, dtype=np.float64), param_specs)
                res = simulate_and_score(cand, primary_scene, primary_ts, obs, fit_indices)
                is_best = res["objective"] < best_record["objective"]
                rec = {
                    "evalIndex": eval_counter,
                    "generation": generation,
                    "params": res["params"],
                    "chamferMm": res["chamferMm"],
                    "trackedRmseMm": res["trackedRmseMm"],
                    "objective": res["objective"],
                    "elapsedSeconds": res["elapsedSeconds"],
                    "isBest": is_best,
                }
                if is_best:
                    best_record = rec
                log_eval(rec)
                fitnesses.append(res["objective"])
                eval_counter += 1
            es.tell(solutions, fitnesses)
            generation += 1
    except ImportError:
        from scipy.optimize import minimize

        optimizer_used = "powell"
        gen = [1]

        def _obj(u_vec: np.ndarray) -> float:
            nonlocal eval_counter, best_record
            if eval_counter >= max_evals:
                return float(best_record["objective"])
            cand = unit_to_log10_params(np.asarray(u_vec, dtype=np.float64), param_specs)
            res = simulate_and_score(cand, primary_scene, primary_ts, obs, fit_indices)
            is_best = res["objective"] < best_record["objective"]
            rec = {
                "evalIndex": eval_counter,
                "generation": gen[0],
                "params": res["params"],
                "chamferMm": res["chamferMm"],
                "trackedRmseMm": res["trackedRmseMm"],
                "objective": res["objective"],
                "elapsedSeconds": res["elapsedSeconds"],
                "isBest": is_best,
            }
            if is_best:
                best_record = rec
            log_eval(rec)
            eval_counter += 1
            gen[0] += 1
            return float(res["objective"])

        minimize(
            _obj,
            u0,
            method="Powell",
            bounds=[(0.0, 1.0)] * len(param_specs),
            options={"maxfev": max(1, max_evals - 1)},
        )

    # Final full rollout of best candidate to save replayable rollout.npz + metrics.jsonl + result.json + plan.yaml
    final_full_indices = list(range(len(primary_ts)))
    final_res = simulate_and_score(
        best_record["params"],
        primary_scene,
        primary_ts,
        obs,
        final_full_indices,
        record_outputs=True,
    )

    val_chamfer = None
    val_rmse = None
    if args.validation_mode == "holdout" and val_indices:
        val_res = simulate_and_score(best_record["params"], primary_scene, primary_ts, obs, val_indices)
        val_chamfer = val_res["chamferMm"]
        val_rmse = val_res["trackedRmseMm"]
    elif args.validation_mode == "cross_trajectory" and cross_scene_pair is not None and cross_obs is not None:
        c_scene, c_ts = cross_scene_pair
        val_res = simulate_and_score(best_record["params"], c_scene, c_ts, cross_obs, list(range(len(c_ts))))
        val_chamfer = val_res["chamferMm"]
        val_rmse = val_res["trackedRmseMm"]

    summary = {
        "modelId": model_ir.get("modelId", "unknown"),
        "validationMode": args.validation_mode,
        "holdoutRatio": args.holdout_ratio if args.validation_mode == "holdout" else None,
        "optimizer": optimizer_used,
        "totalEvals": len(iterations_log),
        "priorBaseline": {
            "params": baseline_res["params"],
            "chamferMm": baseline_res["chamferMm"],
            "trackedRmseMm": baseline_res["trackedRmseMm"],
            "objective": baseline_res["objective"],
        },
        "bestCandidate": {
            "params": best_record["params"],
            "chamferMm": best_record["chamferMm"],
            "trackedRmseMm": best_record["trackedRmseMm"],
            "objective": best_record["objective"],
            **({"validationChamferMm": val_chamfer} if val_chamfer is not None else {}),
            **({"validationTrackedRmseMm": val_rmse} if val_rmse is not None else {}),
        },
        "finalRolloutObjective": final_res["objective"],
    }
    (out_dir / "calibration_result.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    return summary


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Hot single-process CMA-ES cloth calibration runner for NeDO-Shell")
    parser.add_argument("--model-json", required=True, help="Path to PhysicalModelIR JSON")
    parser.add_argument("--obs-tracks", required=True, help="Path to observed 3D cloth tracks (.npz or .json)")
    parser.add_argument("--weights", required=True, help="Path to NeDO inference weights .pt")
    parser.add_argument("--output", required=True, help="Output directory for calibration & rollout artifacts")
    parser.add_argument("--base-config", default="config.yaml", help="Path to NeDO base config.yaml")
    parser.add_argument("--params-json", default=None, help="Optional JSON list of calibration param specs")
    parser.add_argument("--max-evals", type=int, default=24, help="Maximum total evaluations (including baseline)")
    parser.add_argument("--population-size", type=int, default=0, help="Optional CMA-ES population size")
    parser.add_argument(
        "--validation-mode",
        choices=["full_sequence", "holdout", "cross_trajectory"],
        default="full_sequence",
        help="Evaluation protocol (defaults to full_sequence per ADR-0003)",
    )
    parser.add_argument("--holdout-ratio", type=float, default=0.2, help="Holdout fraction when validation-mode=holdout")
    parser.add_argument("--cross-trajectory", default=None, help="Optional second trajectory path for cross_trajectory validation")
    parser.add_argument("--seed", type=int, default=42)
    return parser


def main() -> None:
    parser = build_arg_parser()
    args = parser.parse_args()
    run_calibration(args)


if __name__ == "__main__":
    main()
