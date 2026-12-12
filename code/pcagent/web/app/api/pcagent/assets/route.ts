import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { NextResponse } from "next/server";
import { getPcagentRuntime, type WorkspaceAssetCategory } from "@/lib/pcagent-runtime";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const rt = getPcagentRuntime();
  const url = new URL(request.url);
  const assetId = url.searchParams.get("assetId")?.trim();
  const includeContent = url.searchParams.get("includeContent") === "1";
  if (assetId) {
    const asset = rt.assetStore.getAsset(assetId);
    if (!asset) {
      return NextResponse.json({ error: `Asset not found: ${assetId}` }, { status: 404 });
    }
    let content: string | undefined;
    if (includeContent && existsSync(asset.localPath) && asset.sizeBytes <= 512 * 1024) {
      content = readFileSync(asset.localPath, "utf8");
    }
    return NextResponse.json({ asset, content });
  }

  const category = url.searchParams.get("category") as WorkspaceAssetCategory | null;
  const solver = url.searchParams.get("solver") ?? undefined;
  const query = url.searchParams.get("query") ?? undefined;

  return NextResponse.json({
    workspace: rt.workspaceSpec,
    assets: rt.assetStore.listAssets({
      category: category ?? undefined,
      solver,
      query,
    }),
  });
}

export async function POST(request: Request) {
  const rt = getPcagentRuntime();
  try {
    const contentType = request.headers.get("content-type") ?? "";
    if (contentType.includes("multipart/form-data")) {
      const form = await request.formData();
      const solver = String(form.get("solver") ?? "nedo").trim() || "nedo";
      const rawTags = String(form.get("tags") ?? "").trim();
      const tags = rawTags ? rawTags.split(",").map((s) => s.trim()).filter(Boolean) : [];
      const created = [];
      for (const entry of form.getAll("files")) {
        if (!(entry instanceof File)) continue;
        const buf = Buffer.from(await entry.arrayBuffer());
        const record = rt.assetStore.ingestAsset({
          fileName: entry.name,
          buffer: buf,
          source: "workbench_upload",
          solver,
          tags,
        });
        created.push(record);
      }
      if (created.length > 0) {
        rt.workbenchBus.emit({
          action: "assets_updated",
          assetId: created[0].assetId,
          message: `已导入 ${created.length} 个资产到工作区`,
        });
      }
      return NextResponse.json({
        workspace: rt.workspaceSpec,
        assets: created,
      });
    }

    const body = (await request.json()) as {
      sourcePath?: string;
      name?: string;
      solver?: string;
      tags?: string[];
    };
    if (!body.sourcePath || !existsSync(body.sourcePath)) {
      return NextResponse.json({ error: "Existing sourcePath is required" }, { status: 400 });
    }
    const record = rt.assetStore.ingestAsset({
      fileName: body.name?.trim() || basename(body.sourcePath),
      sourcePath: body.sourcePath,
      source: "workbench_upload",
      solver: body.solver ?? "nedo",
      tags: Array.isArray(body.tags) ? body.tags : [],
    });
    rt.workbenchBus.emit({
      action: "assets_updated",
      assetId: record.assetId,
      message: `已登记资产 ${record.name}`,
    });
    return NextResponse.json({ workspace: rt.workspaceSpec, asset: record });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    );
  }
}

export async function DELETE(request: Request) {
  const rt = getPcagentRuntime();
  const url = new URL(request.url);
  const assetId = url.searchParams.get("assetId")?.trim();
  const deleteFile = url.searchParams.get("deleteFile") === "1";
  if (!assetId) {
    return NextResponse.json({ error: "assetId is required" }, { status: 400 });
  }
  const removed = rt.assetStore.removeAsset(assetId, deleteFile);
  if (!removed) {
    return NextResponse.json({ error: `Asset not found: ${assetId}` }, { status: 404 });
  }
  rt.workbenchBus.emit({ action: "assets_updated" });
  return NextResponse.json({ ok: true, assetId });
}
