"use client";

import { useEffect, useState } from "react";
import { AlertTriangle, Info, RefreshCw } from "lucide-react";
import { useMedicalStore } from "@/lib/medical/medical-store";
import type { MedicalSliceAxisName } from "@/lib/medical/types";
import type { StudioSelectionPayload } from "@/lib/studio/studio-store";
import { Medical3DViewport } from "./Medical3DViewport";
import { MedicalColorbar } from "./MedicalColorbar";
import { MedicalSlicePane } from "./MedicalSliceViewer";

export interface MedicalStageProps {
  onSendSelectionToAgent: (payload: StudioSelectionPayload) => void;
}

type ActivePane = MedicalSliceAxisName | "3d";

export function MedicalStage({ onSendSelectionToAgent }: MedicalStageProps) {
  const manifest = useMedicalStore((s) => s.manifest);
  const loading = useMedicalStore((s) => s.loading);
  const error = useMedicalStore((s) => s.error);
  const activeVisitIndex = useMedicalStore((s) => s.activeVisitIndex);
  const viewLayout = useMedicalStore((s) => s.viewLayout);
  const overlayVisible = useMedicalStore((s) => s.overlayVisible);
  const tool = useMedicalStore((s) => s.tool);
  const setTool = useMedicalStore((s) => s.setTool);
  const loadCases = useMedicalStore((s) => s.loadCases);
  const [activePane, setActivePane] = useState<ActivePane>("axial");
  const [maximizedPane, setMaximizedPane] = useState<ActivePane | null>(null);

  // Reset single-pane maximize when user explicitly changes layout
  useEffect(() => {
    setMaximizedPane(null);
  }, [viewLayout]);

  // Keyboard shortcuts: B toggles slice box-select; Escape exits box-select or restores maximized pane
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
        return;
      }
      if (e.key === "Escape") {
        if (tool === "box_select") setTool("inspect");
        else if (maximizedPane) setMaximizedPane(null);
      } else if ((e.key === "b" || e.key === "B") && !e.ctrlKey && !e.metaKey && !e.altKey && viewLayout !== "3d") {
        e.preventDefault();
        setTool(tool === "box_select" ? "inspect" : "box_select");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [maximizedPane, setTool, tool, viewLayout]);

  const toggleMaximize = (pane: ActivePane) => {
    setMaximizedPane((prev) => (prev === pane ? null : pane));
    setActivePane(pane);
  };

  const visit = manifest?.visits[activeVisitIndex] ?? null;
  const fullDisclaimer =
    manifest?.disclaimer || "仅限科研与教学展示，不可用于临床诊断或治疗决策。所有病例数据均已脱敏。";
  const quietDisclaimer = manifest
    ? `仅限科研展示，非临床诊断 · 脱敏数据 · TumorTwin (${manifest.license.usageRestriction})`
    : "仅限科研展示，非临床诊断 · 脱敏数据";

  const colorbarEl =
    manifest?.scalarField && overlayVisible ? (
      <MedicalColorbar
        scalarField={manifest.scalarField}
        className="absolute bottom-2.5 right-6 z-20"
      />
    ) : null;

  const renderPane = (pane: ActivePane, opts?: { compact3d?: boolean; withColorbar?: boolean }) => {
    if (!manifest || !visit) return null;
    if (pane === "3d") {
      return (
        <Medical3DViewport
          manifest={manifest}
          visit={visit}
          compact={opts?.compact3d}
          active={activePane === "3d"}
          onFocus={() => setActivePane("3d")}
          onToggleMaximize={() => toggleMaximize("3d")}
          onSendSelectionToAgent={onSendSelectionToAgent}
        />
      );
    }
    return (
      <MedicalSlicePane
        manifest={manifest}
        visit={visit}
        axis={pane}
        active={activePane === pane}
        onFocus={() => setActivePane(pane)}
        onToggleMaximize={() => toggleMaximize(pane)}
        onSendSelectionToAgent={onSendSelectionToAgent}
        colorbar={opts?.withColorbar ? colorbarEl : undefined}
      />
    );
  };

  return (
    <div
      className="flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden bg-[#07080a]"
      data-medical-stage="true"
    >
      {/* Persistent, restrained neutral disclaimer strip matching Spline chrome */}
      <div
        role="note"
        title={fullDisclaimer}
        className="flex h-7 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--bg-panel)] px-3 text-[11px] text-[var(--text-dim)]"
        data-medical-disclaimer="true"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <Info className="h-3 w-3 shrink-0 opacity-75" />
          <span className="truncate">{quietDisclaimer}</span>
        </div>
        <div className="hidden shrink-0 items-center gap-2 text-[10.5px] text-[var(--text-dim)] sm:flex">
          {tool === "box_select" && <span className="text-[var(--text-muted)]">拖拽切片框选提问 · Esc 退出</span>}
          {tool !== "box_select" && maximizedPane && (
            <button
              type="button"
              onClick={() => setMaximizedPane(null)}
              className="text-[var(--text-muted)] hover:text-[var(--text)]"
            >
              双击或按 Esc 还原四分屏
            </button>
          )}
          {visit && tool !== "box_select" && !maximizedPane && (
            <span className="font-mono tabular-nums">
              {visit.usedForCalibration ? "校准期" : "预测期"}
              {visit.date ? ` · ${visit.date}` : ""}
            </span>
          )}
        </div>
      </div>

      {/* Flush 1px-divider viewport grid (OHIF / VolView quadrant order: AX | 3D / COR | SAG) */}
      <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
        {loading && !manifest ? (
          <div className="flex h-full w-full items-center justify-center gap-2 text-[12px] text-[var(--text-dim)]">
            <RefreshCw className="h-3.5 w-3.5 animate-spin" />
            <span>正在加载医学展示数据包…</span>
          </div>
        ) : error ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2.5 px-6 text-center">
            <AlertTriangle className="h-5 w-5 text-[var(--text-muted)]" />
            <div className="max-w-sm text-[12px] text-[var(--text)]">{error}</div>
            <button
              type="button"
              onClick={() => void loadCases(true)}
              className="rounded-md bg-white/[0.08] px-3 py-1.5 text-[11.5px] text-[var(--text)] hover:bg-white/[0.14]"
            >
              重新加载
            </button>
          </div>
        ) : !manifest || !visit ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-6 text-center">
            <div className="text-[13px] font-medium text-[var(--text)]">尚未检测到医学展示数据包</div>
            <div className="max-w-md text-[11.5px] leading-relaxed text-[var(--text-dim)]">
              请先从远端 Compute Target 导出真实算例（如 TumorTwin{" "}
              <code className="font-mono text-[var(--text-muted)]">HGG_demo_001</code>）并同步至本地工作区{" "}
              <code className="font-mono text-[var(--text-muted)]">medical/</code> 目录。
            </div>
            <button
              type="button"
              onClick={() => void loadCases(true)}
              className="mt-1 rounded-md bg-white/[0.08] px-3 py-1.5 text-[11.5px] text-[var(--text)] hover:bg-white/[0.14]"
            >
              刷新检测
            </button>
          </div>
        ) : maximizedPane ? (
          <div className="h-full w-full">{renderPane(maximizedPane, { withColorbar: maximizedPane !== "3d" })}</div>
        ) : viewLayout === "3d" ? (
          <div className="h-full w-full">{renderPane("3d")}</div>
        ) : viewLayout === "slices" ? (
          <div className="grid h-full w-full min-h-0 min-w-0 grid-cols-3 gap-px bg-[var(--border)]">
            {renderPane("axial")}
            {renderPane("coronal")}
            {renderPane("sagittal", { withColorbar: true })}
          </div>
        ) : (
          <div className="grid h-full w-full min-h-0 min-w-0 grid-cols-2 grid-rows-2 gap-px bg-[var(--border)]">
            {renderPane("axial")}
            {renderPane("3d", { compact3d: true })}
            {renderPane("coronal")}
            {renderPane("sagittal", { withColorbar: true })}
          </div>
        )}
      </div>
    </div>
  );
}
