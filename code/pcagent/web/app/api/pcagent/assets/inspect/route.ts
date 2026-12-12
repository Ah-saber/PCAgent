import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { NextResponse } from "next/server";
import { getPcagentRuntime, inspectAsset } from "@/lib/pcagent-runtime";

export const runtime = "nodejs";

/**
 * Inspect either already-uploaded workspace files (`{ cwd, paths: string[] }`)
 * or multipart uploaded files (`multipart/form-data` with `cwd` + `files`),
 * and automatically ingest them into the unified PCAgent workspace asset store.
 */
export async function POST(request: Request) {
  const rt = getPcagentRuntime();
  try {
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("multipart/form-data")) {
      const form = await request.formData();
      const summaries = [];
      const registered = [];
      for (const entry of form.getAll("files")) {
        if (!(entry instanceof File)) continue;
        const buf = Buffer.from(await entry.arrayBuffer());
        const record = rt.assetStore.ingestAsset({
          fileName: entry.name,
          buffer: buf,
          source: "chat_drop",
          solver: "nedo",
        });
        registered.push(record);
        summaries.push(record.summary);
      }
      if (registered.length > 0) {
        rt.workbenchBus.emit({
          action: "assets_updated",
          assetId: registered[0].assetId,
          message: `对话拖拽已归档 ${registered.length} 个资产`,
        });
      }
      return NextResponse.json({ summaries, assets: registered, workspace: rt.workspaceSpec });
    }

    const body = (await request.json()) as { cwd?: string; paths?: string[] };
    if (!body.cwd || !Array.isArray(body.paths)) {
      return NextResponse.json({ error: "cwd and paths[] are required" }, { status: 400 });
    }
    const base = resolve(body.cwd);
    const summaries = [];
    const registered = [];
    for (const rel of body.paths) {
      const abs = resolve(base, rel);
      // Prevent path traversal outside workspace
      if (!abs.startsWith(base)) continue;
      if (!existsSync(abs)) continue;
      try {
        const record = rt.assetStore.ingestAsset({
          fileName: basename(abs),
          sourcePath: abs,
          source: "chat_drop",
          solver: "nedo",
        });
        registered.push(record);
        summaries.push(record.summary);
      } catch {
        summaries.push(inspectAsset(abs));
      }
    }
    if (registered.length > 0) {
      rt.workbenchBus.emit({
        action: "assets_updated",
        assetId: registered[0].assetId,
      });
    }
    return NextResponse.json({ summaries, assets: registered, workspace: rt.workspaceSpec });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    );
  }
}
