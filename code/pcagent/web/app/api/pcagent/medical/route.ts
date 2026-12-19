import { readFileSync } from "node:fs";
import { NextResponse } from "next/server";
import { getPcagentRuntime } from "@/lib/pcagent-runtime";
import { MedicalBundleStore, MedicalBundleStoreError } from "@/lib/medical/bundle-store";

export const runtime = "nodejs";

export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url);
    const caseId = searchParams.get("caseId");
    const asset = searchParams.get("asset");
    const { stateDir } = getPcagentRuntime();
    const store = new MedicalBundleStore(stateDir);

    if (!caseId) {
      return NextResponse.json({ ok: true, cases: store.listCases() });
    }

    if (asset !== null) {
      const resolved = store.resolveCaseAsset(caseId, asset);
      const data = readFileSync(resolved.filePath);
      return new NextResponse(data, {
        status: 200,
        headers: {
          "Content-Type": resolved.mimeType,
          "Content-Length": String(resolved.sizeBytes),
          "Cache-Control": "public, max-age=300",
        },
      });
    }

    const manifest = store.loadCaseManifest(caseId);
    return NextResponse.json({ ok: true, manifest });
  } catch (err) {
    if (err instanceof MedicalBundleStoreError) {
      return NextResponse.json({ ok: false, error: err.message }, { status: err.status });
    }
    return NextResponse.json(
      { ok: false, error: err instanceof Error ? err.message : "读取医学展示包失败。" },
      { status: 500 },
    );
  }
}
