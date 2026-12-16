"use client";

import React, { useCallback, useEffect, useMemo, useRef } from "react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { Bot, FolderOpen, Layers, X } from "lucide-react";
import { PcagentWorkbench } from "../PcagentWorkbench";
import { StudioAssetsBrowser } from "./StudioAssetsBrowser";
import { StudioBottomDock } from "./StudioBottomDock";
import { StudioCodeView } from "./StudioCodeView";
import { StudioInspector } from "./StudioInspector";
import { StudioOutliner } from "./StudioOutliner";
import { StudioFloatingToolbar, StudioTopBar } from "./StudioTopBar";
import { StudioViewport } from "./StudioViewport";
import {
  useStudioStore,
  type StudioLeftTab,
  type StudioOverlayDrawer,
  type StudioRenderItem,
  type StudioSelectionPayload,
} from "@/lib/studio/studio-store";
import type { NedoRunRecord, WorkbenchCommandEvent, WorkbenchTabKey } from "../../../core/src/types";

export interface SplineStudioShellProps {
  chatSlot: React.ReactNode;
  command: WorkbenchCommandEvent | null;
  onToggleSidebar: () => void;
  onSwitchClassicLayout: () => void;
  onOpenMcpSettings: () => void;
  onOpenFile: (filePath: string, fileName?: string) => void;
  onSendStudioPayload: (payload: StudioSelectionPayload) => void;
  onSendSimplePrompt: (prompt: string, mode?: "send" | "draft") => void;
}

interface ScenesBootstrapResponse {
  glbAssets?: Array<{
    id: string;
    name: string;
    filePath: string;
    relativePath: string;
    url: string;
    updatedAt?: string;
    runId?: string;
  }>;
  renders?: StudioRenderItem[];
  rolloutRuns?: NedoRunRecord[];
}

const DRAWER_TITLES: Record<Exclude<StudioOverlayDrawer, null>, { title: string; tab: WorkbenchTabKey }> = {
  calibrate: { title: "参数估计与物理模型校准 (Phase-2)", tab: "calibrate" },
  compute: { title: "RTX 5090 算力预检与执行策略", tab: "compute" },
  runs: { title: "仿真/渲染任务与数值体检", tab: "runs" },
  mcp: { title: "MCP 与工作区配置", tab: "compute" },
};

