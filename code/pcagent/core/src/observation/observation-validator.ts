import type {
  ObservationConfirmedItem,
  ObservationGapItem,
  ObservationRecord,
  ObservationValidationReport,
  PhysicalTaskType,
} from "../types.ts";
import { inspectObservationRuntimeModalities } from "./observation-store.ts";

const DENSITY_PRIORS: Record<PhysicalTaskType, { value: number; unit: string; basis: string }> = {
  cloth: {
    value: 0.25,
    unit: "kg/m^2",
    basis: "常见中等厚度棉质织物参考面密度（需用户显式确认后方可按 provenance=prior 写入）",
  },
  elastic: {
    value: 1100,
    unit: "kg/m^3",
    basis: "硅胶/软弹性体常见体密度参考值（需用户显式确认后方可按 provenance=prior 写入）",
  },
  fluid: {
    value: 1000,
    unit: "kg/m^3",
    basis: "常温纯水参考体密度（需用户显式确认后方可按 provenance=prior 写入）",
  },
  plastic: {
    value: 1600,
    unit: "kg/m^3",
    basis: "典型塑泥/颗粒介质参考体密度（需用户显式确认后方可按 provenance=prior 写入）",
  },
};

function getCanonicalGapMeta(gapId: string, taskType: PhysicalTaskType): { title: string; physicalRisk: string } {
  switch (gapId) {
    case "missing_density":
      return {
        title: taskType === "cloth" ? "缺少实测布料面密度或总质量" : "缺少实测材料密度或总质量",
        physicalRisk:
          "惯性/重力项与弹性恢复力存在质量-刚度耦合（k/ρ 尺度简并）：缺少密度锚定时，单独从视觉运动反演出的刚度参数仅代表相对比值而非唯一物理绝对值。",
      };
    case "missing_thickness":
      return {
        title: "缺少布料实测厚度（用于弯曲刚度参考）",
        physicalRisk:
          "薄壳弯曲刚度与厚度立方相关；在 NeDO 显式 edge_ke 参数化下可由校准吸收，但跨几何泛化仍建议记录厚度。",
      };
    case "missing_action_trajectory":
      return {
        title: "未检测到抓手/控制点外力轨迹",
        physicalRisk:
          "如果真实观测包含机械臂夹持或手部拖拽，缺失边界位移驱动会使仿真无法复现外力，从而导致反演出的刚度参数严重失真。",
      };
    case "missing_fluid_viscosity":
      return {
        title: "缺少流体动力学黏度实测值",
        physicalRisk: "未给定黏度初值会影响 SPH 粘滞耗散项校准起点。",
      };
    case "missing_yield_stress":
      return {
        title: "缺少弹塑性屈服应力先验/实测值",
        physicalRisk: "屈服阈值决定材料何时从弹性回弹转为永久塑性变形，缺失时易与杨氏模量混淆。",
      };
    default:
      return {
        title: `已确认观测缺口 (${gapId})`,
        physicalRisk: "该项原为观测缺失物理量，当前按用户确认决策参与建模。",
      };
  }
}

/**
 * Evaluate a read-only Observation bundle against task-specific physical & geometric requirements.
 * NEVER auto-fills unconfirmed priors: surfaces every missing item, its physical risk,
 * and whether it is a `hard_gap` or `prior_eligible` pending explicit user confirmation.
 */
