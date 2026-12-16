"use client";

import { useCallback, useEffect, useState } from "react";
import * as Slider from "@radix-ui/react-slider";
import {
  Camera,
  ChevronDown,
  ChevronUp,
  Download,
  Film,
  Images,
  Maximize2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  SkipBack,
  SkipForward,
  Sparkles,
  X,
} from "lucide-react";
import {
  useStudioStore,
  type StudioRenderItem,
  type StudioSelectionPayload,
} from "@/lib/studio/studio-store";

export interface StudioBottomDockProps {
  onSendToAgent: (payload: StudioSelectionPayload) => void;
}

const SPEED_OPTIONS = [0.5, 1, 2] as const;

async function fetchRenderAsFile(url: string, title: string): Promise<File | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    if (!blob.type.startsWith("image/")) return null;
    const safeName = `${title.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 60)}.png`;
    return new File([blob], safeName, { type: blob.type || "image/png" });
  } catch {
    return null;
  }
}

export function StudioBottomDock({ onSendToAgent }: StudioBottomDockProps) {
  const bottomDockOpen = useStudioStore((s) => s.bottomDockOpen);
  const timeline = useStudioStore((s) => s.timeline);
  const renders = useStudioStore((s) => s.renders);
  const activeRenderId = useStudioStore((s) => s.activeRenderId);

  const setBottomDockOpen = useStudioStore((s) => s.setBottomDockOpen);
  const setTimelineState = useStudioStore((s) => s.setTimelineState);
  const setRenders = useStudioStore((s) => s.setRenders);
  const setActiveRenderId = useStudioStore((s) => s.setActiveRenderId);
  const setStatusBanner = useStudioStore((s) => s.setStatusBanner);

  const [tab, setTab] = useState<"timeline" | "gallery">("timeline");
  const [refreshing, setRefreshing] = useState(false);
  const [renderingFrame, setRenderingFrame] = useState(false);
  const [lightboxItem, setLightboxItem] = useState<StudioRenderItem | null>(null);

  const fetchRenders = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await fetch("/api/pcagent/scenes");
      if (!res.ok) return;
      const data = (await res.json()) as { renders?: StudioRenderItem[] };
      if (Array.isArray(data.renders)) {
        setRenders(data.renders);
      }
    } catch {
      // ignore offline
    } finally {
      setRefreshing(false);
    }
  }, [setRenders]);

  useEffect(() => {
    if (renders.length === 0) {
      void fetchRenders();
    }
  }, [fetchRenders, renders.length]);

  const maxFrame = Math.max(0, timeline.totalFrames - 1);
  const clampedFrame = Math.min(Math.max(0, timeline.frame), maxFrame);
  const elapsedSeconds = clampedFrame * (timeline.dt > 0 ? timeline.dt : 1 / 30);

  const stepFrame = useCallback(
    (delta: number) => {
      if (timeline.totalFrames <= 0) return;
      const next = (clampedFrame + delta + timeline.totalFrames) % timeline.totalFrames;
      setTimelineState({ playing: false, frame: next });
    },
    [clampedFrame, setTimelineState, timeline.totalFrames],
  );

  const handleRenderCurrentFrame = useCallback(async () => {
    if (renderingFrame) return;
    if (!timeline.activeRunId) {
      setStatusBanner("请先从左侧 Assets → NeDO 载入一条仿真轨迹");
      return;
    }
    setRenderingFrame(true);
    try {
      const res = await fetch("/api/pcagent/blender", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "render_nedo_rollout",
          sourceRunId: timeline.activeRunId,
          frame: clampedFrame,
          samples: 64,
          resolution: [1280, 720],
        }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (res.ok && data.ok) {
        setStatusBanner(
          `已提交 Cycles 渲染任务：${timeline.activeRunId} 第 ${clampedFrame} 帧`,
        );
        return;
      }
      // Graceful fallback to Agent
      const prompt = `请使用 RTX 5090 Blender Cycles 渲染 NeDO 仿真 \`${timeline.activeRunId}\` 的第 ${clampedFrame} 帧（t=${elapsedSeconds.toFixed(2)}s），并输出主渲染图和 2×2 多视角 QA 图。`;
      onSendToAgent({
        prompt,
        chips: [
          {
            id: `frame_cycles_${timeline.activeRunId}_${clampedFrame}`,
            label: `Frame ${clampedFrame} · Cycles`,
            kind: "rollout",
            summary: `runId=${timeline.activeRunId}, frame=${clampedFrame}/${timeline.totalFrames}`,
            contextPrompt: prompt,
          },
        ],
        mode: "draft",
      });
      setStatusBanner("已将单帧 Cycles 渲染指令发送至左侧 Agent 输入框");
    } catch (err) {
      setStatusBanner(err instanceof Error ? err.message : "提交 Cycles 渲染失败");
    } finally {
      setRenderingFrame(false);
    }
  }, [
    clampedFrame,
    elapsedSeconds,
    onSendToAgent,
    renderingFrame,
    setStatusBanner,
    timeline.activeRunId,
    timeline.totalFrames,
  ]);

  const handleSendRenderForQa = useCallback(
    async (item: StudioRenderItem) => {
      const file =
        item.kind === "video" ? null : await fetchRenderAsFile(item.url, item.title);
      const prompt =
        item.kind === "multiview"
          ? `请对这张 2×2 多视角 QA 渲染图（${item.title}）进行视觉自检：排查布料穿插、漂浮、畸变、打光或构图问题，并给出具体的修改脚本或参数建议。`
          : `请视觉审阅这张 Blender 渲染图（${item.title}），如果材质、光影或布料形态需要优化，请帮我直接修改并重渲染：`;
      onSendToAgent({
        prompt,
        images: file ? [file] : undefined,
        chips: [
          {
            id: `dock_qa_${item.id}`,
            label: item.title,
            kind: "render",
            summary: `${item.kind}${item.engine ? ` · ${item.engine}` : ""}`,
            contextPrompt: `Render artifact: ${item.filePath}${item.runId ? ` (runId=${item.runId})` : ""}`,
          },
        ],
        mode: "draft",
      });
    },
    [onSendToAgent],
  );

  return (
    <section
      className={`flex shrink-0 flex-col border-t border-white/[0.08] bg-[#111217] text-[12px] text-zinc-200 select-none transition-[height] duration-150 ${
        bottomDockOpen ? "h-[140px]" : "h-[30px]"
      }`}
    >
      {/* Slim 30px header bar */}
      <div className="flex h-[30px] shrink-0 items-center justify-between border-b border-white/[0.06] bg-[#14151a] px-2">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              setTab("timeline");
              if (!bottomDockOpen) setBottomDockOpen(true);
            }}
            className={`flex h-5 items-center gap-1.5 rounded px-2 text-[11px] font-medium transition-colors ${
              tab === "timeline" && bottomDockOpen
                ? "bg-[#4f8cff]/18 text-[#8abaff]"
                : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
            }`}
          >
            <Film className="h-3 w-3" strokeWidth={1.6} />
            <span>时间轴 (NeDO)</span>
          </button>

          <button
            type="button"
            onClick={() => {
              setTab("gallery");
              if (!bottomDockOpen) setBottomDockOpen(true);
            }}
            className={`flex h-5 items-center gap-1.5 rounded px-2 text-[11px] font-medium transition-colors ${
              tab === "gallery" && bottomDockOpen
                ? "bg-[#4f8cff]/18 text-[#8abaff]"
                : "text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
            }`}
          >
            <Images className="h-3 w-3" strokeWidth={1.6} />
            <span>Blender 渲染与 QA 画廊</span>
            <span className="rounded bg-white/[0.06] px-1 font-mono text-[9.5px] tabular-nums text-zinc-400">
              {renders.length}
            </span>
          </button>
        </div>

        <div className="flex items-center gap-2">
          {timeline.activeRunId ? (
            <span className="hidden font-mono text-[10.5px] tabular-nums text-zinc-500 sm:inline">
              Frame {clampedFrame} / {Math.max(0, timeline.totalFrames)} ·{" "}
              {elapsedSeconds.toFixed(2)}s
            </span>
          ) : null}

          {tab === "gallery" && bottomDockOpen ? (
            <button
              type="button"
              onClick={() => void fetchRenders()}
              title="刷新渲染画廊"
              className="flex h-5 w-5 items-center justify-center rounded text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100"
            >
              <RefreshCw
                className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`}
                strokeWidth={1.6}
              />
            </button>
          ) : null}

          <button
            type="button"
            onClick={() => setBottomDockOpen(!bottomDockOpen)}
            title={bottomDockOpen ? "折叠底部栏" : "展开底部栏"}
            className="flex h-5 w-5 items-center justify-center rounded text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100"
          >
            {bottomDockOpen ? (
              <ChevronDown className="h-3.5 w-3.5" strokeWidth={1.6} />
            ) : (
              <ChevronUp className="h-3.5 w-3.5" strokeWidth={1.6} />
            )}
          </button>
        </div>
      </div>

      {/* Collapsible body (~110px) */}
      {bottomDockOpen ? (
        <div className="flex flex-1 overflow-hidden">
          {tab === "timeline" ? (
            <div className="flex flex-1 flex-col justify-between px-3 py-2.5">
              {/* Top control row */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={timeline.totalFrames <= 0}
                    onClick={() => setTimelineState({ playing: false, frame: 0 })}
                    title="回到第 0 帧"
                    className="flex h-7 w-7 items-center justify-center rounded-md border border-white/[0.08] bg-[#181920] text-zinc-300 hover:bg-[#22242e] hover:text-white disabled:opacity-35"
                  >
                    <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.6} />
                  </button>
                  <button
                    type="button"
                    disabled={timeline.totalFrames <= 0}
                    onClick={() => stepFrame(-1)}
                    title="上一帧"
                    className="flex h-7 w-7 items-center justify-center rounded-md border border-white/[0.08] bg-[#181920] text-zinc-300 hover:bg-[#22242e] hover:text-white disabled:opacity-35"
                  >
                    <SkipBack className="h-3.5 w-3.5" strokeWidth={1.6} />
                  </button>
                  <button
                    type="button"
                    disabled={timeline.totalFrames <= 0}
                    onClick={() => setTimelineState({ playing: !timeline.playing })}
                    title={timeline.playing ? "暂停" : "播放"}
                    className="flex h-7 w-8 items-center justify-center rounded-md border border-[#4f8cff]/45 bg-[#4f8cff]/20 text-[#8abaff] hover:bg-[#4f8cff]/30 hover:text-white disabled:opacity-35"
                  >
                    {timeline.playing ? (
                      <Pause className="h-3.5 w-3.5" strokeWidth={1.7} />
                    ) : (
                      <Play className="h-3.5 w-3.5" strokeWidth={1.7} />
                    )}
                  </button>
                  <button
                    type="button"
                    disabled={timeline.totalFrames <= 0}
                    onClick={() => stepFrame(1)}
                    title="下一帧"
                    className="flex h-7 w-7 items-center justify-center rounded-md border border-white/[0.08] bg-[#181920] text-zinc-300 hover:bg-[#22242e] hover:text-white disabled:opacity-35"
                  >
                    <SkipForward className="h-3.5 w-3.5" strokeWidth={1.6} />
                  </button>

                  <div className="mx-1 h-4 w-px bg-white/[0.08]" />

                  {/* Speed selector */}
                  <div className="flex items-center rounded-md border border-white/[0.08] bg-[#16171e] p-0.5">
                    {SPEED_OPTIONS.map((spd) => (
                      <button
                        key={spd}
                        type="button"
                        onClick={() => setTimelineState({ speed: spd })}
                        className={`h-5 rounded px-1.5 font-mono text-[10.5px] tabular-nums transition-colors ${
                          timeline.speed === spd
                            ? "bg-[#4f8cff]/20 text-[#8abaff]"
                            : "text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        {spd}×
                      </button>
                    ))}
                  </div>
                </div>

                {/* Frame & time counter */}
                <div className="flex items-center gap-2">
                  <div className="rounded-md border border-white/[0.08] bg-[#16171e] px-2.5 py-1 font-mono text-[11px] tabular-nums text-zinc-200">
                    {timeline.totalFrames > 0 ? (
                      <>
                        Frame <span className="text-[#8abaff]">{clampedFrame}</span> /{" "}
                        {timeline.totalFrames} · {elapsedSeconds.toFixed(2)}s
                      </>
                    ) : (
                      <span className="text-zinc-500">
                        未载入 NeDO 轨迹 · 请在左侧 Assets → NeDO 载入
                      </span>
                    )}
                  </div>

                  <button
                    type="button"
                    disabled={!timeline.activeRunId || renderingFrame}
                    onClick={() => void handleRenderCurrentFrame()}
                    className="flex h-7 items-center gap-1.5 rounded-md border border-[#4f8cff]/40 bg-[#4f8cff]/15 px-2.5 text-[11.5px] font-medium text-[#8abaff] transition-colors hover:bg-[#4f8cff]/25 hover:text-white disabled:pointer-events-none disabled:opacity-35"
                  >
                    <Camera className="h-3.5 w-3.5" strokeWidth={1.6} />
                    <span>{renderingFrame ? "提交中..." : "用 Blender Cycles 渲染此帧"}</span>
                  </button>
                </div>
              </div>

              {/* Scrubber track */}
              <div className="flex items-center gap-3 pt-1">
                <span className="w-8 font-mono text-[10px] tabular-nums text-zinc-500">0</span>
                <Slider.Root
                  value={[clampedFrame]}
                  min={0}
                  max={Math.max(1, maxFrame)}
                  step={1}
                  disabled={timeline.totalFrames <= 1}
                  onValueChange={([next]) => {
                    if (typeof next === "number") {
                      setTimelineState({ playing: false, frame: next });
                    }
                  }}
                  className="relative flex h-6 flex-1 touch-none select-none items-center"
                >
                  <Slider.Track className="relative h-1.5 w-full grow overflow-hidden rounded-full bg-white/[0.08]">
                    <Slider.Range className="absolute h-full bg-gradient-to-r from-[#4f8cff] to-[#7cb0ff]" />
                  </Slider.Track>
                  <Slider.Thumb className="block h-3.5 w-3.5 rounded-full border-2 border-[#9cc2ff] bg-[#13151c] shadow-[0_0_10px_rgba(79,140,255,0.6)] focus:outline-none" />
                </Slider.Root>
                <span className="w-10 text-right font-mono text-[10px] tabular-nums text-zinc-500">
                  {Math.max(0, timeline.totalFrames)}
                </span>
              </div>
            </div>
          ) : (
            /* Blender Renders & QA Gallery Filmstrip */
            <div className="flex flex-1 items-center gap-2.5 overflow-x-auto px-3 py-2">
              {renders.length === 0 ? (
                <div className="flex w-full items-center justify-center text-[11.5px] text-zinc-500">
                  暂无 Blender Cycles 渲染图或 2×2 QA 多视角图（runs/ 下产物将自动展示）
                </div>
              ) : (
                renders.map((item) => {
                  const isActive = activeRenderId === item.id;
                  return (
                    <div
                      key={item.id}
                      className={`group relative flex h-[92px] w-[154px] shrink-0 flex-col overflow-hidden rounded-lg border bg-[#17181f] transition-all ${
                        isActive
                          ? "border-[#4f8cff]/60 shadow-[0_0_0_1px_rgba(79,140,255,0.25)]"
                          : "border-white/[0.08] hover:border-white/[0.2]"
                      }`}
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
                        className="relative flex-1 cursor-pointer overflow-hidden bg-[#0b0c10]"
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
                            className="h-full w-full object-cover transition-transform duration-200 group-hover:scale-105"
                          />
                        )}

                        <span className="absolute left-1 top-1 rounded bg-black/70 px-1 py-0.5 font-mono text-[9px] uppercase text-zinc-200">
                          {item.kind === "multiview"
                            ? "2×2 QA"
                            : item.kind === "video"
                              ? "MP4"
                              : item.engine || "PNG"}
                        </span>

                        {/* Hover quick buttons */}
                        <div className="absolute inset-0 flex items-center justify-center gap-1.5 bg-black/55 opacity-0 backdrop-blur-[1px] transition-opacity group-hover:opacity-100">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setLightboxItem(item);
                            }}
                            title="查看大图"
                            className="flex h-6 w-6 items-center justify-center rounded-md border border-white/15 bg-[#181920]/90 text-zinc-100 hover:bg-[#4f8cff]/30"
                          >
                            <Maximize2 className="h-3 w-3" strokeWidth={1.6} />
                          </button>
                          <a
                            href={item.url}
                            download
                            onClick={(e) => e.stopPropagation()}
                            title="下载"
                            className="flex h-6 w-6 items-center justify-center rounded-md border border-white/15 bg-[#181920]/90 text-zinc-100 hover:bg-white/20"
                          >
                            <Download className="h-3 w-3" strokeWidth={1.6} />
                          </a>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleSendRenderForQa(item);
                            }}
                            title="发给 Agent 视觉自检/修改"
                            className="flex h-6 items-center gap-1 rounded-md border border-[#4f8cff]/60 bg-[#4f8cff]/30 px-1.5 text-[10px] font-medium text-white hover:bg-[#4f8cff]/50"
                          >
                            <Sparkles className="h-3 w-3" strokeWidth={1.6} />
                            <span>自检</span>
                          </button>
                        </div>
                      </div>

                      <div className="flex h-5 items-center justify-between gap-1 bg-[#14151a] px-1.5 text-[10px] text-zinc-300">
                        <span className="truncate" title={item.title}>
                          {item.title}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>
      ) : null}

      {/* Fullscreen Lightbox Modal */}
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
                  className="flex h-7 items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.05] px-2.5 text-[11.5px] text-zinc-200 hover:bg-white/[0.1]"
                >
                  <Download className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>下载</span>
                </a>
                <button
                  type="button"
                  onClick={() => {
                    const target = lightboxItem;
                    setLightboxItem(null);
                    void handleSendRenderForQa(target);
                  }}
                  className="flex h-7 items-center gap-1 rounded-md border border-[#4f8cff]/45 bg-[#4f8cff]/20 px-2.5 text-[11.5px] font-medium text-[#8abaff] hover:bg-[#4f8cff]/30 hover:text-white"
                >
                  <Sparkles className="h-3.5 w-3.5" strokeWidth={1.6} />
                  <span>发给 Agent 视觉自检/修改</span>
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
                <video
                  src={lightboxItem.url}
                  controls
                  autoPlay
                  loop
                  className="max-h-[72vh] rounded"
                />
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
    </section>
  );
}
