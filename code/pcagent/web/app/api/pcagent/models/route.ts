import { join } from "node:path";
import { NextResponse } from "next/server";
import { getPcagentRuntime, validatePhysicalModelIR, type PhysicalTaskType } from "@/lib/pcagent-runtime";
import type { PhysicalBoundarySpec, PhysicalModelIR, PhysicalParameterEntry } from "../../../../../core/src/types";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const rt = getPcagentRuntime();
  const url = new URL(request.url);
  const modelId = url.searchParams.get("modelId")?.trim();
  if (modelId) {
    const model = rt.modelStore.get(modelId);
    if (!model) {
      return NextResponse.json({ error: `PhysicalModelIR not found: ${modelId}` }, { status: 404 });
    }
    return NextResponse.json({
      workspace: rt.workspaceSpec,
      model,
      validation: validatePhysicalModelIR(model),
    });
  }

  const taskType = (url.searchParams.get("taskType")?.trim() || undefined) as PhysicalTaskType | undefined;
  const observationId = url.searchParams.get("observationId")?.trim() || undefined;
  const slug = url.searchParams.get("slug")?.trim() || undefined;
  const models = rt.modelStore.list({ taskType, observationId, slug });
  return NextResponse.json({
    workspace: rt.workspaceSpec,
    models,
  });
}

export async function POST(request: Request) {
  const rt = getPcagentRuntime();
  try {
    const body = (await request.json()) as {
      action?: "create" | "confirm_prior" | "override_measured" | "compile";
      modelId?: string;
      slug?: string;
      taskType?: PhysicalTaskType;
      name?: string;
      observationId?: string;
      parameters?: Record<string, PhysicalParameterEntry>;
      geometry?: PhysicalModelIR["geometry"];
      boundary?: PhysicalBoundarySpec;
      solverDefaults?: PhysicalModelIR["solverDefaults"];
      updates?: Record<string, { value: number; unit?: string; note?: string; confirmedBy?: string }>;
      note?: string;
      outputDir?: string;
      remoteBaseConfigPath?: string;
    };

    const action = body.action ?? "create";
    if (action === "create") {
      if (!body.slug?.trim() || !body.taskType || !body.parameters) {
        return NextResponse.json({ error: "slug, taskType, and parameters are required" }, { status: 400 });
      }
      const obs = body.observationId ? rt.observationStore.get(body.observationId) ?? undefined : undefined;
      const model = rt.modelStore.create({
        slug: body.slug.trim(),
        taskType: body.taskType,
        name: body.name,
        parameters: body.parameters,
        geometry: body.geometry ?? {
          discretization: body.taskType === "cloth" ? "tri_shell" : body.taskType === "elastic" ? "tet_mesh" : "particles",
        },
        boundary: body.boundary ?? { mode: "free_drop" },
        lineage: {
          ...(body.observationId ? { observationId: body.observationId } : {}),
          ...(body.note ? { note: body.note } : {}),
        },
        solverDefaults: body.solverDefaults,
        observation: obs,
      });
      rt.workbenchBus.emit({ action: "models_updated", message: `已创建物理模型 ${model.modelId}` });
      return NextResponse.json({ model });
    }

    if (action === "confirm_prior") {
      if (!body.modelId?.trim() || !body.updates) {
        return NextResponse.json({ error: "modelId and updates are required" }, { status: 400 });
      }
      const model = rt.modelStore.confirmPrior(body.modelId.trim(), body.updates, body.note);
      rt.workbenchBus.emit({ action: "models_updated", message: `已确认先验并生成 ${model.modelId}` });
      return NextResponse.json({ model });
    }

    if (action === "override_measured") {
      if (!body.modelId?.trim() || !body.updates) {
        return NextResponse.json({ error: "modelId and updates are required" }, { status: 400 });
      }
      const model = rt.modelStore.overrideMeasured(body.modelId.trim(), body.updates, body.note);
      rt.workbenchBus.emit({ action: "models_updated", message: `已录入实测值并生成 ${model.modelId}` });
      return NextResponse.json({ model });
    }

    if (action === "compile") {
      if (!body.modelId?.trim()) {
        return NextResponse.json({ error: "modelId is required" }, { status: 400 });
      }
      const model = rt.modelStore.get(body.modelId.trim());
      if (!model) {
        return NextResponse.json({ error: `PhysicalModelIR not found: ${body.modelId}` }, { status: 404 });
      }
      const outDir = body.outputDir?.trim() || join(rt.modelStore.spec.modelsDir, model.modelId, "compiled", "nedo");
      const bundle = rt.nedoClothAdapter.compile(model, outDir, {
        remoteBaseConfigPath: body.remoteBaseConfigPath,
      });
      return NextResponse.json({ model, bundle });
    }

    return NextResponse.json({ error: `Unsupported action: ${String(action)}` }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    );
  }
}
