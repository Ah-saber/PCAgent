"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Vec3Tuple } from "@/lib/studio/studio-store";

export interface ScrubNumberInputProps {
  label?: string;
  labelColor?: string;
  value: number;
  step?: number;
  min?: number;
  max?: number;
  precision?: number;
  unit?: string;
  disabled?: boolean;
  className?: string;
  onDragStart?: () => void;
  onChange: (val: number) => void;
  onCommit?: (val: number) => void;
}

function clampAndRound(val: number, min?: number, max?: number, precision = 2): number {
  let next = Number.isFinite(val) ? val : 0;
  if (typeof min === "number") next = Math.max(min, next);
  if (typeof max === "number") next = Math.min(max, next);
  const factor = Math.pow(10, precision);
  const rounded = Math.round(next * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function ScrubNumberInput({
  label,
  labelColor = "text-zinc-400",
  value,
  step = 0.05,
  min,
  max,
  precision = 2,
  unit,
  disabled = false,
  className = "",
  onDragStart,
  onChange,
  onCommit,
}: ScrubNumberInputProps) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [scrubbing, setScrubbing] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startX: number;
    startValue: number;
    latestValue: number;
    moved: boolean;
    startedFromValue: boolean;
  } | null>(null);

  useEffect(() => {
    if (editing && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [editing]);

  const enterEditMode = useCallback(() => {
    if (disabled) return;
    setDraft(clampAndRound(value, min, max, precision).toFixed(precision));
    setEditing(true);
  }, [disabled, max, min, precision, value]);

  const commitTextEdit = useCallback(() => {
    setEditing(false);
    const parsed = Number.parseFloat(draft.replace(/,/g, ".").trim());
    if (!Number.isFinite(parsed)) return;
    const next = clampAndRound(parsed, min, max, precision);
    if (next !== value) {
      onChange(next);
      onCommit?.(next);
    }
  }, [draft, max, min, onChange, onCommit, precision, value]);

  const handlePointerDown = useCallback(
    (e: React.PointerEvent<HTMLElement>, startedFromValue: boolean) => {
      if (disabled || e.button !== 0 || editing) return;
      e.preventDefault();
      e.currentTarget.setPointerCapture(e.pointerId);
      dragStateRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startValue: value,
        latestValue: value,
        moved: false,
        startedFromValue,
      };
      setScrubbing(true);
    },
    [disabled, editing, value],
  );

  const handlePointerMove = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const ds = dragStateRef.current;
      if (!ds || ds.pointerId !== e.pointerId) return;
      const dx = e.clientX - ds.startX;
      if (!ds.moved && Math.abs(dx) < 3) return;

      if (!ds.moved) {
        ds.moved = true;
        onDragStart?.();
      }

      const multiplier = e.shiftKey ? 0.1 : e.altKey ? 10 : 1;
      // 4px per step feels crisp and controllable for 3D transforms
      const delta = (dx / 4) * step * multiplier;
      const next = clampAndRound(ds.startValue + delta, min, max, precision);
      if (next !== ds.latestValue) {
        ds.latestValue = next;
        onChange(next);
      }
    },
    [max, min, onChange, onDragStart, precision, step],
  );

  const handlePointerUp = useCallback(
    (e: React.PointerEvent<HTMLElement>) => {
      const ds = dragStateRef.current;
      if (!ds || ds.pointerId !== e.pointerId) return;
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
      dragStateRef.current = null;
      setScrubbing(false);

      if (ds.moved) {
        onCommit?.(ds.latestValue);
      } else if (ds.startedFromValue) {
        enterEditMode();
      }
    },
    [enterEditMode, onCommit],
  );

  const handlePointerCancel = useCallback((e: React.PointerEvent<HTMLElement>) => {
    const ds = dragStateRef.current;
    if (!ds || ds.pointerId !== e.pointerId) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    dragStateRef.current = null;
    setScrubbing(false);
  }, []);

  const formatted = clampAndRound(value, min, max, precision).toFixed(precision);

  return (
    <div
      className={`group flex h-[26px] min-w-0 items-center overflow-hidden rounded-md border transition-colors ${
        editing || scrubbing
          ? "border-[#4f8cff]/60 bg-[#191b23]"
          : "border-white/[0.08] bg-[#14151a] hover:border-white/[0.14] hover:bg-[#181920]"
      } ${disabled ? "opacity-45 pointer-events-none" : ""} ${className}`}
    >
      {label ? (
        <span
          role="presentation"
          title="左右拖动微调（Shift 0.1× / Alt 10×）"
          onPointerDown={(e) => handlePointerDown(e, false)}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          className={`flex h-full shrink-0 cursor-ew-resize select-none items-center justify-center border-r border-white/[0.06] bg-white/[0.02] px-1 text-[10px] font-semibold tracking-wide ${labelColor}`}
        >
          {label}
        </span>
      ) : null}

      {editing ? (
        <input
          ref={inputRef}
          type="text"
          inputMode="decimal"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={commitTextEdit}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              commitTextEdit();
            } else if (e.key === "Escape") {
              e.preventDefault();
              setEditing(false);
            }
          }}
          className="h-full w-full min-w-0 bg-transparent px-1.5 text-right font-mono text-[11.5px] tabular-nums text-zinc-100 outline-none"
        />
      ) : (
        <div
          role="spinbutton"
          aria-label={label ?? "numeric value"}
          aria-valuenow={value}
          tabIndex={disabled ? -1 : 0}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              enterEditMode();
            } else if (e.key === "ArrowUp" || e.key === "ArrowRight") {
              e.preventDefault();
              const mult = e.shiftKey ? 0.1 : e.altKey ? 10 : 1;
              const next = clampAndRound(value + step * mult, min, max, precision);
              onDragStart?.();
              onChange(next);
              onCommit?.(next);
            } else if (e.key === "ArrowDown" || e.key === "ArrowLeft") {
              e.preventDefault();
              const mult = e.shiftKey ? 0.1 : e.altKey ? 10 : 1;
              const next = clampAndRound(value - step * mult, min, max, precision);
              onDragStart?.();
              onChange(next);
              onCommit?.(next);
            }
          }}
          onPointerDown={(e) => handlePointerDown(e, true)}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          className="flex h-full min-w-0 flex-1 cursor-ew-resize select-none items-center justify-end gap-0.5 px-1 font-mono text-[11px] tabular-nums text-zinc-200 outline-none"
        >
          <span className="truncate">{formatted}</span>
          {unit ? <span className="shrink-0 text-[10px] text-zinc-500">{unit}</span> : null}
        </div>
      )}
    </div>
  );
}

