import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { NextResponse } from "next/server";
import { getPcagentRuntime, probeRemoteBlender } from "@/lib/pcagent-runtime";

export const runtime = "nodejs";

interface McpConfigDoc {
  mcpServers?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

const BLENDERWRIGHT_PRESET = {
  command: "uvx",
  args: ["blenderwright"],
  exposure: "direct",
};

function resolveRepoMcpPath(stateDir: string): string {
  return resolve(stateDir, "..", ".pi", "mcp.json");
}

function readMcpStatus(mcpPath: string): {
  mcpConfigured: boolean;
  mcpPath: string;
  hasBlenderwright: boolean;
  mcpConfigPreview: McpConfigDoc | null;
} {
  if (!existsSync(mcpPath)) {
    return {
      mcpConfigured: false,
      mcpPath,
      hasBlenderwright: false,
      mcpConfigPreview: null,
    };
  }
  try {
    const raw = readFileSync(mcpPath, "utf8");
    const parsed = JSON.parse(raw) as McpConfigDoc;
    const servers =
      parsed && typeof parsed === "object" && parsed.mcpServers && typeof parsed.mcpServers === "object"
        ? parsed.mcpServers
        : {};
    const hasBlenderwright = Object.prototype.hasOwnProperty.call(servers, "blenderwright");
    return {
      mcpConfigured: true,
      mcpPath,
      hasBlenderwright,
      mcpConfigPreview: parsed,
    };
  } catch {
    return {
      mcpConfigured: true,
      mcpPath,
      hasBlenderwright: false,
      mcpConfigPreview: null,
    };
  }
}

export async function GET() {
  const rt = getPcagentRuntime();
  const targets = rt.targetStore.list().map((target) => {
    const blenderEnv = target.environments?.blender;
    const defaultBlenderBin = posix.join(target.remoteWorkRoot, "blender-5.2", "blender");
    return {
      ...target,
      blenderConfigured: Boolean(blenderEnv),
      blenderBin: blenderEnv?.blenderBin ?? defaultBlenderBin,
    };
  });

  const runs = rt.runManager
    .listRuns()
    .filter((r) => r.kind === "blender")
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const mcpPath = resolveRepoMcpPath(rt.stateDir);
  const mcpStatus = readMcpStatus(mcpPath);

  return NextResponse.json({
    targets,
    runs,
    ...mcpStatus,
  });
}

export async function POST(request: Request) {
  const rt = getPcagentRuntime();
  try {
    const body = (await request.json()) as {
      action?: "install_mcp_preset" | "run_script" | "render_nedo_rollout" | "probe" | "export_asset";
      preset?: "blenderwright";
      targetId?: string;
      gpuId?: number;
      caseName?: string;
      scriptContent?: string;
      sourceRunId?: string;
      frame?: number;
      samples?: number;
      resolution?: [number, number];
    };

    const action = body.action;

    if (action === "install_mcp_preset") {
      const preset = body.preset ?? "blenderwright";
      if (preset !== "blenderwright") {
        return NextResponse.json({ error: `Unsupported MCP preset: ${String(preset)}` }, { status: 400 });
      }

      const mcpPath = resolveRepoMcpPath(rt.stateDir);
      let existing: McpConfigDoc = {};
      if (existsSync(mcpPath)) {
        try {
          const parsed = JSON.parse(readFileSync(mcpPath, "utf8")) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            return NextResponse.json(
              { error: ".pi/mcp.json exists but is not a JSON object; aborting to preserve user config." },
              { status: 409 },
            );
          }
          existing = parsed as McpConfigDoc;
        } catch {
          return NextResponse.json(
            { error: ".pi/mcp.json exists but contains invalid JSON; please fix it before installing preset." },
            { status: 409 },
          );
        }
      }

      const existingServers =
        existing.mcpServers && typeof existing.mcpServers === "object" && !Array.isArray(existing.mcpServers)
          ? existing.mcpServers
          : {};

      const merged: McpConfigDoc = {
        ...existing,
        mcpServers: {
          ...existingServers,
          blenderwright: {
            ...(existingServers.blenderwright ?? {}),
            ...BLENDERWRIGHT_PRESET,
          },
        },
      };

      mkdirSync(dirname(mcpPath), { recursive: true });
      writeFileSync(mcpPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");

      return NextResponse.json({
        ok: true,
        mcpPath,
        hasBlenderwright: true,
        config: merged,
      });
    }

    if (
      action === "run_script" ||
      action === "render_nedo_rollout" ||
      action === "probe" ||
      action === "export_asset"
    ) {
      const targetId =
        body.targetId?.trim() ||
        rt.targetStore.list().find((t) => t.id === "media_5090_8")?.id ||
        rt.targetStore.list()[0]?.id ||
        "media_5090_8";
      const gpuId = typeof body.gpuId === "number" ? body.gpuId : undefined;
      const samples = typeof body.samples === "number" && body.samples > 0 ? body.samples : 64;
      const resolution: [number, number] | undefined =
        Array.isArray(body.resolution) &&
        body.resolution.length === 2 &&
        typeof body.resolution[0] === "number" &&
        typeof body.resolution[1] === "number"
          ? [body.resolution[0], body.resolution[1]]
          : undefined;

      if (action === "probe") {
        const target = rt.targetStore.get(targetId);
        if (!target) {
          return NextResponse.json({ ok: false, error: `Unknown target: ${targetId}` }, { status: 404 });
        }
        const probeResult = await probeRemoteBlender(rt.transport, target, gpuId ?? target.defaultGpuId);
        return NextResponse.json({ ok: probeResult.ok, probe: probeResult });
      }

      let rolloutNpzPath: string | undefined;
      if (body.sourceRunId) {
        const srcRun = rt.runManager.getRun(body.sourceRunId);
        if (srcRun) {
          const art = srcRun.artifacts.find((a) => a.kind === "rollout_npz");
          rolloutNpzPath = art?.localPath || join(srcRun.localRunDir, "rollout.npz");
        }
      }

      if (action === "export_asset" || action === "render_nedo_rollout") {
        const run = await rt.blenderRunner.exportAsset({
          targetId,
          gpuId,
          caseName:
            body.caseName ||
            (body.sourceRunId ? `cycles-${body.sourceRunId.slice(0, 18)}` : "studio-export"),
          sourceRunId: body.sourceRunId,
          rolloutNpzPath,
          scriptContent: body.scriptContent,
          frame: typeof body.frame === "number" ? body.frame : undefined,
          renderCycles: true,
          renderMultiview: true,
          exportGlb: true,
          samples,
          resolution,
        });
        return NextResponse.json({ ok: run.status !== "failed", run });
      }

      // run_script
      const run = await rt.blenderRunner.runScript({
        targetId,
        gpuId,
        caseName: body.caseName || "studio-script",
        scriptContent: body.scriptContent,
        renderCycles: true,
        renderMultiview: true,
        exportGlb: true,
        runQa: true,
        samples,
        resolution,
      });
      return NextResponse.json({ ok: run.status !== "failed", run });
    }

    return NextResponse.json({ error: `Unsupported action: ${String(action)}` }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    );
  }
}
