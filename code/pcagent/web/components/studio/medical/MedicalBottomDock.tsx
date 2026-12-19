"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ChevronDown,
  ChevronUp,
  LineChart,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  SkipBack,
  SkipForward,
  Sparkles,
  TrendingDown,
} from "lucide-react";
import {
  formatMedicalCaseSummary,
  type MedicalCaseManifest,
  type MedicalDockTab,
  type MedicalVisit,
} from "@/lib/medical/types";
import { useMedicalStore } from "@/lib/medical/medical-store";
import type { StudioSelectionPayload } from "@/lib/studio/studio-store";

export interface MedicalBottomDockProps {
  manifest: MedicalCaseManifest;
  visit: MedicalVisit;
  onSendToAgent?: (payload: StudioSelectionPayload) => void;
}

const DEFAULT_TIMELINE_H = 152;
const DEFAULT_CHART_H = 216;
const EXPANDED_H = 380;

export function MedicalBottomDock({ manifest, visit, onSendToAgent }: MedicalBottomDockProps) {
  const dockOpen = useMedicalStore((s) => s.dockOpen);
  const setDockOpen = useMedicalStore((s) => s.setDockOpen);
  const dockTab = useMedicalStore((s) => s.dockTab);
  const setDockTab = useMedicalStore((s) => s.setDockTab);
  const dockHeight = useMedicalStore((s) => s.dockHeight);
  const setDockHeight = useMedicalStore((s) => s.setDockHeight);
  const activeVisitIndex = useMedicalStore((s) => s.activeVisitIndex);
  const setActiveVisitIndex = useMedicalStore((s) => s.setActiveVisitIndex);
  const playing = useMedicalStore((s) => s.playing);
  const setPlaying = useMedicalStore((s) => s.setPlaying);

  const [resizing, setResizing] = useState(false);

  const effectiveHeight = dockOpen
    ? (dockHeight ?? (dockTab === "timeline" ? DEFAULT_TIMELINE_H : DEFAULT_CHART_H))
    : 36;
  const isExpanded = dockOpen && effectiveHeight >= 310;

  useEffect(() => {
    if (!playing || manifest.visits.length <= 1) return;
    const timer = window.setInterval(() => {
      const state = useMedicalStore.getState();
      state.setActiveVisitIndex((state.activeVisitIndex + 1) % manifest.visits.length);
    }, 900);
    return () => window.clearInterval(timer);
  }, [manifest.visits.length, playing]);

  const handleResizePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const startY = e.clientY;
      const startH = effectiveHeight;
      setResizing(true);
      const maxH = Math.min(540, Math.floor(window.innerHeight * 0.62));

      const onMove = (ev: PointerEvent) => {
        const delta = startY - ev.clientY;
        const nextH = startH + delta;
        if (nextH < 72) {
          setDockOpen(false);
          return;
        }
        if (!useMedicalStore.getState().dockOpen) setDockOpen(true);
        setDockHeight(Math.max(136, Math.min(maxH, nextH)));
      };
      const onUp = () => {
        setResizing(false);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [effectiveHeight, setDockHeight, setDockOpen],
  );

  const toggleExpand = useCallback(() => {
    if (!dockOpen) {
      setDockOpen(true);
      setDockHeight(EXPANDED_H);
      return;
    }
    if (isExpanded) {
      setDockHeight(null);
    } else {
      setDockHeight(Math.min(EXPANDED_H, Math.floor(window.innerHeight * 0.52)));
    }
  }, [dockOpen, isExpanded, setDockHeight, setDockOpen]);

  const handleAskAboutDock = useCallback(() => {
    if (!onSendToAgent) return;
    if (dockTab === "tcc") {
      const lines = manifest.curves.tccSeries.map((s) => {
        const d0 = s.points[0]?.value;
        const end = s.points[s.points.length - 1];
        return `${s.label}: D0=${d0?.toFixed(1) ?? "—"} → D${end?.day ?? "—"}=${end?.value.toFixed(1) ?? "—"} ${manifest.curves.tccUnit}`;
      });
      onSendToAgent({
        prompt: "",
        mode: "draft",
        chips: [
          {
            id: `med_tcc_${manifest.caseId}`,
            domain: "medical",
            label: `TCC 多剂量曲线 · ${manifest.caseId}`,
            kind: "object",
            objectName: "TCC 多剂量预测曲线",
            summary: `${manifest.curves.tccSeries.length} 条序列`,
            contextPrompt: [
              formatMedicalCaseSummary(manifest),
              `TCC 多剂量曲线（单位 ${manifest.curves.tccUnit}）`,
              ...lines,
            ].join("。"),
          },
        ],
      });
    } else if (dockTab === "loss") {
      const pts = manifest.curves.calibrationLoss;
      const first = pts[0]?.loss;
      const last = pts[pts.length - 1]?.loss;
      const paramsText = manifest.parameters
        .filter((p) => p.provenance === "optimized")
        .map((p) => `${p.key}=${p.value} ${p.unit} (prior ${p.priorValue})`)
        .join(", ");
      onSendToAgent({
        prompt: "",
        mode: "draft",
        chips: [
          {
            id: `med_loss_${manifest.caseId}`,
            domain: "medical",
            label: `校准收敛曲线 · ${manifest.caseId}`,
            kind: "object",
            objectName: "LM 校准收敛曲线",
            summary: first !== undefined && last !== undefined ? `${first.toFixed(1)} → ${last.toFixed(2)}` : undefined,
            contextPrompt: [
              formatMedicalCaseSummary(manifest),
              `LM 校准收敛曲线：共 ${pts.length} 步，误差 ${first?.toFixed(3)} → ${last?.toFixed(3)}`,
              paramsText ? `优化后参数：${paramsText}` : "",
            ]
              .filter(Boolean)
              .join("。"),
          },
        ],
      });
    }
  }, [dockTab, manifest, onSendToAgent]);

  const snapVisitToDay = useCallback(
    (day: number) => {
      if (manifest.visits.length === 0) return;
      let bestIdx = 0;
      let bestDiff = Infinity;
      manifest.visits.forEach((v, i) => {
        const diff = Math.abs(v.day - day);
        if (diff < bestDiff) {
          bestDiff = diff;
          bestIdx = i;
        }
      });
      setPlaying(false);
      setActiveVisitIndex(bestIdx);
    },
    [manifest.visits, setActiveVisitIndex, setPlaying],
  );

  const tabs: Array<{ id: MedicalDockTab; label: string; icon: React.ReactNode }> = [
    { id: "timeline", label: "临床时间轴", icon: <Activity className="h-3.5 w-3.5" /> },
    { id: "tcc", label: "TCC 多剂量预测", icon: <LineChart className="h-3.5 w-3.5" /> },
    { id: "loss", label: "校准收敛曲线", icon: <TrendingDown className="h-3.5 w-3.5" /> },
  ];

  const lossPts = manifest.curves.calibrationLoss;
  const lossDrop =
    lossPts.length >= 2 && lossPts[0].loss > 0
      ? ((1 - lossPts[lossPts.length - 1].loss / lossPts[0].loss) * 100).toFixed(1)
      : null;

  return (
    <section
      className="studio-dock relative flex shrink-0 flex-col bg-[var(--bg)]"
      data-open={dockOpen}
      style={{ height: `${effectiveHeight}px` }}
      data-medical-dock="true"
    >
      {/* Sleek top-edge vertical resize handle (matches react-resizable-panels separator feel) */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="上下拖拽调整底部面板高度"
        title="上下拖拽调整高度（双击还原/放大）"
        onPointerDown={handleResizePointerDown}
        onDoubleClick={toggleExpand}
        data-medical-dock-resizer="true"
        className={`group flex h-2 shrink-0 cursor-ns-resize items-center justify-center transition-colors ${
          resizing ? "bg-[var(--accent)]/25" : "hover:bg-[var(--accent)]/15"
        }`}
      >
        <span
          className={`h-[2px] w-8 rounded-full transition-colors ${
            resizing ? "bg-[var(--accent)]" : "bg-white/[0.12] group-hover:bg-white/40"
          }`}
        />
      </div>

      {/* Flat borderless tab row */}
      <div className="flex h-[28px] shrink-0 items-center justify-between gap-2 pb-1">
        <div className="flex items-center gap-0.5">
          {tabs.map((t) => {
            const active = dockTab === t.id && dockOpen;
            return (
              <button
                key={t.id}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  if (dockTab === t.id && dockOpen) setDockOpen(false);
                  else setDockTab(t.id);
                }}
                className={`flex h-6 items-center gap-1.5 whitespace-nowrap rounded-md px-2 text-[11.5px] font-medium transition-colors ${
                  active
                    ? "bg-white/[0.11] text-[var(--text)]"
                    : "text-[var(--text-dim)] hover:bg-white/[0.06] hover:text-[var(--text)]"
                }`}
              >
                {t.icon}
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        <div className="flex min-w-0 items-center gap-1 text-[11px] tabular-nums text-[var(--text-dim)]">
          <span className="mr-1 hidden truncate sm:inline">
            {dockTab === "loss" && lossDrop ? `误差降幅 ${lossDrop}%` : `${visit.label} · Day ${visit.day}`}
          </span>
          {dockOpen && onSendToAgent && (dockTab === "tcc" || dockTab === "loss") && (
            <button
              type="button"
              onClick={handleAskAboutDock}
              title="将当前曲线引用填入对话框"
              aria-label="将当前曲线引用填入对话框"
              className="flex h-6 items-center gap-1 rounded-md px-1.5 text-[11px] text-[var(--text-muted)] hover:bg-white/[0.08] hover:text-[var(--text)]"
            >
              <Sparkles className="h-3 w-3" />
              <span className="hidden md:inline">引用</span>
            </button>
          )}
          <button
            type="button"
            onClick={toggleExpand}
            title={isExpanded ? "还原默认高度" : "放大底部面板"}
            aria-label={isExpanded ? "还原默认高度" : "放大底部面板"}
            data-medical-dock-expand="true"
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-dim)] hover:bg-white/[0.06] hover:text-[var(--text)]"
          >
            {isExpanded ? <Minimize2 className="h-3 w-3" /> : <Maximize2 className="h-3 w-3" />}
          </button>
          <button
            type="button"
            onClick={() => setDockOpen(!dockOpen)}
            aria-label={dockOpen ? "收起底部面板" : "展开底部面板"}
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-dim)] hover:bg-white/[0.06] hover:text-[var(--text)]"
          >
            {dockOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
          </button>
        </div>
      </div>

      {/* Open, unboxed content area */}
      {dockOpen && (
        <div className="min-h-0 flex-1 overflow-hidden border-t border-[var(--border)] pb-2 pt-2">
          {dockTab === "timeline" && (
            <ClinicalTimelinePanel
              manifest={manifest}
              activeVisitIndex={activeVisitIndex}
              playing={playing}
              onSelectVisit={(idx) => {
                setPlaying(false);
                setActiveVisitIndex(idx);
              }}
              onTogglePlay={() => setPlaying(!playing)}
            />
          )}
          {dockTab === "tcc" && (
            <TccCurvesPanel manifest={manifest} activeDay={visit.day} onSelectDay={snapVisitToDay} />
          )}
          {dockTab === "loss" && <CalibrationLossPanel manifest={manifest} />}
        </div>
      )}
    </section>
  );
}

