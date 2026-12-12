---
status: accepted
date: 2026-12-11
---

# 0001 — Use Local `agegr/pi-web` + `pi-coding-agent` With Direct SSH to GPU Servers

We will build the PCAgent Demo Harness and GUI locally (Windows-first, not deployed on Linux) by adapting `agegr/pi-web` (MIT, Next.js + React, Web-first with PWA and optional thin desktop shell) on top of the npm `@earendil-works/pi-coding-agent` package, and dispatch NeDO workloads to remote Linux NVIDIA GPU servers over direct SSH without deploying a persistent GPU-side server daemon.

## Considered Options

- **Adapt in-repo `code/pi/apps/p4`**: Rejected because `p4` is a separate Chord + Durable architecture (does not depend on `pi-coding-agent`), requires a POSIX server with Node >= 26.3.1, and uses three-facet p4 plugins rather than native `SKILL.md`.
- **Fork a desktop-first Electron client (`minghinmatthewlam/pi-gui`)**: Rejected because it assumes local Git worktree workflows and adds desktop packaging friction before validating core physical-computing workflows; a Web-first GUI gives PWA desktop mode immediately and can be wrapped in a thin Tauri/Electron shell later with 100% UI reuse.
- **Deploy a GPU-side HTTP/FastAPI Runner daemon**: Rejected for the Demo to keep GPU servers zero-daemon and immediately compatible with existing SSH-accessible multi-GPU machines; the core Runner abstraction keeps this swap possible later.

## Consequences

- `code/pi/` remains a read-only local reference; all PCAgent implementation lives under `code/pcagent/`.
- `agegr/pi-web` Windows compatibility and `@earendil-works/pi-coding-agent` version alignment must be verified at the start of implementation.
- Remote SSH tooling must pass host aliases as discrete argv arguments (our aliases contain `#`), support explicit Conda/Python full paths for non-interactive SSH, and enforce explicit `CUDA_VISIBLE_DEVICES` selection without touching non-PCAgent GPU processes.
