---
status: accepted (partially refined by ADR-0006)
date: 2026-12-16
---

# 0005 — Spline-Style Imperative 3D Studio UI and Dual-Path Blender 5.2 LTS Pipeline

> **Refinement note (2026-12-17):** The clause preserving a toggle back to the legacy chat-first classic split view (Section 1, bullet 3) is refined by [ADR-0006](./0006-newton-primary-thin-model-manifest-and-two-tier-license.md), which designates the Spline 3D Studio as the sole primary UI baseline and schedules removal of the legacy split-screen toggle for Phase 4A. The original decision record below is retained verbatim.

We will evolve the PCAgent Web GUI into a **Spline-inspired 3D Development Studio** built on imperative `three@0.187.0` + `zustand` + `react-resizable-panels` + Radix/Tailwind 4 primitives, and integrate **Blender 5.2 LTS** through a dual-path permissive-licensed architecture:

1. **Imperative `three@0.187.0` 3D Studio Engine (No R3F/Drei v10)**:
   - Reuse the already-installed `three@0.187.0` addons (`OrbitControls`, `TransformControls`, `GLTFLoader`, `HDRLoader`, `RoomEnvironment`, `EffectComposer`/`OutlinePass`) paired with `three-viewport-gizmo`, `zustand` v5, `react-resizable-panels` v4, Radix UI, `lucide-react`, and `react-colorful`.
   - Implement click-selection and 6-plane `THREE.Frustum` marquee box-selection + lightweight SVG/Canvas annotation cropping directly over the WebGL viewport, forwarding `[↳ Object]` chips and cropped PNGs through `pi-web`'s native `ChatInput` image attachment pipeline.
   - Preserve 100% of existing Pi session/chat/MCP/settings UX and Phase-1/2 PCAgent capabilities (`Compute`, `Calibrate`, `Assets/Observations/Models`, `Runs`, `3D & Video`) inside the Studio shell with a toggle back to classic split view.
2. **Dual-Path Blender 5.2 LTS Integration (100% MIT/Apache-2.0 Core)**:
   - Standardize on **Blender 5.2 LTS** across local Windows and remote Linux RTX 5090 Compute Targets (Blender 4.2 LTS lacks RTX 5090 `sm_120` Cycles CUDA/OptiX support and is incompatible with `EL4CTEO/blender-skills` and `HoldMyBeer-gg/blenderwright`).
   - **Remote RTX 5090 Headless Path**: Reuse PCAgent's SSH `ComputeTarget` runner with curated MIT scripts/guides from `EL4CTEO/blender-skills` (`run_in_blender.py`, Cycles + `OPTIX` + explicit `CUDA_VISIBLE_DEVICES`, zero X11/EGL dependency), returning multi-view PNG renders & GLB exports directly to Pi's multimodal VLM loop and the Web 3D Studio.
   - **Local Interactive MCP Path**: Reuse `pi-web`'s built-in MCP Host (`.pi/mcp.json` + Settings › MCP) configured for MIT `HoldMyBeer-gg/blenderwright` (with `capture_viewport` set to `exposure: "direct"` and scoped tool exposure), while allowing power users to optionally configure external GPL-3.0 `ahujasid/mcp-for-blender` out-of-process without vendoring any GPL code.

## Considered Options

- **Adopt `@react-three/fiber` v9 + `@react-three/drei` v10**: Rejected because Drei v10's `three-stdlib` lags `three@0.187.0` (r185+ shifts target Drei v11/R3F v10), adds Next.js 16 dual-bundler SSR/StrictMode friction, and fits worse than imperative Three.js for high-frequency NeDO cloth vertex-buffer playback and synchronous viewport cropping.
- **Run a socket-based Blender MCP server on shared RTX 5090 servers**: Rejected because persistent remote sockets break PCAgent's isolated per-Run `CUDA_VISIBLE_DEVICES` multi-GPU model and fail when Workbench/EEVEE expect X11/EGL.
- **Vendor `ahujasid/mcp-for-blender` (GPL-3.0) or `tldraw` (commercial license)**: Rejected to strictly preserve PCAgent's MIT/Apache-2.0 license hygiene (`CONTEXT.md`).

## Consequences

- Only 6 lightweight MIT/ISC frontend packages are added, with zero React 19 or Next 16 bundler conflicts.
- Both live interactive local Blender (via MCP) and headless RTX 5090 Cycles OptiX GPU rendering (via SSH Tools) share the same GLB interchange, VLM visual self-check loop, and unified `pcagent_workspace/` provenance.
- Existing Phase-1 and Phase-2 tests, observations, physical models, and calibration workflows remain intact.