function ClinicalTimelinePanel({
  manifest,
  activeVisitIndex,
  playing,
  onSelectVisit,
  onTogglePlay,
}: {
  manifest: MedicalCaseManifest;
  activeVisitIndex: number;
  playing: boolean;
  onSelectVisit: (idx: number) => void;
  onTogglePlay: () => void;
}) {
  const visits = manifest.visits;
  const maxDay = Math.max(
    1,
    ...visits.map((v) => v.day),
    ...manifest.events.map((e) => e.endDay ?? e.day),
  );
  const pct = (day: number) => `${(day / maxDay) * 100}%`;
  const calibEndDay = manifest.calibrationEndDay;
  const rtEvents = manifest.events.filter((e) => e.type === "radiotherapy");
  const ctEvents = manifest.events.filter((e) => e.type === "chemotherapy");

  return (
    <div className="flex h-full flex-col justify-between gap-2">
      <div className="flex items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => onSelectVisit((activeVisitIndex - 1 + visits.length) % visits.length)}
            title="上一次访视"
            aria-label="上一次访视"
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-white/[0.08] hover:text-[var(--text)]"
          >
            <SkipBack className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={onTogglePlay}
            title={playing ? "暂停纵向回放" : "播放纵向演变"}
            aria-label={playing ? "暂停" : "播放"}
            className="flex h-6 items-center gap-1 rounded-md bg-white/[0.1] px-2 text-[var(--text)] transition-colors hover:bg-white/[0.16]"
          >
            {playing ? <Pause className="h-3 w-3" /> : <Play className="h-3 w-3" />}
            <span>{playing ? "暂停" : "回放"}</span>
          </button>
          <button
            type="button"
            onClick={() => onSelectVisit((activeVisitIndex + 1) % visits.length)}
            title="下一次访视"
            aria-label="下一次访视"
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-muted)] hover:bg-white/[0.08] hover:text-[var(--text)]"
          >
            <SkipForward className="h-3 w-3" />
          </button>
        </div>

        <div className="hidden items-center gap-3 text-[10px] text-[var(--text-dim)] md:flex">
          <span className="flex items-center gap-1">
            <span className="h-1.5 w-1.5 rounded-full bg-zinc-300" />
            校准访视
          </span>
          <span className="flex items-center gap-1">
            <span className="h-1.5 w-1.5 rounded-full border border-zinc-400" />
            预测访视
          </span>
          <span className="flex items-center gap-1">
            <span className="h-1 w-2.5 rounded-full bg-[#d4a862]/70" />
            放疗 RT
          </span>
          <span className="flex items-center gap-1">
            <span className="h-1 w-2.5 rounded-full bg-[#8f98c7]/70" />
            化疗 TMZ
          </span>
        </div>
      </div>

      <div className="relative flex-1 select-none px-2.5">
        <div className="relative h-full w-full">
          {typeof calibEndDay === "number" && calibEndDay > 0 && (
            <div
              className="pointer-events-none absolute inset-y-0 left-0 border-r border-dashed border-white/15 bg-white/[0.02]"
              style={{ width: pct(calibEndDay) }}
            />
          )}

          <div className="absolute inset-x-0 top-[20px] h-px bg-white/[0.16]" />

          {visits.map((v, idx) => {
            const isActive = idx === activeVisitIndex;
            const isCal = v.usedForCalibration !== false;
            return (
              <button
                key={v.visitId}
                type="button"
                onClick={() => onSelectVisit(idx)}
                title={`${v.label} · Day ${v.day}${v.date ? ` (${v.date})` : ""}${typeof v.roiVolumeCm3 === "number" ? ` · ROI ${v.roiVolumeCm3} cm³` : ""}`}
                style={{ left: pct(v.day) }}
                className="group absolute top-0 flex -translate-x-1/2 flex-col items-center focus:outline-none"
                data-visit-node={v.visitId}
              >
                <span
                  className={`mb-1.5 font-mono text-[9.5px] leading-none tabular-nums transition-colors ${
                    isActive ? "font-medium text-white" : "text-[var(--text-dim)] group-hover:text-[var(--text)]"
                  }`}
                >
                  {v.label}
                </span>
                <span
                  className={`h-2.5 w-2.5 rounded-full transition-transform ${
                    isActive
                      ? "scale-125 bg-white ring-4 ring-white/15"
                      : isCal
                        ? "bg-zinc-400 group-hover:scale-110 group-hover:bg-zinc-200"
                        : "border border-zinc-400 bg-[var(--bg)] group-hover:scale-110 group-hover:border-zinc-200"
                  }`}
                />
                <span className="mt-1.5 font-mono text-[8.5px] leading-none tabular-nums text-white/35">
                  {v.day}d
                </span>
              </button>
            );
          })}

          <div className="absolute inset-x-0 top-[44px] h-1.5">
            {rtEvents.map((ev) => {
              const span = Math.max(2, (ev.endDay ?? ev.day) - ev.day);
              return (
                <div
                  key={ev.id}
                  title={ev.summary || ev.label}
                  style={{ left: pct(ev.day), width: pct(span), minWidth: "4px" }}
                  className="absolute top-0 h-1.5 rounded-full bg-[#d4a862]/65"
                />
              );
            })}
          </div>

          <div className="absolute inset-x-0 top-[54px] h-1.5">
            {ctEvents.map((ev) => {
              const span = Math.max(2, (ev.endDay ?? ev.day) - ev.day);
              return (
                <div
                  key={ev.id}
                  title={ev.summary || ev.label}
                  style={{ left: pct(ev.day), width: pct(span), minWidth: "4px" }}
                  className="absolute top-0 h-1.5 rounded-full bg-[#8f98c7]/65"
                />
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}

function useChartSize(defaultW = 640, defaultH = 128) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState({ width: defaultW, height: defaultH });
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const update = () => {
      const w = Math.max(180, Math.floor(el.clientWidth));
      const h = Math.max(60, Math.floor(el.clientHeight));
      setSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return { ref, ...size };
}

function mutedSeriesColor(id: string, fallback: string): string {
  switch (id) {
    case "measured":
      return "#f2f2f3";
    case "prior":
      return "#71717a";
    case "dose_0":
      return "#e08578";
    case "dose_50":
      return "#d8b467";
    case "baseline":
      return "#79aaff";
    case "dose_150":
      return "#6ec2a2";
    default:
      return fallback;
  }
}

function shortSeriesLabel(id: string, fallback: string): string {
  switch (id) {
    case "measured":
      return "MRI 观测";
    case "prior":
      return "初始先验";
    case "dose_0":
      return "0% TMZ";
    case "dose_50":
      return "50% TMZ";
    case "baseline":
      return "100% 标准";
    case "dose_150":
      return "150% 强化";
    default:
      return fallback;
  }
}

function TccCurvesPanel({
  manifest,
  activeDay,
  onSelectDay,
}: {
  manifest: MedicalCaseManifest;
  activeDay: number;
  onSelectDay: (day: number) => void;
}) {
  const seriesList = manifest.curves.tccSeries;
  const [hiddenIds, setHiddenIds] = useState<Set<string>>(() => new Set());
  const [hoverDay, setHoverDay] = useState<number | null>(null);
  const { ref: chartRef, width: W, height: H } = useChartSize(640, 128);

  const visibleSeries = useMemo(
    () => seriesList.filter((s) => !hiddenIds.has(s.id)),
    [hiddenIds, seriesList],
  );

  if (seriesList.length === 0) {
    return <div className="flex h-full items-center justify-center text-[11.5px] text-[var(--text-dim)]">暂无 TCC 预测曲线</div>;
  }

  const allPts = (visibleSeries.length > 0 ? visibleSeries : seriesList).flatMap((s) => s.points);
  const maxDay = Math.max(1, ...allPts.map((p) => p.day));
  const maxVal = Math.max(1e-3, ...allPts.map((p) => p.value)) * 1.08;

  const padL = 34;
  const padR = 12;
  const padT = 10;
  const padB = 20;
  const pw = W - padL - padR;
  const ph = H - padT - padB;
  const sx = (d: number) => padL + (d / maxDay) * pw;
  const sy = (v: number) => padT + ph - (v / maxVal) * ph;
  const yFracs = H >= 190 ? [0, 0.25, 0.5, 0.75, 1] : [0, 0.5, 1];

  const toggleSeries = (id: string) => {
    setHiddenIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const nearestAt = (pts: Array<{ day: number; value: number }>, targetDay: number) =>
    pts.reduce((best, p) => (Math.abs(p.day - targetDay) < Math.abs(best.day - targetDay) ? p : best), pts[0]);

  const hoverSummary = (() => {
    if (hoverDay === null) return manifest.curves.tccUnit;
    const picks = ["dose_0", "baseline", "dose_150"]
      .map((id) => visibleSeries.find((s) => s.id === id))
      .filter((s): s is NonNullable<typeof s> => Boolean(s));
    if (picks.length === 0) return `D${Math.round(hoverDay)}`;
    return (
      `D${Math.round(hoverDay)} · ` +
      picks.map((s) => `${shortSeriesLabel(s.id, s.label).replace(" TMZ", "").replace(" 标准", "").replace(" 强化", "")} ${nearestAt(s.points, hoverDay).value.toFixed(0)}`).join(" / ")
    );
  })();

  const pointerToDay = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = ((e.clientX - rect.left) / rect.width) * W;
    return Math.max(0, Math.min(maxDay, ((relX - padL) / pw) * maxDay));
  };

  return (
    <div className="flex h-full flex-col gap-1">
      <div className="flex items-center justify-between gap-2 text-[10px]">
        <div className="flex min-w-0 items-center gap-2 overflow-x-auto whitespace-nowrap">
          {seriesList.map((s) => {
            const hidden = hiddenIds.has(s.id);
            const color = mutedSeriesColor(s.id, s.color);
            return (
              <button
                key={s.id}
                type="button"
                title={s.label}
                onClick={() => toggleSeries(s.id)}
                className={`flex shrink-0 items-center gap-1 rounded px-1 py-0.5 transition-opacity ${
                  hidden ? "opacity-30" : "opacity-100 hover:bg-white/[0.06]"
                }`}
              >
                {s.style === "points" ? (
                  <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: color }} />
                ) : (
                  <span
                    className="w-2.5"
                    style={{
                      backgroundColor: s.style === "dashed" ? "transparent" : color,
                      borderTop: s.style === "dashed" ? `1.5px dashed ${color}` : undefined,
                      height: s.style === "dashed" ? 0 : 1.5,
                    }}
                  />
                )}
                <span className="text-[var(--text-muted)]">{shortSeriesLabel(s.id, s.label)}</span>
              </button>
            );
          })}
        </div>
        <span className="shrink-0 font-mono text-[9.5px] tabular-nums text-[var(--text-dim)]">{hoverSummary}</span>
      </div>

      <div ref={chartRef} className="min-h-0 flex-1 overflow-hidden">
        <svg
          width={W}
          height={H}
          viewBox={`0 0 ${W} ${H}`}
          className="block h-full w-full cursor-crosshair"
          onMouseMove={(e) => setHoverDay(pointerToDay(e))}
          onMouseLeave={() => setHoverDay(null)}
          onClick={(e) => onSelectDay(pointerToDay(e))}
        >
          {yFracs.map((frac) => {
            const y = padT + ph * (1 - frac);
            return (
              <g key={frac}>
                <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="rgba(255,255,255,0.06)" strokeWidth="1" />
                <text x={padL - 6} y={y + 3} textAnchor="end" fontSize="9.5" fill="#7c7c82" fontFamily="monospace">
                  {(maxVal * frac).toFixed(0)}
                </text>
              </g>
            );
          })}

          {typeof manifest.calibrationEndDay === "number" && (
            <g>
              <line
                x1={sx(manifest.calibrationEndDay)}
                y1={padT}
                x2={sx(manifest.calibrationEndDay)}
                y2={padT + ph}
                stroke="rgba(255,255,255,0.16)"
                strokeDasharray="3 3"
                strokeWidth="1"
              />
              {H >= 150 && (
                <text
                  x={sx(manifest.calibrationEndDay) + 4}
                  y={padT + 10}
                  fontSize="9"
                  fill="#7c7c82"
                >
                  预测期 →
                </text>
              )}
            </g>
          )}

          {/* Active visit cursor */}
          <line x1={sx(activeDay)} y1={padT} x2={sx(activeDay)} y2={padT + ph} stroke="rgba(255,255,255,0.34)" strokeWidth="1" />

          {/* Hover cursor */}
          {hoverDay !== null && (
            <line x1={sx(hoverDay)} y1={padT} x2={sx(hoverDay)} y2={padT + ph} stroke="rgba(255,255,255,0.14)" strokeWidth="1" />
          )}

          {visibleSeries.map((s) => {
            const color = mutedSeriesColor(s.id, s.color);
            if (s.style === "points") {
              return (
                <g key={s.id}>
                  {s.points.map((p, i) => (
                    <circle key={i} cx={sx(p.day)} cy={sy(p.value)} r="2.6" fill={color} stroke="#1e1e1f" strokeWidth="1" />
                  ))}
                </g>
              );
            }
            const dAttr = s.points.map((p, i) => `${i === 0 ? "M" : "L"}${sx(p.day).toFixed(1)},${sy(p.value).toFixed(1)}`).join(" ");
            return (
              <path
                key={s.id}
                d={dAttr}
                fill="none"
                stroke={color}
                strokeWidth={s.id === "baseline" ? "2" : "1.35"}
                strokeDasharray={s.style === "dashed" ? "4 3" : undefined}
                opacity={s.id === "baseline" ? 1 : 0.84}
              />
            );
          })}

          {[0, 90, 180, maxDay].map((d) => (
            <text
              key={d}
              x={sx(d)}
              y={H - 4}
              textAnchor={d === 0 ? "start" : d === maxDay ? "end" : "middle"}
              fontSize="9.5"
              fill="#7c7c82"
              fontFamily="monospace"
            >
              {Math.round(d)}d
            </text>
          ))}
        </svg>
      </div>
    </div>
  );
}

function CalibrationLossPanel({ manifest }: { manifest: MedicalCaseManifest }) {
  const pts = manifest.curves.calibrationLoss;
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const { ref: chartRef, width: W, height: H } = useChartSize(640, 128);

  if (pts.length === 0) {
    return <div className="flex h-full items-center justify-center text-[11.5px] text-[var(--text-dim)]">暂无校准误差曲线</div>;
  }

  const maxIter = Math.max(1, pts[pts.length - 1].iteration);
  const maxLoss = Math.max(1e-3, ...pts.map((p) => p.loss)) * 1.08;
  const first = pts[0].loss;
  const last = pts[pts.length - 1].loss;
  const yFracs = H >= 190 ? [0, 0.25, 0.5, 0.75, 1] : [0, 0.5, 1];

  const padL = 36;
  const padR = 14;
  const padT = 10;
  const padB = 20;
  const pw = W - padL - padR;
  const ph = H - padT - padB;
  const sx = (it: number) => padL + (it / maxIter) * pw;
  const sy = (v: number) => padT + ph - (v / maxLoss) * ph;

  const linePath = pts.map((p, i) => `${i === 0 ? "M" : "L"}${sx(p.iteration).toFixed(1)},${sy(p.loss).toFixed(1)}`).join(" ");

  return (
    <div className="flex h-full flex-col gap-1">
      <div className="flex items-center justify-between text-[10.5px] tabular-nums text-[var(--text-dim)]">
        <span>
          LM 目标误差 <span className="font-mono text-[var(--text-muted)]">{first.toFixed(1)}</span> →{" "}
          <span className="font-mono text-[var(--text)]">{last.toFixed(2)}</span>
        </span>
        {hoverIdx !== null && pts[hoverIdx] && (
          <span className="font-mono text-[10px] text-[var(--text-muted)]">
            #{pts[hoverIdx].iteration} · {pts[hoverIdx].loss.toFixed(3)}
          </span>
        )}
      </div>
      <div ref={chartRef} className="min-h-0 flex-1 overflow-hidden">
        <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="block h-full w-full">
          {yFracs.map((frac) => {
            const y = padT + ph * (1 - frac);
            return (
              <g key={frac}>
                <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="rgba(255,255,255,0.06)" strokeWidth="1" />
                <text x={padL - 6} y={y + 3} textAnchor="end" fontSize="9.5" fill="#7c7c82" fontFamily="monospace">
                  {(maxLoss * frac).toFixed(0)}
                </text>
              </g>
            );
          })}
          <path d={linePath} fill="none" stroke="#79aaff" strokeWidth="1.8" />
          {pts.map((p, i) => (
            <circle
              key={p.iteration}
              cx={sx(p.iteration)}
              cy={sy(p.loss)}
              r={hoverIdx === i ? "4" : "2.6"}
              fill={hoverIdx === i ? "#f2f2f3" : "#79aaff"}
              className="cursor-pointer"
              onMouseEnter={() => setHoverIdx(i)}
              onMouseLeave={() => setHoverIdx(null)}
            />
          ))}
          {pts.map((p) => (
            <text
              key={`lbl_${p.iteration}`}
              x={sx(p.iteration)}
              y={H - 4}
              textAnchor="middle"
              fontSize="9.5"
              fill="#7c7c82"
              fontFamily="monospace"
            >
              #{p.iteration}
            </text>
          ))}
        </svg>
      </div>
    </div>
  );
}
