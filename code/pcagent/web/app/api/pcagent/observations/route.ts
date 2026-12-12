import { NextResponse } from "next/server";
import { getPcagentRuntime, validateObservation, type PhysicalTaskType } from "@/lib/pcagent-runtime";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const rt = getPcagentRuntime();
  const url = new URL(request.url);
  const observationId = url.searchParams.get("observationId")?.trim();
  const taskType = (url.searchParams.get("taskType")?.trim() || undefined) as PhysicalTaskType | undefined;

  if (observationId) {
    const observation = rt.observationStore.get(observationId);
    if (!observation) {
      return NextResponse.json({ error: `Observation not found: ${observationId}` }, { status: 404 });
    }
    const validation = validateObservation(observation, taskType ?? observation.taskHint ?? "cloth");
    const integrity = rt.observationStore.verifyIntegrity(observationId);
    return NextResponse.json({ workspace: rt.workspaceSpec, observation, validation, integrity });
  }

  const query = url.searchParams.get("query") ?? undefined;
  const observations = rt.observationStore.list({ taskHint: taskType, query });
  const validations = Object.fromEntries(
    observations.map((obs) => [obs.observationId, validateObservation(obs, taskType ?? obs.taskHint ?? "cloth")]),
  );
  return NextResponse.json({
    workspace: rt.workspaceSpec,
    observations,
    validations,
  });
}

export async function POST(request: Request) {
  const rt = getPcagentRuntime();
  try {
    const body = (await request.json()) as {
      action?: "ingest" | "validate" | "confirm";
      sourcePath?: string;
      observationId?: string;
      name?: string;
      taskHint?: PhysicalTaskType;
      taskType?: PhysicalTaskType;
      metadata?: Record<string, unknown>;
      notes?: string;
      gapId?: string;
      field?: string;
      decision?: "accept_prior" | "provide_measured" | "acknowledge_gap";
      value?: number | string;
      unit?: string;
      confirmedBy?: string;
      note?: string;
    };

    const action = body.action ?? "ingest";
    if (action === "ingest") {
      if (!body.sourcePath?.trim()) {
        return NextResponse.json({ error: "sourcePath is required" }, { status: 400 });
      }
      const observation = rt.observationStore.ingest({
        sourcePath: body.sourcePath.trim(),
        observationId: body.observationId?.trim() || undefined,
        name: body.name?.trim() || undefined,
        taskHint: body.taskHint,
        metadata: body.metadata,
        notes: body.notes,
      });
      const validation = validateObservation(observation, body.taskHint ?? "cloth");
      rt.workbenchBus.emit({
        action: "observations_updated",
        message: `已登记只读观测包 ${observation.observationId}`,
      });
      return NextResponse.json({ workspace: rt.workspaceSpec, observation, validation });
    }

    if (action === "validate") {
      if (!body.observationId?.trim()) {
        return NextResponse.json({ error: "observationId is required" }, { status: 400 });
      }
      const observation = rt.observationStore.get(body.observationId.trim());
      if (!observation) {
        return NextResponse.json({ error: `Observation not found: ${body.observationId}` }, { status: 404 });
      }
      const validation = validateObservation(observation, body.taskType ?? observation.taskHint ?? "cloth");
      return NextResponse.json({ observation, validation });
    }

    if (action === "confirm") {
      if (!body.observationId?.trim() || !body.gapId?.trim() || !body.field?.trim()) {
        return NextResponse.json({ error: "observationId, gapId, and field are required" }, { status: 400 });
      }
      const observation = rt.observationStore.recordConfirmation(body.observationId.trim(), {
        gapId: body.gapId.trim(),
        field: body.field.trim(),
        decision: body.decision ?? "accept_prior",
        value: body.value,
        unit: body.unit,
        confirmedBy: body.confirmedBy ?? "workbench_user",
        note: body.note,
      });
      const validation = validateObservation(observation, body.taskType ?? observation.taskHint ?? "cloth");
      rt.workbenchBus.emit({
        action: "observations_updated",
        message: `已确认观测缺失项 ${body.field}`,
      });
      return NextResponse.json({ observation, validation });
    }

    return NextResponse.json({ error: `Unsupported action: ${String(action)}` }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    );
  }
}
