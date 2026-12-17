"use client";

import React, { useMemo, useState } from "react";
import type {
  CalibrationIterationRecord,
  CalibrationValidationMode,
  ComputeTarget,
  DiagnosticCard,
  NedoRunRecord,
  ObservationRecord,
  ObservationValidationReport,
  PhysicalModelIR,
  PhysicalTaskType,
  ProvenanceKind,
} from "../../core/src/types";

interface Props {
  targets: ComputeTarget[];
  selectedTargetId: string;
  selectedGpuId: number;
  onSelectTarget: (targetId: string) => void;
  onSelectGpu: (gpuId: number) => void;
  observations: ObservationRecord[];
  obsValidations: Record<string, ObservationValidationReport>;
  models: PhysicalModelIR[];
  calibrationRuns: NedoRunRecord[];
  selectedCalibRunId: string | null;
  onSelectCalibRun: (runId: string) => void;
  calibrationSeries: CalibrationIterationRecord[];
  onRefresh: (runId?: string, pollRemote?: boolean) => Promise<void>;
  onIngestObservation: (sourcePath: string, name: string, taskHint: PhysicalTaskType) => Promise<void>;
  onConfirmObsGap: (
    observationId: string,
    gapId: string,
    field: string,
    decision: "accept_prior" | "provide_measured",
    value?: number | string,
    unit?: string,
  ) => Promise<void>;
  onOverrideMeasured: (modelId: string, paramKey: string, rawVal: string, unit: string) => Promise<void>;
  onCompileModel: (modelId: string) => Promise<void>;
  onRunAction: (runId: string, action: "cancel" | "render" | "diagnose" | "sync", artifactName?: string) => Promise<void>;
  onOpenViewer: (runId: string, showVideo: boolean) => void;
  onOpenFile?: (filePath: string, fileName?: string) => void;
  onSendToModel?: (prompt: string, mode?: "send" | "draft") => void;
}

function statusBadgeClass(status: string): string {
  if (status === "PASS" || status === "ok" || status === "completed") {
    return "border-emerald-500/40 bg-emerald-500/15 text-emerald-600 dark:text-emerald-300";
  }
  if (status === "WARN" || status === "warn" || status === "running" || status === "queued") {
    return "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-200";
  }
  return "border-rose-500/40 bg-rose-500/15 text-rose-700 dark:text-rose-200";
}

function provenanceBadgeClass(kind: ProvenanceKind): string {
  if (kind === "measured") return "border-emerald-500/40 bg-emerald-500/15 text-emerald-600 dark:text-emerald-300";
  if (kind === "optimized") return "border-sky-500/40 bg-sky-500/15 text-sky-600 dark:text-sky-300";
  if (kind === "prior") return "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-200";
  return "border-violet-500/40 bg-violet-500/15 text-violet-600 dark:text-violet-300";
}

function fmtNum(v: number | undefined, digits = 4): string {
  if (typeof v !== "number" || !Number.isFinite(v)) return "-";
  if (Math.abs(v) > 0 && Math.abs(v) < 0.01) return v.toExponential(2);
  if (Math.abs(v) >= 100) return v.toFixed(1);
  return Number(v.toPrecision(digits)).toString();
}

function fmtDelta(baseline: number, best: number): { text: string; improved: boolean } {
  if (!Number.isFinite(baseline) || !Number.isFinite(best) || baseline === 0) {
    return { text: "-", improved: false };
  }
  const diff = best - baseline;
  const pct = (diff / baseline) * 100;
  const sign = diff > 0 ? "+" : "";
  return {
    text: `${sign}${diff.toFixed(2)} mm (${sign}${pct.toFixed(1)}%)`,
    improved: diff < 0,
  };
}

