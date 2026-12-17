"use client";

import { selectionChip } from "@/lib/studio/selection-context";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Collapsible from "@radix-ui/react-collapsible";
import * as Popover from "@radix-ui/react-popover";
import * as Slider from "@radix-ui/react-slider";
import { HexColorPicker } from "react-colorful";
import {
  Box,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Crosshair,
  FileBox,
  Layers,
  Plug,
  Save,
  Send,
  Sparkles,
  Sun,
  Video,
} from "lucide-react";
import {
  useStudioStore,
  type StudioNodeKind,
  type StudioSceneNode,
  type StudioSelectionPayload,
} from "@/lib/studio/studio-store";
import { ScrubNumberInput, Vec3Input } from "./ScrubNumberInput";
import type { ComputeTarget, PhysicalModelIR, ProvenanceKind } from "../../../core/src/types";

export interface StudioInspectorProps {
  onSendToAgent: (payload: StudioSelectionPayload) => void;
}

interface BlenderTargetInfo extends ComputeTarget {
  blenderConfigured?: boolean;
  blenderBin?: string;
}

const CLOTH_PRIORITY_KEYS = ["density", "tri_ke", "tri_ka", "edge_ke", "cloth_friction"];

function provenancePillClass(p: ProvenanceKind): string {
  switch (p) {
    case "measured":
      return "border-emerald-500/30 bg-emerald-500/15 text-emerald-300";
    case "optimized":
      return "border-sky-500/30 bg-sky-500/15 text-sky-300";
    case "prior":
      return "border-amber-500/30 bg-amber-500/15 text-amber-300";
    case "predicted":
      return "border-violet-500/30 bg-violet-500/15 text-violet-300";
    default:
      return "border-white/10 bg-white/5 text-zinc-400";
  }
}

function KindBadgeIcon({ kind }: { kind: StudioNodeKind }) {
  switch (kind) {
    case "nedo_rollout":
      return <Sparkles className="h-4 w-4 text-amber-400" strokeWidth={1.6} />;
    case "glb":
      return <FileBox className="h-4 w-4 text-sky-400" strokeWidth={1.6} />;
    case "light":
      return <Sun className="h-4 w-4 text-yellow-300" strokeWidth={1.6} />;
    case "camera":
      return <Video className="h-4 w-4 text-violet-400" strokeWidth={1.6} />;
    case "group":
      return <Layers className="h-4 w-4 text-emerald-400" strokeWidth={1.6} />;
    default:
      return <Box className="h-4 w-4 text-[#7cb0ff]" strokeWidth={1.6} />;
  }
}

