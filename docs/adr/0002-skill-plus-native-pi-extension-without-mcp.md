---
status: accepted
date: 2026-12-11
---

# 0002 — Use `SKILL.md` + Framework-Agnostic Core + Native Pi Extension (Defer MCP)

We will organize NeDO and GPU compute capabilities into three layers: domain workflow and validation rules in `SKILL.md`, a framework-agnostic TypeScript core module for SSH/preflight/NeDO job management, and a thin native Pi Extension (`pi.registerTool`) exposing structured tools plus an approval-gated general `ssh_exec` tool. We intentionally defer wrapping these tools as an MCP Server for the Demo.

## Considered Options

- **Pure `SKILL.md` + built-in `bash` tool**: Rejected because raw shell output makes structured GUI Run tracking, progress/metrics streaming, cancellation, and command approval gates brittle on Windows↔Linux boundaries.
- **Dedicated MCP Server for NeDO**: Rejected for the Demo despite MCP being prominent in our open-source survey (`CAE-Agent-Hub`, `openPASO`), because an extra local MCP process adds transport/lifecycle overhead while losing native Pi Extension hooks (`onUpdate` streaming progress, structured `details` for GUI cards, and `tool_call` approval interception).

## Consequences

- Environment installation on remote GPU servers is not hardcoded as a solver-specific installer; instead, read-only `gpu_preflight` plus approval-gated `ssh_exec` lets the model adapt to each server's actual Conda/uv/proxy setup under human review.
- Because business logic lives in a framework-agnostic core module, exposing an MCP Server later for cross-client reuse (e.g., Cursor/Claude Desktop) only requires adding a thin MCP adapter without rewriting core logic.
- External third-party solver MCP servers can still be attached directly through `@earendil-works/pi-mcp` in future phases.