export function validateObservation(
  obs: ObservationRecord,
  taskType: PhysicalTaskType = obs.taskHint ?? "cloth",
): ObservationValidationReport {
  const { modalities: m, inspectedTracks } = inspectObservationRuntimeModalities(obs);
  const allGaps: ObservationGapItem[] = [];

  // 1. Visual or 3D motion evidence
  const hasVisualOr3d =
    m.rgbFrameCount > 0 || m.rgbVideoFiles.length > 0 || m.hasTracks || m.hasProcessedPcd;
  if (!hasVisualOr3d) {
    allGaps.push({
      id: "missing_visual_motion",
      field: "rgb_or_3d_tracks",
      severity: "hard_gap",
      title: "缺少视觉序列或三维运动轨迹",
      physicalRisk: "观测包中既无 RGB 帧/视频也无 3D 点云轨迹，无法建立任何变形对齐目标。",
      suggestedResolution: "请提供多视角或单视角 RGB-D 序列，或已提取的 3D 轨迹文件（如 final_data.pkl / tracks.npz）。",
    });
  }

  // 2. Depth / metric 3D geometry
  const hasMetric3d = m.depthFrameCount > 0 || m.hasProcessedPcd || m.hasTracks;
  if (!hasMetric3d) {
    allGaps.push({
      id: "missing_depth",
      field: "depth",
      severity: "hard_gap",
      title: "缺少深度图或三维点云（无法确定米制尺度）",
      physicalRisk:
        "仅有 RGB 图像而无深度或已重建 3D 点云，存在严重单目尺度歧义，无法直接反投影得到米制三维变形误差。",
      suggestedResolution:
        "补充对应相机的深度帧目录（depth/），或直接提供已在世界系对齐的 3D 点云/轨迹文件（final_data.pkl / tracks.npz）。",
    });
  }

  // 3. Camera calibration (required when raw RGB-D needs unprojection and no pre-aligned 3D tracks exist)
  if (!m.hasCalibration && !m.hasProcessedPcd && !m.hasTracks) {
    allGaps.push({
      id: "missing_calibration",
      field: "camera_calibration",
      severity: "hard_gap",
      title: "缺少相机内外参标定（calibrate.pkl / calibration.json）",
      physicalRisk:
        "缺少相机内参（K）与外参位姿，无法将 RGB-D 像素反投影到统一米制世界坐标系，会导致几何尺度与视角融合错误。",
      suggestedResolution:
        "补充 calibrate.pkl、calibration.json 或 intrinsics/extrinsics 文件，或直接提供已标定对齐的 3D 点云与抓手轨迹。",
    });
  }

  // 4. Control / gripper / boundary trajectory
  if (!m.hasActionTrajectory && !m.hasTracks) {
    allGaps.push({
      id: "missing_action_trajectory",
      field: "action_trajectory",
      severity: "prior_eligible",
      title: "未检测到抓手/控制点外力轨迹",
      physicalRisk:
        "如果真实观测包含机械臂夹持或手部拖拽，缺失边界位移驱动会使仿真无法复现外力，从而导致反演出的刚度参数严重失真。",
      suggestedResolution:
        "若场景存在外力拖拽，请补充抓点/夹爪轨迹（pins/action）；若本观测确为自由垂坠/自然下落，请用户显式确认采用 free_drop 边界先验。",
      suggestedPrior: {
        value: "free_drop",
        basis: "仅适用于无夹持/无接触驱动的自然重力垂坠场景（待用户确认）",
      },
    });
  }

  // 5. Mass or density (crucial mass-stiffness identifiability degeneracy!)
  if (m.measuredDensity === undefined && m.measuredMassKg === undefined) {
    const priorSpec = DENSITY_PRIORS[taskType];
    allGaps.push({
      id: "missing_density",
      field: "density",
      severity: "prior_eligible",
      title: taskType === "cloth" ? "缺少实测布料面密度或总质量" : "缺少实测材料密度或总质量",
      physicalRisk:
        "惯性/重力项与弹性恢复力存在质量-刚度耦合（k/ρ 尺度简并）：缺少密度锚定时，单独从视觉运动反演出的刚度参数仅代表相对比值而非唯一物理绝对值。",
      suggestedResolution:
        taskType === "cloth"
          ? "建议称重并测量布料面积以提供实测面密度（kg/m^2）；若暂无法称重，需用户显式确认采用参考先验面密度，系统将以 provenance=prior 记账并支持后续实测覆盖。"
          : "建议提供实测质量或密度；若暂无法实测，需用户显式确认采用同类材料参考先验密度，系统将以 provenance=prior 记账。",
      suggestedPrior: priorSpec,
    });
  }

  // 6. Task-specific secondary physical assumptions
  if (taskType === "cloth" && m.measuredThicknessM === undefined) {
    allGaps.push({
      id: "missing_thickness",
      field: "thickness_m",
      severity: "prior_eligible",
      title: "缺少布料实测厚度（用于弯曲刚度参考）",
      physicalRisk: "薄壳弯曲刚度与厚度立方相关；在 NeDO 显式 edge_ke 参数化下可由校准吸收，但跨几何泛化仍建议记录厚度。",
      suggestedResolution: "提供实测布料厚度（米），或显式确认采用 0.001 m（1 mm）织物先验厚度。",
      suggestedPrior: {
        value: 0.001,
        unit: "m",
        basis: "常规单层织物参考厚度 1 mm（待用户确认）",
      },
    });
  } else if (taskType === "fluid" && typeof obs.metadata.viscosity !== "number") {
    allGaps.push({
      id: "missing_fluid_viscosity",
      field: "viscosity",
      severity: "prior_eligible",
      title: "缺少流体动力学黏度实测值",
      physicalRisk: "未给定黏度初值会影响 SPH 粘滞耗散项校准起点。",
      suggestedResolution: "提供实测动力黏度（Pa·s），或确认以常温水 0.001 Pa·s 作为先验初值。",
      suggestedPrior: {
        value: 0.001,
        unit: "Pa*s",
        basis: "20°C 纯水动力黏度参考值（待用户确认）",
      },
    });
  } else if (taskType === "plastic" && typeof obs.metadata.yield_stress !== "number") {
    allGaps.push({
      id: "missing_yield_stress",
      field: "yield_stress",
      severity: "prior_eligible",
      title: "缺少弹塑性屈服应力先验/实测值",
      physicalRisk: "屈服阈值决定材料何时从弹性回弹转为永久塑性变形，缺失时易与杨氏模量混淆。",
      suggestedResolution: "提供文献/实测屈服应力（Pa），或确认采用典型软塑泥 2500 Pa 先验初值。",
      suggestedPrior: {
        value: 2500,
        unit: "Pa",
        basis: "典型塑泥/弹塑性软体屈服应力参考初值（待用户确认）",
      },
    });
  }

  const gapById = new Map(allGaps.map((g) => [g.id, g]));
  const latestConfirmationByGap = new Map<string, (typeof obs.confirmations)[number]>();
  for (const c of obs.confirmations ?? []) {
    if (c.decision === "accept_prior" || c.decision === "provide_measured" || c.decision === "acknowledge_gap") {
      latestConfirmationByGap.set(c.gapId, c);
    }
  }

  const confirmedGapIds = Array.from(
    new Set(
      (obs.confirmations ?? [])
        .filter((c) => c.decision === "accept_prior" || c.decision === "provide_measured")
        .map((c) => c.gapId),
    ),
  );
  const confirmedSet = new Set(confirmedGapIds);

  const confirmedItems: ObservationConfirmedItem[] = Array.from(latestConfirmationByGap.values()).map((c) => {
    const gap = gapById.get(c.gapId);
    const meta = gap
      ? { title: gap.title, physicalRisk: gap.physicalRisk }
      : getCanonicalGapMeta(c.gapId, taskType);
    return {
      gapId: c.gapId,
      field: c.field,
      title: meta.title,
      physicalRisk: meta.physicalRisk,
      decision: c.decision,
      ...(c.value !== undefined ? { value: c.value } : {}),
      ...(c.unit ? { unit: c.unit } : {}),
      confirmedAt: c.confirmedAt,
      confirmedBy: c.confirmedBy,
      ...(c.note ? { note: c.note } : {}),
    };
  });

  const blockingGaps = allGaps.filter((g) => g.severity === "hard_gap");
  const priorEligibleGaps = allGaps.filter((g) => g.severity === "prior_eligible" && !confirmedSet.has(g.id));
  const missingItems = [...blockingGaps, ...priorEligibleGaps];
  const readyForModeling = blockingGaps.length === 0 && priorEligibleGaps.length === 0;

  let summary: string;
  if (readyForModeling) {
    summary = `观测 ${obs.observationId} (${taskType}) 已通过缺失项校验（已确认先验/实测 ${confirmedGapIds.length} 项），可进入 Physical Model 建模。`;
  } else if (blockingGaps.length > 0) {
    summary = `观测 ${obs.observationId} (${taskType}) 存在 ${blockingGaps.length} 项硬缺口（${blockingGaps.map((g) => g.field).join(", ")}）和 ${priorEligibleGaps.length} 项待确认先验；须先补齐硬缺口。`;
  } else {
    summary = `观测 ${obs.observationId} (${taskType}) 无几何硬缺口，但有 ${priorEligibleGaps.length} 项物理缺失（${priorEligibleGaps.map((g) => g.field).join(", ")}）须先向用户提示风险并获得显式确认后方可写入 prior。`;
  }

  return {
    observationId: obs.observationId,
    taskType,
    validatedAt: new Date().toISOString(),
    readyForModeling,
    blockingGaps,
    priorEligibleGaps,
    missingItems,
    confirmedGapIds,
    confirmedItems,
    effectiveModalities: m,
    inspectedTracks,
    summary,
  };
}

