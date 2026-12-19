"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Group, Panel, Separator } from "react-resizable-panels";
import { Ellipsis, Plus, X } from "lucide-react";
import { PcagentWorkbench } from "../PcagentWorkbench";
import { StudioAssetsBrowser } from "./StudioAssetsBrowser";
import { StudioBottomDock } from "./StudioBottomDock";
import { StudioCodeView } from "./StudioCodeView";
import { StudioInspector } from "./StudioInspector";
import { StudioOutliner } from "./StudioOutliner";
import { StudioProjectBar, StudioTopBar } from "./StudioTopBar";
import { StudioViewport } from "./StudioViewport";
import { MedicalBottomDock } from "./medical/MedicalBottomDock";
import { MedicalInspector } from "./medical/MedicalInspector";
import { MedicalCasesTab, MedicalLayersTab } from "./medical/MedicalLeftPanel";
import { MedicalStage } from "./medical/MedicalStage";
import { useMedicalStore } from "@/lib/medical/medical-store";
import {
  useStudioStore,
  type StudioLeftTab,
  type StudioOverlayDrawer,
  type StudioRenderItem,
  type StudioSelectionPayload,
} from "@/lib/studio/studio-store";
import type { WorkspaceGlbAsset } from "@/app/api/pcagent/scenes/route";
import type { NedoRunRecord, WorkbenchCommandEvent, WorkbenchTabKey } from "../../../core/src/types";

export interface SplineStudioShellProps {
  chatSlot: React.ReactNode;
  onNewChat: () => void;
  command: WorkbenchCommandEvent | null;
  onToggleSidebar: () => void;
  onSwitchClassicLayout: () => void;
  onOpenMcpSettings: () => void;
  onOpenFile: (filePath: string, fileName?: string) => void;
  onSendStudioPayload: (payload: StudioSelectionPayload) => void;
  onSendSimplePrompt: (prompt: string, mode?: "send" | "draft") => void;
}

