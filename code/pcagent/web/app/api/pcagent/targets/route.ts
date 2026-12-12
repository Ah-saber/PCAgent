import { NextResponse } from "next/server";
import { getPcagentRuntime, type ComputeTarget } from "@/lib/pcagent-runtime";

export const runtime = "nodejs";

export async function GET() {
  const rt = getPcagentRuntime();
  return NextResponse.json({
    targets: rt.targetStore.list(),
    weights: rt.runManager.listWeights(),
  });
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as ComputeTarget;
    const rt = getPcagentRuntime();
    const saved = rt.targetStore.upsert(body);
    return NextResponse.json({ target: saved, targets: rt.targetStore.list() });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    );
  }
}

export async function DELETE(request: Request) {
  const { searchParams } = new URL(request.url);
  const id = searchParams.get("id");
  if (!id) return NextResponse.json({ error: "Missing target id" }, { status: 400 });
  const rt = getPcagentRuntime();
  const removed = rt.targetStore.remove(id);
  return NextResponse.json({ removed, targets: rt.targetStore.list() });
}
