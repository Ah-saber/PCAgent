import type { DiagnosticCard, DiagnosticReport, DiagnosticSeverity, RunKind } from "../types.ts";

export interface InferMetricsRow {
  step: number;
  time?: number;
  seconds?: number;
  edge_p99?: number;
  edge_max?: number;
  bad_edge_fraction?: number;
  body_max_depth_mm?: number;
  vt_dropped_last_query?: number;
  ee_dropped_last_query?: number;
  energy?: Record<string, number> | number;
}

export interface TrainMetricsRow {
  step: number;
  loss: number | null;
  accepted?: number;
  learning_rate?: number;
  contact_scale?: number;
  resets?: number;
  seconds?: number;
}

export function parseJsonlLines<T = Record<string, unknown>>(text: string): T[] {
  const rows: T[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed) as T);
    } catch {
      // Skip partial trailing line while job is still writing.
    }
  }
  return rows;
}

function worstSeverity(cards: DiagnosticCard[]): DiagnosticSeverity {
  if (cards.some((c) => c.severity === "critical")) return "critical";
  if (cards.some((c) => c.severity === "warn")) return "warn";
  return "ok";
}

/**
 * Pure local numerical health diagnostics for NeDO inference runs.
 * Note: evaluates numerical stability and solver health ONLY (not experimental GT physical accuracy).
 */
