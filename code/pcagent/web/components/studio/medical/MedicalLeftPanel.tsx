"use client";

import { Eye, EyeOff, RefreshCw } from "lucide-react";
import type { MedicalCaseManifest, MedicalVisit } from "@/lib/medical/types";
import { useMedicalStore } from "@/lib/medical/medical-store";

export function MedicalLayersTab({
  manifest,
  visit,
}: {
  manifest: MedicalCaseManifest | null;
  visit: MedicalVisit | null;
}) {
  const layerOverrides = useMedicalStore((s) => s.layerOverrides);
  const setLayerOverride = useMedicalStore((s) => s.setLayerOverride);
  const selectedLayerId = useMedicalStore((s) => s.selectedLayerId);
  const setSelectedLayerId = useMedicalStore((s) => s.setSelectedLayerId);
  const overlayVisible = useMedicalStore((s) => s.overlayVisible);
  const setOverlayVisible = useMedicalStore((s) => s.setOverlayVisible);

  if (!manifest || !visit) {
    return <div className="p-4 text-[12px] text-[var(--text-dim)]">暂未加载病例图层</div>;
  }

  return (
    <div className="flex h-full flex-col overflow-y-auto px-2.5 py-2 text-[12px]">
      <div className="mb-1 flex items-center justify-between px-2 text-[10.5px] font-medium text-[var(--text-dim)]">
        <span>3D 等值面 · {visit.label}</span>
        <span className="font-mono tabular-nums">{visit.meshes.length}</span>
      </div>
      <div className="space-y-0.5">
        {visit.meshes.map((layer) => {
          const visible = layerOverrides[layer.id]?.visible ?? layer.visible;
          const selected = selectedLayerId === layer.id;
          return (
            <div
              key={layer.id}
              onClick={() => setSelectedLayerId(selected ? null : layer.id)}
              className={`flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 transition-colors ${
                selected ? "bg-[var(--bg-selected)] text-[var(--text)]" : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className="h-2 w-2 shrink-0 rounded-full"
                  style={{ backgroundColor: layer.color, opacity: visible ? 1 : 0.3 }}
                />
                <div className="min-w-0">
                  <div className={`truncate text-[12px] ${visible ? "" : "opacity-50 line-through"}`}>
                    {layer.name}
                  </div>
                  {layer.stats && (
                    <div className="font-mono text-[9.5px] text-[var(--text-dim)]">
                      {(layer.stats.faces / 1000).toFixed(1)}k faces
                    </div>
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setLayerOverride(layer.id, { visible: !visible });
                }}
                aria-label={visible ? `隐藏 ${layer.name}` : `显示 ${layer.name}`}
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-dim)] hover:bg-white/[0.08] hover:text-[var(--text)]"
              >
                {visible ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5 opacity-50" />}
              </button>
            </div>
          );
        })}
      </div>

      <div className="mb-1 mt-4 px-2 text-[10.5px] font-medium text-[var(--text-dim)]">2D 切片叠加</div>
      <div className="flex items-center justify-between rounded-md px-2 py-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-hover)]">
        <div className="min-w-0">
          <div className="truncate text-[12px]">细胞密度热图与 ROI 轮廓</div>
          <div className="text-[10px] text-[var(--text-dim)]">Inferno 标量场 · 青色观测轮廓</div>
        </div>
        <button
          type="button"
          onClick={() => setOverlayVisible(!overlayVisible)}
          aria-label={overlayVisible ? "隐藏切片叠加" : "显示切片叠加"}
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded text-[var(--text-dim)] hover:bg-white/[0.08] hover:text-[var(--text)]"
        >
          {overlayVisible ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5 opacity-50" />}
        </button>
      </div>
    </div>
  );
}

export function MedicalCasesTab() {
  const cases = useMedicalStore((s) => s.cases);
  const activeCaseId = useMedicalStore((s) => s.activeCaseId);
  const loading = useMedicalStore((s) => s.loading);
  const loadCases = useMedicalStore((s) => s.loadCases);
  const selectCase = useMedicalStore((s) => s.selectCase);

  return (
    <div className="flex h-full flex-col overflow-y-auto px-2.5 py-2 text-[12px]">
      <div className="mb-1.5 flex items-center justify-between px-2">
        <span className="text-[10.5px] font-medium text-[var(--text-dim)]">已同步病例</span>
        <button
          type="button"
          onClick={() => void loadCases(true)}
          disabled={loading}
          title="刷新病例列表"
          className="flex h-6 w-6 items-center justify-center rounded text-[var(--text-dim)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)] disabled:opacity-40"
        >
          <RefreshCw className={`h-3 w-3 ${loading ? "animate-spin" : ""}`} />
        </button>
      </div>

      {cases.length === 0 ? (
        <div className="px-2 py-3 text-[11.5px] leading-relaxed text-[var(--text-dim)]">
          本地工作区暂无医学展示包。请先从远端 Compute Target 导出并同步至工作区{" "}
          <code className="font-mono text-[var(--text-muted)]">medical/</code> 目录。
        </div>
      ) : (
        <div className="space-y-1">
          {cases.map((c) => {
            const active = c.caseId === activeCaseId;
            return (
              <button
                key={c.caseId}
                type="button"
                onClick={() => void selectCase(c.caseId)}
                className={`flex w-full flex-col items-start gap-0.5 rounded-lg px-2.5 py-2 text-left transition-colors ${
                  active
                    ? "bg-[var(--bg-selected)] text-[var(--text)]"
                    : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)]"
                }`}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="truncate font-mono text-[11.5px] font-medium">{c.caseId}</span>
                  <span className="shrink-0 font-mono text-[9.5px] text-[var(--text-dim)]">
                    {c.visitCount} 次访视
                  </span>
                </div>
                <div className="line-clamp-1 text-[11px] text-[var(--text-dim)]">{c.title}</div>
                <div className="text-[10px] text-[var(--text-dim)] opacity-80">
                  {c.modality} · {c.usageRestriction}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