function ConvergenceChart({
  iterations,
  baselineVal,
  metric,
}: {
  iterations: CalibrationIterationRecord[];
  baselineVal?: number;
  metric: "objective" | "chamferMm" | "trackedRmseMm";
}) {
  const valid = iterations.filter((it) => typeof it[metric] === "number" && Number.isFinite(it[metric]));
  if (valid.length === 0) return null;

  // Clip extreme outlier spikes (> 5x median) for visual readability while annotating them
  const sortedVals = [...valid.map((v) => v[metric])].sort((a, b) => a - b);
  const median = sortedVals[Math.floor(sortedVals.length / 2)] || 1;
  const capY = Math.max(median * 4.5, (baselineVal ?? median) * 2.0, sortedVals[0] + 1);

  const width = 420;
  const height = 152;
  const padL = 44;
  const padR = 14;
  const padT = 14;
  const padB = 24;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const rawVals = valid.map((v) => Math.min(v[metric], capY));
  if (typeof baselineVal === "number" && Number.isFinite(baselineVal)) {
    rawVals.push(Math.min(baselineVal, capY));
  }
  const minY = Math.min(...rawVals) * 0.96;
  const maxY = Math.max(...rawVals) * 1.04;
  const spanY = Math.max(maxY - minY, 1e-4);
  const maxX = Math.max(valid[valid.length - 1].evalIndex, 1);

  const toX = (idx: number) => padL + (idx / maxX) * plotW;
  const toY = (val: number) => padT + (1 - (Math.min(val, capY) - minY) / spanY) * plotH;

  // Compute monotonic best-so-far curve
  let runningBest = Number.POSITIVE_INFINITY;
  const bestPoints: Array<{ x: number; y: number; val: number; idx: number }> = [];
  let bestEvalIdx = valid[0].evalIndex;
  let globalBestVal = Number.POSITIVE_INFINITY;

  for (const it of valid) {
    const val = it[metric];
    if (val < runningBest) runningBest = val;
    if (val < globalBestVal) {
      globalBestVal = val;
      bestEvalIdx = it.evalIndex;
    }
    bestPoints.push({ x: toX(it.evalIndex), y: toY(runningBest), val: runningBest, idx: it.evalIndex });
  }

  const bestLine = bestPoints.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const baselineY = typeof baselineVal === "number" ? toY(baselineVal) : null;

  return (
    <div className="rounded-lg border p-2.5" style={{ borderColor: "var(--border)", background: "var(--bg)" }}>
      <div className="mb-1 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <span className="font-medium">
          {metric === "objective"
            ? "综合目标误差 Obj (mm)"
            : metric === "chamferMm"
              ? "3D 点云 Chamfer Distance (mm)"
              : "跟踪点 Tracked RMSE (mm)"}
        </span>
        <div className="flex items-center gap-3 font-mono text-[10px]" style={{ color: "var(--text-muted)" }}>
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-2 w-2 rounded-full bg-emerald-500" />
            当前最优曲线
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-2 w-2 rounded-full bg-sky-400/80" />
            单轮采样
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="inline-block h-0.5 w-3 border-t border-dashed border-amber-400" />
            先验基线
          </span>
        </div>
      </div>

      <svg viewBox={`0 0 ${width} ${height}`} className="h-36 w-full select-none">
        {/* Horizontal grid lines + Y labels */}
        {[0, 0.5, 1].map((frac) => {
          const val = maxY - frac * spanY;
          const y = padT + frac * plotH;
          return (
            <g key={frac}>
              <line x1={padL} y1={y} x2={width - padR} y2={y} stroke="currentColor" strokeOpacity="0.12" strokeWidth="1" />
              <text x={padL - 5} y={y + 3} textAnchor="end" fontSize="9" fill="currentColor" opacity="0.65" fontFamily="monospace">
                {val.toFixed(1)}
              </text>
            </g>
          );
        })}

        {/* Baseline dashed horizontal reference */}
        {baselineY !== null && (
          <line
            x1={padL}
            y1={baselineY}
            x2={width - padR}
            y2={baselineY}
            stroke="var(--warning)"
            strokeWidth="1.2"
            strokeDasharray="4 3"
          />
        )}

        {/* Best-so-far convergence polyline */}
        <polyline fill="none" stroke="var(--success)" strokeWidth="2.2" points={bestLine} />

        {/* Per-evaluation scatter dots */}
        {valid.map((it) => {
          const cx = toX(it.evalIndex);
          const cy = toY(it[metric]);
          const isGlobalBest = it.evalIndex === bestEvalIdx;
          const isClipped = it[metric] > capY;
          return (
            <g key={it.evalIndex}>
              <circle
                cx={cx}
                cy={cy}
                r={isGlobalBest ? 4.5 : it.isBaseline ? 4 : 2.8}
                fill={isGlobalBest ? "var(--success)" : it.isBaseline ? "var(--warning)" : isClipped ? "#f43f5e" : "#38bdf8"}
                stroke={isGlobalBest ? "#ffffff" : "none"}
                strokeWidth={isGlobalBest ? 1.2 : 0}
              >
                <title>
                  {`eval #${it.evalIndex} (gen ${it.generation}): ${metric}=${it[metric].toFixed(3)} mm | edge_ke=${fmtNum(it.params.edge_ke)} | tri_ke=${fmtNum(it.params.tri_ke)}`}
                </title>
              </circle>
            </g>
          );
        })}

        {/* X axis ticks */}
        <text x={padL} y={height - 6} fontSize="9" fill="currentColor" opacity="0.65" fontFamily="monospace">
          eval #0
        </text>
        <text x={padL + plotW / 2} y={height - 6} textAnchor="middle" fontSize="9" fill="currentColor" opacity="0.65" fontFamily="monospace">
          eval #{Math.round(maxX / 2)}
        </text>
        <text x={width - padR} y={height - 6} textAnchor="end" fontSize="9" fill="currentColor" opacity="0.65" fontFamily="monospace">
          eval #{maxX}
        </text>
      </svg>
    </div>
  );
}

function ParamSearchPlot({
  iterations,
  paramKey,
  label,
  unit,
  color,
}: {
  iterations: CalibrationIterationRecord[];
  paramKey: string;
  label: string;
  unit: string;
  color: string;
}) {
  const pts = iterations
    .filter((it) => typeof it.params?.[paramKey] === "number" && it.params[paramKey] > 0)
    .map((it) => ({
      idx: it.evalIndex,
      val: it.params[paramKey],
      logVal: Math.log10(it.params[paramKey]),
      isBaseline: Boolean(it.isBaseline),
      obj: it.objective,
    }));
  if (pts.length === 0) return null;

  let bestIdx = pts[0].idx;
  let bestObj = Number.POSITIVE_INFINITY;
  for (const p of pts) {
    if (p.obj < bestObj) {
      bestObj = p.obj;
      bestIdx = p.idx;
    }
  }
  const bestPt = pts.find((p) => p.idx === bestIdx) ?? pts[pts.length - 1];

  const width = 220;
  const height = 84;
  const padL = 38;
  const padR = 10;
  const padT = 10;
  const padB = 14;
  const minLog = Math.min(...pts.map((p) => p.logVal)) - 0.15;
  const maxLog = Math.max(...pts.map((p) => p.logVal)) + 0.15;
  const spanLog = Math.max(maxLog - minLog, 0.2);
  const maxX = Math.max(pts[pts.length - 1].idx, 1);

  const toX = (idx: number) => padL + (idx / maxX) * (width - padL - padR);
  const toY = (lv: number) => padT + (1 - (lv - minLog) / spanLog) * (height - padT - padB);
  const poly = pts.map((p) => `${toX(p.idx).toFixed(1)},${toY(p.logVal).toFixed(1)}`).join(" ");

  return (
    <div className="rounded-lg border p-2" style={{ borderColor: "var(--border)", background: "var(--bg)" }}>
      <div className="mb-1 flex items-center justify-between text-[10px]">
        <span className="font-mono font-semibold">{label}</span>
        <span className="font-mono text-emerald-500">
          最优 {fmtNum(bestPt.val)} {unit}
        </span>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} className="h-20 w-full select-none">
        <text x={padL - 4} y={padT + 6} textAnchor="end" fontSize="8" fill="currentColor" opacity="0.6" fontFamily="monospace">
          {fmtNum(10 ** maxLog, 2)}
        </text>
        <text x={padL - 4} y={height - padB} textAnchor="end" fontSize="8" fill="currentColor" opacity="0.6" fontFamily="monospace">
          {fmtNum(10 ** minLog, 2)}
        </text>
        <polyline fill="none" stroke={color} strokeOpacity="0.45" strokeWidth="1.2" points={poly} />
        {pts.map((p) => (
          <circle
            key={p.idx}
            cx={toX(p.idx)}
            cy={toY(p.logVal)}
            r={p.idx === bestIdx ? 4 : p.isBaseline ? 3.2 : 2.2}
            fill={p.idx === bestIdx ? "var(--success)" : p.isBaseline ? "var(--warning)" : color}
          >
            <title>{`eval #${p.idx}: ${paramKey}=${fmtNum(p.val)} ${unit} (obj=${p.obj.toFixed(2)}mm)`}</title>
          </circle>
        ))}
      </svg>
    </div>
  );
}

