---
status: accepted
date: 2026-12-19
---

# 0007 — Operation-First Professional Workbench, Three First-Class Pi Agents, and Declarative Agent Action Encapsulation

Building on the single 3D Studio shell established in [ADR-0005](./0005-spline-3d-studio-and-dual-blender-pipeline.md) and [ADR-0006](./0006-newton-primary-thin-model-manifest-and-two-tier-license.md), we replace the chat-first left-column layout and single-session prompt workflow with an **operation-first scientific modeling and simulation workbench** backed by **three first-class Pi Agents** and a **declarative `Agent Action` encapsulation layer**, while preserving the existing local Node/Next.js `Core`, SSH GPU execution, and Pi runtime stack:

1. **Operation-First Workbench UI (Existing Studio Visual System + SimScale Workflow Tree + Flat Scientific Inspector + Floating Chat)**:
   - **Strict visual continuity with existing `[data-pcagent-studio="true"]`**: retain the exact neutral-graphite monochrome surface system (`--bg: #1e1e1f`, `--bg-panel: #252526`, `--border: rgb(255 255 255 / 9%)`, inset `#383e45` rounded 3D stage, single restrained `#79aaff` accent, 48px top bar) and the quiet, borderless, flat-row discipline already established in `MedicalInspector.tsx`. Explicitly forbid decorative gradients, neon/glowing status pills, rainbow role badges, and nested bordered card clutter.
   - Remove the permanently docked left `Agent` chat column; move AI conversation into a collapsible floating window (with top-bar `Ctrl+K` / assistant toggle) as an escape hatch for open-ended requests.
   - Organize the `物理` domain into three tracks (`物理建模` / `物理仿真` / `后处理与渲染`, peer to `医学`), using a SimScale-style workflow tree with subtle status markers paired with on-demand step configuration drawers, a flat right inspector separating mechanical constitutive properties (SI units + quiet `Provenance` labels) from visual PBR/rendering settings, and a synchronized bottom dock (timeline, observation/error curves, and structured Agent step ledger).
2. **Three First-Class Persistent Pi Agents (Subagents On Demand Only)**:
   - Run `Coordinator Agent`, `Modeling Agent` (inverse problem: `Observation` → `Physical Model` → `Calibration`), and `Simulation Agent` (forward problem & post-processing: preflight → compile → trajectory/rollout → diagnostics → Blender Cycles render) as three persistent, workspace-scoped peer Pi sessions sharing the same local `Core` and `pcagent_workspace/` state, each with scoped `Skill` and `Tool` whitelists and independent context reset.
   - Enforce **structured handoff without raw chat-history copying** (cross-agent delegation passes `Core` artifact IDs and structured fact summaries only) and **single-agent serial / cross-agent parallel concurrency** (each role queues/aborts its own work serially while distinct roles may execute concurrently on separate GPUs and immutable `Physical Model` / isolated `Run` directories).
   - Reserve Pi native subagents for disposable, parallel, or isolated sub-tasks spawned *inside* a domain agent (e.g., multi-target GPU preflight, 2×2 Blender visual QA loop, parallel prior sweeps), rather than demoting core modeling and simulation capabilities to short-lived subagents.
3. **Two-Tier Control Dispatch, Track-Adaptive Selection, & Declarative `Agent Action` Encapsulation**:
   - **Deterministic direct controls** (viewport toggles, version switching, manual parameter `Apply` creating `vN+1`, explicit prior approval click, job cancel, preflight refresh) call `Core` HTTP APIs directly with zero LLM latency.
   - **Agent-backed professional controls** are registered as declarative `Agent Action` specs (`actionId`, `ownerAgent`, preconditions, two-tier default-auto/advanced `inputSchema`, skill/tool scope, and risk gate). Clicking a control dispatches a typed `ActionInvocation` directly to its owner Agent (`Modeling` / `Simulation` / `Coordinator`), streams a live step ledger over SSE, renders inline human-in-the-loop proposal/approval cards in place (no chat reply required), and commits structured state deltas back to the viewport and inspector.
   - **Track-adaptive 3D selection bar**: keep click selection, 6-plane `box_select`, and viewport cropping, adapting contextual actions to the active track (`pin`/boundary assignment in `物理建模`, unseen-trajectory handle binding in `物理仿真`, lookdev adjustments in `后处理与渲染`) alongside a secondary attach-to-floating-assistant option.

## Considered Options

- **Keep the chat-first left sidebar and add shortcut buttons that paste text into chat**: Rejected because it still presents as a chatbot wrapper rather than a professional physics workbench, hides step readiness and missing-data gates, and produces fragile free-text output instead of reviewable structured cards.
- **Demote `Modeling Agent` and `Simulation Agent` to disposable subagents invoked through `Coordinator` on every click**: Rejected because both modeling and simulation require long-running domain continuity across dozens of iterations, single-domain clicks should not incur an unnecessary coordinator hop, and each domain agent itself needs freedom to spawn subagents for sub-tasks.
- **Route every UI click through an LLM, or hardcode every workflow into rigid non-agent REST endpoints**: Rejected at both extremes—routing deterministic viewport/CRUD clicks through an LLM ruins responsiveness and predictability, while removing agents from workflow buttons sacrifices adaptive tool selection, missing-observation checks, and failure diagnosis.
- **Rewrite the backend in FastAPI / SQLite / PostgreSQL / LangGraph to match external proposal drafts**: Rejected because the existing local Node/Next.js `Core` + SSH multi-5090 scheduler + `pi-web` multi-session runtime already matches lab hardware constraints and avoids weeks of non-functional rewrite churn.

## Consequences

- `ADR-0005` and `ADR-0006`'s left-panel permanently mounted `Agent` chat slot is superseded by the floating AI assistant drawer + bottom `Agent` execution ledger; the five-slot Studio shell and `物理` / `医学` Domain Mode architecture remain intact.
- Existing `Core` APIs, `Observation`/`Physical Model`/`Run` invariants, `Provenance` confirmation gates, and `NeDO`/`Blender`/`TumorTwin` pipelines stay unchanged underneath; the primary refactor lives in the Studio UI layer, the `Action Registry` + typed dispatch bridge, and per-agent Pi session/tool profiles.
- Every future domain `Skill` (e.g., `Newton`, `RoboSimStudio`, `EmbodiedGen`, `TumorTwin`) exposes its user-facing operations by registering typed `Agent Action` specs rather than ad-hoc chat prompts.
