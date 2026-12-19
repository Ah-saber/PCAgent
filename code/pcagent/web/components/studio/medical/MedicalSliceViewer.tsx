"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Paperclip, Send, X } from "lucide-react";
import {
  buildMedicalAssetUrl,
  formatMedicalCaseSummary,
  formatMedicalVisitMetrics,
  type MedicalCaseManifest,
  type MedicalSliceAxisName,
  type MedicalVisit,
} from "@/lib/medical/types";
import { useMedicalStore } from "@/lib/medical/medical-store";
import type { StudioSelectionPayload } from "@/lib/studio/studio-store";

const AXIS_META: Record<
  MedicalSliceAxisName,
  {
    code: string;
    label: string;
    topDir: string;
    leftDir: string;
    rightDir?: string;
    hAxis: MedicalSliceAxisName;
    vAxis: MedicalSliceAxisName;
  }
> = {
  axial: {
    code: "AX",
    label: "轴位",
    topDir: "A",
    leftDir: "R",
    hAxis: "coronal",
    vAxis: "sagittal",
  },
  sagittal: {
    code: "SAG",
    label: "矢状位",
    topDir: "S",
    leftDir: "P",
    rightDir: "A",
    hAxis: "axial",
    vAxis: "coronal",
  },
  coronal: {
    code: "COR",
    label: "冠状位",
    topDir: "S",
    leftDir: "R",
    hAxis: "axial",
    vAxis: "sagittal",
  },
};

