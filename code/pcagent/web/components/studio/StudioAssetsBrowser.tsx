"use client";

import { selectionChip } from "@/lib/studio/selection-context";
import type { WorkspaceGlbAsset } from "@/app/api/pcagent/scenes/route";
import { useCallback, useEffect, useState } from "react";
import * as Tabs from "@radix-ui/react-tabs";
import {
  Camera,
  Database,
  Download,
  ExternalLink,
  FileBox,
  Film,
  Images,
  Maximize2,
  Play,
  Plus,
  RefreshCw,
  Send,
  SlidersHorizontal,
  Sparkles,
  X,
} from "lucide-react";
import {
  useStudioStore,
  type StudioRenderItem,
  type StudioSelectionPayload,
} from "@/lib/studio/studio-store";
import type {
  NedoRunRecord,
  ObservationRecord,
  ObservationValidationReport,
  PhysicalModelIR,
  ProvenanceKind,
} from "../../../core/src/types";

export interface StudioAssetsBrowserProps {
  onSendToAgent: (payload: StudioSelectionPayload) => void;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function provenanceBadgeClass(kind: ProvenanceKind): string {
  switch (kind) {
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

async function fetchImageAsFile(url: string, fallbackName: string): Promise<File | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.type.startsWith("image/")) return null;
    const safeName = fallbackName.replace(/[^a-zA-Z0-9._-]/g, "_") || "render.png";
    return new File([blob], safeName, { type: blob.type || "image/png" });
  } catch {
    return null;
  }
}

