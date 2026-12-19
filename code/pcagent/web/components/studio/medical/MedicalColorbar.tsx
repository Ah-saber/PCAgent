"use client";

import type { MedicalScalarField } from "@/lib/medical/types";

const PALETTE_GRADIENTS: Record<MedicalScalarField["palette"], string> = {
  inferno:
    "linear-gradient(to top, #000004 0%, #1b0c41 18%, #4a0c6b 36%, #781c6d 50%, #a52c60 62%, #cf4446 74%, #ed6925 84%, #fb9b06 92%, #f7d13d 97%, #fcffa4 100%)",
  viridis:
    "linear-gradient(to top, #440154 0%, #414487 25%, #2a788e 50%, #22a884 75%, #7ad151 90%, #fde725 100%)",
  plasma:
    "linear-gradient(to top, #0d0887 0%, #6a00a8 25%, #b12a90 50%, #e16462 75%, #fca636 90%, #f0f921 100%)",
  coolwarm:
    "linear-gradient(to top, #3b4cc0 0%, #7b9ff9 25%, #dddcdc 50%, #f2a07b 75%, #b40426 100%)",
};

export interface MedicalColorbarProps {
  scalarField?: MedicalScalarField;
  className?: string;
}

export function MedicalColorbar({ scalarField, className = "" }: MedicalColorbarProps) {
  if (!scalarField) return null;
  const fmt = (v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1));

  return (
    <div
      className={`pointer-events-none flex flex-col items-end gap-1 text-[9.5px] text-[var(--text-dim)] [text-shadow:0_1px_2px_rgba(0,0,0,0.85)] ${className}`}
      aria-label={`标量场色条：${scalarField.name}`}
    >
      <span className="font-mono leading-none">{scalarField.unit || scalarField.name}</span>
      <div className="flex items-stretch gap-1">
        <div className="flex h-16 flex-col justify-between text-right font-mono text-[9px] leading-none tabular-nums">
          <span>{fmt(scalarField.max)}</span>
          <span>{fmt(scalarField.min)}</span>
        </div>
        <div
          className="h-16 w-1.5 rounded-full opacity-90"
          style={{ background: PALETTE_GRADIENTS[scalarField.palette] ?? PALETTE_GRADIENTS.inferno }}
        />
      </div>
    </div>
  );
}
