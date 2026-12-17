"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BoxSelect,
  Camera,
  Crosshair,
  MoveUpRight,
  Paperclip,
  RotateCcw,
  Send,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { selectionChip } from "@/lib/studio/selection-context";
import type { StudioSelectionChip } from "../../../core/src/types";
import {
  useStudioStore,
  type StudioSceneNode,
  type StudioSelectionPayload,
} from "../../lib/studio/studio-store";
import {
  StudioSceneController,
  type StudioPickResult,
  type StudioSceneSyncState,
  type ViewportAnnotationArrow,
} from "../../lib/studio/scene-controller";
import {
  normalizeScreenRect,
  type FrustumHitResult,
  type NormalizedScreenRect,
} from "../../lib/studio/frustum-select";

export interface StudioViewportProps {
  onSendSelectionToAgent: (payload: StudioSelectionPayload) => void;
}

interface MarqueeSession {
  phase: "drawing" | "locked";
  rect: NormalizedScreenRect;
  hits: FrustumHitResult[];
  arrows: ViewportAnnotationArrow[];
  draftArrow: ViewportAnnotationArrow | null;
}

function fmtVec3(v: [number, number, number]): string {
  return `(${v[0].toFixed(2)}, ${v[1].toFixed(2)}, ${v[2].toFixed(2)})`;
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest("[contenteditable='true']"));
}

function buildMarqueeChips(
  hits: FrustumHitResult[],
  rect: NormalizedScreenRect,
  arrows: ViewportAnnotationArrow[],
  nodesById: Map<string, StudioSceneNode>,
): StudioSelectionChip[] {
  const norm = normalizeScreenRect(rect);
  const region = `框选范围从视口左上角起算，横向 ${Math.round(norm.x0 * 100)}%–${Math.round(norm.x1 * 100)}%，纵向 ${Math.round(norm.y0 * 100)}%–${Math.round(norm.y1 * 100)}%`;
  const note = arrows.length ? `图中有 ${arrows.length} 处箭头标注` : "";
  if (!hits.length) {
    return [{
      id: `chip_box_region_${Date.now()}`, kind: "box_select", label: "视口区域",
      summary: "框内未识别到独立网格", contextPrompt: [region, note].filter(Boolean).join("。"),
    }];
  }
  return hits.map((hit, index) => {
    const node = nodesById.get(hit.nodeId);
    const details = [
      node && selectionChip(node).contextPrompt,
      !index && region,
      !index && note,
      `对象的三维范围 ${fmtVec3(hit.bboxMin)} 至 ${fmtVec3(hit.bboxMax)}`,
      hit.matchedBboxMin && hit.matchedBboxMax &&
        `框内部分的三维范围 ${fmtVec3(hit.matchedBboxMin)} 至 ${fmtVec3(hit.matchedBboxMax)}`,
    ];
    return {
      id: `chip_box_${hit.nodeId}_${Date.now()}`,
      label: hit.name, nodeId: hit.nodeId, kind: "box_select", objectName: hit.name,
      summary: hit.matchedVertices && hit.totalVertices
        ? `框选的 ${node?.primitiveType ?? hit.kind} 对象，共 ${hit.totalVertices} 个顶点，框内有 ${hit.matchedVertices} 个`
        : `框选的 ${node?.primitiveType ?? hit.kind} 对象`,
      contextPrompt: details.filter(Boolean).join("。"),
    };
  });
}

function extractSyncState(): StudioSceneSyncState {
  const s = useStudioStore.getState();
  return {
    nodes: s.nodes,
    selectedIds: s.selectedIds,
    tool: s.tool,
    mode: s.mode,
    background: s.background,
    showGrid: s.showGrid,
    wireframeAll: s.wireframeAll,
    timeline: s.timeline,
  };
}