export interface Vec3InputProps {
  value: Vec3Tuple;
  step?: number;
  min?: number;
  max?: number;
  precision?: number;
  unit?: string;
  disabled?: boolean;
  onDragStart?: () => void;
  onChange: (next: Vec3Tuple) => void;
  onCommit?: (next: Vec3Tuple) => void;
}

const AXES: Array<{ index: 0 | 1 | 2; label: string; color: string }> = [
  { index: 0, label: "X", color: "text-rose-400" },
  { index: 1, label: "Y", color: "text-emerald-400" },
  { index: 2, label: "Z", color: "text-sky-400" },
];

export function Vec3Input({
  value,
  step = 0.05,
  min,
  max,
  precision = 2,
  unit,
  disabled = false,
  onDragStart,
  onChange,
  onCommit,
}: Vec3InputProps) {
  return (
    <div className="grid min-w-0 grid-cols-3 gap-1">
      {AXES.map((axis) => (
        <ScrubNumberInput
          key={axis.label}
          label={axis.label}
          labelColor={axis.color}
          value={value[axis.index]}
          step={step}
          min={min}
          max={max}
          precision={precision}
          unit={unit}
          disabled={disabled}
          onDragStart={onDragStart}
          onChange={(v) => {
            const next: Vec3Tuple = [value[0], value[1], value[2]];
            next[axis.index] = v;
            onChange(next);
          }}
          onCommit={(v) => {
            const next: Vec3Tuple = [value[0], value[1], value[2]];
            next[axis.index] = v;
            onCommit?.(next);
          }}
        />
      ))}
    </div>
  );
}
