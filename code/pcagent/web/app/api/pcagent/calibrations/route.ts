import { NextResponse } from "next/server";
import { getPcagentRuntime } from "@/lib/pcagent-runtime";
import type { CalibrationSpec } from "../../../../../core/src/types";

export const runtime = "nodejs";

export async function GET(request: Request) {
  const rt = getPcagentRuntime();
  const url = new URL(request.url);
  const runId = url.searchParams.get("runId")?.trim();
  const poll = url.searchParams.get("poll") === "1";

  try {
    if (runId) {
      const run = poll
        ? await rt.calibrationRunner.pollCalibration(runId)
        : rt.calibrationRunner.getRun(runId);
      if (!run) {
        return NextResponse.json({ error: `Calibration run not found: ${runId}` }, { status: 404 });
      }
      return NextResponse.json({ run });
    }
    return NextResponse.json({
      runs: rt.calibrationRunner.listCalibrationRuns(),
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    );
  }
}

export async function POST(request: Request) {
  const rt = getPcagentRuntime();
  try {
    const body = (await request.json()) as Partial<CalibrationSpec> & {
      action?: "submit" | "cancel";
      runId?: string;
    };

    if (body.action === "cancel") {
      if (!body.runId?.trim()) {
        return NextResponse.json({ error: "runId is required to cancel calibration" }, { status: 400 });
      }
      const run = await rt.calibrationRunner.cancelCalibration(body.runId.trim());
      return NextResponse.json({ run });
    }

    if (!body.targetId || !body.modelId || !body.obsTracksPath) {
      return NextResponse.json(
        { error: "targetId, modelId, and obsTracksPath are required" },
        { status: 400 },
      );
    }

    const run = await rt.calibrationRunner.submitClothCalibration({
      targetId: body.targetId,
      gpuId: body.gpuId,
      modelId: body.modelId,
      observationId: body.observationId,
      obsTracksPath: body.obsTracksPath,
      caseName: body.caseName,
      weightsPath: body.weightsPath,
      params: body.params,
      maxEvals: body.maxEvals,
      populationSize: body.populationSize,
      validationMode: body.validationMode,
      holdoutRatio: body.holdoutRatio,
      crossTrajectoryPath: body.crossTrajectoryPath,
    });
    return NextResponse.json({ run });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    );
  }
}
