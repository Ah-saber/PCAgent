"use client";

import { useState } from "react";
import * as Collapsible from "@radix-ui/react-collapsible";
import { ChevronDown, ChevronRight, Eye, EyeOff, RotateCcw } from "lucide-react";
import type { MedicalCaseManifest, MedicalProvenance, MedicalVisit } from "@/lib/medical/types";
import { useMedicalStore } from "@/lib/medical/medical-store";

function provenanceTone(p: MedicalProvenance): string {
  switch (p) {
    case "measured":
      return "text-emerald-300/75";
    case "optimized":
      return "text-[var(--accent)]/85";
    case "prior":
      return "text-[var(--text-dim)]";
    case "predicted":
      return "text-violet-300/75";
  }
}

function fmtNum(v: number): string {
  if (Math.abs(v) >= 100) return v.toFixed(1).replace(/\.0$/, "");
  if (Math.abs(v) >= 1) return v.toFixed(3).replace(/0+$/, "").replace(/\.$/, "");
  return v.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function Section({
  title,
  defaultOpen = true,
  action,
  children,
}: {
  title: string;
  defaultOpen?: boolean;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <Collapsible.Root open={open} onOpenChange={setOpen} className="border-b border-[var(--border)]">
      <div className="flex h-9 items-center justify-between px-3.5">
        <Collapsible.Trigger className="flex min-w-0 flex-1 items-center gap-1 text-left text-[11.5px] font-medium text-[var(--text-muted)] transition-colors hover:text-[var(--text)]">
          {open ? <ChevronDown className="h-3 w-3 opacity-60" /> : <ChevronRight className="h-3 w-3 opacity-60" />}
          <span className="truncate">{title}</span>
        </Collapsible.Trigger>
        {action}
      </div>
      <Collapsible.Content className="px-3.5 pb-3.5 pt-0.5">{children}</Collapsible.Content>
    </Collapsible.Root>
  );
}

export interface MedicalInspectorProps {
  manifest: MedicalCaseManifest | null;
  visit: MedicalVisit | null;
}

export function MedicalInspector({ manifest, visit }: MedicalInspectorProps) {
  const overlayVisible = useMedicalStore((s) => s.overlayVisible);
  const setOverlayVisible = useMedicalStore((s) => s.setOverlayVisible);
  const overlayOpacity = useMedicalStore((s) => s.overlayOpacity);
  const setOverlayOpacity = useMedicalStore((s) => s.setOverlayOpacity);
  const sliceContrast = useMedicalStore((s) => s.sliceContrast);
  const setSliceContrast = useMedicalStore((s) => s.setSliceContrast);
  const layerOverrides = useMedicalStore((s) => s.layerOverrides);
  const setLayerOverride = useMedicalStore((s) => s.setLayerOverride);
  const resetViewSettings = useMedicalStore((s) => s.resetViewSettings);

  if (!manifest || !visit) {
    return (
      <aside className="flex h-full w-full min-w-0 flex-col items-center justify-center bg-[var(--bg)] px-4 text-center text-[11.5px] text-[var(--text-dim)]">
        未加载医学病例
      </aside>
    );
  }

  return (
    <aside className="flex h-full w-full min-w-0 flex-col overflow-y-auto overflow-x-hidden bg-[var(--bg)] text-[var(--text)]">
      {/* Header aligned to 48px Studio top bar, no duplicate caseId or colored pill */}
      <div className="flex h-12 shrink-0 flex-col justify-center border-b border-[var(--border)] px-3.5">
        <div className="truncate text-[12.5px] font-semibold leading-tight text-[var(--text)]">
          {manifest.title}
        </div>
        <div className="mt-0.5 truncate text-[10.5px] text-[var(--text-dim)]">
          {manifest.modality}
          {manifest.volumeShape ? ` · ${manifest.volumeShape.join("×")}` : ""}
        </div>
      </div>

      {/* Quiet borderless metrics row */}
      <div className="grid grid-cols-2 gap-3 border-b border-[var(--border)] px-3.5 py-3">
        <div>
          <div className="text-[10px] text-[var(--text-dim)]">增强病灶 ROI</div>
          <div className="mt-0.5 font-mono text-[13px] font-medium tabular-nums text-[var(--text)]">
            {typeof visit.roiVolumeCm3 === "number" ? `${visit.roiVolumeCm3.toFixed(1)}` : "—"}
            <span className="ml-1 text-[10px] font-normal text-[var(--text-dim)]">cm³</span>
          </div>
        </div>
        <div>
          <div className="text-[10px] text-[var(--text-dim)]">肿瘤细胞计数</div>
          <div className="mt-0.5 font-mono text-[13px] font-medium tabular-nums text-[var(--text)]">
            {typeof visit.measuredTccBillion === "number" ? visit.measuredTccBillion.toFixed(1) : "—"}
            <span className="ml-1 text-[10px] font-normal text-[var(--text-dim)]">×10⁹</span>
          </div>
        </div>
      </div>

      {/* Flat Spline-style display & layer rows (no nested bordered boxes) */}
      <Section
        title="显示与图层"
        action={
          <button
            type="button"
            onClick={resetViewSettings}
            title="重置视图默认设置"
            aria-label="重置视图默认设置"
            className="flex h-6 w-6 items-center justify-center rounded-md text-[var(--text-dim)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
          >
            <RotateCcw className="h-3 w-3" />
          </button>
        }
      >
        <div className="space-y-3 text-[11.5px]">
          <div className="space-y-2">
            <div className="flex items-center gap-2">
              <span className="w-[62px] shrink-0 text-[var(--text-muted)]">热图叠加</span>
              <input
                type="range"
                min={0}
                max={1}
                step={0.02}
                value={overlayOpacity}
                disabled={!overlayVisible}
                onChange={(e) => setOverlayOpacity(Number(e.target.value))}
                aria-label="热图叠加透明度"
                className="med-range h-1 min-w-0 flex-1 cursor-pointer disabled:opacity-30"
              />
              <span className="w-7 text-right font-mono text-[10px] tabular-nums text-[var(--text-dim)]">
                {Math.round(overlayOpacity * 100)}%
              </span>
              <button
                type="button"
                aria-pressed={overlayVisible}
                onClick={() => setOverlayVisible(!overlayVisible)}
                aria-label={overlayVisible ? "隐藏热图叠加" : "显示热图叠加"}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-dim)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
              >
                {overlayVisible ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5 opacity-50" />}
              </button>
            </div>
            <div className="flex items-center gap-2">
              <span className="w-[62px] shrink-0 text-[var(--text-muted)]">影像对比</span>
              <input
                type="range"
                min={0.7}
                max={1.7}
                step={0.02}
                value={sliceContrast}
                onChange={(e) => setSliceContrast(Number(e.target.value))}
                aria-label="影像对比度"
                className="med-range h-1 min-w-0 flex-1 cursor-pointer"
              />
              <span className="w-7 text-right font-mono text-[10px] tabular-nums text-[var(--text-dim)]">
                {Math.round(sliceContrast * 100)}%
              </span>
              <span className="w-5 shrink-0" />
            </div>
          </div>

          <div className="h-px bg-[var(--border)]" />

          <div className="space-y-2">
            {visit.meshes.map((layer) => {
              const ov = layerOverrides[layer.id];
              const visible = ov?.visible ?? layer.visible;
              const opacity = ov?.opacity ?? layer.opacity;
              const shortLabel =
                layer.role === "anatomy"
                  ? "脑部壳层"
                  : layer.role === "tumor_roi"
                    ? "病灶 ROI"
                    : layer.role === "tumor_pred"
                      ? "PDE 预测"
                      : layer.name;
              return (
                <div key={layer.id} className="flex items-center gap-2">
                  <div className="flex w-[68px] shrink-0 items-center gap-1.5" title={layer.name}>
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: layer.color, opacity: visible ? 1 : 0.3 }}
                    />
                    <span className={`truncate text-[11px] ${visible ? "text-[var(--text-muted)]" : "text-[var(--text-dim)] opacity-60"}`}>
                      {shortLabel}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0.04}
                    max={1}
                    step={0.02}
                    value={opacity}
                    disabled={!visible}
                    onChange={(e) => setLayerOverride(layer.id, { opacity: Number(e.target.value) })}
                    aria-label={`${layer.name} 不透明度`}
                    className="med-range h-1 min-w-0 flex-1 cursor-pointer disabled:opacity-30"
                  />
                  <span className="w-7 text-right font-mono text-[10px] tabular-nums text-[var(--text-dim)]">
                    {Math.round(opacity * 100)}%
                  </span>
                  <button
                    type="button"
                    onClick={() => setLayerOverride(layer.id, { visible: !visible })}
                    aria-label={visible ? `隐藏 ${layer.name}` : `显示 ${layer.name}`}
                    className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-[var(--text-dim)] hover:bg-[var(--bg-hover)] hover:text-[var(--text)]"
                  >
                    {visible ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5 opacity-50" />}
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      </Section>

      {/* Flat borderless parameters & provenance table */}
      <Section title="参数与溯源">
        <div className="space-y-2.5">
          {manifest.parameters.map((param) => {
            const hasShift =
              typeof param.priorValue === "number" && Math.abs(param.priorValue - param.value) > 1e-9;
            return (
              <div key={param.key} className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate text-[11.5px] leading-snug text-[var(--text-muted)]" title={param.label}>
                    {param.label}
                  </div>
                  <div className="flex items-center gap-1.5 font-mono text-[9.5px] leading-tight">
                    <span className={provenanceTone(param.provenance)}>{param.provenance}</span>
                    {hasShift && (
                      <span className="text-[var(--text-dim)]">· 先验 {fmtNum(param.priorValue!)}</span>
                    )}
                  </div>
                </div>
                <div className="shrink-0 text-right font-mono text-[11.5px] leading-snug tabular-nums text-[var(--text)]">
                  {fmtNum(param.value)}
                  {param.unit && <span className="ml-0.5 text-[9.5px] text-[var(--text-dim)]">{param.unit}</span>}
                </div>
              </div>
            );
          })}
          {manifest.parameters.length === 0 && (
            <div className="text-[11px] text-[var(--text-dim)]">暂无参数记录</div>
          )}
        </div>
      </Section>

      {/* Collapsed-by-default case provenance & license metadata */}
      <Section title="来源与许可" defaultOpen={false}>
        <dl className="space-y-1.5 text-[10.5px]">
          <div className="flex justify-between gap-2">
            <dt className="text-[var(--text-dim)]">病例编号</dt>
            <dd className="font-mono text-[var(--text-muted)]">{manifest.caseId}</dd>
          </div>
          {manifest.spacingMm && (
            <div className="flex justify-between gap-2">
              <dt className="text-[var(--text-dim)]">体素间距</dt>
              <dd className="font-mono tabular-nums text-[var(--text-muted)]">{manifest.spacingMm.join("×")} mm</dd>
            </div>
          )}
          {manifest.solver && (
            <div className="flex justify-between gap-2">
              <dt className="text-[var(--text-dim)]">求解器</dt>
              <dd className="truncate text-right text-[var(--text-muted)]" title={manifest.solver}>{manifest.solver}</dd>
            </div>
          )}
          <div className="pt-1 text-[10px] leading-relaxed text-[var(--text-dim)]">
            {manifest.license.spdxOrName}（{manifest.license.usageRestriction}）。外部隔离运行，仅限学术非商用。
          </div>
        </dl>
      </Section>
    </aside>
  );
}