export function StudioAssetsBrowser({ onSendToAgent }: StudioAssetsBrowserProps) {
  const addGlbNode = useStudioStore((s) => s.addGlbNode);
  const addNedoRolloutNode = useStudioStore((s) => s.addNedoRolloutNode);
  const setRenders = useStudioStore((s) => s.setRenders);
  const setActiveRenderId = useStudioStore((s) => s.setActiveRenderId);
  const setOverlayDrawer = useStudioStore((s) => s.setOverlayDrawer);
  const setMode = useStudioStore((s) => s.setMode);
  const setStatusBanner = useStudioStore((s) => s.setStatusBanner);
  const mode = useStudioStore((s) => s.mode);

  const [subTab, setSubTab] = useState("glb");
  const [loading, setLoading] = useState(false);
  const [glbAssets, setGlbAssets] = useState<WorkspaceGlbAsset[]>([]);
  const [renders, setLocalRenders] = useState<StudioRenderItem[]>([]);
  const [rolloutRuns, setRolloutRuns] = useState<NedoRunRecord[]>([]);
  const [observations, setObservations] = useState<ObservationRecord[]>([]);
  const [obsValidations, setObsValidations] = useState<Record<string, ObservationValidationReport>>({});
  const [models, setModels] = useState<PhysicalModelIR[]>([]);
  const [lightboxItem, setLightboxItem] = useState<StudioRenderItem | null>(null);
  const [renderingRunId, setRenderingRunId] = useState<string | null>(null);

  const refreshAll = useCallback(async () => {
    setLoading(true);
    try {
      const [scenesRes, obsRes, modelsRes] = await Promise.all([
        fetch("/api/pcagent/scenes"),
        fetch("/api/pcagent/observations"),
        fetch("/api/pcagent/models"),
      ]);

      if (scenesRes.ok) {
        const data = (await scenesRes.json()) as {
          glbAssets?: WorkspaceGlbAsset[];
          renders?: StudioRenderItem[];
          rolloutRuns?: NedoRunRecord[];
        };
        setGlbAssets(data.glbAssets ?? []);
        const nextRenders = data.renders ?? [];
        setLocalRenders(nextRenders);
        setRenders(nextRenders);
        setRolloutRuns(data.rolloutRuns ?? []);
      }

      if (obsRes.ok) {
        const data = (await obsRes.json()) as {
          observations?: ObservationRecord[];
          validations?: Record<string, ObservationValidationReport>;
        };
        setObservations(data.observations ?? []);
        setObsValidations(data.validations ?? {});
      }

      if (modelsRes.ok) {
        const data = (await modelsRes.json()) as { models?: PhysicalModelIR[] };
        setModels(data.models ?? []);
      }
    } catch {
      // Silent retry on user refresh
    } finally {
      setLoading(false);
    }
  }, [setRenders]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const handleLoadGlb = useCallback(
    (asset: WorkspaceGlbAsset, isolate = true) => {
      const node = addGlbNode({
        isolate,
        name: asset.caseName || asset.name,
        sourceRunId: asset.sourceRunId,
        sourceUrl: asset.url,
        sourcePath: asset.filePath,
        replaceStarter: true,
      });
      if (mode !== "edit") setMode("edit");
      if (node.meshStats) setStatusBanner(`已选中 ${node.name}`);
    },
    [addGlbNode, mode, setMode, setStatusBanner],
  );

  const handleSendGlbToAgent = useCallback(
    (asset: WorkspaceGlbAsset) => {
      const state = useStudioStore.getState();
      const visible = state.nodes.find((n) => n.visible && n.kind === "glb" && n.sourcePath === asset.filePath);
      if (visible) {
        state.setMode("edit");
        state.selectNodes([visible.id]);
        onSendToAgent({ prompt: "", chips: [selectionChip(visible)], mode: "draft" });
        return;
      }
      onSendToAgent({
        prompt: `请检查或优化工作区 3D 资产 \`${asset.relativePath}\`（${formatBytes(asset.sizeBytes)}）：`,
        chips: [
          {
            id: `glb_${asset.id}`,
            label: asset.caseName || asset.name,
            kind: "object",
            objectName: asset.caseName || asset.name,
            summary: `${asset.relativePath} · ${formatBytes(asset.sizeBytes)}`,
            contextPrompt: `3D 资产路径: ${asset.filePath} (relative: ${asset.relativePath})`,
          },
        ],
        mode: "draft",
      });
    },
    [onSendToAgent],
  );

  const handleSendRenderToAgent = useCallback(
    async (item: StudioRenderItem) => {
      const file =
        item.kind === "video"
          ? null
          : await fetchImageAsFile(item.url, item.title.replace(/\s+/g, "_") + ".png");
      const prompt =
        item.kind === "multiview"
          ? `请对这张 2×2 Blender 多视角 QA 图（${item.title}）进行视觉自检：检查几何比例、布料穿插/褶皱、材质与打光，如有瑕疵请直接给出修改方案或重新渲染。`
          : `请对这张 Blender 渲染结果（${item.title}）做视觉自检，指出可改进的材质、光影或构图细节：`;
      onSendToAgent({
        prompt,
        images: file ? [file] : undefined,
        chips: [
          {
            id: `render_chip_${item.id}`,
            label: item.title,
            kind: "render",
            summary: item.engine ? `${item.engine} · ${item.kind}` : item.kind,
            contextPrompt: `渲染文件: ${item.filePath}${item.runId ? ` (runId=${item.runId})` : ""}`,
          },
        ],
        mode: "draft",
      });
    },
    [onSendToAgent],
  );

  const handlePlayRollout = useCallback(
    (run: NedoRunRecord) => {
      addNedoRolloutNode({
        runId: run.runId,
        name: run.caseName || `NeDO_${run.runId.slice(0, 18)}`,
        modelId: run.modelId,
        replaceStarter: true,
        isolate: true,
      });
      if (mode === "code") setMode("edit");
      setStatusBanner(`已在 3D 舞台载入 NeDO 仿真：${run.caseName}`);
    },
    [addNedoRolloutNode, mode, setMode, setStatusBanner],
  );

  const handleCyclesRenderRollout = useCallback(
    async (run: NedoRunRecord) => {
      if (renderingRunId) return;
      setRenderingRunId(run.runId);
      try {
        const res = await fetch("/api/pcagent/blender", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "render_nedo_rollout",
            sourceRunId: run.runId,
            targetId: run.targetId,
            samples: 64,
            resolution: [1280, 720],
          }),
        });
        const data = (await res.json()) as { ok?: boolean; error?: string };
        if (res.ok && data.ok) {
          setStatusBanner(`已提交 NeDO 仿真 ${run.caseName} 的 Blender Cycles 渲染任务`);
          void refreshAll();
          return;
        }
        // Fallback to Agent orchestration
        onSendToAgent({
          prompt: `请用 RTX 5090 上的 Blender Cycles 渲染 NeDO 仿真任务 \`${run.runId}\`（${run.caseName}，目标机器 ${run.targetId}），导出高质量材质渲染图与 2×2 QA 多视角图。`,
          chips: [
            {
              id: `rollout_cycles_${run.runId}`,
              label: `Cycles · ${run.caseName}`,
              kind: "rollout",
              summary: `runId=${run.runId} · target=${run.targetId}`,
              contextPrompt: `NeDO rollout runId=${run.runId}, case=${run.caseName}, localRunDir=${run.localRunDir}`,
            },
          ],
          mode: "draft",
        });
        setStatusBanner("已将 NeDO Cycles 渲染请求发送至左侧 Agent 输入框");
      } catch (err) {
        setStatusBanner(err instanceof Error ? err.message : "提交 Cycles 渲染失败");
      } finally {
        setRenderingRunId(null);
      }
    },
    [onSendToAgent, refreshAll, renderingRunId, setStatusBanner],
  );

  return (
    <div className="flex h-full flex-col bg-[#121318] text-[12px] text-zinc-200 select-none">
      <Tabs.Root
        value={subTab}
        onValueChange={setSubTab}
        className="flex h-full flex-col overflow-hidden"
      >
        {/* Sub-tab header */}
        <div className="flex items-center justify-between gap-1 border-b border-white/[0.08] px-2 py-2">
          <Tabs.List className="grid flex-1 grid-cols-4 gap-0.5 rounded-lg border border-white/[0.08] bg-[#16171e] p-0.5">
            <AssetTabTrigger value="glb" label="3D/GLB" />
            <AssetTabTrigger value="renders" label="渲染" />
            <AssetTabTrigger value="nedo" label="NeDO" />
            <AssetTabTrigger value="models" label="观测&模型" />
          </Tabs.List>

          <button
            type="button"
            onClick={() => void refreshAll()}
            title="刷新工作区资产"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-white/[0.08] bg-[#17181f] text-zinc-400 transition-colors hover:text-zinc-100"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} strokeWidth={1.6} />
          </button>
        </div>

        {/* 1. 3D / GLB Assets */}
        <Tabs.Content value="glb" className="flex-1 overflow-y-auto p-2 outline-none">
          {glbAssets.length === 0 ? (
            <EmptyHint
              icon={<FileBox className="h-5 w-5 text-zinc-600" strokeWidth={1.5} />}
              title="暂无 GLB / GLTF 资产"
              subtitle="执行 Blender 导出或在场景中点击「导出 GLB」后将显示在此处。"
            />
          ) : (
            <div className="space-y-1.5">
              {glbAssets.map((asset) => (
                <div
                  key={asset.id}
                  className="rounded-lg border border-white/[0.08] bg-[#17181f] p-2 transition-colors hover:border-white/[0.15]"
                >
                  <div className="flex items-start justify-between gap-2">
                    {asset.previewUrl ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img className="h-12 w-16 rounded-md object-cover" alt="" loading="lazy" src={asset.previewUrl} />
                    ) : <FileBox size={18} className="text-zinc-400" />}
                    <div className="min-w-0 flex-1" title={asset.filePath}>
                      <div className="flex items-center gap-1.5">
                        <span className="truncate font-medium text-zinc-100">{asset.caseName || asset.name}</span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10.5px] text-zinc-500">
                        {asset.runId ? new Date(asset.updatedAt).toLocaleString("zh-CN", { hour12: false }) : asset.relativePath}
                        {asset.runStatus && asset.runStatus !== "completed" && <span className="ml-1 text-amber-300">{asset.runStatus === "failed" ? "任务失败" : asset.runStatus}</span>}
                      </div>
                    </div>
                    <span className="shrink-0 font-mono text-[10.5px] tabular-nums text-zinc-400">
                      {formatBytes(asset.sizeBytes)}
                    </span>
                  </div>

                  <div className="mt-2 flex items-center gap-1.5">
                    <button
                      type="button"
                      title="单独打开，暂时隐藏其他未锁定的模型和轨迹"
                      onClick={() => handleLoadGlb(asset)}
                      className="flex h-6 flex-1 items-center justify-center gap-1 rounded-md border border-[#4f8cff]/40 bg-[#4f8cff]/15 px-2 text-[11px] font-medium text-[#8abaff] transition-colors hover:bg-[#4f8cff]/25 hover:text-white"
                    >
                      <ExternalLink className="h-3 w-3" strokeWidth={1.6} />
                      <span>打开</span>
                    </button>
                    <button
                      type="button"
                      title="加入场景，保留其他可见模型"
                      onClick={() => handleLoadGlb(asset, false)}
                      className="flex h-6 items-center gap-1 rounded-md border border-white/10 px-2 text-[11px] hover:bg-white/10"
                    >
                      <Plus size={13} /> 加入场景
                    </button>
                    <button
                      type="button"
                      onClick={() => handleSendGlbToAgent(asset)}
                      className="flex h-6 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.03] px-2 text-[11px] text-zinc-300 transition-colors hover:border-white/[0.16] hover:text-white"
                    >
                      <Send className="h-3 w-3" strokeWidth={1.6} />
                      <span>发给 Agent</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Tabs.Content>

        {/* 2. Blender Renders */}
        <Tabs.Content value="renders" className="flex-1 overflow-y-auto p-2 outline-none">
          {renders.length === 0 ? (
            <EmptyHint
              icon={<Images className="h-5 w-5 text-zinc-600" strokeWidth={1.5} />}
              title="暂无 Blender 渲染图"
              subtitle="runs/ 下的 render_cycles.png、qa_multiview.png 和 .mp4 会自动聚合于此。"
            />
          ) : (
            <div className="grid grid-cols-2 gap-2">
              {renders.map((item) => (
                <div
                  key={item.id}
                  className="group overflow-hidden rounded-lg border border-white/[0.08] bg-[#17181f] transition-colors hover:border-[#4f8cff]/45"
                >
                  <div
                    role="button"
                    tabIndex={0}
                    onClick={() => {
                      setActiveRenderId(item.id);
                      setLightboxItem(item);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        setActiveRenderId(item.id);
                        setLightboxItem(item);
                      }
                    }}
                    className="relative aspect-video w-full cursor-pointer overflow-hidden bg-[#0c0d11]"
                  >
                    {item.kind === "video" ? (
                      <video
                        src={item.url}
                        muted
                        playsInline
                        preload="metadata"
                        className="h-full w-full object-cover"
                      />
                    ) : (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img
                        src={item.url}
                        alt={item.title}
                        loading="lazy"
                        className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-[1.03]"
                      />
                    )}
                    <span className="absolute left-1.5 top-1.5 rounded bg-black/70 px-1.5 py-0.5 font-mono text-[9.5px] uppercase text-zinc-200 backdrop-blur-sm">
                      {item.kind === "multiview" ? "2×2 QA" : item.kind === "video" ? "MP4" : item.engine || "PNG"}
                    </span>
                    <span className="absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded bg-black/65 text-zinc-200 opacity-0 transition-opacity group-hover:opacity-100">
                      <Maximize2 className="h-3 w-3" strokeWidth={1.6} />
                    </span>
                  </div>

                  <div className="p-1.5">
                    <div className="truncate text-[11px] font-medium text-zinc-200" title={item.title}>
                      {item.title}
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleSendRenderToAgent(item)}
                      className="mt-1.5 flex h-6 w-full items-center justify-center gap-1 rounded border border-[#4f8cff]/35 bg-[#4f8cff]/12 text-[10.5px] font-medium text-[#8abaff] transition-colors hover:bg-[#4f8cff]/22 hover:text-white"
                    >
                      <Sparkles className="h-3 w-3" strokeWidth={1.6} />
                      <span>视觉自检发给 Agent</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Tabs.Content>

        {/* 3. NeDO Simulation Rollouts */}
        <Tabs.Content value="nedo" className="flex-1 overflow-y-auto p-2 outline-none">
          {rolloutRuns.length === 0 ? (
            <EmptyHint
              icon={<Film className="h-5 w-5 text-zinc-600" strokeWidth={1.5} />}
              title="暂无可回放的 NeDO 仿真"
              subtitle="完成包含 rollout.npz 的 NeDO 正向推理或预测后，可在此一键载入 3D 舞台。"
            />
          ) : (
            <div className="space-y-1.5">
              {rolloutRuns.map((run) => (
                <div
                  key={run.runId}
                  className="rounded-lg border border-white/[0.08] bg-[#17181f] p-2 transition-colors hover:border-white/[0.16]"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <Sparkles className="h-3.5 w-3.5 shrink-0 text-amber-400" strokeWidth={1.6} />
                        <span className="truncate font-medium text-zinc-100">{run.caseName}</span>
                      </div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-zinc-500">
                        <span className="truncate">{run.runId.slice(0, 22)}</span>
                        <span>·</span>
                        <span>{run.targetId} GPU{run.gpuId}</span>
                      </div>
                    </div>
                    <span
                      className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[9.5px] ${
                        run.status === "completed"
                          ? "border-emerald-500/30 bg-emerald-500/15 text-emerald-300"
                          : "border-white/10 bg-white/5 text-zinc-400"
                      }`}
                    >
                      {run.status}
                    </span>
                  </div>

                  {run.modelId ? (
                    <div className="mt-1 truncate font-mono text-[10px] text-sky-400/90">
                      Model: {run.modelId}
                    </div>
                  ) : null}

                  <div className="mt-2 flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => handlePlayRollout(run)}
                      className="flex h-6 flex-1 items-center justify-center gap-1 rounded-md border border-[#4f8cff]/40 bg-[#4f8cff]/15 px-2 text-[11px] font-medium text-[#8abaff] transition-colors hover:bg-[#4f8cff]/25 hover:text-white"
                    >
                      <Play className="h-3 w-3" strokeWidth={1.7} />
                      <span>在 3D 舞台播放</span>
                    </button>
                    <button
                      type="button"
                      disabled={renderingRunId === run.runId}
                      onClick={() => void handleCyclesRenderRollout(run)}
                      className="flex h-6 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2 text-[11px] text-zinc-200 transition-colors hover:border-[#4f8cff]/40 hover:text-white disabled:opacity-45"
                    >
                      <Camera className="h-3 w-3 text-[#7cb0ff]" strokeWidth={1.6} />
                      <span>{renderingRunId === run.runId ? "提交中..." : "Cycles 渲染"}</span>
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </Tabs.Content>

        {/* 4. Observations & PhysicalModelIR */}
        <Tabs.Content value="models" className="flex-1 overflow-y-auto p-2 outline-none space-y-3">
          {/* Physical Models */}
          <div>
            <div className="mb-1.5 flex items-center justify-between px-1">
              <span className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-500">
                物理模型版本 (PhysicalModelIR)
              </span>
              <span className="font-mono text-[10px] tabular-nums text-zinc-500">{models.length}</span>
            </div>
            {models.length === 0 ? (
              <div className="rounded-lg border border-dashed border-white/[0.08] p-3 text-center text-[11px] text-zinc-500">
                暂无物理模型版本
              </div>
            ) : (
              <div className="space-y-1.5">
                {models.map((m) => {
                  const keyParams = Object.entries(m.parameters).slice(0, 4);
                  return (
                    <div
                      key={m.modelId}
                      className="rounded-lg border border-white/[0.08] bg-[#17181f] p-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate font-medium text-zinc-100">{m.name}</span>
                        <span className="shrink-0 rounded border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-zinc-400">
                          v{m.version} · {m.taskType}
                        </span>
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[10px] text-zinc-500">
                        {m.modelId}
                      </div>

                      {keyParams.length > 0 ? (
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {keyParams.map(([k, entry]) => (
                            <span
                              key={k}
                              className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[9.5px] tabular-nums ${provenanceBadgeClass(entry.provenance)}`}
                            >
                              <span>{k}</span>
                              <span>{entry.value}</span>
                              <span className="opacity-70">{entry.provenance}</span>
                            </span>
                          ))}
                        </div>
                      ) : null}

                      <div className="mt-2 flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setOverlayDrawer("calibrate")}
                          className="flex h-6 flex-1 items-center justify-center gap-1 rounded-md border border-[#4f8cff]/35 bg-[#4f8cff]/12 text-[11px] font-medium text-[#8abaff] hover:bg-[#4f8cff]/22 hover:text-white"
                        >
                          <SlidersHorizontal className="h-3 w-3" strokeWidth={1.6} />
                          <span>在参数估计打开</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onSendToAgent({
                              prompt: `请基于物理模型 \`${m.modelId}\`（${m.name} v${m.version}）继续仿真或校准：`,
                              chips: [
                                {
                                  id: `model_${m.modelId}`,
                                  label: `${m.name} v${m.version}`,
                                  kind: "object",
                                  summary: `${m.modelId} (${m.taskType})`,
                                  contextPrompt: `PhysicalModelIR modelId=${m.modelId}, params=${JSON.stringify(
                                    Object.fromEntries(
                                      Object.entries(m.parameters).map(([k, v]) => [
                                        k,
                                        { value: v.value, provenance: v.provenance },
                                      ]),
                                    ),
                                  )}`,
                                },
                              ],
                              mode: "draft",
                            })
                          }
                          className="flex h-6 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.03] px-2 text-[11px] text-zinc-300 hover:text-white"
                        >
                          <Send className="h-3 w-3" strokeWidth={1.6} />
                          <span>引用到对话</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Observations */}
          <div>
            <div className="mb-1.5 flex items-center justify-between px-1">
              <span className="text-[10.5px] font-semibold uppercase tracking-wider text-zinc-500">
                只读观测包 (Observations)
              </span>
              <span className="font-mono text-[10px] tabular-nums text-zinc-500">
                {observations.length}
              </span>
            </div>
            {observations.length === 0 ? (
              <div className="rounded-lg border border-dashed border-white/[0.08] p-3 text-center text-[11px] text-zinc-500">
                暂无登记的观测包
              </div>
            ) : (
              <div className="space-y-1.5">
                {observations.map((obs) => {
                  const val = obsValidations[obs.observationId];
                  return (
                    <div
                      key={obs.observationId}
                      className="rounded-lg border border-white/[0.08] bg-[#17181f] p-2"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Database className="h-3.5 w-3.5 shrink-0 text-emerald-400" strokeWidth={1.6} />
                          <span className="truncate font-medium text-zinc-100">{obs.name}</span>
                        </div>
                        <span
                          className={`shrink-0 rounded border px-1.5 py-0.5 font-mono text-[9.5px] ${
                            val?.readyForModeling
                              ? "border-emerald-500/30 bg-emerald-500/15 text-emerald-300"
                              : "border-amber-500/30 bg-amber-500/15 text-amber-300"
                          }`}
                        >
                          {val?.readyForModeling ? "Ready" : `${val?.blockingGaps.length ?? 0} gaps`}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap gap-2 font-mono text-[10px] tabular-nums text-zinc-500">
                        <span>RGB {obs.modalities.rgbCameras}</span>
                        <span>Depth {obs.modalities.depthCameras}</span>
                        <span>Tracks {obs.modalities.hasTracks ? "✓" : "—"}</span>
                      </div>
                      <div className="mt-2 flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => setOverlayDrawer("calibrate")}
                          className="flex h-6 flex-1 items-center justify-center gap-1 rounded-md border border-[#4f8cff]/35 bg-[#4f8cff]/12 text-[11px] font-medium text-[#8abaff] hover:bg-[#4f8cff]/22 hover:text-white"
                        >
                          <SlidersHorizontal className="h-3 w-3" strokeWidth={1.6} />
                          <span>在参数估计打开</span>
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            onSendToAgent({
                              prompt: `请基于观测包 \`${obs.observationId}\`（${obs.name}）执行物理建模或缺失项核查：`,
                              chips: [
                                {
                                  id: `obs_${obs.observationId}`,
                                  label: obs.name,
                                  kind: "object",
                                  summary: `${obs.observationId} · ${obs.modalities.totalFiles} files`,
                                  contextPrompt: `Observation observationId=${obs.observationId}, name=${obs.name}, ready=${Boolean(val?.readyForModeling)}`,
                                },
                              ],
                              mode: "draft",
                            })
                          }
                          className="flex h-6 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.03] px-2 text-[11px] text-zinc-300 hover:text-white"
                        >
                          <Send className="h-3 w-3" strokeWidth={1.6} />
                          <span>引用到对话</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </Tabs.Content>
      </Tabs.Root>

      {/* Lightbox preview modal */}
      {lightboxItem ? (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-6 backdrop-blur-sm"
          onClick={() => setLightboxItem(null)}
        >
          <div
            className="flex max-h-[88vh] max-w-4xl flex-col overflow-hidden rounded-xl border border-white/[0.12] bg-[#14151a] shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-white/[0.08] px-4 py-2.5">
              <div className="min-w-0">
                <div className="truncate font-medium text-zinc-100">{lightboxItem.title}</div>
                <div className="truncate font-mono text-[10.5px] text-zinc-500">
                  {lightboxItem.filePath}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <a
                  href={lightboxItem.url}
                  download
                  className="flex h-7 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2.5 text-[11.5px] text-zinc-200 hover:bg-white/[0.08]"
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>下载</span>
                </a>
                <button
                  type="button"
                  onClick={() => {
                    const target = lightboxItem;
                    setLightboxItem(null);
                    void handleSendRenderToAgent(target);
                  }}
                  className="flex h-7 items-center gap-1 rounded-md border border-[#4f8cff]/45 bg-[#4f8cff]/20 px-2.5 text-[11.5px] font-medium text-[#8abaff] hover:bg-[#4f8cff]/30 hover:text-white"
                >
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>视觉自检发给 Agent</span>
                </button>
                <button
                  type="button"
                  onClick={() => setLightboxItem(null)}
                  className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 hover:bg-white/[0.08] hover:text-white"
                >
                  <X className="h-4 w-4" strokeWidth={1.6} />
                </button>
              </div>
            </div>
            <div className="flex flex-1 items-center justify-center overflow-auto bg-[#0a0b0e] p-4">
              {lightboxItem.kind === "video" ? (
                <video src={lightboxItem.url} controls autoPlay loop className="max-h-[72vh] rounded" />
              ) : (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={lightboxItem.url}
                  alt={lightboxItem.title}
                  className="max-h-[72vh] rounded object-contain"
                />
              )}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function AssetTabTrigger({ value, label }: { value: string; label: string }) {
  return (
    <Tabs.Trigger
      value={value}
      className="h-6 truncate rounded-md border border-transparent px-1 text-[10.5px] font-medium text-zinc-400 transition-colors hover:text-zinc-200 data-[state=active]:border-[#4f8cff]/40 data-[state=active]:bg-[#4f8cff]/15 data-[state=active]:text-[#7cb0ff]"
    >
      {label}
    </Tabs.Trigger>
  );
}

function EmptyHint({
  icon,
  title,
  subtitle,
}: {
  icon: React.ReactNode;
  title: string;
  subtitle: string;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-white/[0.08] bg-[#15161c]/50 px-4 py-8 text-center">
      {icon}
      <div className="mt-2 font-medium text-zinc-300">{title}</div>
      <div className="mt-1 text-[11px] leading-relaxed text-zinc-500">{subtitle}</div>
    </div>
  );
}