export function StudioInspector({ onSendToAgent }: StudioInspectorProps) {
  const nodes = useStudioStore((s) => s.nodes);
  const selectedIds = useStudioStore((s) => s.selectedIds);
  const background = useStudioStore((s) => s.background);
  const showGrid = useStudioStore((s) => s.showGrid);
  const wireframeAll = useStudioStore((s) => s.wireframeAll);
  const sceneName = useStudioStore((s) => s.sceneName);
  const versionLabel = useStudioStore((s) => s.versionLabel);
  const activeRunId = useStudioStore((s) => s.timeline.activeRunId);
  const code = useStudioStore((s) => s.code);
  const viewportActions = useStudioStore((s) => s.viewportActions);

  const setBackground = useStudioStore((s) => s.setBackground);
  const setShowGrid = useStudioStore((s) => s.setShowGrid);
  const setWireframeAll = useStudioStore((s) => s.setWireframeAll);
  const setStatusBanner = useStudioStore((s) => s.setStatusBanner);
  const pushUndoSnapshot = useStudioStore((s) => s.pushUndoSnapshot);
  const renameNode = useStudioStore((s) => s.renameNode);
  const duplicateNode = useStudioStore((s) => s.duplicateNode);
  const updateNodeTransform = useStudioStore((s) => s.updateNodeTransform);
  const updateNodeMaterial = useStudioStore((s) => s.updateNodeMaterial);
  const updateNodeLight = useStudioStore((s) => s.updateNodeLight);
  const updateNodeCamera = useStudioStore((s) => s.updateNodeCamera);
  const exportSceneDocument = useStudioStore((s) => s.exportSceneDocument);

  const selectedNode: StudioSceneNode | null = useMemo(
    () => (selectedIds.length > 0 ? nodes.find((n) => n.id === selectedIds[0]) ?? null : null),
    [nodes, selectedIds],
  );

  // Blender targets & MCP state
  const [targets, setTargets] = useState<BlenderTargetInfo[]>([]);
  const [selectedTargetId, setSelectedTargetId] = useState<string>("media_5090_8");
  const [samples, setSamples] = useState<number>(64);
  const [hasBlenderwright, setHasBlenderwright] = useState(false);
  const [installingMcp, setInstallingMcp] = useState(false);
  const [savingScene, setSavingScene] = useState(false);
  const [renderingCycles, setRenderingCycles] = useState(false);

  // Name editing
  const [nameDraft, setNameDraft] = useState("");
  useEffect(() => {
    setNameDraft(selectedNode?.name ?? "");
  }, [selectedNode?.id, selectedNode?.name]);

  // Cloth Physics models
  const [clothModels, setClothModels] = useState<PhysicalModelIR[]>([]);
  const [activeModelId, setActiveModelId] = useState<string>("");
  const [paramDrafts, setParamDrafts] = useState<Record<string, number>>({});
  const [savingMeasured, setSavingMeasured] = useState(false);

  const draggedUndoRef = useRef(false);

  const fetchBlenderInfo = useCallback(async () => {
    try {
      const res = await fetch("/api/pcagent/blender");
      if (!res.ok) return;
      const data = (await res.json()) as {
        targets?: BlenderTargetInfo[];
        hasBlenderwright?: boolean;
      };
      const list = data.targets ?? [];
      setTargets(list);
      setHasBlenderwright(Boolean(data.hasBlenderwright));
      if (list.length > 0) {
        const preferred = list.find((t) => t.id === "media_5090_8") ?? list[0];
        setSelectedTargetId((prev) =>
          list.some((t) => t.id === prev) ? prev : preferred.id,
        );
      }
    } catch {
      // ignore offline
    }
  }, []);

  useEffect(() => {
    void fetchBlenderInfo();
  }, [fetchBlenderInfo]);

  const showClothSection = Boolean(
    selectedNode && (selectedNode.kind === "nedo_rollout" || selectedNode.modelId),
  );

  const fetchModels = useCallback(async () => {
    try {
      const res = await fetch("/api/pcagent/models");
      if (!res.ok) return;
      const data = (await res.json()) as { models?: PhysicalModelIR[] };
      const list = data.models ?? [];
      setClothModels(list);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (showClothSection) {
      void fetchModels();
    }
  }, [fetchModels, showClothSection]);

  const activeModel = useMemo(() => {
    if (clothModels.length === 0) return null;
    if (selectedNode?.modelId) {
      const direct = clothModels.find((m) => m.modelId === selectedNode.modelId);
      if (direct) return direct;
    }
    if (activeModelId) {
      const picked = clothModels.find((m) => m.modelId === activeModelId);
      if (picked) return picked;
    }
    return clothModels.find((m) => m.taskType === "cloth") ?? clothModels[0];
  }, [activeModelId, clothModels, selectedNode?.modelId]);

  useEffect(() => {
    if (!activeModel) {
      setParamDrafts({});
      return;
    }
    const next: Record<string, number> = {};
    for (const [k, entry] of Object.entries(activeModel.parameters)) {
      next[k] = entry.value;
    }
    setParamDrafts(next);
  }, [activeModel]);

  const orderedParamEntries = useMemo(() => {
    if (!activeModel) return [];
    const entries = Object.entries(activeModel.parameters);
    return entries.sort(([a], [b]) => {
      const ia = CLOTH_PRIORITY_KEYS.indexOf(a);
      const ib = CLOTH_PRIORITY_KEYS.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });
  }, [activeModel]);

  const handleInstallBlenderwright = useCallback(async () => {
    if (installingMcp) return;
    setInstallingMcp(true);
    try {
      const res = await fetch("/api/pcagent/blender", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "install_mcp_preset", preset: "blenderwright" }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "写入本地 MCP 配置失败");
      }
      setHasBlenderwright(true);
      setStatusBanner("已将 Blenderwright MCP 预设写入 .pi/mcp.json");
    } catch (err) {
      setStatusBanner(err instanceof Error ? err.message : "安装失败");
    } finally {
      setInstallingMcp(false);
    }
  }, [installingMcp, setStatusBanner]);

  const handleSaveScene = useCallback(async () => {
    if (savingScene) return;
    setSavingScene(true);
    try {
      const doc = exportSceneDocument();
      const res = await fetch("/api/pcagent/scenes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "save", scene: doc }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string; relativePath?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "保存场景失败");
      }
      setStatusBanner(`场景已保存至 ${data.relativePath ?? "scenes/"}`);
    } catch (err) {
      setStatusBanner(err instanceof Error ? err.message : "保存场景失败");
    } finally {
      setSavingScene(false);
    }
  }, [exportSceneDocument, savingScene, setStatusBanner]);

  const handleSaveMeasuredVersion = useCallback(async () => {
    if (!activeModel || savingMeasured) return;
    const updates: Record<string, { value: number; unit?: string; note?: string }> = {};
    for (const [k, entry] of Object.entries(activeModel.parameters)) {
      const drafted = paramDrafts[k];
      if (typeof drafted === "number" && Number.isFinite(drafted) && drafted !== entry.value) {
        updates[k] = {
          value: drafted,
          unit: entry.unit,
          note: "Studio Inspector 实测参数覆写",
        };
      }
    }
    if (Object.keys(updates).length === 0) {
      setStatusBanner("物理参数未改动，无需保存新版本");
      return;
    }

    setSavingMeasured(true);
    try {
      const res = await fetch("/api/pcagent/models", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "override_measured",
          modelId: activeModel.modelId,
          updates,
          note: "Studio Inspector 实测覆盖",
        }),
      });
      const data = (await res.json()) as { model?: PhysicalModelIR; error?: string };
      if (!res.ok || !data.model) {
        throw new Error(data.error || "保存实测新版本失败");
      }
      setActiveModelId(data.model.modelId);
      setStatusBanner(`已创建实测新版本：${data.model.modelId}`);
      await fetchModels();
    } catch (err) {
      setStatusBanner(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSavingMeasured(false);
    }
  }, [activeModel, fetchModels, paramDrafts, savingMeasured, setStatusBanner]);

  const handleSendPhysicsToAgent = useCallback(() => {
    if (!activeModel) return;
    const changed = Object.entries(activeModel.parameters)
      .filter(([k, e]) => paramDrafts[k] !== undefined && paramDrafts[k] !== e.value)
      .map(([k, e]) => `${k}: ${e.value} → ${paramDrafts[k]} ${e.unit}`);
    const diffText = changed.length > 0 ? `拟调整参数：${changed.join("，")}。` : "保持当前参数。";
    onSendToAgent({
      prompt: `请基于物理模型 \`${activeModel.modelId}\`${selectedNode?.runId ? `（关联仿真 ${selectedNode.runId}）` : ""}，${diffText} 请执行新的 NeDO 正向仿真或 CMA-ES 校准并对比结果。`,
      chips: [
        {
          id: `phys_${activeModel.modelId}_${Date.now()}`,
          label: `${activeModel.name} v${activeModel.version}`,
          kind: "rollout",
          objectName: selectedNode?.name,
          summary: changed.length > 0 ? changed.join(" · ") : activeModel.modelId,
          contextPrompt: `PhysicalModelIR=${activeModel.modelId}, runId=${selectedNode?.runId ?? "none"}, overrides=${JSON.stringify(paramDrafts)}`,
        },
      ],
      mode: "draft",
    });
  }, [activeModel, onSendToAgent, paramDrafts, selectedNode?.name, selectedNode?.runId]);

  const handleTriggerCycles = useCallback(
    async (viaAgent: boolean) => {
      const { frame } = useStudioStore.getState().timeline;
      const targetRunId =
        (selectedNode?.kind === "nedo_rollout" ? selectedNode.runId : null) ??
        activeRunId;

      if (viaAgent) {
        const snapshot = viewportActions
          ? await viewportActions.captureViewportPng("inspector_cycles_ref")
          : null;
        const prompt = targetRunId
          ? `请在算力节点 \`${selectedTargetId}\` 上使用 Blender Cycles（${samples} samples）渲染 NeDO 仿真 \`${targetRunId}\`（第 ${frame} 帧），并生成 2×2 多视角 QA 图。`
          : `请在算力节点 \`${selectedTargetId}\` 上使用 Blender Cycles（${samples} samples）渲染当前场景${selectedNode ? `（重点表现 ${selectedNode.name}）` : ""}并输出主图与 QA 多视角图。`;
        onSendToAgent({
          prompt,
          images: snapshot ? [snapshot] : undefined,
          chips: [
            {
              id: `cycles_req_${Date.now()}`,
              label: `Cycles · ${selectedTargetId} (${samples}spp)`,
              kind: "render",
              objectName: selectedNode?.name,
              summary: targetRunId ? `runId=${targetRunId}` : `${nodes.length} objects`,
              contextPrompt: prompt,
            },
          ],
          mode: "draft",
        });
        return;
      }

      if (renderingCycles) return;
      setRenderingCycles(true);
      try {
        const payload = targetRunId
          ? {
              action: "render_nedo_rollout",
              targetId: selectedTargetId,
              sourceRunId: targetRunId,
              frame,
              samples,
              resolution: [1280, 720] as [number, number],
            }
          : {
              action: "run_script",
              targetId: selectedTargetId,
              caseName: selectedNode ? `cycles_${selectedNode.name}` : "cycles_scene",
              scriptContent: code.content,
              samples,
              resolution: [1280, 720] as [number, number],
            };
        const res = await fetch("/api/pcagent/blender", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const data = (await res.json()) as { ok?: boolean; error?: string };
        if (res.ok && data.ok) {
          setStatusBanner(`已提交 Cycles 渲染任务至 ${selectedTargetId} (${samples} spp)`);
        } else {
          setStatusBanner(data.error || "BlenderRunner 尚未挂载，可点击「让 Agent 渲染」执行");
        }
      } catch (err) {
        setStatusBanner(err instanceof Error ? err.message : "提交 Cycles 渲染失败");
      } finally {
        setRenderingCycles(false);
      }
    },
    [
      code.content,
      nodes.length,
      onSendToAgent,
      renderingCycles,
      samples,
      selectedNode,
      selectedTargetId,
      setStatusBanner,
      activeRunId,
      viewportActions,
    ],
  );

  const handleSendSelectedToAgent = useCallback(async () => {
    if (!selectedNode) return;
    const snapshot = viewportActions
      ? await viewportActions.captureViewportPng(`inspect_${selectedNode.name}`)
      : null;
    onSendToAgent({
      prompt: "",
      images: snapshot ? [snapshot] : undefined,
      chips: [selectionChip(selectedNode)],
      mode: "draft",
    });
  }, [onSendToAgent, selectedNode, viewportActions]);

  return (
    <aside className="flex h-full w-full min-w-0 flex-col overflow-x-hidden bg-[#121318] text-[12px] text-zinc-200 select-none">
      {/* Empty selection -> Scene Settings */}
      {!selectedNode ? (
        <div className="flex-1 overflow-y-auto">
          <div className="border-b border-white/[0.08] px-3 py-2.5">
            <div className="flex items-center justify-between">
              <span className="font-semibold text-zinc-100">场景设置 (Scene)</span>
              <span className="rounded border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-zinc-400">
                {versionLabel}
              </span>
            </div>
            <div className="mt-0.5 truncate text-[11px] text-zinc-500">{sceneName}</div>
          </div>

          <InspectorSection title="视口外观" defaultOpen>
            <div className="space-y-2.5">
              <ColorFieldRow
                label="背景色"
                color={background}
                onChange={(hex) => setBackground(hex)}
              />

              <ToggleRow
                label="显示地面网格 (Grid)"
                checked={showGrid}
                onChange={setShowGrid}
              />
              <ToggleRow
                label="全局线框 (Wireframe)"
                checked={wireframeAll}
                onChange={setWireframeAll}
              />
            </div>
          </InspectorSection>

          <InspectorSection title="本地 Blender 与远端算力" defaultOpen>
            <div className="space-y-2.5">
              <div>
                <label className="mb-1 block text-[11px] text-zinc-400">远端渲染节点</label>
                <select
                  value={selectedTargetId}
                  onChange={(e) => setSelectedTargetId(e.target.value)}
                  className="h-7 w-full rounded-md border border-white/[0.08] bg-[#17181f] px-2 text-[11.5px] text-zinc-200 outline-none focus:border-[#4f8cff]/60"
                >
                  {targets.length === 0 ? (
                    <option value="media_5090_8">media_5090_8 (默认)</option>
                  ) : (
                    targets.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.id} · {t.blenderConfigured ? "已配路径" : "默认路径"}
                      </option>
                    ))
                  )}
                </select>
              </div>

              <div className="flex items-center justify-between rounded-md border border-white/[0.06] bg-[#16171e] px-2.5 py-1.5 text-[11px]">
                <span className="text-zinc-400">本地 Blender MCP</span>
                <span
                  className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                    hasBlenderwright
                      ? "border-emerald-500/30 bg-emerald-500/15 text-emerald-300"
                      : "border-amber-500/30 bg-amber-500/15 text-amber-300"
                  }`}
                >
                  {hasBlenderwright ? "已配置 · 待验证" : "未配置"}
                </span>
              </div>

              <div className="grid grid-cols-1 gap-1.5 pt-0.5">
                <button
                  type="button"
                  disabled={installingMcp}
                  onClick={() => void handleInstallBlenderwright()}
                  className="flex h-7 items-center justify-center gap-1.5 rounded-md border border-[#4f8cff]/40 bg-[#4f8cff]/15 px-2.5 text-[11.5px] font-medium text-[#8abaff] transition-colors hover:bg-[#4f8cff]/25 hover:text-white disabled:opacity-50"
                >
                  {hasBlenderwright ? (
                    <Check className="h-3.5 w-3.5 text-emerald-300" strokeWidth={1.7} />
                  ) : (
                    <Plug className="h-3.5 w-3.5" strokeWidth={1.6} />
                  )}
                  <span>
                    {installingMcp
                      ? "写入中..."
                      : hasBlenderwright
                        ? "更新本地 MCP 配置"
                        : "安装 Blenderwright MCP 预设"}
                  </span>
                </button>

                <button
                  type="button"
                  disabled={savingScene}
                  onClick={() => void handleSaveScene()}
                  className="flex h-7 items-center justify-center gap-1.5 rounded-md border border-white/[0.08] bg-[#191b22] px-2.5 text-[11.5px] text-zinc-200 transition-colors hover:border-white/[0.16] hover:bg-[#22242e] disabled:opacity-50"
                >
                  <Save className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.6} />
                  <span>{savingScene ? "保存中..." : "保存场景"}</span>
                </button>
              </div>
            </div>
          </InspectorSection>

          <CyclesRenderCard
            renderSource={activeRunId ? "运行当前仿真帧，视口编辑不会同步。" : `运行 Code 中的 ${code.fileName}，视口编辑不会同步。`}
            targets={targets}
            selectedTargetId={selectedTargetId}
            onTargetChange={setSelectedTargetId}
            samples={samples}
            onSamplesChange={setSamples}
            rendering={renderingCycles}
            onRenderDirect={() => void handleTriggerCycles(false)}
            onRenderViaAgent={() => void handleTriggerCycles(true)}
          />
        </div>
      ) : (
        /* Selected Object Inspector */
        <div className="flex-1 overflow-y-auto">
          {/* Object Header */}
          <div className="border-b border-white/[0.08] bg-[#14151b] px-3 py-2.5">
            {selectedIds.length > 1 ? (
              <div className="mb-1.5 rounded border border-[#4f8cff]/30 bg-[#4f8cff]/10 px-2 py-0.5 text-[10.5px] text-[#8abaff]">
                已选中 {selectedIds.length} 个对象，正在编辑主选中项
              </div>
            ) : null}

            <div className="flex items-center gap-2">
              <KindBadgeIcon kind={selectedNode.kind} />
              <input
                type="text"
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onBlur={() => {
                  if (nameDraft.trim() && nameDraft.trim() !== selectedNode.name) {
                    renameNode(selectedNode.id, nameDraft);
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    (e.target as HTMLInputElement).blur();
                  } else if (e.key === "Escape") {
                    setNameDraft(selectedNode.name);
                  }
                }}
                className="h-6 min-w-0 flex-1 rounded border border-transparent bg-transparent px-1 font-semibold text-zinc-100 outline-none hover:border-white/[0.08] focus:border-[#4f8cff]/60 focus:bg-[#0f1014]"
              />
              <span className="shrink-0 rounded border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[9.5px] uppercase text-zinc-400">
                {selectedNode.kind}
              </span>
            </div>

            {selectedNode.meshStats ? (
              <div className="mt-1 flex items-center gap-2 font-mono text-[10.5px] tabular-nums text-zinc-500">
                <span>{selectedNode.meshStats.vertices.toLocaleString()} verts</span>
                <span>·</span>
                <span>{selectedNode.meshStats.faces.toLocaleString()} faces</span>
              </div>
            ) : null}

            <div className="mt-2 flex items-center gap-1">
              <button
                type="button"
                onClick={() => viewportActions?.focusObject(selectedNode.id)}
                className="flex h-6 flex-1 items-center justify-center gap-1 rounded border border-white/[0.08] bg-white/[0.03] text-[11px] text-zinc-300 hover:bg-white/[0.08] hover:text-white"
              >
                <Crosshair className="h-3 w-3" strokeWidth={1.6} />
                <span>聚焦</span>
              </button>
              <button
                type="button"
                onClick={() => duplicateNode(selectedNode.id)}
                className="flex h-6 flex-1 items-center justify-center gap-1 rounded border border-white/[0.08] bg-white/[0.03] text-[11px] text-zinc-300 hover:bg-white/[0.08] hover:text-white"
              >
                <Copy className="h-3 w-3" strokeWidth={1.6} />
                <span>复制</span>
              </button>
              <button
                type="button"
                onClick={() => void handleSendSelectedToAgent()}
                className="flex h-6 flex-auto whitespace-nowrap items-center justify-center gap-1 rounded border border-[#4f8cff]/40 bg-[#4f8cff]/15 text-[11px] font-medium text-[#8abaff] hover:bg-[#4f8cff]/25 hover:text-white"
              >
                <Send className="h-3 w-3" strokeWidth={1.6} />
                <span>发给 Agent</span>
              </button>
            </div>
          </div>

          {/* Transform Section */}
          <InspectorSection title="Transform 变换" defaultOpen>
            <div className="space-y-2">
              <div>
                <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-400">
                  <span>Position</span>
                  <span className="font-mono text-[10px] text-zinc-500">m</span>
                </div>
                <Vec3Input
                  value={selectedNode.position}
                  step={0.05}
                  precision={2}
                  disabled={selectedNode.locked}
                  onDragStart={() => {
                    draggedUndoRef.current = true;
                    pushUndoSnapshot(`Move ${selectedNode.name}`);
                  }}
                  onChange={(pos) => updateNodeTransform(selectedNode.id, { position: pos }, false)}
                  onCommit={(pos) => {
                    const needUndo = !draggedUndoRef.current;
                    draggedUndoRef.current = false;
                    updateNodeTransform(selectedNode.id, { position: pos }, needUndo);
                  }}
                />
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-400">
                  <span>Rotation</span>
                  <span className="font-mono text-[10px] text-zinc-500">deg</span>
                </div>
                <Vec3Input
                  value={selectedNode.rotation}
                  step={1}
                  precision={1}
                  disabled={selectedNode.locked}
                  onDragStart={() => {
                    draggedUndoRef.current = true;
                    pushUndoSnapshot(`Rotate ${selectedNode.name}`);
                  }}
                  onChange={(rot) => updateNodeTransform(selectedNode.id, { rotation: rot }, false)}
                  onCommit={(rot) => {
                    const needUndo = !draggedUndoRef.current;
                    draggedUndoRef.current = false;
                    updateNodeTransform(selectedNode.id, { rotation: rot }, needUndo);
                  }}
                />
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between text-[11px] text-zinc-400">
                  <span>Scale</span>
                  <span className="font-mono text-[10px] text-zinc-500">×</span>
                </div>
                <Vec3Input
                  value={selectedNode.scale}
                  step={0.05}
                  min={0.01}
                  precision={2}
                  disabled={selectedNode.locked}
                  onDragStart={() => {
                    draggedUndoRef.current = true;
                    pushUndoSnapshot(`Scale ${selectedNode.name}`);
                  }}
                  onChange={(scale) => updateNodeTransform(selectedNode.id, { scale }, false)}
                  onCommit={(scale) => {
                    const needUndo = !draggedUndoRef.current;
                    draggedUndoRef.current = false;
                    updateNodeTransform(selectedNode.id, { scale }, needUndo);
                  }}
                />
              </div>
            </div>
          </InspectorSection>

          {/* Material (PBR) Section */}
          {(selectedNode.kind === "primitive" ||
            (selectedNode.kind === "glb" && selectedNode.material) ||
            selectedNode.kind === "mesh" ||
            selectedNode.kind === "nedo_rollout") && (
            <InspectorSection title="Material 材质 (PBR)" defaultOpen>
              <div className="space-y-2.5">
                <ColorFieldRow
                  label="Base Color"
                  color={selectedNode.material?.color ?? "#6b8afd"}
                  onChange={(color) => updateNodeMaterial(selectedNode.id, { color }, false)}
                />
                <SliderFieldRow
                  label="Roughness"
                  value={selectedNode.material?.roughness ?? 0.35}
                  min={0}
                  max={1}
                  step={0.01}
                  onStart={() => pushUndoSnapshot("Edit roughness")}
                  onChange={(roughness) =>
                    updateNodeMaterial(selectedNode.id, { roughness }, false)
                  }
                />
                <SliderFieldRow
                  label="Metalness"
                  value={selectedNode.material?.metalness ?? 0.1}
                  min={0}
                  max={1}
                  step={0.01}
                  onStart={() => pushUndoSnapshot("Edit metalness")}
                  onChange={(metalness) =>
                    updateNodeMaterial(selectedNode.id, { metalness }, false)
                  }
                />
                <SliderFieldRow
                  label="Opacity"
                  value={selectedNode.material?.opacity ?? 1}
                  min={0.05}
                  max={1}
                  step={0.01}
                  onStart={() => pushUndoSnapshot("Edit opacity")}
                  onChange={(opacity) => updateNodeMaterial(selectedNode.id, { opacity }, false)}
                />
                <ToggleRow
                  label="Wireframe 线框"
                  checked={Boolean(selectedNode.material?.wireframe)}
                  onChange={(wireframe) => updateNodeMaterial(selectedNode.id, { wireframe }, true)}
                />
              </div>
            </InspectorSection>
          )}

          {/* Light Section */}
          {selectedNode.kind === "light" && selectedNode.light ? (
            <InspectorSection title="Light 灯光参数" defaultOpen>
              <div className="space-y-2.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-zinc-400">灯光类型</span>
                  <span className="rounded border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 font-mono uppercase text-amber-300">
                    {selectedNode.light.lightType}
                  </span>
                </div>
                <ColorFieldRow
                  label="Light Color"
                  color={selectedNode.light.color}
                  onChange={(color) => updateNodeLight(selectedNode.id, { color }, false)}
                />
                <SliderFieldRow
                  label="Intensity"
                  value={selectedNode.light.intensity}
                  min={0}
                  max={15}
                  step={0.1}
                  onStart={() => pushUndoSnapshot("Edit light intensity")}
                  onChange={(intensity) => updateNodeLight(selectedNode.id, { intensity }, false)}
                />
                <SliderFieldRow
                  label="Size"
                  value={selectedNode.light.size ?? 0.11}
                  min={0.04}
                  max={0.8}
                  step={0.01}
                  onStart={() => pushUndoSnapshot("Edit light size")}
                  onChange={(size) => updateNodeLight(selectedNode.id, { size }, false)}
                />
                <p className="text-[10px] leading-snug text-zinc-500">
                  Size 缩放光源球图标（米），仅编辑器显示，不影响导出；要照亮更大范围请调 Intensity / Range。
                </p>
                {selectedNode.light.lightType !== "directional" ? (
                  <>
                    <SliderFieldRow
                      label="Range"
                      value={
                        selectedNode.light.distance ??
                        (selectedNode.light.lightType === "spot" ? 30 : 24)
                      }
                      min={1}
                      max={60}
                      step={0.5}
                      onStart={() => pushUndoSnapshot("Edit light range")}
                      onChange={(distance) => updateNodeLight(selectedNode.id, { distance }, false)}
                    />
                    <SliderFieldRow
                      label="Decay"
                      value={
                        selectedNode.light.decay ??
                        (selectedNode.light.lightType === "spot" ? 1.4 : 1.5)
                      }
                      min={0.5}
                      max={3}
                      step={0.05}
                      onStart={() => pushUndoSnapshot("Edit light decay")}
                      onChange={(decay) => updateNodeLight(selectedNode.id, { decay }, false)}
                    />
                  </>
                ) : null}
              </div>
            </InspectorSection>
          ) : null}

          {/* Camera Section */}
          {selectedNode.kind === "camera" && selectedNode.camera ? (
            <InspectorSection title="Camera 相机参数" defaultOpen>
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-zinc-400">FOV</span>
                  <ScrubNumberInput
                    value={selectedNode.camera.fov}
                    min={15}
                    max={120}
                    step={1}
                    precision={1}
                    unit="°"
                    className="w-28"
                    onDragStart={() => pushUndoSnapshot("Edit camera FOV")}
                    onChange={(fov) => updateNodeCamera(selectedNode.id, { fov }, false)}
                  />
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-zinc-400">Near Clip</span>
                  <ScrubNumberInput
                    value={selectedNode.camera.near}
                    min={0.001}
                    max={10}
                    step={0.01}
                    precision={3}
                    unit="m"
                    className="w-28"
                    onDragStart={() => pushUndoSnapshot("Edit camera near")}
                    onChange={(near) => updateNodeCamera(selectedNode.id, { near }, false)}
                  />
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] text-zinc-400">Far Clip</span>
                  <ScrubNumberInput
                    value={selectedNode.camera.far}
                    min={1}
                    max={1000}
                    step={5}
                    precision={1}
                    unit="m"
                    className="w-28"
                    onDragStart={() => pushUndoSnapshot("Edit camera far")}
                    onChange={(far) => updateNodeCamera(selectedNode.id, { far }, false)}
                  />
                </div>
              </div>
            </InspectorSection>
          ) : null}

          {/* Cloth Physics & Provenance Section */}
          {showClothSection ? (
            <InspectorSection title="Cloth Physics & Provenance" defaultOpen>
              {activeModel ? (
                <div className="space-y-2.5">
                  <div>
                    <label className="mb-1 block text-[10.5px] text-zinc-500">
                      物理模型版本 ({activeModel.taskType})
                    </label>
                    <select
                      value={activeModel.modelId}
                      onChange={(e) => setActiveModelId(e.target.value)}
                      className="h-7 w-full rounded-md border border-white/[0.08] bg-[#17181f] px-2 font-mono text-[11px] text-zinc-200 outline-none focus:border-[#4f8cff]/60"
                    >
                      {clothModels.map((m) => (
                        <option key={m.modelId} value={m.modelId}>
                          {m.name} v{m.version} ({m.modelId.slice(0, 18)})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="space-y-1.5">
                    {orderedParamEntries.map(([key, entry]) => (
                      <div
                        key={key}
                        className="rounded-md border border-white/[0.06] bg-[#16171e] p-1.5"
                      >
                        <div className="mb-1 flex items-center justify-between gap-1">
                          <span className="truncate font-mono text-[11px] text-zinc-200">
                            {key}
                          </span>
                          <span
                            className={`shrink-0 rounded border px-1 py-0.2 font-mono text-[9.5px] ${provenancePillClass(entry.provenance)}`}
                          >
                            {entry.provenance}
                          </span>
                        </div>
                        <ScrubNumberInput
                          value={paramDrafts[key] ?? entry.value}
                          step={Math.abs(entry.value) >= 10 ? 1 : Math.abs(entry.value) >= 1 ? 0.05 : 0.01}
                          precision={Math.abs(entry.value) < 0.1 ? 4 : 3}
                          unit={entry.unit || undefined}
                          onChange={(val) =>
                            setParamDrafts((prev) => ({
                              ...prev,
                              [key]: val,
                            }))
                          }
                        />
                      </div>
                    ))}
                  </div>

                  <div className="grid grid-cols-1 gap-1.5 pt-1">
                    <button
                      type="button"
                      disabled={savingMeasured}
                      onClick={() => void handleSaveMeasuredVersion()}
                      className="flex h-7 items-center justify-center gap-1.5 rounded-md border border-emerald-500/35 bg-emerald-500/15 px-2 text-[11px] font-medium text-emerald-300 transition-colors hover:bg-emerald-500/25 hover:text-white disabled:opacity-50"
                    >
                      <Save className="h-3.5 w-3.5" strokeWidth={1.6} />
                      <span>{savingMeasured ? "保存中..." : "保存为实测新版本"}</span>
                    </button>

                    <button
                      type="button"
                      onClick={handleSendPhysicsToAgent}
                      className="flex h-7 items-center justify-center gap-1.5 rounded-md border border-[#4f8cff]/40 bg-[#4f8cff]/15 px-2 text-[11px] font-medium text-[#8abaff] transition-colors hover:bg-[#4f8cff]/25 hover:text-white"
                    >
                      <Sparkles className="h-3.5 w-3.5" strokeWidth={1.6} />
                      <span>发给 Agent 重新仿真/校准</span>
                    </button>
                  </div>
                </div>
              ) : (
                <div className="rounded-md border border-dashed border-white/[0.08] p-2.5 text-center text-[11px] text-zinc-500">
                  未找到关联的 PhysicalModelIR，可先在「参数估计」中创建物理模型。
                </div>
              )}
            </InspectorSection>
          ) : null}

          {/* Blender Cycles Quick Card */}
          <CyclesRenderCard
            renderSource={activeRunId ? "运行当前仿真帧，视口编辑不会同步。" : `运行 Code 中的 ${code.fileName}，视口编辑不会同步。`}
            targets={targets}
            selectedTargetId={selectedTargetId}
            onTargetChange={setSelectedTargetId}
            samples={samples}
            onSamplesChange={setSamples}
            rendering={renderingCycles}
            onRenderDirect={() => void handleTriggerCycles(false)}
            onRenderViaAgent={() => void handleTriggerCycles(true)}
          />
        </div>
      )}
    </aside>
  );
}

function InspectorSection({
  title,
  defaultOpen = true,
  children,
}: {
  title: string;
  defaultOpen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Collapsible.Root
      open={open}
      onOpenChange={setOpen}
      className="border-b border-white/[0.08]"
    >
      <Collapsible.Trigger className="flex w-full items-center justify-between px-3 py-2 text-left text-[11px] font-semibold uppercase tracking-wider text-zinc-400 transition-colors hover:bg-white/[0.03] hover:text-zinc-200">
        <span>{title}</span>
        {open ? (
          <ChevronDown className="h-3.5 w-3.5 text-zinc-500" strokeWidth={1.6} />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 text-zinc-500" strokeWidth={1.6} />
        )}
      </Collapsible.Trigger>
      <Collapsible.Content className="px-3 pb-3 pt-1">{children}</Collapsible.Content>
    </Collapsible.Root>
  );
}

function ColorFieldRow({
  label,
  color,
  onChange,
}: {
  label: string;
  color: string;
  onChange: (hex: string) => void;
}) {
  const [hexDraft, setHexDraft] = useState(color);

  useEffect(() => {
    setHexDraft(color);
  }, [color]);

  return (
    <div className="flex items-center justify-between gap-2">
      <span className="text-[11.5px] text-zinc-400">{label}</span>
      <div className="flex items-center gap-1.5">
        <Popover.Root>
          <Popover.Trigger asChild>
            <button
              type="button"
              title="点击选择颜色"
              style={{ backgroundColor: color }}
              className="h-6 w-6 shrink-0 rounded-md border border-white/20 shadow-inner transition-transform hover:scale-105"
            />
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content
              side="left"
              sideOffset={10}
              className="z-50 rounded-xl border border-white/[0.12] bg-[#16171e]/95 p-3 shadow-[0_16px_48px_rgba(0,0,0,0.7)] backdrop-blur-md outline-none"
            >
              <HexColorPicker color={color} onChange={onChange} />
              <div className="mt-2 flex items-center justify-between gap-2">
                <span className="font-mono text-[10.5px] text-zinc-500">HEX</span>
                <input
                  type="text"
                  value={hexDraft}
                  onChange={(e) => {
                    setHexDraft(e.target.value);
                    if (/^#[0-9a-fA-F]{6}$/.test(e.target.value.trim())) {
                      onChange(e.target.value.trim());
                    }
                  }}
                  className="h-6 w-24 rounded border border-white/[0.1] bg-[#0f1014] px-1.5 font-mono text-[11px] uppercase text-zinc-200 outline-none focus:border-[#4f8cff]/60"
                />
              </div>
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>

        <input
          type="text"
          value={hexDraft}
          onChange={(e) => {
            setHexDraft(e.target.value);
            if (/^#[0-9a-fA-F]{6}$/.test(e.target.value.trim())) {
              onChange(e.target.value.trim());
            }
          }}
          className="h-6 w-20 rounded-md border border-white/[0.08] bg-[#14151a] px-1.5 font-mono text-[11px] uppercase tabular-nums text-zinc-200 outline-none focus:border-[#4f8cff]/60"
        />
      </div>
    </div>
  );
}

function SliderFieldRow({
  label,
  value,
  min,
  max,
  step,
  onStart,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  onStart?: () => void;
  onChange: (val: number) => void;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-zinc-400">{label}</span>
        <span className="font-mono tabular-nums text-zinc-200">{value.toFixed(2)}</span>
      </div>
      <Slider.Root
        value={[value]}
        min={min}
        max={max}
        step={step}
        onPointerDown={() => onStart?.()}
        onValueChange={([next]) => {
          if (typeof next === "number") onChange(next);
        }}
        className="relative flex h-4 w-full touch-none select-none items-center"
      >
        <Slider.Track className="relative h-1 w-full grow overflow-hidden rounded-full bg-white/[0.1]">
          <Slider.Range className="absolute h-full bg-[#4f8cff]" />
        </Slider.Track>
        <Slider.Thumb className="block h-3 w-3 rounded-full border border-[#8abaff] bg-[#181a22] shadow transition-transform hover:scale-110 focus:outline-none focus:ring-2 focus:ring-[#4f8cff]/50" />
      </Slider.Root>
    </div>
  );
}

function ToggleRow({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (val: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-center justify-between text-[11.5px] text-zinc-300">
      <span>{label}</span>
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`relative h-4 w-7 rounded-full border transition-colors ${
          checked
            ? "border-[#4f8cff]/60 bg-[#4f8cff]/40"
            : "border-white/[0.12] bg-[#191b22]"
        }`}
      >
        <span
          className={`block h-2.5 w-2.5 rounded-full transition-transform ${
            checked ? "translate-x-3.5 bg-[#9cc2ff]" : "translate-x-0.5 bg-zinc-400"
          }`}
        />
      </button>
    </label>
  );
}

function CyclesRenderCard({
  renderSource,
  targets,
  selectedTargetId,
  onTargetChange,
  samples,
  onSamplesChange,
  rendering,
  onRenderDirect,
  onRenderViaAgent,
}: {
  targets: BlenderTargetInfo[];
  selectedTargetId: string;
  onTargetChange: (id: string) => void;
  samples: number;
  onSamplesChange: (s: number) => void;
  rendering: boolean;
  renderSource: string;
  onRenderDirect: () => void;
  onRenderViaAgent: () => void;
}) {
  return (
    <InspectorSection title="远端 Cycles 渲染">
      <p className="mb-2 text-xs leading-5 text-zinc-400">
        {renderSource}
      </p>
      <div className="space-y-2.5 rounded-lg border border-white/[0.06] bg-[#16171e] p-2.5">
        <div>
          <label className="mb-1 block text-[10.5px] text-zinc-500">目标节点 (RTX 5090)</label>
          <select
            value={selectedTargetId}
            onChange={(e) => onTargetChange(e.target.value)}
            className="h-7 w-full rounded-md border border-white/[0.08] bg-[#111217] px-2 font-mono text-[11px] text-zinc-200 outline-none focus:border-[#4f8cff]/60"
          >
            {targets.length === 0 ? (
              <option value="media_5090_8">media_5090_8</option>
            ) : (
              targets.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.id} ({t.gpuCountHint ?? 1}× GPU)
                </option>
              ))
            )}
          </select>
        </div>

        <div>
          <span className="mb-1 block text-[10.5px] text-zinc-500">Cycles 采样数 (Samples)</span>
          <div className="grid grid-cols-3 gap-1">
            {[32, 64, 128].map((val) => (
              <button
                key={val}
                type="button"
                onClick={() => onSamplesChange(val)}
                className={`h-6 rounded border font-mono text-[11px] tabular-nums transition-colors ${
                  samples === val
                    ? "border-[#4f8cff]/45 bg-[#4f8cff]/18 text-[#8abaff]"
                    : "border-white/[0.08] bg-[#121318] text-zinc-400 hover:text-zinc-200"
                }`}
              >
                {val} spp
              </button>
            ))}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-1.5 pt-0.5">
          <button
            type="button"
            disabled={rendering}
            onClick={onRenderDirect}
            className="flex h-7 items-center justify-center gap-1 rounded-md border border-[#4f8cff]/45 bg-[#4f8cff]/18 px-2 text-[11px] font-medium text-[#8abaff] transition-colors hover:bg-[#4f8cff]/28 hover:text-white disabled:opacity-50"
          >
            <Camera className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span>{rendering ? "执行中…" : "远端运行"}</span>
          </button>
          <button
            type="button"
            onClick={onRenderViaAgent}
            className="flex h-7 items-center justify-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2 text-[11px] text-zinc-200 transition-colors hover:border-white/[0.16] hover:text-white"
          >
            <Sparkles className="h-3.5 w-3.5 text-[#7cb0ff]" strokeWidth={1.6} />
            <span>Agent 渲染</span>
          </button>
        </div>
      </div>
    </InspectorSection>
  );
}