/**
 * Format a complete, self-contained human/LLM-readable observation validation report
 * so the agent never needs to grep source code or invoke local Python to answer missing-item/risk questions.
 */
export function formatObservationValidationText(
  obs: ObservationRecord,
  report: ObservationValidationReport,
): string {
  const m = report.effectiveModalities ?? obs.modalities;
  const lines: string[] = [report.summary];

  // 1. Detected modalities & metadata summary
  const modalityParts = [
    `files=${m.totalFiles}`,
    `rgb=${m.rgbFrameCount} frames (${m.rgbCameras} cam)${m.rgbVideoFiles.length ? `, videos=${m.rgbVideoFiles.length}` : ""}`,
    `depth=${m.depthFrameCount} frames (${m.depthCameras} cam)`,
    `calibration=${m.hasCalibration ? m.calibrationFiles.join(",") || "yes" : "no"}`,
    `tracks=${m.hasTracks ? m.trackFiles.join(",") || "yes" : "no"}`,
    `actionTrajectory=${m.hasActionTrajectory ? m.actionFiles.join(",") || "yes" : "no"}`,
  ];
  if (m.trackFrameCount !== undefined) modalityParts.push(`trackFrames=${m.trackFrameCount}`);
  if (m.fps !== undefined) modalityParts.push(`fps=${m.fps}`);
  if (m.resolution) modalityParts.push(`resolution=${m.resolution[0]}x${m.resolution[1]}`);
  if (m.measuredDensity !== undefined) modalityParts.push(`measuredDensity=${m.measuredDensity}`);
  if (m.measuredMassKg !== undefined) modalityParts.push(`measuredMassKg=${m.measuredMassKg}`);
  if (m.measuredThicknessM !== undefined) modalityParts.push(`measuredThicknessM=${m.measuredThicknessM}`);

  lines.push(`已检测模态: ${modalityParts.join(" | ")}`);
  lines.push(`原始目录 (只读): ${obs.rawDir}`);

  if (report.inspectedTracks && report.inspectedTracks.length > 0) {
    lines.push("三维轨迹/网格明细（零 Python 直读）:");
    for (const item of report.inspectedTracks) {
      lines.push(`- ${item}`);
    }
  }

  // 2. Pending unconfirmed gaps
  if (report.missingItems.length > 0) {
    lines.push(`未确认缺失项 (${report.missingItems.length}):`);
    for (const g of report.missingItems) {
      lines.push(
        `- [${g.severity}] (${g.id} / ${g.field}) ${g.title} | 物理风险: ${g.physicalRisk} | 建议: ${g.suggestedResolution}${
          g.suggestedPrior
            ? ` [先验参考: ${g.suggestedPrior.value}${g.suggestedPrior.unit ? ` ${g.suggestedPrior.unit}` : ""} — ${g.suggestedPrior.basis}]`
            : ""
        }`,
      );
    }
  } else {
    lines.push("未确认缺失项: 0 项（当前无未确认的几何硬缺口或待确认先验）。");
  }

  // 3. Previously confirmed gaps & their original physical risks (always shown!)
  if (report.confirmedItems.length > 0) {
    lines.push(`已确认缺失项历史记录 (${report.confirmedItems.length} 项；原观测未实测，以下为原始物理风险与当前确认值):`);
    for (const c of report.confirmedItems) {
      const valStr =
        c.value !== undefined ? `${c.value}${c.unit ? ` ${c.unit}` : ""}` : "未指定数值";
      lines.push(
        `- [已确认: ${c.decision}] (${c.gapId} / ${c.field}) ${c.title} | 当前确认值: ${valStr} (by ${c.confirmedBy} @ ${c.confirmedAt}) | 原始物理风险: ${c.physicalRisk}${
          c.note ? ` | 备注: ${c.note}` : ""
        }`,
      );
    }
  }

  return lines.join("\n");
}