interface NormRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface MedicalSlicePaneProps {
  manifest: MedicalCaseManifest;
  visit: MedicalVisit;
  axis: MedicalSliceAxisName;
  active?: boolean;
  onFocus?: () => void;
  onToggleMaximize?: () => void;
  onSendSelectionToAgent?: (payload: StudioSelectionPayload) => void;
  showCrosshair?: boolean;
  colorbar?: React.ReactNode;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function normalizeRect(r: NormRect): NormRect {
  return {
    x0: Math.min(r.x0, r.x1),
    y0: Math.min(r.y0, r.y1),
    x1: Math.max(r.x0, r.x1),
    y1: Math.max(r.y0, r.y1),
  };
}

export function MedicalSlicePane({
  manifest,
  visit,
  axis,
  active = false,
  onFocus,
  onToggleMaximize,
  onSendSelectionToAgent,
  showCrosshair = true,
  colorbar,
}: MedicalSlicePaneProps) {
  const sliceIndices = useMedicalStore((s) => s.sliceIndices);
  const setSliceIndex = useMedicalStore((s) => s.setSliceIndex);
  const overlayVisible = useMedicalStore((s) => s.overlayVisible);
  const overlayOpacity = useMedicalStore((s) => s.overlayOpacity);
  const sliceContrast = useMedicalStore((s) => s.sliceContrast);
  const tool = useMedicalStore((s) => s.tool);
  const setTool = useMedicalStore((s) => s.setTool);

  const meta = AXIS_META[axis];
  const axisData = visit.slices[axis];
  const items = axisData?.items ?? [];
  const safeIdx =
    items.length > 0
      ? Math.max(0, Math.min(items.length - 1, sliceIndices[axis] ?? axisData?.defaultIndex ?? 0))
      : 0;
  const activeItem = items[safeIdx];

  const paneRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const overlayRef = useRef<HTMLImageElement | null>(null);
  const [stageSize, setStageSize] = useState({ w: 0, h: 0 });
  const [imgSize, setImgSize] = useState({ w: 0, h: 0 });

  const [dragRect, setDragRect] = useState<NormRect | null>(null);
  const [lockedRect, setLockedRect] = useState<NormRect | null>(null);
  const [regionPrompt, setRegionPrompt] = useState("");
  const regionInputRef = useRef<HTMLInputElement | null>(null);
  const draggingRef = useRef<"crosshair" | "box" | null>(null);

  // Clear pending marquee when switching slice, visit, or leaving box_select
  useEffect(() => {
    setDragRect(null);
    setLockedRect(null);
    setRegionPrompt("");
  }, [activeItem?.image, visit.visitId, tool]);

  useEffect(() => {
    if (lockedRect) {
      window.setTimeout(() => regionInputRef.current?.focus(), 20);
    }
  }, [lockedRect]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const update = () => {
      // Generous padding keeps A/R/S/P orientation letters clear of bright skull edges
      const w = Math.max(0, el.clientWidth - 30);
      const h = Math.max(0, el.clientHeight - 30);
      setStageSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const img = imgRef.current;
    if (img && img.complete && img.naturalWidth > 0 && img.naturalHeight > 0) {
      const nw = img.naturalWidth;
      const nh = img.naturalHeight;
      setImgSize((prev) => (prev.w === nw && prev.h === nh ? prev : { w: nw, h: nh }));
    }
  }, [activeItem?.image]);

  useEffect(() => {
    const el = paneRef.current;
    if (!el || items.length <= 1) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const delta = e.deltaY > 0 ? -1 : 1;
      setSliceIndex(axis, safeIdx + delta);
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [axis, items.length, safeIdx, setSliceIndex]);

  const fitted = (() => {
    if (stageSize.w <= 0 || stageSize.h <= 0 || imgSize.w <= 0 || imgSize.h <= 0) {
      return null;
    }
    const scale = Math.min(stageSize.w / imgSize.w, stageSize.h / imgSize.h);
    return {
      w: Math.max(1, Math.floor(imgSize.w * scale)),
      h: Math.max(1, Math.floor(imgSize.h * scale)),
    };
  })();

  const jumpCrosshairTo = useCallback(
    (nx: number, ny: number) => {
      const snapAxis = (targetAxis: MedicalSliceAxisName, ratio: number) => {
        const td = visit.slices[targetAxis];
        if (!td || td.items.length === 0 || td.totalVoxels <= 1) return;
        const targetVoxel = clamp01(ratio) * (td.totalVoxels - 1);
        let bestPos = 0;
        let bestDiff = Infinity;
        td.items.forEach((it, pos) => {
          const diff = Math.abs(it.index - targetVoxel);
          if (diff < bestDiff) {
            bestDiff = diff;
            bestPos = pos;
          }
        });
        setSliceIndex(targetAxis, bestPos);
      };
      snapAxis(meta.vAxis, nx);
      snapAxis(meta.hAxis, 1 - ny);
    },
    [meta.hAxis, meta.vAxis, setSliceIndex, visit.slices],
  );

  const clientToNorm = useCallback((clientX: number, clientY: number): { nx: number; ny: number } | null => {
    const el = boxRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      nx: clamp01((clientX - rect.left) / rect.width),
      ny: clamp01((clientY - rect.top) / rect.height),
    };
  }, []);

  const handleBoxPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      onFocus?.();
      const pt = clientToNorm(e.clientX, e.clientY);
      if (!pt) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      if (tool === "box_select") {
        draggingRef.current = "box";
        setLockedRect(null);
        setDragRect({ x0: pt.nx, y0: pt.ny, x1: pt.nx, y1: pt.ny });
      } else {
        draggingRef.current = "crosshair";
        jumpCrosshairTo(pt.nx, pt.ny);
      }
    },
    [clientToNorm, jumpCrosshairTo, onFocus, tool],
  );

  const handleBoxPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!draggingRef.current) return;
      const pt = clientToNorm(e.clientX, e.clientY);
      if (!pt) return;
      if (draggingRef.current === "box") {
        setDragRect((prev) => (prev ? { ...prev, x1: pt.nx, y1: pt.ny } : null));
      } else {
        jumpCrosshairTo(pt.nx, pt.ny);
      }
    },
    [clientToNorm, jumpCrosshairTo],
  );

  const handleBoxPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const mode = draggingRef.current;
      draggingRef.current = null;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      if (mode === "box" && dragRect && fitted) {
        const nr = normalizeRect(dragRect);
        const pxW = (nr.x1 - nr.x0) * fitted.w;
        const pxH = (nr.y1 - nr.y0) * fitted.h;
        setDragRect(null);
        if (pxW >= 12 && pxH >= 12) {
          setLockedRect(nr);
        }
      }
    },
    [dragRect, fitted],
  );

  const handleSendRegion = useCallback(async (sendMode: "draft" | "send") => {
    if (!onSendSelectionToAgent || !lockedRect || !activeItem) return;
    const trimmed = regionPrompt.trim();
    if (sendMode === "send" && !trimmed) return;
    const baseImg = imgRef.current;
    const ovImg = overlayRef.current;
    let file: File | null = null;

    if (baseImg && baseImg.naturalWidth > 0 && baseImg.naturalHeight > 0) {
      const nw = baseImg.naturalWidth;
      const nh = baseImg.naturalHeight;
      const rw = (lockedRect.x1 - lockedRect.x0) * nw;
      const rh = (lockedRect.y1 - lockedRect.y0) * nh;
      const pad = Math.max(14, Math.max(rw, rh) * 0.25);
      const sx = Math.max(0, Math.floor(lockedRect.x0 * nw - pad));
      const sy = Math.max(0, Math.floor(lockedRect.y0 * nh - pad));
      const ex = Math.min(nw, Math.ceil(lockedRect.x1 * nw + pad));
      const ey = Math.min(nh, Math.ceil(lockedRect.y1 * nh + pad));
      const cw = Math.max(16, ex - sx);
      const ch = Math.max(16, ey - sy);
      const scale = Math.max(1, 360 / Math.max(cw, ch));

      const canvas = document.createElement("canvas");
      canvas.width = Math.round(cw * scale);
      canvas.height = Math.round(ch * scale);
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.fillStyle = "#07080a";
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.filter = `contrast(${sliceContrast.toFixed(2)})`;
        ctx.drawImage(baseImg, sx, sy, cw, ch, 0, 0, canvas.width, canvas.height);
        ctx.filter = "none";
        if (overlayVisible && ovImg && ovImg.complete && ovImg.naturalWidth > 0) {
          ctx.globalAlpha = overlayOpacity;
          ctx.drawImage(ovImg, sx, sy, cw, ch, 0, 0, canvas.width, canvas.height);
          ctx.globalAlpha = 1;
        }
        // Draw crisp highlight frame around the user's exact selection
        const bx = (lockedRect.x0 * nw - sx) * scale;
        const by = (lockedRect.y0 * nh - sy) * scale;
        const bw = rw * scale;
        const bh = rh * scale;
        ctx.strokeStyle = "#79aaff";
        ctx.lineWidth = Math.max(2, scale * 1.1);
        ctx.strokeRect(bx, by, bw, bh);

        const blob = await new Promise<Blob | null>((res) => canvas.toBlob((b) => res(b), "image/png"));
        if (blob) {
          file = new File([blob], `${manifest.caseId}_${visit.visitId}_${meta.code}_s${activeItem.index + 1}_roi.png`, {
            type: "image/png",
          });
        }
      }
    }

    const vData = visit.slices[meta.vAxis];
    const hData = visit.slices[meta.hAxis];
    const vSp = vData?.spacingMm ?? 1;
    const hSp = hData?.spacingMm ?? 1;
    const vTot = vData?.totalVoxels ?? 100;
    const hTot = hData?.totalVoxels ?? 100;
    const x0mm = (lockedRect.x0 * vTot * vSp).toFixed(0);
    const x1mm = (lockedRect.x1 * vTot * vSp).toFixed(0);
    const y0mm = ((1 - lockedRect.y1) * hTot * hSp).toFixed(0);
    const y1mm = ((1 - lockedRect.y0) * hTot * hSp).toFixed(0);

    onSendSelectionToAgent({
      prompt: trimmed,
      mode: sendMode,
      images: file ? [file] : undefined,
      chips: [
        {
          id: `med_box_${manifest.caseId}_${visit.visitId}_${axis}_${activeItem.index}`,
          // Omit nodeId so this stays a strictly read-only evidence reference
          domain: "medical",
          label: `${meta.code} #${activeItem.index + 1} · ${visit.label}`,
          kind: "box_select",
          objectName: `${meta.label} 框选区域`,
          summary: `${x0mm}–${x1mm} × ${y0mm}–${y1mm} mm`,
          contextPrompt: [
            formatMedicalCaseSummary(manifest),
            formatMedicalVisitMetrics(manifest, visit),
            `${meta.label} (${meta.code}) 第 ${activeItem.index + 1}/${axisData?.totalVoxels} 层（${activeItem.mm.toFixed(1)} mm），方位 上=${meta.topDir}/左=${meta.leftDir}${meta.rightDir ? `/右=${meta.rightDir}` : ""}`,
            `附图为以蓝框标出选区的切片截图（灰度底图为 MRI），框选物理范围：水平 ${x0mm}–${x1mm} mm，垂直 ${y0mm}–${y1mm} mm`,
            `叠加层：${
              overlayVisible
                ? `开启 (${Math.round(overlayOpacity * 100)}%)，含${
                    manifest.scalarField
                      ? `${manifest.scalarField.name}热图（${manifest.scalarField.palette}，${manifest.scalarField.min}–${manifest.scalarField.max} ${manifest.scalarField.unit}）与`
                      : ""
                  }青色 ROI 轮廓线`
                : "隐藏"
            }`,
          ].join("。"),
        },
      ],
    });
    setLockedRect(null);
    setRegionPrompt("");
    setTool("inspect");
  }, [
    activeItem,
    axis,
    axisData?.totalVoxels,
    lockedRect,
    manifest,
    meta.code,
    meta.hAxis,
    meta.label,
    meta.leftDir,
    meta.rightDir,
    meta.topDir,
    meta.vAxis,
    onSendSelectionToAgent,
    overlayOpacity,
    overlayVisible,
    regionPrompt,
    setTool,
    sliceContrast,
    visit,
  ]);

  const ratioOf = (targetAxis: MedicalSliceAxisName) => {
    const td = visit.slices[targetAxis];
    if (!td || td.items.length <= 1 || td.totalVoxels <= 1) return 50;
    const ti = Math.max(0, Math.min(td.items.length - 1, sliceIndices[targetAxis] ?? td.defaultIndex));
    return (td.items[ti].index / (td.totalVoxels - 1)) * 100;
  };
  const xPct = ratioOf(meta.vAxis);
  const yPct = 100 - ratioOf(meta.hAxis);
  const gapPx = 10;
  const shownRect = dragRect ? normalizeRect(dragRect) : lockedRect;

  return (
    <div
      ref={paneRef}
      onMouseDown={onFocus}
      onDoubleClick={(e) => {
        if (tool === "box_select") return;
        if ((e.target as HTMLElement).closest("button, input")) return;
        onToggleMaximize?.();
      }}
      className={`group relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden bg-[#07080a] ${
        active ? "ring-1 ring-inset ring-white/25" : ""
      }`}
      data-medical-slice={axis}
    >
      {/* Quiet borderless corner metadata */}
      <div className="pointer-events-none absolute left-2.5 top-2 z-10 flex items-baseline gap-1.5 [text-shadow:0_1px_2px_rgba(0,0,0,0.9)]">
        <span className={`text-[11px] font-medium tracking-wide ${active ? "text-[var(--text)]" : "text-[var(--text-muted)]"}`}>
          {meta.code}
        </span>
        <span className="text-[10.5px] text-[var(--text-dim)]">{meta.label}</span>
      </div>

      {activeItem && (
        <div className="pointer-events-none absolute bottom-2 left-2.5 z-10 font-mono text-[10px] tabular-nums text-[var(--text-dim)] [text-shadow:0_1px_2px_rgba(0,0,0,0.9)]">
          {activeItem.index + 1}/{axisData?.totalVoxels}
          <span className="ml-1.5 opacity-75">{activeItem.mm.toFixed(0)} mm</span>
        </div>
      )}

      {/* Subtle anatomical orientation letters */}
      <span className="pointer-events-none absolute left-1/2 top-1 z-10 -translate-x-1/2 text-[9.5px] font-medium text-white/45 [text-shadow:0_1px_2px_rgba(0,0,0,0.9)]">
        {meta.topDir}
      </span>
      <span className="pointer-events-none absolute left-1 top-1/2 z-10 -translate-y-1/2 text-[9.5px] font-medium text-white/45 [text-shadow:0_1px_2px_rgba(0,0,0,0.9)]">
        {meta.leftDir}
      </span>
      {meta.rightDir && (
        <span className="pointer-events-none absolute right-5 top-1/2 z-10 -translate-y-1/2 text-[9.5px] font-medium text-white/45 [text-shadow:0_1px_2px_rgba(0,0,0,0.9)]">
          {meta.rightDir}
        </span>
      )}

      {/* Pixel-fitted MRI + overlay + center-gap crosshair + optional box-select marquee */}
      <div
        ref={stageRef}
        className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-3.5"
      >
        {activeItem ? (
          <div
            ref={boxRef}
            onPointerDown={handleBoxPointerDown}
            onPointerMove={handleBoxPointerMove}
            onPointerUp={handleBoxPointerUp}
            onPointerCancel={handleBoxPointerUp}
            className={`relative shrink-0 overflow-hidden select-none touch-none ${
              tool === "box_select" ? "cursor-crosshair" : "cursor-default"
            }`}
            style={fitted ? { width: `${fitted.w}px`, height: `${fitted.h}px` } : { width: "100%", height: "100%" }}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              ref={imgRef}
              src={buildMedicalAssetUrl(manifest.caseId, activeItem.image)}
              alt={`${meta.label} 切片 ${activeItem.index + 1}`}
              draggable={false}
              onLoad={(e) => {
                const nw = e.currentTarget.naturalWidth;
                const nh = e.currentTarget.naturalHeight;
                if (nw > 0 && nh > 0) {
                  setImgSize((prev) => (prev.w === nw && prev.h === nh ? prev : { w: nw, h: nh }));
                }
              }}
              className="pointer-events-none absolute inset-0 h-full w-full select-none object-contain"
              style={{ filter: `contrast(${sliceContrast.toFixed(2)})` }}
            />
            {overlayVisible && activeItem.overlay && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                ref={overlayRef}
                src={buildMedicalAssetUrl(manifest.caseId, activeItem.overlay)}
                alt={`${meta.label} 肿瘤细胞密度叠加`}
                draggable={false}
                className="pointer-events-none absolute inset-0 h-full w-full select-none object-contain transition-opacity duration-100"
                style={{ opacity: overlayOpacity }}
              />
            )}
            {showCrosshair && fitted && (
              <div className="pointer-events-none absolute inset-0">
                <div
                  className="absolute left-0 h-px bg-white/25"
                  style={{ top: `${yPct}%`, width: `max(0px, calc(${xPct}% - ${gapPx}px))` }}
                />
                <div
                  className="absolute right-0 h-px bg-white/25"
                  style={{ top: `${yPct}%`, left: `calc(${xPct}% + ${gapPx}px)` }}
                />
                <div
                  className="absolute top-0 w-px bg-white/25"
                  style={{ left: `${xPct}%`, height: `max(0px, calc(${yPct}% - ${gapPx}px))` }}
                />
                <div
                  className="absolute bottom-0 w-px bg-white/25"
                  style={{ left: `${xPct}%`, top: `calc(${yPct}% + ${gapPx}px)` }}
                />
              </div>
            )}
            {shownRect && (
              <div
                className="pointer-events-none absolute border border-[#79aaff] bg-[#79aaff]/15"
                style={{
                  left: `${shownRect.x0 * 100}%`,
                  top: `${shownRect.y0 * 100}%`,
                  width: `${(shownRect.x1 - shownRect.x0) * 100}%`,
                  height: `${(shownRect.y1 - shownRect.y0) * 100}%`,
                }}
                data-medical-marquee="true"
              />
            )}
          </div>
        ) : (
          <div className="text-[11px] text-[var(--text-dim)]">无 {meta.label} 切片</div>
        )}
      </div>

      {/* Inline question popover matching physics mode (never auto-fills canned prose) */}
      {lockedRect && onSendSelectionToAgent && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className="absolute bottom-2.5 left-1/2 z-30 flex w-[min(280px,calc(100%-36px))] -translate-x-1/2 flex-col gap-1.5 rounded-xl border border-white/[0.14] bg-[#1e1e1f]/95 p-2 shadow-2xl backdrop-blur-md"
          data-medical-region-actions="true"
        >
          <input
            ref={regionInputRef}
            type="text"
            value={regionPrompt}
            onChange={(e) => setRegionPrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && regionPrompt.trim()) {
                e.preventDefault();
                void handleSendRegion("send");
              } else if (e.key === "Escape") {
                e.stopPropagation();
                setLockedRect(null);
                setRegionPrompt("");
              }
            }}
            placeholder={`询问 ${meta.code} #${activeItem ? activeItem.index + 1 : ""} 框选区域…`}
            className="w-full rounded-lg border border-white/[0.1] bg-black/35 px-2.5 py-1.5 text-[11.5px] text-[var(--text)] placeholder-[var(--text-dim)] outline-none focus:border-white/30"
          />
          <div className="flex items-center justify-end gap-1">
            <button
              type="button"
              onClick={() => {
                setLockedRect(null);
                setRegionPrompt("");
              }}
              aria-label="取消框选"
              className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-dim)] hover:bg-white/[0.08] hover:text-[var(--text)]"
            >
              <X className="h-3 w-3" />
            </button>
            <button
              type="button"
              onClick={() => void handleSendRegion("draft")}
              aria-label="填入对话"
              className="inline-flex h-6 items-center gap-1 rounded-md bg-white/[0.08] px-2 text-[11px] text-[var(--text)] hover:bg-white/[0.15]"
            >
              <Paperclip className="h-3 w-3" />
              <span>填入对话</span>
            </button>
            <button
              type="button"
              disabled={!regionPrompt.trim()}
              onClick={() => void handleSendRegion("send")}
              aria-label="发给 Agent"
              className="inline-flex h-6 items-center gap-1 rounded-md bg-[#404043] px-2 text-[11px] font-medium text-white hover:bg-[#525256] disabled:pointer-events-none disabled:opacity-35"
            >
              <Send className="h-3 w-3" />
              <span>发送</span>
            </button>
          </div>
        </div>
      )}

      {/* Slim OHIF-style floating vertical slice scrubber along right edge */}
      {items.length > 1 && (
        <div className="absolute inset-y-6 right-1 z-20 flex w-3.5 items-center justify-center opacity-40 transition-opacity duration-150 hover:opacity-100 group-hover:opacity-80">
          <input
            type="range"
            min={0}
            max={items.length - 1}
            value={safeIdx}
            onChange={(e) => setSliceIndex(axis, Number(e.target.value))}
            aria-label={`${meta.label} 切片层数`}
            title={`${meta.label} ${safeIdx + 1}/${items.length}（滚轮切层 · 点击联动十字线 · 双击放大）`}
            className="med-range-v h-full w-3 cursor-ns-resize"
          />
        </div>
      )}

      {colorbar}
    </div>
  );
}
