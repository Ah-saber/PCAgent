import { NextResponse } from "next/server";
import {
  getPcagentRuntime,
  type WorkbenchCommandAction,
  type WorkbenchTabKey,
} from "@/lib/pcagent-runtime";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const rt = getPcagentRuntime();
  const url = new URL(request.url);
  const afterSeq = Number.parseInt(url.searchParams.get("after") ?? "0", 10) || 0;
  const encoder = new TextEncoder();

  let unsubscribe: (() => void) | null = null;
  let keepAlive: ReturnType<typeof setInterval> | null = null;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (payload: unknown) => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        } catch {
          // stream closed
        }
      };

      send({ type: "ready", latestSeq: rt.workbenchBus.getLatestSeq(), workspace: rt.workspaceSpec });

      if (afterSeq > 0) {
        for (const ev of rt.workbenchBus.getRecent(afterSeq)) {
          send({ type: "command", event: ev });
        }
      }

      unsubscribe = rt.workbenchBus.subscribe((event) => {
        send({ type: "command", event });
      });

      keepAlive = setInterval(() => {
        try {
          controller.enqueue(encoder.encode(": keepalive\n\n"));
        } catch {
          if (keepAlive) clearInterval(keepAlive);
        }
      }, 15_000);
    },
    cancel() {
      if (keepAlive) clearInterval(keepAlive);
      unsubscribe?.();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    },
  });
}

export async function POST(request: Request) {
  try {
    const body = (await request.json()) as {
      editResult?: { id: string; error?: string };
      action?: WorkbenchCommandAction;
      tab?: WorkbenchTabKey;
      runId?: string;
      assetId?: string;
      filePath?: string;
      fileName?: string;
      showVideo?: boolean;
      message?: string;
    };
    if (body.editResult && typeof body.editResult.id === "string") {
      const { id, error } = body.editResult;
      const ok = getPcagentRuntime().workbenchBus.finishSceneEdit(id, error?.slice(0, 256));
      return NextResponse.json({ ok }, { status: ok ? 200 : 409 });
    }
    if (!body.action || body.action === "edit_scene") {
      return NextResponse.json({ error: "action is required" }, { status: 400 });
    }
    const rt = getPcagentRuntime();
    const event = rt.workbenchBus.emit({
      action: body.action,
      tab: body.tab,
      runId: body.runId,
      assetId: body.assetId,
      filePath: body.filePath,
      fileName: body.fileName,
      showVideo: body.showVideo,
      message: body.message,
    });
    return NextResponse.json({ event });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    );
  }
}
