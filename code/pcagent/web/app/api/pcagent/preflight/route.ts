import { NextResponse } from "next/server";
import { getPcagentRuntime, runGpuPreflight } from "@/lib/pcagent-runtime";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as { targetId?: string; gpuId?: number; envKey?: string };
    if (!body.targetId) {
      return NextResponse.json({ error: "targetId is required" }, { status: 400 });
    }
    const rt = getPcagentRuntime();
    const target = rt.targetStore.get(body.targetId);
    if (!target) {
      return NextResponse.json({ error: `Unknown target: ${body.targetId}` }, { status: 404 });
    }
    const gpuId = typeof body.gpuId === "number" ? body.gpuId : target.defaultGpuId;
    const envKey = typeof body.envKey === "string" && body.envKey.trim() ? body.envKey.trim() : "nedo";
    const report = await runGpuPreflight(target, rt.transport, gpuId, { envKey });
    return NextResponse.json({ report });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}