export function PcagentCalibrationPanel({
  targets,
  selectedTargetId,
  selectedGpuId,
  onSelectTarget,
  onSelectGpu,
  observations,
  obsValidations,
  models,
  calibrationRuns,
  selectedCalibRunId,
  onSelectCalibRun,
  calibrationSeries,
  onRefresh,
  onIngestObservation,
  onConfirmObsGap,
  onOverrideMeasured,
  onCompileModel,
  onRunAction,
  onOpenViewer,
  onOpenFile,
  onSendToModel,
}: Props) {
  const [showLauncher, setShowLauncher] = useState(calibrationRuns.length === 0);
  const [metricView, setMetricView] = useState<"objective" | "chamferMm" | "trackedRmseMm">("objective");

  // Direct launcher form state
  const clothModels = useMemo(() => models.filter((m) => m.taskType === "cloth"), [models]);
  const [launchModelId, setLaunchModelId] = useState<string>("");
  const effectiveModelId = launchModelId || clothModels[0]?.modelId || "";
  const effectiveModel = clothModels.find((m) => m.modelId === effectiveModelId) ?? null;

  const linkedObs = useMemo(() => {
    if (!effectiveModel?.lineage.observationId) return observations[0] ?? null;
    return observations.find((o) => o.observationId === effectiveModel.lineage.observationId) ?? observations[0] ?? null;
  }, [effectiveModel, observations]);

  const defaultObsTracksPath = useMemo(() => {
    if (!linkedObs) return "";
    const trackFile = linkedObs.modalities.trackFiles[0];
    if (!trackFile) return "";
    const sep = linkedObs.rawDir.includes("\\") ? "\\" : "/";
    return `${linkedObs.rawDir}${sep}${trackFile.replace(/\//g, sep)}`;
  }, [linkedObs]);

  const [obsTracksOverride, setObsTracksOverride] = useState("");
  const [caseName, setCaseName] = useState("cloth-cmaes");
  const [maxEvals, setMaxEvals] = useState(20);
  const [validationMode, setValidationMode] = useState<CalibrationValidationMode>("full_sequence");
  const [holdoutRatio, setHoldoutRatio] = useState(0.2);
  const [edgeMin, setEdgeMin] = useState("0.0001");
  const [edgeMax, setEdgeMax] = useState("0.1");
  const [triMin, setTriMin] = useState("1.0");
  const [triMax, setTriMax] = useState("200.0");
  const [includeFriction, setIncludeFriction] = useState(false);
  const [frictionMin, setFrictionMin] = useState("0.1");
  const [frictionMax, setFrictionMax] = useState("1.5");
  const [submitBusy, setSubmitBusy] = useState(false);
  const [submitMsg, setSubmitMsg] = useState<string | null>(null);

  // Quick observation ingest inline state
  const [newObsPath, setNewObsPath] = useState("");
  const [newObsName, setNewObsName] = useState("");
  const [newObsTask, setNewObsTask] = useState<PhysicalTaskType>("cloth");
  const [overrideDrafts, setOverrideDrafts] = useState<Record<string, string>>({});
  const [paramAdjustDrafts, setParamAdjustDrafts] = useState<Record<string, string>>({});

  const activeRun =
    calibrationRuns.find((r) => r.runId === selectedCalibRunId) ??
    calibrationRuns.find((r) => r.status === "completed") ??
    calibrationRuns[0] ??
    null;

  const iterations = useMemo(() => {
    if (activeRun && activeRun.runId === selectedCalibRunId && calibrationSeries.length > 0) {
      return calibrationSeries;
    }
    return activeRun?.calibration?.iterations ?? [];
  }, [activeRun, selectedCalibRunId, calibrationSeries]);

  const handleSubmitCalibration = async () => {
    const tracksPath = (obsTracksOverride.trim() || defaultObsTracksPath).trim();
    if (!effectiveModelId) {
      setSubmitMsg("请先选择一个 Cloth Physical Model IR（或通过左侧对话创建初始模型）。");
      return;
    }
    if (!tracksPath) {
      setSubmitMsg("请提供 3D 观测轨迹文件（obs_tracks.npz / .json）本地路径。");
      return;
    }
    setSubmitBusy(true);
    setSubmitMsg("正在向远端 5090 提交单进程热态 CMA-ES 校准...");
    try {
      const params: Array<{ name: "edge_ke" | "tri_ke" | "friction"; min: number; max: number }> = [
        { name: "edge_ke", min: Number.parseFloat(edgeMin) || 1e-4, max: Number.parseFloat(edgeMax) || 1e-1 },
        { name: "tri_ke", min: Number.parseFloat(triMin) || 1.0, max: Number.parseFloat(triMax) || 200.0 },
      ];
      if (includeFriction) {
        params.push({
          name: "friction",
          min: Number.parseFloat(frictionMin) || 0.1,
          max: Number.parseFloat(frictionMax) || 1.5,
        });
      }
      const res = await fetch("/api/pcagent/calibrations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "submit",
          targetId: selectedTargetId,
          gpuId: selectedGpuId,
          modelId: effectiveModelId,
          observationId: linkedObs?.observationId,
          obsTracksPath: tracksPath,
          caseName: caseName.trim() || "cloth-cmaes",
          maxEvals,
          validationMode,
          ...(validationMode === "holdout" ? { holdoutRatio } : {}),
          params,
        }),
      });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? `HTTP ${res.status}`);
      setSubmitMsg(`已提交校准 Run：${json.run.runId}（GPU ${json.run.gpuId}，PID ${json.run.remotePid}）`);
      onSelectCalibRun(json.run.runId);
      setShowLauncher(false);
      await onRefresh(json.run.runId, true);
    } catch (err) {
      setSubmitMsg(`提交失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSubmitBusy(false);
    }
  };

  const cal = activeRun?.calibration;
  const parentModelForRun = activeRun?.modelId ? models.find((m) => m.modelId === activeRun.modelId) : null;
  const promotedModelForRun = cal?.promotedModelId ? models.find((m) => m.modelId === cal.promotedModelId) : null;

  return (
    <div className="flex flex-col gap-3">
      {/* Top action bar: run selector + New Calibration launcher toggle + refresh */}
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-2.5"
        style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
      >
        <div>
          <div className="font-semibold">参数估计 / 目标求解器在环校准 (Real2Sim)</div>
          <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
            只读观测 → 缺失项门禁 → 物理模型 IR → NeDO-Shell 热态 CMA-ES → 双联验收与未见轨迹预测
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            onClick={() => setShowLauncher((v) => !v)}
            className="rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
          >
            {showLauncher ? "收起新建表单" : "+ 发起参数估计"}
          </button>
          <button
            type="button"
            onClick={() => void onRefresh(activeRun?.runId, true)}
            className="rounded border px-2 py-1 text-[11px]"
            style={{ borderColor: "var(--border)", background: "var(--bg)" }}
          >
            刷新远端
          </button>
        </div>
      </div>

      {/* Collapsible Direct Parameter Estimation Launcher Card */}
      {showLauncher && (
        <div
          className="flex flex-col gap-2.5 rounded-lg border p-3"
          style={{ borderColor: "var(--accent)", background: "var(--bg-panel)" }}
        >
          <div className="font-medium">发起新的 Cloth CMA-ES 参数估计（直接提交或交给模型）</div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <label className="flex flex-col gap-1 sm:col-span-2">
              <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                目标服务器 (Compute Target)
              </span>
              <select
                value={selectedTargetId}
                onChange={(e) => onSelectTarget(e.target.value)}
                className="rounded border px-2 py-1 text-xs"
                style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
              >
                {targets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                空闲 GPU 卡号
              </span>
              <input
                type="number"
                min={0}
                max={7}
                value={selectedGpuId}
                onChange={(e) => onSelectGpu(Number(e.target.value))}
                className="rounded border px-2 py-1 text-xs"
                style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
              />
            </label>
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <label className="flex flex-col gap-1">
              <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                初始 Physical Model IR（已过 Provenance 门禁）
              </span>
              <select
                value={effectiveModelId}
                onChange={(e) => setLaunchModelId(e.target.value)}
                className="rounded border px-2 py-1 font-mono text-[11px]"
                style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
              >
                {clothModels.length === 0 ? (
                  <option value="">（暂无 Cloth IR，请先由观测创建）</option>
                ) : (
                  clothModels.map((m) => (
                    <option key={m.modelId} value={m.modelId}>
                      {m.modelId} (v{m.version})
                    </option>
                  ))
                )}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                任务名称 & 评估预算 (max_evals)
              </span>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={caseName}
                  onChange={(e) => setCaseName(e.target.value)}
                  className="flex-1 rounded border px-2 py-1 text-xs"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                />
                <input
                  type="number"
                  min={4}
                  max={100}
                  value={maxEvals}
                  onChange={(e) => setMaxEvals(Number(e.target.value))}
                  className="w-16 rounded border px-2 py-1 text-xs"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                  title="CMA-ES 总评估次数"
                />
              </div>
            </label>
          </div>

          <label className="flex flex-col gap-1">
            <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
              3D 观测轨迹路径（obs_tracks.npz / .json，默认自动绑定关联观测包）
            </span>
            <input
              type="text"
              value={obsTracksOverride || defaultObsTracksPath}
              onChange={(e) => setObsTracksOverride(e.target.value)}
              placeholder="pcagent_workspace/observations/.../raw/obs_tracks.npz"
              className="rounded border px-2 py-1 font-mono text-[11px]"
              style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
            />
          </label>

          {/* Search bounds + validation mode */}
          <div className="grid grid-cols-2 gap-2 text-[11px] sm:grid-cols-3">
            <div className="flex flex-col gap-1">
              <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                弯曲刚度 edge_ke 范围 (N·m)
              </span>
              <div className="flex items-center gap-1 font-mono">
                <input
                  type="text"
                  value={edgeMin}
                  onChange={(e) => setEdgeMin(e.target.value)}
                  className="w-16 rounded border px-1.5 py-0.5 text-[11px]"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                />
                <span>~</span>
                <input
                  type="text"
                  value={edgeMax}
                  onChange={(e) => setEdgeMax(e.target.value)}
                  className="w-16 rounded border px-1.5 py-0.5 text-[11px]"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                />
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                拉伸刚度 tri_ke 范围 (N/m)
              </span>
              <div className="flex items-center gap-1 font-mono">
                <input
                  type="text"
                  value={triMin}
                  onChange={(e) => setTriMin(e.target.value)}
                  className="w-16 rounded border px-1.5 py-0.5 text-[11px]"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                />
                <span>~</span>
                <input
                  type="text"
                  value={triMax}
                  onChange={(e) => setTriMax(e.target.value)}
                  className="w-16 rounded border px-1.5 py-0.5 text-[11px]"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                />
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                验证协议
              </span>
              <div className="flex items-center gap-1">
                <select
                  value={validationMode}
                  onChange={(e) => setValidationMode(e.target.value as CalibrationValidationMode)}
                  className="flex-1 rounded border px-1.5 py-0.5 text-[11px]"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                >
                  <option value="full_sequence">全序列 (默认)</option>
                  <option value="holdout">尾部留出 (holdout)</option>
                </select>
                {validationMode === "holdout" && (
                  <input
                    type="number"
                    step="0.05"
                    min={0.05}
                    max={0.5}
                    value={holdoutRatio}
                    onChange={(e) => setHoldoutRatio(Number(e.target.value))}
                    className="w-14 rounded border px-1 py-0.5 text-[11px]"
                    style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                  />
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-3 text-[11px]">
            <label className="inline-flex items-center gap-1.5">
              <input
                type="checkbox"
                checked={includeFriction}
                onChange={(e) => setIncludeFriction(e.target.checked)}
              />
              <span>同时优化第 3 维摩擦系数 friction</span>
            </label>
            {includeFriction && (
              <div className="flex items-center gap-1 font-mono">
                <input
                  type="text"
                  value={frictionMin}
                  onChange={(e) => setFrictionMin(e.target.value)}
                  className="w-14 rounded border px-1.5 py-0.5 text-[11px]"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                />
                <span>~</span>
                <input
                  type="text"
                  value={frictionMax}
                  onChange={(e) => setFrictionMax(e.target.value)}
                  className="w-14 rounded border px-1.5 py-0.5 text-[11px]"
                  style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                />
              </div>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={submitBusy}
              onClick={() => void handleSubmitCalibration()}
              className="rounded bg-emerald-600 px-3 py-1.5 font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              {submitBusy ? "提交中..." : "直接启动 CMA-ES 校准"}
            </button>
            {onSendToModel && (
              <button
                type="button"
                onClick={() =>
                  onSendToModel(
                    `请在 ${selectedTargetId} 上先检查空闲 GPU，然后基于模型 ${effectiveModelId || "<待建模型>"} 和观测轨迹 ${obsTracksOverride || defaultObsTracksPath || "<待提供>"} 提交 NeDO-Shell CMA-ES 校准（max_evals=${maxEvals}, mode=${validationMode}），完成后在参数估计页和 3D 回放中展示结果。`,
                    "send",
                  )
                }
                className="rounded border px-3 py-1.5 font-medium"
                style={{ borderColor: "var(--accent)", background: "var(--bg)" }}
              >
                交给模型自动挑卡并校准
              </button>
            )}
          </div>
          {submitMsg && <div className="text-[11px] text-sky-500">{submitMsg}</div>}
        </div>
      )}

      {/* Calibration Runs Picker */}
      {calibrationRuns.length === 0 ? (
        <div
          className="rounded-lg border p-4 text-center"
          style={{ borderColor: "var(--border)", background: "var(--bg-panel)", color: "var(--text-muted)" }}
        >
          暂无参数估计任务。点击上方「+ 发起参数估计」，或在左侧对话框直接要求模型导入观测并运行布料参数校准。
        </div>
      ) : (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-[11px]" style={{ color: "var(--text-muted)" }}>
            <span>校准任务记录（{calibrationRuns.length} 次，点击切换可视化）</span>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {calibrationRuns.map((r) => {
              const isSelected = activeRun?.runId === r.runId;
              const baseObj = r.calibration?.priorBaseline?.objective;
              const bestObj = r.calibration?.bestCandidate?.objective;
              return (
                <button
                  key={r.runId}
                  type="button"
                  onClick={() => onSelectCalibRun(r.runId)}
                  className="flex items-center gap-2 rounded-lg border px-2.5 py-1.5 text-left text-[11px] transition"
                  style={{
                    borderColor: isSelected ? "var(--accent)" : "var(--border)",
                    background: isSelected ? "var(--bg-selected)" : "var(--bg-panel)",
                  }}
                >
                  <span className={`rounded border px-1.5 py-0.2 font-mono text-[10px] ${statusBadgeClass(r.status)}`}>
                    {r.status}
                  </span>
                  <div className="min-w-0">
                    <div className="truncate font-mono font-semibold">{r.caseName}</div>
                    <div className="font-mono text-[10px]" style={{ color: "var(--text-muted)" }}>
                      {typeof baseObj === "number" && typeof bestObj === "number"
                        ? `${baseObj.toFixed(2)} → ${bestObj.toFixed(2)} mm`
                        : r.runId.slice(-12)}
                      {" · "}GPU {r.gpuId}
                    </div>
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Main Visual Result & Process Cockpit for Selected Calibration Run */}
      {activeRun && (
        <div
          className="flex flex-col gap-3 rounded-lg border p-3"
          style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
        >
          {/* Header + quick action buttons */}
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-mono text-xs font-semibold">{activeRun.runId}</span>
                <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${statusBadgeClass(activeRun.status)}`}>
                  {activeRun.status}
                </span>
              </div>
              <div className="mt-0.5 font-mono text-[10px]" style={{ color: "var(--text-muted)" }}>
                {activeRun.sshAlias} · GPU {activeRun.gpuId} · 输入模型 {activeRun.modelId ?? "-"}
                {cal ? ` · ${cal.optimizer} · ${cal.validationMode} · ${cal.totalEvals} 轮评估` : ""}
              </div>
            </div>

            <div className="flex flex-wrap gap-1.5">
              {activeRun.status === "running" && (
                <button
                  type="button"
                  onClick={() => void onRunAction(activeRun.runId, "cancel")}
                  className="rounded border border-rose-500/50 bg-rose-500/15 px-2 py-1 text-[11px] text-rose-500"
                >
                  安全取消 (PID {activeRun.remotePid})
                </button>
              )}
              <button
                type="button"
                onClick={() => onOpenViewer(activeRun.runId, false)}
                className="rounded bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-500"
              >
                3D 回放校准结果
              </button>
              <button
                type="button"
                onClick={() => onOpenViewer(activeRun.runId, true)}
                className="rounded border px-2 py-1 text-[11px]"
                style={{ borderColor: "var(--border)", background: "var(--bg)" }}
              >
                播放 MP4
              </button>
              {cal?.promotedModelId && onSendToModel && (
                <button
                  type="button"
                  onClick={() =>
                    onSendToModel(
                      `请使用刚校准晋升的最优布料模型 ${cal.promotedModelId}，设计一条全新未见抓手提拉轨迹，编译为 NeDO 资产并在空闲 GPU 运行正向预测与渲染，完成后在工作台 3D/视频页打开。`,
                      "send",
                    )
                  }
                  className="rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-emerald-500"
                >
                  用最优模型跑新轨迹预测
                </button>
              )}
            </div>
          </div>

          {/* Dual Acceptance Gate Banner */}
          {cal && (
            <div
              className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-[11px] ${statusBadgeClass(
                cal.acceptancePassed ? "PASS" : activeRun.status === "running" ? "WARN" : "FAIL",
              )}`}
            >
              <div className="flex flex-wrap items-center gap-3 font-medium">
                <span>{cal.improvedOverBaseline ? "✓ 误差优于先验基线" : "✗ 误差未优于先验基线"}</span>
                <span>{cal.diagnosticsPassed ? "✓ NeDO 数值体检无 critical" : "✗ NeDO 数值体检存在 critical"}</span>
              </div>
              {cal.promotedModelId ? (
                <span className="font-mono font-semibold">→ 已晋升 {cal.promotedModelId} (optimized)</span>
              ) : cal.rejectionReasons.length > 0 ? (
                <span className="text-[11px]">拒收：{cal.rejectionReasons.join("；")}</span>
              ) : null}
            </div>
          )}

          {/* Error Comparison 3-Column Metric Cards */}
          {cal && (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {(
                [
                  ["3D Chamfer 误差", cal.priorBaseline.chamferMm, cal.bestCandidate.chamferMm],
                  ["跟踪点 RMSE", cal.priorBaseline.trackedRmseMm, cal.bestCandidate.trackedRmseMm],
                  ["综合目标 Obj", cal.priorBaseline.objective, cal.bestCandidate.objective],
                ] as const
              ).map(([title, baseV, bestV]) => {
                const delta = fmtDelta(baseV, bestV);
                return (
                  <div
                    key={title}
                    className="rounded-lg border p-2.5"
                    style={{ borderColor: "var(--border)", background: "var(--bg)" }}
                  >
                    <div className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                      {title}
                    </div>
                    <div className="mt-1 flex items-baseline gap-1.5 font-mono">
                      <span className="text-xs line-through opacity-60">{baseV.toFixed(2)}</span>
                      <span className="text-sm font-bold">{bestV.toFixed(2)} mm</span>
                    </div>
                    <div className={`mt-0.5 font-mono text-[10px] ${delta.improved ? "text-emerald-500" : "text-rose-500"}`}>
                      Δ {delta.text}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Parameter Diff Table (Prior -> Calibrated) */}
          {cal && (
            <div className="rounded-lg border p-2.5" style={{ borderColor: "var(--border)", background: "var(--bg)" }}>
              <div className="mb-1.5 flex items-center justify-between">
                <span className="font-medium">物理参数估计结果对照（先验初值 → 校准最优值）</span>
                <span className="font-mono text-[10px]" style={{ color: "var(--text-muted)" }}>
                  单位：SI 国际单位制
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left font-mono text-[11px]">
                  <thead>
                    <tr className="border-b text-[10px]" style={{ borderColor: "var(--border)", color: "var(--text-muted)" }}>
                      <th className="py-1 pr-2">参数</th>
                      <th className="py-1 pr-2">先验初值</th>
                      <th className="py-1 pr-2">校准最优值</th>
                      <th className="py-1 pr-2">变化倍数</th>
                      <th className="py-1 pr-2">来源</th>
                      <th className="py-1">调整并回传会话</th>
                    </tr>
                  </thead>
                  <tbody>
                    {Object.keys(cal.bestCandidate.params).map((k) => {
                      const initVal = cal.priorBaseline.params[k];
                      const optVal = cal.bestCandidate.params[k];
                      const changed = typeof initVal === "number" && typeof optVal === "number" && Math.abs(optVal - initVal) > 1e-12;
                      const ratio =
                        typeof initVal === "number" && initVal > 0 && typeof optVal === "number"
                          ? `${(optVal / initVal).toFixed(2)}×`
                          : "-";
                      const unit = promotedModelForRun?.parameters[k]?.unit ?? parentModelForRun?.parameters[k]?.unit ?? "";
                      const prov: ProvenanceKind =
                        promotedModelForRun?.parameters[k]?.provenance ??
                        (changed ? "optimized" : parentModelForRun?.parameters[k]?.provenance ?? "prior");
                      const targetModelId = cal.promotedModelId ?? activeRun.modelId ?? "";
                      const adjKey = `${activeRun.runId}:${k}`;
                      const adjVal = paramAdjustDrafts[adjKey] ?? String(optVal ?? initVal ?? "");
                      return (
                        <tr key={k} className="border-b last:border-b-0" style={{ borderColor: "var(--border)" }}>
                          <td className="py-1.5 pr-2 font-semibold">{k}</td>
                          <td className="py-1.5 pr-2 opacity-75">
                            {fmtNum(initVal)} {unit}
                          </td>
                          <td className={`py-1.5 pr-2 font-semibold ${changed ? "text-sky-500" : ""}`}>
                            {fmtNum(optVal)} {unit}
                          </td>
                          <td className="py-1.5 pr-2">{changed ? ratio : "锚定未动"}</td>
                          <td className="py-1.5 pr-2">
                            <span className={`rounded border px-1.5 py-0.2 text-[10px] ${provenanceBadgeClass(prov)}`}>
                              {prov}
                            </span>
                          </td>
                          <td className="py-1.5">
                            <div className="flex flex-wrap items-center gap-1">
                              <input
                                type="text"
                                value={adjVal}
                                onChange={(e) =>
                                  setParamAdjustDrafts((prev) => ({ ...prev, [adjKey]: e.target.value }))
                                }
                                className="w-16 rounded border px-1 py-0.5 font-mono text-[10px]"
                                style={{ borderColor: "var(--border)", background: "var(--bg-panel)", color: "var(--text)" }}
                              />
                              {targetModelId && (
                                <button
                                  type="button"
                                  title="记为实测值并生成新版 Physical Model IR"
                                  onClick={() => void onOverrideMeasured(targetModelId, k, adjVal, unit || "1")}
                                  className="rounded border border-emerald-500/40 px-1.5 py-0.5 text-[10px] text-emerald-500 hover:bg-emerald-500/10"
                                >
                                  实测
                                </button>
                              )}
                              {onSendToModel && (
                                <button
                                  type="button"
                                  title="将此参数调整填入左侧会话，交由模型执行"
                                  onClick={() =>
                                    onSendToModel(
                                      `请基于模型 ${targetModelId || activeRun.modelId || "当前模型"}（校准 Run ${activeRun.runId}），把参数 ${k} 调整为 ${adjVal}${unit ? ` ${unit}` : ""}，更新模型版本并按此设置重新验证或仿真，完成后在工作台展示对比结果。`,
                                      "draft",
                                    )
                                  }
                                  className="rounded border px-1.5 py-0.5 text-[10px]"
                                  style={{ borderColor: "var(--accent)", background: "var(--bg-panel)" }}
                                >
                                  发给会话
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Convergence Visualization + Parameter Search Trajectory */}
          {iterations.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium">优化收敛曲线与参数搜索轨迹</span>
                <div className="flex items-center gap-1 text-[10px]">
                  {(
                    [
                      ["objective", "综合 Obj"],
                      ["chamferMm", "Chamfer"],
                      ["trackedRmseMm", "RMSE"],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => setMetricView(key)}
                      className="rounded border px-2 py-0.5"
                      style={{
                        borderColor: metricView === key ? "var(--accent)" : "var(--border)",
                        background: metricView === key ? "var(--bg-selected)" : "var(--bg)",
                      }}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <ConvergenceChart
                iterations={iterations}
                baselineVal={cal?.priorBaseline?.[metricView]}
                metric={metricView}
              />

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <ParamSearchPlot iterations={iterations} paramKey="edge_ke" label="edge_ke (弯曲刚度)" unit="N·m" color="#38bdf8" />
                <ParamSearchPlot iterations={iterations} paramKey="tri_ke" label="tri_ke (拉伸刚度)" unit="N/m" color="#a78bfa" />
              </div>

              {/* Per-iteration inspection table */}
              <details className="rounded-lg border p-2" style={{ borderColor: "var(--border)", background: "var(--bg)" }}>
                <summary className="cursor-pointer text-[11px] font-medium">
                  展开逐轮评估明细表（共 {iterations.length} 轮 CMA-ES 采样）
                </summary>
                <div className="mt-2 max-h-56 overflow-auto">
                  <table className="w-full border-collapse text-left font-mono text-[10px]">
                    <thead>
                      <tr className="border-b" style={{ borderColor: "var(--border)", color: "var(--text-muted)" }}>
                        <th className="py-1 pr-2">#</th>
                        <th className="py-1 pr-2">Gen</th>
                        <th className="py-1 pr-2">edge_ke</th>
                        <th className="py-1 pr-2">tri_ke</th>
                        <th className="py-1 pr-2">Chamfer</th>
                        <th className="py-1 pr-2">RMSE</th>
                        <th className="py-1 pr-2">Obj</th>
                        <th className="py-1">标记</th>
                      </tr>
                    </thead>
                    <tbody>
                      {iterations.map((it) => (
                        <tr key={it.evalIndex} className="border-b last:border-b-0" style={{ borderColor: "var(--border)" }}>
                          <td className="py-1 pr-2">{it.evalIndex}</td>
                          <td className="py-1 pr-2">{it.generation}</td>
                          <td className="py-1 pr-2">{fmtNum(it.params?.edge_ke)}</td>
                          <td className="py-1 pr-2">{fmtNum(it.params?.tri_ke)}</td>
                          <td className="py-1 pr-2">{it.chamferMm.toFixed(2)}</td>
                          <td className="py-1 pr-2">{it.trackedRmseMm.toFixed(2)}</td>
                          <td className="py-1 pr-2 font-semibold">{it.objective.toFixed(2)}</td>
                          <td className="py-1">
                            {it.isBaseline && (
                              <span className="mr-1 rounded border border-amber-500/40 bg-amber-500/15 px-1 text-[9px] text-amber-500">
                                BASE
                              </span>
                            )}
                            {it.isBest && (
                              <span className="rounded border border-emerald-500/40 bg-emerald-500/15 px-1 text-[9px] text-emerald-500">
                                BEST
                              </span>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </details>
            </div>
          )}

          {/* Diagnostics Cards + Quick File Openers */}
          {activeRun.diagnostics && (
            <div className="flex flex-col gap-1.5">
              <div className="font-medium">最优候选参数的 NeDO 数值体检</div>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {activeRun.diagnostics.cards.map((card: DiagnosticCard) => (
                  <div key={card.id} className={`rounded border p-2 text-[11px] ${statusBadgeClass(card.severity)}`}>
                    <div className="flex items-center justify-between font-medium">
                      <span>{card.title}</span>
                      <span className="font-mono text-[10px]">{card.observed}</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Quick Open Source Logs/Artifacts + Ask Model */}
          <div className="flex flex-wrap items-center gap-1.5 border-t pt-2" style={{ borderColor: "var(--border)" }}>
            {onOpenFile &&
              activeRun.artifacts
                .filter((a) => a.cached && a.localPath && ["calibration.jsonl", "calibration_result.json", "plan.yaml", "metrics.jsonl", "run.log"].includes(a.name))
                .map((art) => (
                  <button
                    key={art.name}
                    type="button"
                    onClick={() => onOpenFile(art.localPath!, art.name)}
                    className="rounded border px-2 py-0.5 font-mono text-[10px]"
                    style={{ borderColor: "var(--border)", background: "var(--bg)" }}
                  >
                    打开 {art.name}
                  </button>
                ))}
            {onSendToModel && (
              <button
                type="button"
                onClick={() =>
                  onSendToModel(
                    `请分析参数估计 Run ${activeRun.runId}（状态：${activeRun.status}，最优误差 ${cal?.bestCandidate.objective ?? "?"} mm，先验基线 ${cal?.priorBaseline.objective ?? "?"} mm），解读收敛过程并给出下一步建议。`,
                    "send",
                  )
                }
                className="ml-auto rounded border px-2.5 py-0.5 text-[11px] font-medium"
                style={{ borderColor: "var(--accent)", background: "var(--bg)" }}
              >
                让模型解读/继续调优
              </button>
            )}
          </div>
        </div>
      )}

      {/* Compact Observation & Model Lineage Section */}
      <details
        open={observations.length > 0 && calibrationRuns.length === 0}
        className="rounded-lg border p-3"
        style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
      >
        <summary className="cursor-pointer font-medium">
          输入观测包 ({observations.length}) 与 物理模型版本谱系 ({models.length})
        </summary>
        <div className="mt-2.5 flex flex-col gap-3">
          {/* Quick Observation Ingest */}
          <div className="flex flex-wrap items-center gap-1.5 rounded border p-2" style={{ borderColor: "var(--border)", background: "var(--bg)" }}>
            <input
              type="text"
              value={newObsPath}
              onChange={(e) => setNewObsPath(e.target.value)}
              placeholder="输入本机观测目录/文件路径（只读归档）"
              className="min-w-48 flex-1 rounded border px-2 py-1 text-xs"
              style={{ borderColor: "var(--border)", background: "var(--bg-panel)", color: "var(--text)" }}
            />
            <input
              type="text"
              value={newObsName}
              onChange={(e) => setNewObsName(e.target.value)}
              placeholder="可选名称"
              className="w-28 rounded border px-2 py-1 text-xs"
              style={{ borderColor: "var(--border)", background: "var(--bg-panel)", color: "var(--text)" }}
            />
            <select
              value={newObsTask}
              onChange={(e) => setNewObsTask(e.target.value as PhysicalTaskType)}
              className="rounded border px-1.5 py-1 text-xs"
              style={{ borderColor: "var(--border)", background: "var(--bg-panel)", color: "var(--text)" }}
            >
              <option value="cloth">cloth</option>
              <option value="elastic">elastic</option>
              <option value="fluid">fluid</option>
              <option value="plastic">plastic</option>
            </select>
            <button
              type="button"
              onClick={async () => {
                if (!newObsPath.trim()) return;
                await onIngestObservation(newObsPath.trim(), newObsName.trim(), newObsTask);
                setNewObsPath("");
                setNewObsName("");
              }}
              className="rounded bg-sky-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-sky-500"
            >
              登记观测
            </button>
          </div>

          {/* Observation cards */}
          {observations.map((obs) => {
            const val = obsValidations[obs.observationId];
            return (
              <div
                key={obs.observationId}
                className="flex flex-col gap-1.5 rounded border p-2 text-[11px]"
                style={{ borderColor: "var(--border)", background: "var(--bg)" }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-mono font-semibold">{obs.observationId}</span>
                  <span className={`rounded border px-1.5 py-0.2 font-mono text-[10px] ${statusBadgeClass(val?.readyForModeling ? "PASS" : "WARN")}`}>
                    {val?.readyForModeling ? "门禁通过 (可建模)" : `待处理 ${val?.missingItems.length ?? 0} 项`}
                  </span>
                </div>
                <div className="font-mono text-[10px]" style={{ color: "var(--text-muted)" }}>
                  files={obs.modalities.totalFiles} · rgb={obs.modalities.rgbFrameCount} · depth={obs.modalities.depthFrameCount} · calib={obs.modalities.hasCalibration ? "yes" : "no"} · tracks={obs.modalities.hasTracks ? "yes" : "no"} · 已确认先验={obs.confirmations.length}
                </div>
                {val?.missingItems.map((gap) => (
                  <div key={gap.id} className={`rounded border p-1.5 ${statusBadgeClass(gap.severity === "hard_gap" ? "FAIL" : "WARN")}`}>
                    <div className="font-medium">{gap.title}</div>
                    <div className="opacity-90">{gap.physicalRisk}</div>
                    {gap.severity === "prior_eligible" && gap.suggestedPrior && (
                      <button
                        type="button"
                        onClick={() =>
                          void onConfirmObsGap(
                            obs.observationId,
                            gap.id,
                            gap.field,
                            "accept_prior",
                            gap.suggestedPrior?.value,
                            gap.suggestedPrior?.unit,
                          )
                        }
                        className="mt-1 rounded bg-emerald-600 px-2 py-0.5 text-[10px] text-white"
                      >
                        确认采用先验 ({String(gap.suggestedPrior.value)} {gap.suggestedPrior.unit ?? ""})
                      </button>
                    )}
                  </div>
                ))}
              </div>
            );
          })}

          {/* Model IR version lineage */}
          {models.map((m) => (
            <div
              key={m.modelId}
              className="flex flex-col gap-1.5 rounded border p-2 text-[11px]"
              style={{ borderColor: "var(--border)", background: "var(--bg)" }}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-mono font-semibold">{m.modelId}</span>
                  <span className="ml-2 font-mono text-[10px]" style={{ color: "var(--text-muted)" }}>
                    {m.lineage.parentModelId ? `← ${m.lineage.parentModelId}` : "root"}
                  </span>
                </div>
                <div className="flex items-center gap-1">
                  {m.taskType === "cloth" && m.geometry.mesh && (
                    <button
                      type="button"
                      onClick={() => void onCompileModel(m.modelId)}
                      className="rounded border px-2 py-0.5 text-[10px]"
                      style={{ borderColor: "var(--accent)" }}
                    >
                      编译为 NeDO
                    </button>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap gap-1.5 font-mono text-[10px]">
                {Object.entries(m.parameters).map(([k, e]) => {
                  const dk = `${m.modelId}:${k}`;
                  return (
                    <span
                      key={k}
                      className="inline-flex items-center gap-1 rounded border px-1.5 py-0.5"
                      style={{ borderColor: "var(--border)", background: "var(--bg-panel)" }}
                    >
                      <span>
                        {k}={fmtNum(e.value)}
                      </span>
                      <span className={`rounded border px-1 text-[9px] ${provenanceBadgeClass(e.provenance)}`}>
                        {e.provenance}
                      </span>
                      {e.provenance === "prior" && (
                        <>
                          <input
                            type="text"
                            value={overrideDrafts[dk] ?? String(e.value)}
                            onChange={(ev) => setOverrideDrafts((prev) => ({ ...prev, [dk]: ev.target.value }))}
                            className="w-12 rounded border px-1 text-[9px]"
                            style={{ borderColor: "var(--border)", background: "var(--bg)", color: "var(--text)" }}
                          />
                          <button
                            type="button"
                            onClick={() => void onOverrideMeasured(m.modelId, k, overrideDrafts[dk] ?? String(e.value), e.unit)}
                            className="text-[9px] text-emerald-500 underline"
                          >
                            实测覆盖
                          </button>
                        </>
                      )}
                    </span>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </details>
    </div>
  );
}