export function SplineStudioShell({
  chatSlot,
  command,
  onToggleSidebar,
  onSwitchClassicLayout,
  onOpenMcpSettings,
  onOpenFile,
  onSendStudioPayload,
  onSendSimplePrompt,
}: SplineStudioShellProps) {
  const mode = useStudioStore((s) => s.mode);
  const leftTab = useStudioStore((s) => s.leftTab);
  const inspectorOpen = useStudioStore((s) => s.inspectorOpen);
  const overlayDrawer = useStudioStore((s) => s.overlayDrawer);
  const statusBanner = useStudioStore((s) => s.statusBanner);
  const nodeCount = useStudioStore((s) => s.nodes.length);

  const setLeftTab = useStudioStore((s) => s.setLeftTab);
  const setOverlayDrawer = useStudioStore((s) => s.setOverlayDrawer);
  const setMode = useStudioStore((s) => s.setMode);
  const setStatusBanner = useStudioStore((s) => s.setStatusBanner);
  const setRenders = useStudioStore((s) => s.setRenders);
  const addRenderItem = useStudioStore((s) => s.addRenderItem);
  const addGlbNode = useStudioStore((s) => s.addGlbNode);
  const addNedoRolloutNode = useStudioStore((s) => s.addNedoRolloutNode);
  const selectNodes = useStudioStore((s) => s.selectNodes);

  const bootstrappedRef = useRef(false);
  const lastSeqRef = useRef<number>(0);

  // Auto-clear transient status banner
  useEffect(() => {
    if (!statusBanner) return;
    const timer = setTimeout(() => setStatusBanner(null), 5000);
    return () => clearTimeout(timer);
  }, [statusBanner, setStatusBanner]);

  // Bootstrap real workspace assets (Blender GLB / renders / calibrated NeDO rollout) on first mount
  useEffect(() => {
    if (bootstrappedRef.current) return;
    bootstrappedRef.current = true;
    let cancelled = false;
    void fetch("/api/pcagent/scenes")
      .then((res) => (res.ok ? res.json() : null))
      .then((data: ScenesBootstrapResponse | null) => {
        if (cancelled || !data) return;
        if (Array.isArray(data.renders) && data.renders.length > 0) {
          setRenders(data.renders);
        }
        const latestGlb = data.glbAssets?.[0];
        const latestRollout = data.rolloutRuns?.[0];
        if (latestGlb) {
          addGlbNode({
            name: latestGlb.name,
            sourceUrl: latestGlb.url,
            sourcePath: latestGlb.filePath,
            replaceStarter: true,
          });
        } else if (latestRollout) {
          addNedoRolloutNode({
            runId: latestRollout.runId,
            name: latestRollout.caseName || latestRollout.runId,
            modelId: latestRollout.modelId,
            replaceStarter: true,
          });
        }
      })
      .catch(() => {
        // Non-fatal: starter studio scene stays active
      });
    return () => {
      cancelled = true;
    };
  }, [addGlbNode, addNedoRolloutNode, setRenders]);

  // Consume SSE WorkbenchCommandEvent into 3D Studio seamlessly
  useEffect(() => {
    if (!command || command.seq === lastSeqRef.current) return;
    lastSeqRef.current = command.seq;

    if (command.message) {
      setStatusBanner(command.message);
    }

    if (command.action === "load_scene" && command.scenePath) {
      const fileUrl = `/api/pcagent/scenes?file=${encodeURIComponent(command.scenePath)}`;
      addGlbNode({
        name: command.label || command.scenePath.split(/[\\/]/).pop() || "BlenderScene.glb",
        sourceUrl: fileUrl,
        sourcePath: command.scenePath,
        replaceStarter: true,
      });
      setOverlayDrawer(null);
      setMode("edit");
      return;
    }

    if (command.action === "show_render" && command.imagePath) {
      const fileUrl = `/api/pcagent/scenes?file=${encodeURIComponent(command.imagePath)}`;
      const isMultiview = /multiview|qa/i.test(command.imagePath);
      addRenderItem({
        id: `sse_${command.seq}_${command.imagePath}`,
        title: command.label || command.imagePath.split(/[\\/]/).pop() || "Blender Render",
        kind: isMultiview ? "multiview" : "render",
        runId: command.runId,
        filePath: command.imagePath,
        url: fileUrl,
        createdAt: command.timestamp,
        engine: "CYCLES",
      });
      return;
    }

    if (command.action === "show_viewer" && command.runId) {
      addNedoRolloutNode({
        runId: command.runId,
        name: command.label || command.runId,
        replaceStarter: true,
      });
      setOverlayDrawer(null);
      setMode("preview");
      return;
    }

    if (command.action === "show_calibration") {
      setOverlayDrawer("calibrate");
      return;
    }

    if (command.action === "show_run") {
      setOverlayDrawer("runs");
      return;
    }

    if (command.action === "show_assets") {
      setLeftTab("assets");
      return;
    }

    if (command.action === "show_studio") {
      setOverlayDrawer(null);
      return;
    }

    if (command.action === "focus_object" && command.objectName) {
      const state = useStudioStore.getState();
      const target = state.nodes.find(
        (n) => n.name === command.objectName || n.id === command.objectName,
      );
      if (target) {
        selectNodes([target.id]);
        state.viewportActions?.focusObject(target.id);
      }
    }
  }, [
    addGlbNode,
    addNedoRolloutNode,
    addRenderItem,
    command,
    selectNodes,
    setLeftTab,
    setMode,
    setOverlayDrawer,
    setStatusBanner,
  ]);

  // Close overlay drawer on Escape
  useEffect(() => {
    if (!overlayDrawer) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOverlayDrawer(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [overlayDrawer, setOverlayDrawer]);

  const handleStudioSendToAgent = useCallback(
    (payload: StudioSelectionPayload) => {
      setLeftTab("agent");
      onSendStudioPayload(payload);
    },
    [onSendStudioPayload, setLeftTab],
  );

  // Derive synthetic command for embedded PcagentWorkbench when user opens a top drawer pill
  const workbenchDrawerCommand = useMemo<WorkbenchCommandEvent | null>(() => {
    if (!overlayDrawer) return command;
    const targetTab = DRAWER_TITLES[overlayDrawer].tab;
    if (command && command.tab === targetTab) return command;
    return {
      seq: (command?.seq ?? 0) + 100000 + targetTab.length,
      timestamp: new Date().toISOString(),
      action:
        targetTab === "calibrate"
          ? "show_calibration"
          : targetTab === "runs"
            ? "show_run"
            : "open_workbench",
      tab: targetTab,
    };
  }, [command, overlayDrawer]);

  const leftTabs: Array<{ id: StudioLeftTab; label: string; icon: React.ReactNode; badge?: number }> = [
    { id: "agent", label: "Agent", icon: <Bot className="h-3.5 w-3.5" strokeWidth={1.6} /> },
    {
      id: "objects",
      label: "Objects",
      icon: <Layers className="h-3.5 w-3.5" strokeWidth={1.6} />,
      badge: nodeCount,
    },
    { id: "assets", label: "Assets", icon: <FolderOpen className="h-3.5 w-3.5" strokeWidth={1.6} /> },
  ];

  return (
    <div
      className="flex h-full min-w-0 flex-1 flex-col overflow-hidden bg-[#0f1014] text-zinc-100"
      data-pcagent-studio="true"
    >
      {/* Top 44px Spline Studio Bar */}
      <StudioTopBar
        onToggleSidebar={onToggleSidebar}
        onSwitchClassicLayout={onSwitchClassicLayout}
        onOpenMcpSettings={onOpenMcpSettings}
        onSendToAgent={handleStudioSendToAgent}
      />

      {/* Main 3-Pane Resizable Studio Body */}
      <div className="min-h-0 flex-1 overflow-hidden">
        <Group orientation="horizontal" className="h-full w-full">
          {/* Left Panel: Agent (live Pi Chat) | Objects | Assets */}
          <Panel defaultSize="28%" minSize="20%" maxSize="46%" id="studio-left">
            <div className="flex h-full flex-col border-r border-white/[0.08] bg-[#131419]">
              {/* Spline-style clean 3-tab strip */}
              <div className="flex h-9 shrink-0 items-center gap-1 border-b border-white/[0.08] bg-[#111216] px-2">
                {leftTabs.map((tab) => {
                  const active = leftTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setLeftTab(tab.id)}
                      className={`flex h-7 flex-1 items-center justify-center gap-1.5 rounded-md border text-[11.5px] font-medium transition-colors ${
                        active
                          ? "border-[#4f8cff]/40 bg-[#4f8cff]/15 text-[#8cb8ff]"
                          : "border-transparent text-zinc-400 hover:bg-white/[0.05] hover:text-zinc-200"
                      }`}
                    >
                      {tab.icon}
                      <span>{tab.label}</span>
                      {typeof tab.badge === "number" && (
                        <span className="rounded bg-white/[0.07] px-1 text-[10px] tabular-nums text-zinc-300">
                          {tab.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>

              {/* Agent tab: ALWAYS mounted so live streaming Pi sessions & composer drafts are never lost */}
              <div
                className={
                  leftTab === "agent"
                    ? "flex min-h-0 flex-1 flex-col overflow-hidden"
                    : "hidden"
                }
              >
                {chatSlot}
              </div>

              {/* Objects tab */}
              {leftTab === "objects" && (
                <div className="min-h-0 flex-1 overflow-hidden">
                  <StudioOutliner onSendToAgent={handleStudioSendToAgent} />
                </div>
              )}

              {/* Assets tab */}
              {leftTab === "assets" && (
                <div className="min-h-0 flex-1 overflow-hidden">
                  <StudioAssetsBrowser onSendToAgent={handleStudioSendToAgent} />
                </div>
              )}
            </div>
          </Panel>

          <Separator className="w-[3px] bg-transparent transition-colors hover:bg-[#4f8cff]/50 active:bg-[#4f8cff]" />

          {/* Center Stage: 3D Viewport / Code Editor + Bottom Timeline & Render Gallery */}
          <Panel
            defaultSize={inspectorOpen ? "50%" : "72%"}
            minSize="32%"
            id="studio-stage"
          >
            <div className="flex h-full min-w-0 flex-col overflow-hidden bg-[#0f1014]">
              <div className="relative min-h-0 flex-1 overflow-hidden">
                {/* Keep 3D WebGL Viewport mounted even in Code mode so camera & assets stay instant */}
                <div className={mode === "code" ? "hidden" : "h-full w-full"}>
                  <StudioViewport onSendSelectionToAgent={handleStudioSendToAgent} />
                </div>

                {/* Spline-signature centered floating toolbar over 3D viewport */}
                {mode !== "code" && !overlayDrawer && (
                  <div className="pointer-events-none absolute inset-x-0 top-3 z-20 flex justify-center px-3">
                    <div className="pointer-events-auto">
                      <StudioFloatingToolbar onSendToAgent={handleStudioSendToAgent} />
                    </div>
                  </div>
                )}

                {/* Code Mode View */}
                {mode === "code" && (
                  <div className="h-full w-full">
                    <StudioCodeView onSendToAgent={handleStudioSendToAgent} />
                  </div>
                )}

                {/* Transient Status Toast (placed below floating toolbar so it never occludes tool buttons) */}
                {statusBanner && (
                  <div className="pointer-events-auto absolute right-3 top-14 z-30 flex max-w-xs items-center gap-2 rounded-lg border border-[#4f8cff]/35 bg-[#161822]/95 px-3 py-1.5 text-[11.5px] text-zinc-100 shadow-xl backdrop-blur-md">
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#4f8cff]" />
                    <span className="truncate">{statusBanner}</span>
                    <button
                      type="button"
                      onClick={() => setStatusBanner(null)}
                      className="ml-1 text-zinc-400 hover:text-white"
                      aria-label="Close notice"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                )}

                {/* Slide-over Phase-1/2 Workbench Drawer (Calibration / Compute / Runs) */}
                {overlayDrawer && (
                  <div className="absolute inset-0 z-30 flex flex-col bg-[#111217]/98 backdrop-blur-md">
                    <div className="flex h-10 shrink-0 items-center justify-between border-b border-white/[0.08] bg-[#16171e] px-3">
                      <div className="flex items-center gap-2">
                        <span className="h-2 w-2 rounded-full bg-[#4f8cff]" />
                        <span className="text-[12px] font-medium text-zinc-100">
                          {DRAWER_TITLES[overlayDrawer].title}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => setOverlayDrawer(null)}
                        className="flex items-center gap-1 rounded-md border border-white/[0.08] bg-white/[0.04] px-2.5 py-1 text-[11.5px] text-zinc-300 transition-colors hover:bg-white/[0.09] hover:text-white"
                      >
                        <X className="h-3.5 w-3.5" />
                        <span>返回 3D 视口 (Esc)</span>
                      </button>
                    </div>
                    <div className="min-h-0 flex-1 overflow-hidden">
                      <PcagentWorkbench
                        active
                        command={workbenchDrawerCommand}
                        onOpenFile={onOpenFile}
                        onSendToModel={onSendSimplePrompt}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* Bottom Collapsible Timeline & Blender Render/QA Gallery */}
              <StudioBottomDock onSendToAgent={handleStudioSendToAgent} />
            </div>
          </Panel>

          {/* Right Collapsible Inspector */}
          {inspectorOpen && (
            <>
              <Separator className="w-[3px] bg-transparent transition-colors hover:bg-[#4f8cff]/50 active:bg-[#4f8cff]" />
              <Panel defaultSize="22%" minSize="18%" maxSize="34%" id="studio-inspector">
                <div className="h-full overflow-x-hidden border-l border-white/[0.08] bg-[#131419]">
                  <StudioInspector onSendToAgent={handleStudioSendToAgent} />
                </div>
              </Panel>
            </>
          )}
        </Group>
      </div>
    </div>
  );
}