export function StudioViewport({ onSendSelectionToAgent }: StudioViewportProps) {
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const canvasHostRef = useRef<HTMLDivElement | null>(null);
  const controllerRef = useRef<StudioSceneController | null>(null);
  const pointerDownRef = useRef<{ x: number; y: number; button: number } | null>(null);
  const marqueeInputRef = useRef<HTMLInputElement | null>(null);
  const quickEditInputRef = useRef<HTMLInputElement | null>(null);

  const tool = useStudioStore((s) => s.tool);
  const mode = useStudioStore((s) => s.mode);
  const nodes = useStudioStore((s) => s.nodes);
  const selectedIds = useStudioStore((s) => s.selectedIds);

  const [lastPick, setLastPick] = useState<StudioPickResult | null>(null);
  const [marquee, setMarquee] = useState<MarqueeSession | null>(null);
  const [arrowMode, setArrowMode] = useState(false);
  const [marqueePrompt, setMarqueePrompt] = useState("");
  const [attachView, setAttachView] = useState(false);
  const [quickEditOpen, setQuickEditOpen] = useState(false);
  const [quickEditPrompt, setQuickEditPrompt] = useState("");
  const [busyCapture, setBusyCapture] = useState(false);
  const [viewportSize, setViewportSize] = useState({ width: 960, height: 600 });

  const nodesById = useMemo(() => {
    const map = new Map<string, StudioSceneNode>();
    for (const n of nodes) map.set(n.id, n);
    return map;
  }, [nodes]);

  const selectedNodes = useMemo(
    () => selectedIds.map((id) => nodesById.get(id)).filter((n): n is StudioSceneNode => Boolean(n)),
    [selectedIds, nodesById],
  );

  // Close quick-edit input if selection clears
  useEffect(() => {
    if (selectedNodes.length === 0) {
      setQuickEditOpen(false);
      setQuickEditPrompt("");
    }
  }, [selectedNodes.length]);

  // Clear marquee if user switches away from box_select tool
  useEffect(() => {
    if (tool !== "box_select") {
      setMarquee(null);
      setArrowMode(false);
      setMarqueePrompt("");
    }
    controllerRef.current?.setOrbitEnabled(tool !== "box_select");
  }, [tool]);

  // Track container dimensions for smart popover clamping
  useEffect(() => {
    const el = wrapperRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = () => {
      setViewportSize({
        width: Math.max(1, el.clientWidth),
        height: Math.max(1, el.clientHeight),
      });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Mount imperative Three.js controller and subscribe directly to Zustand store
  useEffect(() => {
    const container = canvasHostRef.current;
    if (!container) return;

    const controller = new StudioSceneController({
      container,
      onSelectNodes: (ids) => {
        useStudioStore.getState().selectNodes(ids);
      },
      onTransformChange: (nodeId, patch) => {
        useStudioStore.getState().updateNodeTransform(nodeId, patch, false);
      },
      onTransformCommit: (nodeId, finalPatch, previousPatch) => {
        const store = useStudioStore.getState();
        if (previousPatch) {
          // Restore pre-drag transform briefly so pushSnapshot captures the true before-state
          store.updateNodeTransform(nodeId, previousPatch, false);
        }
        store.updateNodeTransform(nodeId, finalPatch, true);
      },
      onTimelineUpdate: (patch) => {
        useStudioStore.getState().setTimelineState(patch);
      },
      onMeshStats: (nodeId, stats, material) => {
        useStudioStore.getState().updateNodeMeshStats(nodeId, stats, material);
      },
      onStatus: (msg) => {
        useStudioStore.getState().setStatusBanner(msg);
      },
    });

    controllerRef.current = controller;
    controller.syncFromState(extractSyncState());
    controller.setOrbitEnabled(useStudioStore.getState().tool !== "box_select");

    const unsubscribe = useStudioStore.subscribe((state, prev) => {
      if (
        state.nodes !== prev.nodes ||
        state.selectedIds !== prev.selectedIds ||
        state.tool !== prev.tool ||
        state.mode !== prev.mode ||
        state.background !== prev.background ||
        state.showGrid !== prev.showGrid ||
        state.wireframeAll !== prev.wireframeAll ||
        state.timeline !== prev.timeline
      ) {
        controller.syncFromState({
          nodes: state.nodes,
          selectedIds: state.selectedIds,
          tool: state.tool,
          mode: state.mode,
          background: state.background,
          showGrid: state.showGrid,
          wireframeAll: state.wireframeAll,
          timeline: state.timeline,
        });
      }
    });

    useStudioStore.getState().setViewportActions({
      focusObject: (nodeId?: string) => controller.focusObject(nodeId),
      resetCamera: () => controller.resetCamera(),
      setCameraPreset: (preset) => controller.setCameraPreset(preset),
      exportGlb: async () => {
        const store = useStudioStore.getState();
        try {
          store.setStatusBanner("正在导出 GLB 场景…");
          const blob = await controller.exportGlb();
          const url = URL.createObjectURL(blob);
          const a = document.createElement("a");
          a.href = url;
          a.download = "pcagent-scene.glb";
          document.body.appendChild(a);
          a.click();
          document.body.removeChild(a);
          URL.revokeObjectURL(url);
          store.setStatusBanner("已导出 pcagent-scene.glb");
          window.setTimeout(() => {
            if (useStudioStore.getState().statusBanner === "已导出 pcagent-scene.glb") {
              useStudioStore.getState().setStatusBanner(null);
            }
          }, 2500);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          store.setStatusBanner(`导出 GLB 失败：${msg}`);
        }
      },
      captureViewportPng: async (label?: string) => {
        const file = await controller.captureAnnotatedCrop(null);
        if (!file || !label) return file;
        const safe = label.replace(/[^a-zA-Z0-9_-]+/g, "_").slice(0, 40) || "viewport";
        return new File([file], `${safe}.png`, { type: "image/png" });
      },
    });

    return () => {
      unsubscribe();
      useStudioStore.getState().setViewportActions(null);
      controller.dispose();
      controllerRef.current = null;
    };
  }, []);

  // Auto-focus marquee input when marquee locks
  useEffect(() => {
    if (marquee?.phase === "locked") {
      window.setTimeout(() => {
        marqueeInputRef.current?.focus();
      }, 30);
    }
  }, [marquee?.phase]);

  // Auto-focus quick-edit input when opened
  useEffect(() => {
    if (quickEditOpen) {
      window.setTimeout(() => {
        quickEditInputRef.current?.focus();
      }, 20);
    }
  }, [quickEditOpen]);

  const cancelMarquee = useCallback(() => {
    setMarquee(null);
    setArrowMode(false);
    setMarqueePrompt("");
    if (useStudioStore.getState().tool === "box_select") {
      useStudioStore.getState().setTool("select");
    }
  }, []);

  // Global Studio keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const store = useStudioStore.getState();

      if (e.defaultPrevented || store.overlayDrawer || store.mode === "code" || e.isComposing) return;
      // Always allow Escape to cancel active marquee even when typing in marquee prompt
      if (e.key === "Escape") {
        if (marquee) {
          e.preventDefault();
          cancelMarquee();
          return;
        }
        if (quickEditOpen) {
          e.preventDefault();
          setQuickEditOpen(false);
          return;
        }
        if (!isEditableElement(e.target)) {
          if (store.tool === "box_select") {
            store.setTool("select");
          } else if (store.selectedIds.length > 0) {
            store.clearSelection();
          }
        }
        return;
      }

      if (isEditableElement(e.target) || store.mode !== "edit") return;

      // Undo / Redo
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) {
          store.redo();
        } else {
          store.undo();
        }
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") {
        e.preventDefault();
        store.redo();
        return;
      }

      if (e.ctrlKey || e.metaKey || e.altKey) return;

      const key = e.key.toLowerCase();
      if (key === "q") {
        e.preventDefault();
        store.setTool("select");
      } else if (key === "b") {
        e.preventDefault();
        store.setTool("box_select");
      } else if (key === "w") {
        e.preventDefault();
        store.setTool("translate");
      } else if (key === "e") {
        e.preventDefault();
        store.setTool("rotate");
      } else if (key === "r") {
        e.preventDefault();
        store.setTool("scale");
      } else if (key === "f") {
        e.preventDefault();
        controllerRef.current?.focusObject(store.selectedIds[0]);
      } else if (e.key === "Delete" || e.key === "Backspace") {
        if (store.selectedIds.length > 0) {
          e.preventDefault();
          for (const id of [...store.selectedIds]) {
            store.removeNode(id);
          }
        }
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [marquee, quickEditOpen, cancelMarquee]);

  // Click-to-select pointer handlers on canvas host
  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (tool === "box_select" || mode !== "edit") return;
    const ctrl = controllerRef.current;
    if (!ctrl || e.target !== ctrl.getDomElement()) return;
    wrapperRef.current?.focus({ preventScroll: true });
    pointerDownRef.current = { x: e.clientX, y: e.clientY, button: e.button };
  };

  const handleCanvasPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (tool === "box_select" || mode !== "edit") return;
    const down = pointerDownRef.current;
    pointerDownRef.current = null;
    if (!down || down.button !== 0 || e.button !== 0) return;

    const ctrl = controllerRef.current;
    if (!ctrl || e.target !== ctrl.getDomElement()) return;
    if (ctrl.isGizmoActive()) return;

    const dist = Math.hypot(e.clientX - down.x, e.clientY - down.y);
    if (dist > 5) return; // Orbit/pan drag, not a click

    const hit = ctrl.pickAtClientPoint(e.clientX, e.clientY);
    const store = useStudioStore.getState();
    if (hit) {
      setLastPick(hit);
      if (e.shiftKey) {
        store.toggleSelectNode(hit.nodeId);
      } else {
        store.selectNodes([hit.nodeId]);
      }
    } else if (!e.shiftKey) {
      setLastPick(null);
      store.clearSelection();
    }
  };

  // Normalized coordinates helper for SVG box-select / arrow overlay
  const clientToNorm = useCallback((clientX: number, clientY: number): [number, number] => {
    const el = wrapperRef.current;
    if (!el) return [0, 0];
    const bounds = el.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (clientX - bounds.left) / Math.max(1, bounds.width)));
    const ny = Math.max(0, Math.min(1, (clientY - bounds.top) / Math.max(1, bounds.height)));
    return [nx, ny];
  }, []);

  const handleOverlayPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    const [nx, ny] = clientToNorm(e.clientX, e.clientY);

    if (marquee?.phase === "locked" && arrowMode) {
      setMarquee((prev) =>
        prev
          ? {
              ...prev,
              draftArrow: { x0: nx, y0: ny, x1: nx, y1: ny },
            }
          : prev,
      );
      return;
    }

    // Start new marquee selection box
    setArrowMode(false);
    setMarquee({
      phase: "drawing",
      rect: { x0: nx, y0: ny, x1: nx, y1: ny },
      hits: [],
      arrows: [],
      draftArrow: null,
    });
  };

  const handleOverlayPointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!marquee) return;
    const [nx, ny] = clientToNorm(e.clientX, e.clientY);

    if (marquee.phase === "drawing") {
      setMarquee((prev) =>
        prev ? { ...prev, rect: { ...prev.rect, x1: nx, y1: ny } } : prev,
      );
      return;
    }

    if (marquee.phase === "locked" && marquee.draftArrow) {
      setMarquee((prev) =>
        prev && prev.draftArrow
          ? { ...prev, draftArrow: { ...prev.draftArrow, x1: nx, y1: ny } }
          : prev,
      );
    }
  };

  const handleOverlayPointerUp = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!marquee) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const [nx, ny] = clientToNorm(e.clientX, e.clientY);

    if (marquee.phase === "locked" && marquee.draftArrow) {
      const arrow: ViewportAnnotationArrow = {
        ...marquee.draftArrow,
        x1: nx,
        y1: ny,
      };
      const pxDist = Math.hypot(
        (arrow.x1 - arrow.x0) * viewportSize.width,
        (arrow.y1 - arrow.y0) * viewportSize.height,
      );
      setMarquee((prev) =>
        prev
          ? {
              ...prev,
              arrows: pxDist >= 12 ? [...prev.arrows, arrow] : prev.arrows,
              draftArrow: null,
            }
          : prev,
      );
      return;
    }

    if (marquee.phase === "drawing") {
      const norm = normalizeScreenRect({ ...marquee.rect, x1: nx, y1: ny });
      const pxW = (norm.x1 - norm.x0) * viewportSize.width;
      const pxH = (norm.y1 - norm.y0) * viewportSize.height;
      if (pxW < 8 || pxH < 8) {
        setMarquee(null);
        return;
      }

      const hits = controllerRef.current?.boxSelectNormalized(norm) ?? [];
      if (hits.length > 0) {
        useStudioStore.getState().selectNodes(hits.map((h) => h.nodeId));
      } else {
        useStudioStore.getState().clearSelection();
      }
      setMarquee({
        phase: "locked",
        rect: norm,
        hits,
        arrows: [],
        draftArrow: null,
      });
    }
  };

  // Send single/multi clicked selection to Agent
  const sendSelectedObjects = useCallback(
    async (sendMode: "draft" | "send", customPrompt?: string) => {
      if (selectedNodes.length === 0 || busyCapture || (sendMode === "send" && !customPrompt?.trim())) return;
      setBusyCapture(true);
      try {
        const file = (sendMode === "draft" || attachView)
          ? await controllerRef.current?.captureAnnotatedCrop(null) : null;
        const chips = selectedNodes.map((node) => {
          const chip = selectionChip(node);
          if (lastPick?.nodeId === node.id) chip.contextPrompt += `。点击位置 ${fmtVec3(lastPick.point)}`;
          return chip;
        });
        const prompt = customPrompt?.trim() ?? "";
        onSendSelectionToAgent({
          prompt,
          images: file ? [file] : undefined,
          chips,
          mode: sendMode,
        });
        setQuickEditOpen(false);
        setQuickEditPrompt("");
      } finally {
        setBusyCapture(false);
      }
    },
    [selectedNodes, lastPick, busyCapture, attachView, onSendSelectionToAgent],
  );

  // Send marquee box-selection + arrows + crop PNG to Agent
  const sendMarqueeSelection = useCallback(
    async (sendMode: "draft" | "send") => {
      if (!marquee || marquee.phase !== "locked" || busyCapture) return;
      setBusyCapture(true);
      try {
        const file =
          (await controllerRef.current?.captureAnnotatedCrop(marquee.rect, marquee.arrows)) ?? null;
        const chips = buildMarqueeChips(marquee.hits, marquee.rect, marquee.arrows, nodesById);
        const trimmed = marqueePrompt.trim();
        const fallbackPrompt = "请解释图中框选的内容，并说明它在当前场景中的作用。";

        onSendSelectionToAgent({
          prompt: trimmed || (sendMode === "send" ? fallbackPrompt : ""),
          images: file ? [file] : undefined,
          chips,
          mode: sendMode,
        });
        cancelMarquee();
      } finally {
        setBusyCapture(false);
      }
    },
    [marquee, busyCapture, nodesById, marqueePrompt, onSendSelectionToAgent, cancelMarquee],
  );

  // Compute clamped popover screen position beside locked marquee box
  const popoverStyle = useMemo<React.CSSProperties>(() => {
    if (!marquee || marquee.phase !== "locked") return {};
    const norm = normalizeScreenRect(marquee.rect);
    const pad = 12;
    const { width: w, height: h } = viewportSize;
    const width = Math.min(340, w - 2 * pad);
    const right = norm.x1 * w + pad;
    const left = norm.x0 * w - width - pad;
    if (right + width + pad <= w || left >= pad) {
      const top = Math.max(pad, Math.min(norm.y0 * h, h - 220 - pad));
      return { width, left: right + width + pad <= w ? right : left, top, maxHeight: h - top - pad };
    }
    // In a narrow viewport anchor above or below, keeping the selected area visible.
    const center = (norm.x0 + norm.x1) * w / 2;
    const above = norm.y0 * h;
    const below = (1 - norm.y1) * h;
    const space = Math.max(above, below);
    const offset = space >= 195 ? h - space + pad : pad;
    return {
      width, left: Math.max(pad, Math.min(center - width / 2, w - width - pad)),
      maxHeight: h - offset - pad,
      ...(above > below ? { bottom: offset } : { top: offset }),
    };
  }, [marquee, viewportSize]);

  const normMarqueeRect = marquee ? normalizeScreenRect(marquee.rect) : null;
  const primarySelected = selectedNodes[0] ?? null;

  return (
    <div
      ref={wrapperRef}
      tabIndex={-1}
      aria-label="3D 视口"
      onDoubleClick={(e) => {
        const ctrl = controllerRef.current;
        if (!ctrl || e.target !== ctrl.getDomElement()) return;
        const hit = ctrl.pickAtClientPoint(e.clientX, e.clientY);
        if (hit) ctrl.focusObject(hit.nodeId);
      }}
      className="relative h-full w-full overflow-hidden select-none outline-none"
      onPointerDown={handleCanvasPointerDown}
      onPointerUp={handleCanvasPointerUp}
    >
      {/* WebGL Canvas + ViewportGizmo host */}
      <div ref={canvasHostRef} className="relative h-full w-full" />

      {tool === "box_select" && (
        <div className="pointer-events-none absolute inset-x-0 top-3 z-30 flex justify-center">
          <div className="pointer-events-auto flex items-center gap-2 rounded-lg border border-white/10 bg-[#222]/95 px-3 py-1.5 text-xs text-white shadow-lg">
            <BoxSelect size={14} />
            <span>{marquee?.phase !== "locked" ? "拖动框选，向 Agent 提问" : arrowMode ? "拖动添加箭头" : "已框选，可拖动重新选择"}</span>
            <button type="button" onClick={cancelMarquee} title="退出框选 (Esc)"><X size={14} /></button>
          </div>
        </div>
      )}

      {/* Box-Select & Annotation transparent SVG overlay */}
      {tool === "box_select" && (
        <svg
          className={`absolute inset-0 z-20 h-full w-full ${
            arrowMode ? "cursor-cell" : "cursor-crosshair"
          }`}
          onPointerDown={handleOverlayPointerDown}
          onPointerMove={handleOverlayPointerMove}
          onPointerUp={handleOverlayPointerUp}
        >
          <defs>
            <marker
              id="pcagent-arrow-head"
              markerWidth="10"
              markerHeight="8"
              refX="8.5"
              refY="4"
              orient="auto"
            >
              <polygon points="0 0, 10 4, 0 8" fill="#ef4444" stroke="#090a0f" strokeWidth="0.8" />
            </marker>
          </defs>

          {normMarqueeRect && (
            <g>
              {/* Subtle dim outside or clean blue dashed selection frame */}
              <rect
                x={`${normMarqueeRect.x0 * 100}%`}
                y={`${normMarqueeRect.y0 * 100}%`}
                width={`${Math.max(0.1, (normMarqueeRect.x1 - normMarqueeRect.x0) * 100)}%`}
                height={`${Math.max(0.1, (normMarqueeRect.y1 - normMarqueeRect.y0) * 100)}%`}
                fill="rgba(79, 140, 255, 0.12)"
                stroke="#4f8cff"
                strokeWidth="2"
                strokeDasharray="6 4"
                rx="4"
              />
              {/* Corner accent dots */}
              {[
                [normMarqueeRect.x0, normMarqueeRect.y0],
                [normMarqueeRect.x1, normMarqueeRect.y0],
                [normMarqueeRect.x0, normMarqueeRect.y1],
                [normMarqueeRect.x1, normMarqueeRect.y1],
              ].map(([cx, cy], i) => (
                <circle
                  key={i}
                  cx={`${cx * 100}%`}
                  cy={`${cy * 100}%`}
                  r="3.5"
                  fill="#93c5fd"
                  stroke="#131419"
                  strokeWidth="1.5"
                />
              ))}
            </g>
          )}

          {/* Drawn + active annotation arrows */}
          {marquee &&
            [...marquee.arrows, ...(marquee.draftArrow ? [marquee.draftArrow] : [])].map(
              (a, i) => (
                <g key={i}>
                  <line
                    x1={`${a.x0 * 100}%`}
                    y1={`${a.y0 * 100}%`}
                    x2={`${a.x1 * 100}%`}
                    y2={`${a.y1 * 100}%`}
                    stroke="rgba(9, 10, 15, 0.85)"
                    strokeWidth="5"
                    strokeLinecap="round"
                  />
                  <line
                    x1={`${a.x0 * 100}%`}
                    y1={`${a.y0 * 100}%`}
                    x2={`${a.x1 * 100}%`}
                    y2={`${a.y1 * 100}%`}
                    stroke="#f97316"
                    strokeWidth="2.6"
                    strokeLinecap="round"
                    markerEnd="url(#pcagent-arrow-head)"
                  />
                </g>
              ),
            )}
        </svg>
      )}

      {/* Floating Marquee Prompt Popover */}
      {marquee?.phase === "locked" && (
        <div
          style={popoverStyle}
          className="absolute z-30 flex max-h-[calc(100%-24px)] flex-col gap-2.5 overflow-y-auto rounded-xl border border-white/15 bg-[#18181c]/92 p-3 text-xs text-slate-100 shadow-2xl backdrop-blur-xl"
          onPointerDown={(e) => e.stopPropagation()}
        >
          <div className="flex items-start justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              {marquee.hits.length > 0 ? (
                marquee.hits.map((hit) => (
                  <span
                    key={hit.nodeId}
                    className="inline-flex max-w-full items-center gap-1 rounded-md border border-[#4f8cff]/40 bg-[#4f8cff]/15 px-1.5 py-0.5 font-mono text-[11px] text-blue-200"
                    title={
                      hit.matchedBboxMin && hit.matchedBboxMax
                        ? `框内三维范围 ${fmtVec3(hit.matchedBboxMin)} .. ${fmtVec3(hit.matchedBboxMax)}`
                        : `对象三维范围 ${fmtVec3(hit.bboxMin)} .. ${fmtVec3(hit.bboxMax)}`
                    }
                  >
                    <span className="max-w-40 truncate" title={nodesById.get(hit.nodeId)?.sourcePath}>↳ {hit.name}</span>
                    {hit.matchedVertices !== undefined && hit.matchedVertices > 0 && (
                      <span className="shrink-0 text-[10px] text-blue-300/80">
                        {hit.matchedVertices} 顶点
                      </span>
                    )}
                  </span>
                ))
              ) : (
                <span className="inline-flex items-center gap-1 rounded-md border border-white/15 bg-white/5 px-1.5 py-0.5 text-[11px] text-slate-300">
                  ↳ 视口框选区域（未命中实体网格）
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={cancelMarquee}
              className="rounded p-0.5 text-slate-400 transition hover:bg-white/10 hover:text-white"
              title="取消 (Esc)"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>

          {marquee.hits.slice(0, 2).map(({ nodeId }) => {
            const node = nodesById.get(nodeId);
            const path = node?.sourcePath || node?.runId;
            return path && <div key={nodeId} dir="rtl" title={path} className="truncate text-left text-[11px] text-zinc-400">{path}</div>;
          })}

          {/* Arrow annotation toggle */}
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => setArrowMode((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] font-medium transition ${
                arrowMode
                  ? "border-orange-400/60 bg-orange-500/20 text-orange-200"
                  : "border-white/10 bg-white/5 text-slate-300 hover:bg-white/10"
              }`}
            >
              <MoveUpRight className="h-3.5 w-3.5" />
              <span>{arrowMode ? "正在绘制箭头…" : "添加箭头标注"}</span>
              {marquee.arrows.length > 0 && (
                <span className="rounded bg-orange-500/30 px-1 text-[10px] text-orange-100">
                  {marquee.arrows.length}
                </span>
              )}
            </button>

            {marquee.arrows.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  setMarquee((prev) => (prev ? { ...prev, arrows: [], draftArrow: null } : prev))
                }
                className="inline-flex items-center gap-1 rounded px-1.5 py-1 text-[11px] text-slate-400 transition hover:bg-white/10 hover:text-slate-200"
              >
                <Trash2 className="h-3 w-3" />
                清除箭头
              </button>
            )}
          </div>

          {/* Prompt input */}
          <input
            ref={marqueeInputRef}
            type="text"
            value={marqueePrompt}
            onChange={(e) => setMarqueePrompt(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void sendMarqueeSelection("send");
              }
            }}
            placeholder="询问框选内容，或描述想做的修改…"
            className="w-full rounded-lg border border-white/12 bg-black/40 px-2.5 py-1.5 text-xs text-white placeholder-slate-400 outline-none transition focus:border-[#4f8cff]"
          />

          {/* Actions */}
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <button
              type="button"
              onClick={cancelMarquee}
              className="rounded-lg border border-white/10 px-2.5 py-1 text-[11px] text-slate-300 transition hover:bg-white/10"
            >
              取消
            </button>
            <button
              type="button"
              disabled={busyCapture}
              onClick={() => void sendMarqueeSelection("draft")}
              className="inline-flex items-center gap-1 rounded-lg border border-white/15 bg-white/8 px-2.5 py-1 text-[11px] font-medium text-slate-100 transition hover:bg-white/15 disabled:opacity-50"
            >
              <Paperclip className="h-3 w-3" />
              填入对话
            </button>
            <button
              type="button"
              disabled={busyCapture}
              onClick={() => void sendMarqueeSelection("send")}
              className="inline-flex items-center gap-1 rounded-lg bg-[#4f8cff] px-2.5 py-1 text-[11px] font-medium text-white shadow transition hover:bg-[#3d7af5] disabled:opacity-50"
            >
              <Send className="h-3 w-3" />
              发给 Agent
            </button>
          </div>
        </div>
      )}

      {/* Spline-style contextual selection pill cleanly floating above bottom camera presets */}
      {primarySelected && mode === "edit" && tool !== "box_select" && (
        <div
          className="studio-selection absolute bottom-4 left-1/2 z-20 flex max-w-[94%] -translate-x-1/2 flex-col items-center gap-2"
          onPointerDown={(e) => e.stopPropagation()}
        >
          {quickEditOpen && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void sendSelectedObjects("send", quickEditPrompt);
              }}
              className="flex w-[400px] max-w-full items-center gap-1.5 rounded-xl border border-[#4f8cff]/40 bg-[#18181c]/95 p-1.5 shadow-2xl backdrop-blur-xl"
            >
              <input
                ref={quickEditInputRef}
                type="text"
                value={quickEditPrompt}
                onChange={(e) => setQuickEditPrompt(e.target.value)}
                placeholder={`询问或修改 ${primarySelected.name}…`}
                className="min-w-0 flex-1 bg-transparent px-2 py-1 text-xs text-white placeholder-slate-400 outline-none"
              />
              <button
                type="button"
                title="附加视口截图"
                aria-pressed={attachView}
                onClick={() => setAttachView(!attachView)}
                className="rounded-md p-1.5 text-zinc-400 hover:bg-white/10 aria-pressed:bg-blue-500/20 aria-pressed:text-blue-300"
              >
                <Camera size={15} />
              </button>
              <button
                type="submit"
                title={attachView ? "发送问题、选中对象与视口截图" : "发送问题和选中对象"}
                disabled={busyCapture || !quickEditPrompt.trim()}
                className="inline-flex items-center gap-1 rounded-lg bg-[#4f8cff] px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-[#3d7af5] disabled:opacity-50"
              >
                <Send className="h-3 w-3" />
                发送
              </button>
              <button
                type="button"
                onClick={() => setQuickEditOpen(false)}
                className="rounded-md p-1 text-slate-400 transition hover:bg-white/10 hover:text-white"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </form>
          )}

          <div className="studio-selection-actions">
            <span className="inline-flex min-w-0 items-center gap-1">
              <span className="truncate" title={primarySelected.sourcePath ?? primarySelected.name}>↳ {primarySelected.name}</span>
              {selectedNodes.length > 1 && (
                <span className="text-[10px] text-blue-300">+{selectedNodes.length - 1}</span>
              )}
            </span>

            <span className="h-3.5 w-px shrink-0 bg-white/12" />

            <button
              type="button"
              disabled={busyCapture}
              onClick={() => void sendSelectedObjects("draft")}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] text-slate-200 transition hover:bg-white/10 disabled:opacity-50"
              title="将对象标签与视口截图附加到对话输入框"
            >
              <Paperclip className="h-3 w-3 shrink-0 text-blue-300" />
              <span>附加到对话</span>
            </button>

            <button
              type="button"
              disabled={busyCapture}
              onClick={() => { setAttachView(false); setQuickEditOpen((v) => !v); }}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-[#4f8cff]/90 px-2.5 py-0.5 text-[11px] font-medium text-white transition hover:bg-[#4f8cff] disabled:opacity-50"
              title="向 Agent 提问或直接修改选中对象"
            >
              <Sparkles className="h-3 w-3 shrink-0" />
              <span>问 Agent</span>
            </button>

            <button
              type="button"
              onClick={() => controllerRef.current?.focusObject(primarySelected.id)}
              className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] text-slate-300 transition hover:bg-white/10 hover:text-white"
              title="聚焦选中对象 (F)"
            >
              <Crosshair className="h-3 w-3 shrink-0" />
              <span>聚焦</span>
            </button>
          </div>
        </div>
      )}

      {tool !== "box_select" && <div
        className="studio-view-presets absolute bottom-3.5 left-3.5 z-20 flex items-center gap-0.5 rounded-full border border-white/10 bg-[#18181c]/80 p-1 text-[11px] text-slate-300 shadow-lg backdrop-blur-md"
        onPointerDown={(e) => e.stopPropagation()}
      >
        {(
          [
            { key: "perspective", label: "Persp" },
            { key: "front", label: "Front" },
            { key: "top", label: "Top" },
            { key: "right", label: "Right" },
          ] as const
        ).map((item) => (
          <button
            key={item.key}
            type="button"
            onClick={() => controllerRef.current?.setCameraPreset(item.key)}
            className="rounded-full px-2 py-0.5 font-medium transition hover:bg-white/12 hover:text-white"
          >
            {item.label}
          </button>
        ))}
        <span className="mx-0.5 h-3 w-px bg-white/10" />
        <button
          type="button"
          onClick={() => controllerRef.current?.resetCamera()}
          className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium text-slate-300 transition hover:bg-white/12 hover:text-white"
          title="重置默认相机视角"
        >
          <RotateCcw className="h-3 w-3" />
          Reset
        </button>
        {mode === "preview" && (
          <span className="ml-1 rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] text-emerald-300">
            Preview
          </span>
        )}
      </div>}
    </div>
  );
}