export function diagnoseInferRun(
  runId: string,
  resultJson: Record<string, unknown> | null,
  metricsText: string,
): DiagnosticReport {
  const rows = parseJsonlLines<InferMetricsRow>(metricsText);
  const cards: DiagnosticCard[] = [];

  const status = String(resultJson?.status ?? (rows.length ? "running" : "unknown"));
  const failure = resultJson?.failure ? String(resultJson.failure) : null;
  const totalSeconds = typeof resultJson?.seconds === "number" ? resultJson.seconds : rows[rows.length - 1]?.seconds ?? null;

  if (status === "failed" || failure) {
    cards.push({
      id: "run_status",
      severity: "critical",
      title: "仿真异常终止",
      metric: "result.status",
      observed: `${status}${failure ? ` (${failure})` : ""}`,
      threshold: "complete",
      source: "result.json",
      recommendation: "查看远端 stdout/stderr 日志；若为 CUDA OOM 请减小网格分辨率或检查卡占用，若为数值发散请减小 physics.dt 或增大 solver.iterations。",
    });
  } else {
    cards.push({
      id: "run_status",
      severity: status === "complete" ? "ok" : "warn",
      title: status === "complete" ? "推理完成" : `当前状态: ${status}`,
      metric: "result.steps",
      observed: `${resultJson?.steps ?? rows[rows.length - 1]?.step ?? 0} / ${resultJson?.total_steps ?? "?"} 步${totalSeconds !== null ? ` (${totalSeconds.toFixed(2)}s)` : ""}`,
      threshold: "完成全部计划步数",
      source: "result.json",
      recommendation: status === "complete" ? "数值运行已完整结束，可打开 3D 回放器检视变形。" : "任务尚未结束或缺少 result.json，请等待完成后复查。",
    });
  }

  let maxEdgeRatio = 0;
  let maxEdgeP99 = 0;
  let maxBadEdge = 0;
  let maxBodyDepthMm = 0;
  let totalVtDropped = 0;
  let totalEeDropped = 0;
  let hasBodyDepth = false;

  for (const row of rows) {
    if (typeof row.edge_max === "number" && Number.isFinite(row.edge_max)) {
      maxEdgeRatio = Math.max(maxEdgeRatio, row.edge_max);
    }
    if (typeof row.edge_p99 === "number" && Number.isFinite(row.edge_p99)) {
      maxEdgeP99 = Math.max(maxEdgeP99, row.edge_p99);
    }
    if (typeof row.bad_edge_fraction === "number" && Number.isFinite(row.bad_edge_fraction)) {
      maxBadEdge = Math.max(maxBadEdge, row.bad_edge_fraction);
    }
    if (typeof row.body_max_depth_mm === "number" && Number.isFinite(row.body_max_depth_mm)) {
      hasBodyDepth = true;
      maxBodyDepthMm = Math.max(maxBodyDepthMm, row.body_max_depth_mm);
    }
    if (typeof row.vt_dropped_last_query === "number") totalVtDropped += row.vt_dropped_last_query;
    if (typeof row.ee_dropped_last_query === "number") totalEeDropped += row.ee_dropped_last_query;
  }

  if (rows.length > 0) {
    const edgeSev: DiagnosticSeverity =
      maxBadEdge > 0.05 || maxEdgeRatio > 6.0 ? "critical" : maxBadEdge > 0.01 || maxEdgeP99 > 2.0 ? "warn" : "ok";
    cards.push({
      id: "mesh_distortion",
      severity: edgeSev,
      title: edgeSev === "ok" ? "网格边长畸变正常" : edgeSev === "warn" ? "局部拉伸偏大" : "网格严重畸变/飞散风险",
      metric: "edge_p99 / edge_max / bad_edge_fraction",
      observed: `p99=${maxEdgeP99.toFixed(3)}, max=${maxEdgeRatio.toFixed(3)}, bad=${(maxBadEdge * 100).toFixed(2)}%`,
      threshold: "bad_edge_fraction <= 1% (严重 > 5%), edge_p99 <= 2.0",
      source: "metrics.jsonl",
      recommendation:
        edgeSev === "ok"
          ? "网格拉伸处于健康范围。"
          : "建议减小 physics.dt、提高 solver.iterations，或检查材料刚度 tri_ke/young_modulus 是否过大导致步长不稳定。",
    });

    if (hasBodyDepth) {
      const penSev: DiagnosticSeverity = maxBodyDepthMm > 10.0 ? "critical" : maxBodyDepthMm > 3.0 ? "warn" : "ok";
      cards.push({
        id: "body_penetration",
        severity: penSev,
        title: penSev === "ok" ? "刚体接触穿透可控" : penSev === "warn" ? "存在轻度穿模" : "严重穿模告警",
        metric: "body_max_depth_mm",
        observed: `${maxBodyDepthMm.toFixed(2)} mm`,
        threshold: "<= 3.0 mm (严重 > 10.0 mm)",
        source: "metrics.jsonl",
        recommendation:
          penSev === "ok"
            ? "未观察到显著刚体穿透。"
            : "建议提高 physics.body_contact_stiffness、适当增大 body_contact_radius 或开启 solver.dat=true。",
      });
    }

    const totalDropped = totalVtDropped + totalEeDropped;
    const dropSev: DiagnosticSeverity = totalDropped > 100 ? "critical" : totalDropped > 0 ? "warn" : "ok";
    cards.push({
      id: "collision_buffer",
      severity: dropSev,
      title: dropSev === "ok" ? "碰撞检测缓冲无溢出" : "碰撞候选对存在丢弃",
      metric: "vt_dropped + ee_dropped",
      observed: `vt=${totalVtDropped}, ee=${totalEeDropped}`,
      threshold: "0 丢弃",
      source: "metrics.jsonl",
      recommendation:
        dropSev === "ok"
          ? "VT/EE 碰撞检测容量充足。"
          : "建议在配置中调大 solver.vt_buffer_size / ee_buffer_size 或 graph_pair_reserve，避免漏碰穿模。",
    });
  } else {
    cards.push({
      id: "metrics_missing",
      severity: "warn",
      title: "尚无 metrics.jsonl 采样点",
      metric: "metrics.rows",
      observed: "0 行",
      threshold: ">= 1 行",
      source: "metrics.jsonl",
      recommendation: "确认任务是否仍在初始化/编译 Warp Kernel，或检查 check_stride 是否大于总步数。",
    });
  }

  const overall = worstSeverity(cards);
  const summary =
    overall === "ok"
      ? `数值体检通过（${rows.length} 个采样点）：边长最大比 ${maxEdgeRatio.toFixed(2)}，坏边率 ${(maxBadEdge * 100).toFixed(2)}%，无碰撞缓冲溢出。`
      : overall === "warn"
        ? `数值体检存在警告项：请重点关注 ${cards.filter((c) => c.severity === "warn").map((c) => c.title).join("、")}。`
        : `数值体检发现严重异常：${cards.filter((c) => c.severity === "critical").map((c) => c.title).join("、")}，建议按卡片指引调参后重跑。`;

  return {
    runId,
    kind: "infer",
    overall,
    generatedAt: new Date().toISOString(),
    summary,
    stats: {
      samples: rows.length,
      maxEdgeP99: Number(maxEdgeP99.toFixed(4)),
      maxEdgeRatio: Number(maxEdgeRatio.toFixed(4)),
      maxBadEdgeFraction: Number(maxBadEdge.toFixed(5)),
      maxBodyDepthMm: hasBodyDepth ? Number(maxBodyDepthMm.toFixed(3)) : null,
      vtDropped: totalVtDropped,
      eeDropped: totalEeDropped,
      seconds: totalSeconds,
    },
    cards,
  };
}

/**
 * Pure local numerical health diagnostics for NeDO self-supervised training runs (`train.jsonl`).
 */
