import { NextResponse } from "next/server";
import { getPcagentRuntime } from "@/lib/pcagent-runtime";

export const runtime = "nodejs";

export async function GET() {
  const rt = getPcagentRuntime();
  return NextResponse.json({
    mode: rt.approvalGate.getMode(),
    pending: rt.approvalGate.listPending(),
    recent: rt.approvalGate.listRecent(20),
  });
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as {
      id?: string;
      decision?: "approve" | "reject";
      note?: string;
      mode?: "auto" | "ask";
    };
    const rt = getPcagentRuntime();

    if (body.mode === "auto" || body.mode === "ask") {
      const mode = rt.approvalGate.setMode(body.mode);
      return NextResponse.json({
        mode,
        pending: rt.approvalGate.listPending(),
      });
    }

    if (!body.id || (body.decision !== "approve" && body.decision !== "reject")) {
      return NextResponse.json(
        { error: "Provide either mode ('auto' | 'ask') or id + decision ('approve' | 'reject')" },
        { status: 400 },
      );
    }

    const settled =
      body.decision === "approve"
        ? rt.approvalGate.approve(body.id, body.note)
        : rt.approvalGate.reject(body.id, body.note);
    if (!settled) {
      return NextResponse.json({ error: `Approval request not found or already settled: ${body.id}` }, { status: 404 });
    }
    return NextResponse.json({
      mode: rt.approvalGate.getMode(),
      approval: settled,
      pending: rt.approvalGate.listPending(),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    );
  }
}
