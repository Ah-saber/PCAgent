import type { StudioEditRequest, StudioObjectEdit, StudioSelectionChip } from "../../../core/src/types";
import { useStudioStore, type StudioSceneNode } from "./studio-store.ts";

export function describeSource(node: StudioSceneNode): string {
  const facts: string[] = [];
  if (node.sourcePath) {
    const run = node.sourcePath.replaceAll("\\", "/").match(/(?:^|\/)runs\/([^/]+)\//)?.[1];
    facts.push(`资产文件 ${node.sourcePath}`);
    if (run) facts.push(`${run.startsWith("blender_") ? "Blender " : ""}任务 ${run}`);
  }
  if (node.runId) facts.push(`NeDO 仿真 ${node.runId}，轨迹文件 pcagent_workspace/runs/${node.runId}/rollout.npz`);
  if (node.sourceRunId) facts.push(`原始仿真 ${node.sourceRunId}`);
  if (node.modelId) facts.push(`物理模型 ${node.modelId}`);
  return facts.join("。");
}

// A reference belongs to this browser tab and to this exact version of the object.
const targets = new Map<string, StudioSceneNode>();

function reference(nodeId: string): string {
  const node = useStudioStore.getState().nodes.find((n) => n.id === nodeId);
  if (!node || !node.visible || node.locked) return "不可编辑";
  const key = crypto.randomUUID().slice(0, 12);
  targets.set(key, node);
  if (targets.size > 256) targets.delete(targets.keys().next().value!);
  return "target=" + key;
}

export function selectionChip(node: StudioSceneNode): StudioSelectionChip {
  return {
    id: "selection_" + node.id,
    nodeId: node.id,
    objectName: node.name,
    label: node.name,
    kind: node.kind === "nedo_rollout" ? "rollout" : "object",
    summary: node.primitiveType || node.kind,
    contextPrompt: [
      describeSource(node),
      `位置 ${node.position.join(", ")}，旋转角度 ${node.rotation.join(", ")}，缩放 ${node.scale.join(", ")}`,
      node.material && `材质 ${node.material.color}，粗糙度 ${node.material.roughness}，金属度 ${node.material.metalness}，不透明度 ${node.material.opacity}`,
      node.light && `灯光 ${node.light.lightType}，颜色 ${node.light.color}，强度 ${node.light.intensity}，尺寸 ${node.light.size ?? 0.11}`,
      node.light && node.light.lightType !== "directional" &&
        `范围 ${node.light.distance ?? (node.light.lightType === "spot" ? 30 : 24)}，衰减 ${node.light.decay ?? (node.light.lightType === "spot" ? 1.4 : 1.5)}`,
      node.meshStats && `网格包含 ${node.meshStats.vertices} 个顶点和 ${node.meshStats.faces} 个面`,
    ].filter(Boolean).join("。"),
  };
}

export const STUDIO_REFERENCE_HEADERS = ["【医学影像参考】", "【3D 视口参考】"] as const;

export function splitStudioReference(messageText: string): { text: string; details: string } {
  let bestIndex = -1;
  let bestMarkerLength = 0;
  for (const header of STUDIO_REFERENCE_HEADERS) {
    const marker = `\n${header}\n`;
    const index = messageText.lastIndexOf(marker);
    if (index > bestIndex) {
      bestIndex = index;
      bestMarkerLength = marker.length;
    }
  }
  if (bestIndex < 0) return { text: messageText, details: "" };
  return {
    text: messageText.slice(0, bestIndex),
    details: messageText.slice(bestIndex + bestMarkerLength),
  };
}

// Keep the question first, including in session titles and conversation previews.
export function composeStudioMessage(question: string, chips: StudioSelectionChip[]): string {
  if (!chips.length || !question.trim() || /^[!/]/.test(question.trimStart())) return question;
  const details = chips.map(({ label, summary, contextPrompt, nodeId }) =>
    [label, summary, contextPrompt, nodeId && reference(nodeId)].filter(Boolean).join(" · "),
  );
  const hasEditable = chips.some((c) => Boolean(c.nodeId));
  const hasMedical = chips.some((c) => c.domain === "medical");
  const isMedicalOnly = !hasEditable && chips.every((c) => c.domain === "medical");
  const header = isMedicalOnly ? "【医学影像参考】" : "【3D 视口参考】";
  const instruction = isMedicalOnly
    ? "只读医学影像/仿真引用（不要修改原始影像或调用 pcagent_edit_scene）。先直接依据附图和下方摘要回答，不要搜索前端或仓库源码；仅当用户追问额外数据时再按给定 manifest.json 路径读取，仅当需要切换视图时调用 pcagent_control_medical_view。"
    : hasEditable && hasMedical
      ? "医学引用为只读，不要对医学图层调用 pcagent_edit_scene；其余可编辑对象仅在用户要求修改时按 target 修改。询问时先直接看图和下方摘要，不要搜索源码。"
      : hasEditable
        ? "只在用户要求修改时调用 pcagent_edit_scene，按 target 修改整个对象。询问时先看图和资产信息，不要搜索源码。"
        : "只读视口参考。先直接依据附图和下方资产信息回答，不要搜索源码。";
  return [question.trim(), header, instruction, ...details.map((line) => `- ${line}`)].filter(Boolean).join("\n");
}

function applyEdit(node: StudioSceneNode, edit: StudioObjectEdit): StudioSceneNode {
  const next = { ...node };
  const { target, ...changes } = edit;
  if (!target || !Object.keys(changes).length) throw new Error("缺少修改内容。");
  for (const [key, value] of Object.entries(changes)) {
    switch (key) {
      case "position": case "rotation": case "scale":
        if (!Array.isArray(value) || value.length !== 3 || !value.every(Number.isFinite) ||
            (key === "scale" && value.some((v) => v <= 0))) throw new Error("请检查三轴数值和缩放比例。");
        next[key] = [value[0], value[1], value[2]];
        break;
      case "name":
        if (typeof value !== "string" || !value.trim() || value.length > 80) throw new Error("对象名称无效。");
        next.name = value.trim();
        break;
      case "intensity":
        if (!next.light || typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new Error("请检查光源和强度。");
        next.light = { ...next.light, intensity: value };
        break;
      case "color": case "roughness": case "metalness": case "opacity":
        if (key === "color") {
          if (typeof value !== "string" || !/^#[0-9a-f]{6}$/i.test(value)) throw new Error("颜色格式应为 #RRGGBB。");
          if (next.light) {
            next.light = { ...next.light, color: value };
            break;
          }
        } else if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
          throw new Error("材质属性应在 0 到 1 之间。");
        }
        if (!next.material) throw new Error("该对象没有可编辑的材质。");
        next.material = { ...next.material, [key]: value };
        break;
      default: throw new Error("不支持该属性。只能调整视口对象的外观、名称与变换。");
    }
  }
  return next;
}

export async function receiveSceneEdit(request: StudioEditRequest) {
  const { edits, id, expiresAt } = request;
  if (Date.now() >= expiresAt || !edits.some((edit) => targets.has(edit.target))) return;
  const state = useStudioStore.getState();
  let error: string | undefined;
  try {
    const updated = new Map<string, StudioSceneNode>();
    for (const edit of edits) {
      const node = targets.get(edit.target);
      if (!node || node.locked || !state.nodes.includes(node)) throw new Error("对象已变化或已锁定，请重新选择。");
      if (updated.has(node.id)) throw new Error("请将同一对象的修改合并提交。");
      updated.set(node.id, applyEdit(node, edit));
    }
    const names = Array.from(updated.values(), (node) => node.name).join("、");
    state.pushUndoSnapshot("Agent · " + names);
    useStudioStore.setState({
      nodes: state.nodes.map((node) => updated.get(node.id) ?? node),
      selectedIds: [...updated.keys()],
      statusBanner: `Agent 已修改 ${names}`,
    });
  } catch (err) {
    error = err instanceof Error ? err.message : "未能应用修改。";
    state.setStatusBanner(error);
  }
  try {
    const res = await fetch("/api/pcagent/events", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ editResult: { id, error } }),
    });
    if (!res.ok) throw new Error();
  } catch {
    state.setStatusBanner(error || "视口已修改，但 Agent 没有收到确认。");
  }
}