export function diagnoseTrainRun(runId: string, trainJsonlText: string, runStatus?: string): DiagnosticReport {
  const rows = parseJsonlLines<TrainMetricsRow>(trainJsonlText);
  const cards: DiagnosticCard[] = [];

  if (rows.length === 0) {
    cards.push({
      id: "train_metrics_missing",
      severity: runStatus === "failed" ? "critical" : "warn",
      title: "尚无 train.jsonl 训练记录",
      metric: "train.rows",
      observed: "0 行",
      threshold: ">= 1 行",
      source: "train.jsonl",
      recommendation: "检查远端日志确认是否仍在构建 CUDA Graph、数据准备未完成或发生启动报错。",
    });
  } else {
    const first = rows[0];
    const last = rows[rows.length - 1];
    const validLosses = rows.filter((r) => typeof r.loss === "number" && Number.isFinite(r.loss)).map((r) => r.loss as number);
    const nonFiniteRows = rows.filter((r) => r.loss === null || (typeof r.loss === "number" && !Number.isFinite(r.loss))).length;
    const resets = typeof last.resets === "number" ? last.resets : 0;
    const lastAccepted = typeof last.accepted === "number" ? last.accepted : null;

    const lossImproved = validLosses.length >= 2 && validLosses[validLosses.length - 1] <= validLosses[0];
    const lossSev: DiagnosticSeverity =
      nonFiniteRows > rows.length * 0.2 ? "critical" : !lossImproved && rows.length >= 5 ? "warn" : "ok";
    cards.push({
      id: "train_loss_trend",
      severity: lossSev,
      title: lossSev === "ok" ? "训练 Loss 数值稳定" : lossSev === "warn" ? "Loss 下降不明显" : "大量非有限 Loss / 梯度发散",
      metric: "loss (first -> last)",
      observed:
        validLosses.length > 0
          ? `${validLosses[0].toExponential(3)} -> ${validLosses[validLosses.length - 1].toExponential(3)} (step ${last.step})`
          : `全为 null/NaN (step ${last.step})`,
      threshold: "非有限比例 <= 20% 且呈下降/收敛趋势",
      source: "train.jsonl",
      recommendation:
        lossSev === "ok"
          ? "训练数值健康，可按计划继续或用产出权重推理验证。"
          : "建议检查初始学习率 lr_schedule、contact_ramp_steps 或回退至最近稳定 checkpoint.pt 续训。",
    });

    const resetRate = last.step > 0 ? resets / last.step : 0;
    const resetSev: DiagnosticSeverity = resetRate > 0.2 ? "critical" : resetRate > 0.05 ? "warn" : "ok";
    cards.push({
      id: "train_resets",
      severity: resetSev,
      title: resetSev === "ok" ? "Episode 重置率正常" : "Episode 发散重置偏高",
      metric: "resets / step",
      observed: `${resets} 次 (${(resetRate * 100).toFixed(2)}%)`,
      threshold: "<= 5% (严重 > 20%)",
      source: "train.jsonl",
      recommendation:
        resetSev === "ok"
          ? "展开稳定性正常。"
          : "发散样本较多，建议降低学习率或缩短 horizons 展开步数。",
    });

    if (lastAccepted !== null) {
      const accSev: DiagnosticSeverity = lastAccepted === 0 ? "critical" : "ok";
      cards.push({
        id: "train_accepted",
        severity: accSev,
        title: accSev === "ok" ? "有效批样本正常" : "最近步有效样本为 0",
        metric: "accepted",
        observed: `${lastAccepted} (step ${last.step})`,
        threshold: ">= 1",
        source: "train.jsonl",
        recommendation:
          accSev === "ok" ? "批次更新持续生效。" : "所有采样均被拒绝，请检查数据准备与材料范围配置。",
      });
    }
  }

  const overall = worstSeverity(cards);
  const lastRow = rows[rows.length - 1];
  return {
    runId,
    kind: "train" as RunKind,
    overall,
    generatedAt: new Date().toISOString(),
    summary:
      overall === "ok"
        ? `训练数值体检通过（已记录至 step ${lastRow?.step ?? 0}，loss=${lastRow?.loss ?? "n/a"}）。`
        : `训练存在${overall === "critical" ? "严重" : "警告"}项：${cards.filter((c) => c.severity !== "ok").map((c) => c.title).join("、")}。`,
    stats: {
      samples: rows.length,
      lastStep: lastRow?.step ?? 0,
      lastLoss: lastRow?.loss ?? null,
      resets: lastRow?.resets ?? 0,
      seconds: lastRow?.seconds ?? null,
    },
    cards,
  };
}