interface ScenesBootstrapResponse {
  glbAssets?: WorkspaceGlbAsset[];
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
  onNewChat,
  command,
  onToggleSidebar,
  onSwitchClassicLayout,
  onOpenMcpSettings,
  onOpenFile,
  onSendStudioPayload,
  onSendSimplePrompt,
}: SplineStudioShellProps) {
  const mode = useStudioStore((s) => s.mode);
  const domainMode = useStudioStore((s) => s.domainMode);
  const leftTab = useStudioStore((s) => s.leftTab);
  const medicalManifest = useMedicalStore((s) => s.manifest);
  const medicalVisit = useMedicalStore((s) => s.manifest?.visits[s.activeVisitIndex] ?? null);
  const medicalCaseCount = useMedicalStore((s) => s.cases.length);
  const loadMedicalCases = useMedicalStore((s) => s.loadCases);
  const inspectorOpen = useStudioStore((s) => s.inspectorOpen);
  const overlayDrawer = useStudioStore((s) => s.overlayDrawer);
  const agentCanUndo = useStudioStore((s) => s.undoStack.at(-1)?.label.startsWith("Agent ·"));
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

  const [chatToolsOpen, setChatToolsOpen] = useState(false);
  const lastSeqRef = useRef<number>(0);

  // Auto-clear transient status banner
  useEffect(() => {
    if (!statusBanner) return;
    const timer = setTimeout(() => setStatusBanner(null), 5000);
    return () => clearTimeout(timer);
  }, [statusBanner, setStatusBanner]);

  // Bootstrap real workspace assets (Blender GLB / renders / calibrated NeDO rollout) on first mount
  useEffect(() => {
    const request = new AbortController();
    void fetch("/api/pcagent/scenes", { signal: request.signal })
      .then((res) => (res.ok ? res.json() : null))
      .then((data: ScenesBootstrapResponse | null) => {
        if (request.signal.aborted || !data) return;
        if (Array.isArray(data.renders) && data.renders.length > 0) {
          setRenders(data.renders);
        }
        const state = useStudioStore.getState();
        if (state.undoStack.length || state.redoStack.length || state.selectedIds.length) return;
        const assets = data.glbAssets?.filter((asset) =>
          !asset.name.toLowerCase().endsWith(".obj") && (!asset.runStatus || asset.runStatus === "completed"));
        const latestGlb = assets?.find((asset) => asset.sourceRunId) ?? assets?.[0];
        const latestRollout = data.rolloutRuns?.[0];
        if (latestGlb) {
          addGlbNode({
            name: latestGlb.caseName || latestGlb.name,
            sourceRunId: latestGlb.sourceRunId,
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
        // Initial framing should never attach an asset to an unrelated chat.
        if (latestGlb || latestRollout) state.clearSelection();
      })
      .catch(() => {
        // Non-fatal: starter studio scene stays active
      });
    return () => {
      request.abort();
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
        isolate: true,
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
        isolate: true,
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

    if (command.action === "control_medical_view" && command.medicalView) {
      const studio = useStudioStore.getState();
      if (studio.domainMode !== "medical") {
        studio.setDomainMode("medical");
      }
      void useMedicalStore.getState().applyViewCommand(command.medicalView);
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

  // Auto-load medical showcase cases on first switch to medical domain mode
  useEffect(() => {
    if (domainMode === "medical") {
      void loadMedicalCases();
    }
  }, [domainMode, loadMedicalCases]);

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

  const leftTabs: Array<{ id: StudioLeftTab; label: string; badge?: number }> =
    domainMode === "medical"
      ? [
          { id: "agent", label: "Agent" },
          { id: "objects", label: "图层", badge: medicalVisit?.meshes.length ?? 0 },
          { id: "assets", label: "病例", badge: medicalCaseCount },
        ]
      : [
          { id: "agent", label: "Agent" },
          { id: "objects", label: "Objects", badge: nodeCount },
          { id: "assets", label: "Assets" },
        ];

  return (
    <div className="studio-shell flex h-full min-w-0 flex-1 overflow-hidden" data-pcagent-studio="true">
      <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
        <Group orientation="horizontal" className="h-full w-full">
          <Panel defaultSize="27%" minSize="290px" maxSize="46%" id="studio-left">
            <div className="studio-left flex h-full flex-col" data-tools-open={chatToolsOpen}>
              <StudioProjectBar onToggleSidebar={onToggleSidebar} />
              <div className="studio-tabs studio-bar">
                {leftTabs.map((tab) => {
                  const active = leftTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setLeftTab(tab.id)}
                      aria-pressed={active}
                    >
                      <span>{tab.label}</span>
                      {typeof tab.badge === "number" && (
                        <span className="rounded bg-white/[0.07] px-1 text-[10px] tabular-nums text-zinc-300">
                          {tab.badge}
                        </span>
                      )}
                    </button>
                  );
                })}
                <div className="ml-auto flex items-center">
                  <button type="button" title="新建会话" onClick={() => { setLeftTab("agent"); onNewChat(); }}>
                    <Plus size={16} />
                  </button>
                  <button type="button" title="会话工具与调试" aria-expanded={chatToolsOpen && leftTab === "agent"}
                    onClick={() => { setLeftTab("agent"); setChatToolsOpen(leftTab !== "agent" || !chatToolsOpen); }}>
                    <Ellipsis size={16} />
                  </button>
                </div>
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

              {/* Objects / Medical Layers tab */}
              {leftTab === "objects" && (
                <div className="min-h-0 flex-1 overflow-hidden">
                  {domainMode === "medical" ? (
                    <MedicalLayersTab manifest={medicalManifest} visit={medicalVisit} />
                  ) : (
                    <StudioOutliner onSendToAgent={handleStudioSendToAgent} />
                  )}
                </div>
              )}

              {/* Assets / Medical Cases tab */}
              {leftTab === "assets" && (
                <div className="min-h-0 flex-1 overflow-hidden">
                  {domainMode === "medical" ? (
                    <MedicalCasesTab />
                  ) : (
                    <StudioAssetsBrowser onSendToAgent={handleStudioSendToAgent} />
                  )}
                </div>
              )}
            </div>
          </Panel>

          <Separator className="w-[3px] bg-transparent transition-colors hover:bg-[#4f8cff]/50 active:bg-[#4f8cff]" />

          {/* Center Stage: 3D Viewport / Code Editor + Bottom Timeline & Render Gallery */}
          <Panel
            defaultSize={inspectorOpen ? "51%" : "73%"}
            minSize="32%"
            id="studio-stage"
          >
            <div className="studio-stage flex h-full min-w-0 flex-col overflow-hidden">
              <StudioTopBar onSwitchClassicLayout={onSwitchClassicLayout} onOpenMcpSettings={onOpenMcpSettings} />
              <div className="studio-canvas relative min-h-0 flex-1 overflow-hidden">
                {/* Keep 3D WebGL Viewport mounted in Code/Medical mode so physics camera & assets stay instant */}
                <div className={domainMode === "physics" && mode !== "code" ? "h-full w-full" : "hidden"}>
                  <StudioViewport onSendSelectionToAgent={handleStudioSendToAgent} />
                </div>

                {/* Code Mode View (physics domain) */}
                {domainMode === "physics" && mode === "code" && (
                  <div className="h-full w-full">
                    <StudioCodeView onSendToAgent={handleStudioSendToAgent} />
                  </div>
                )}

                {/* Medical Domain Mode Stage */}
                {domainMode === "medical" && (
                  <div className="h-full w-full">
                    <MedicalStage onSendSelectionToAgent={handleStudioSendToAgent} />
                  </div>
                )}

                {/* Transient Status Toast (placed below floating toolbar so it never occludes tool buttons) */}
                {statusBanner && (
                  <div className="pointer-events-auto absolute right-3 top-3 z-30 flex max-w-xs items-center gap-2 rounded-lg border border-[#4f8cff]/35 bg-[#161822]/95 px-3 py-1.5 text-[11.5px] text-zinc-100 shadow-xl backdrop-blur-md">
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#4f8cff]" />
                    <span className="break-words" role="status">{statusBanner}</span>
                    {agentCanUndo && statusBanner.startsWith("Agent 已修改") && (
                      <button type="button" className="shrink-0 text-blue-300" onClick={() => {
                        useStudioStore.getState().undo();
                        setStatusBanner(null);
                      }}>撤销</button>
                    )}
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

              {/* Bottom Collapsible Timeline & Render Gallery / Medical Clinical Dock */}
              {domainMode === "medical" ? (
                medicalManifest && medicalVisit ? (
                  <MedicalBottomDock
                    manifest={medicalManifest}
                    visit={medicalVisit}
                    onSendToAgent={handleStudioSendToAgent}
                  />
                ) : (
                  <div className="h-2.5 shrink-0" />
                )
              ) : (
                <StudioBottomDock onSendToAgent={handleStudioSendToAgent} />
              )}
            </div>
          </Panel>

          {/* Right Collapsible Inspector */}
          {inspectorOpen && (
            <>
              <Separator className="w-[3px] bg-transparent transition-colors hover:bg-[#4f8cff]/50 active:bg-[#4f8cff]" />
              <Panel defaultSize="22%" minSize="248px" maxSize="34%" id="studio-inspector">
                <div
                  className={
                    domainMode === "medical"
                      ? "h-full overflow-x-hidden border-l border-[var(--border)] bg-[var(--bg)]"
                      : "h-full overflow-x-hidden border-l border-white/[0.08] bg-[#131419]"
                  }
                >
                  {domainMode === "medical" ? (
                    <MedicalInspector manifest={medicalManifest} visit={medicalVisit} />
                  ) : (
                    <StudioInspector onSendToAgent={handleStudioSendToAgent} />
                  )}
                </div>
              </Panel>
            </>
          )}
        </Group>
      </div>
    </div>
  );
}
