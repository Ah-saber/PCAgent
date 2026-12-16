"use client";

import { useCallback, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  Box,
  BoxSelect,
  Camera,
  Check,
  Circle,
  Code2,
  Cpu,
  Crosshair,
  Cylinder,
  Download,
  Eye,
  Flashlight,
  Grid3x3,
  Hexagon,
  LayoutPanelLeft,
  Lightbulb,
  ListChecks,
  Maximize2,
  MousePointer2,
  Move,
  Orbit,
  PanelLeft,
  PanelRight,
  Plug,
  Plus,
  Redo2,
  RotateCcw,
  RotateCw,
  Save,
  SlidersHorizontal,
  Sparkles,
  Square,
  Sun,
  Undo2,
  Video,
} from "lucide-react";
import {
  useStudioStore,
  type StudioLightType,
  type StudioMode,
  type StudioOverlayDrawer,
  type StudioPrimitiveType,
  type StudioSelectionPayload,
  type StudioTool,
} from "@/lib/studio/studio-store";

export interface StudioTopBarProps {
  onToggleSidebar?: () => void;
  onSwitchClassicLayout?: () => void;
  onOpenMcpSettings?: () => void;
  onSaveScene?: () => Promise<void> | void;
  onSendToAgent?: (payload: StudioSelectionPayload) => void;
}

const MODE_OPTIONS: Array<{ id: StudioMode; label: string; Icon: typeof Eye }> = [
  { id: "preview", label: "Preview", Icon: Eye },
  { id: "edit", label: "Edit", Icon: MousePointer2 },
  { id: "code", label: "Code", Icon: Code2 },
];

export function StudioTopBar({
  onToggleSidebar,
  onSwitchClassicLayout,
  onOpenMcpSettings,
  onSaveScene,
}: StudioTopBarProps) {
  const sceneName = useStudioStore((s) => s.sceneName);
  const versionLabel = useStudioStore((s) => s.versionLabel);
  const mode = useStudioStore((s) => s.mode);
  const inspectorOpen = useStudioStore((s) => s.inspectorOpen);
  const overlayDrawer = useStudioStore((s) => s.overlayDrawer);
  const undoStack = useStudioStore((s) => s.undoStack);
  const redoStack = useStudioStore((s) => s.redoStack);
  const viewportActions = useStudioStore((s) => s.viewportActions);

  const setSceneMeta = useStudioStore((s) => s.setSceneMeta);
  const setMode = useStudioStore((s) => s.setMode);
  const setInspectorOpen = useStudioStore((s) => s.setInspectorOpen);
  const setOverlayDrawer = useStudioStore((s) => s.setOverlayDrawer);
  const setStatusBanner = useStudioStore((s) => s.setStatusBanner);
  const undo = useStudioStore((s) => s.undo);
  const redo = useStudioStore((s) => s.redo);
  const exportSceneDocument = useStudioStore((s) => s.exportSceneDocument);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(sceneName);
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);
  const [exportingGlb, setExportingGlb] = useState(false);

  const toggleDrawer = useCallback(
    (drawer: Exclude<StudioOverlayDrawer, null>) => {
      setOverlayDrawer(overlayDrawer === drawer ? null : drawer);
    },
    [overlayDrawer, setOverlayDrawer],
  );

  const handleSave = useCallback(async () => {
    if (saving) return;
    setSaving(true);
    try {
      if (onSaveScene) {
        await onSaveScene();
      } else {
        const doc = exportSceneDocument();
        const res = await fetch("/api/pcagent/scenes", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "save", scene: doc }),
        });
        const data = (await res.json()) as { ok?: boolean; error?: string; relativePath?: string };
        if (!res.ok || !data.ok) {
          throw new Error(data.error || "保存场景失败");
        }
        setStatusBanner(`场景已保存至 ${data.relativePath ?? "scenes/"}`);
      }
      setSavedFlash(true);
      window.setTimeout(() => setSavedFlash(false), 1800);
    } catch (err) {
      setStatusBanner(err instanceof Error ? err.message : "保存场景失败");
    } finally {
      setSaving(false);
    }
  }, [exportSceneDocument, onSaveScene, saving, setStatusBanner]);

  const handleExportGlb = useCallback(async () => {
    if (!viewportActions || exportingGlb) return;
    setExportingGlb(true);
    try {
      await viewportActions.exportGlb();
      setStatusBanner("已导出当前 3D 场景为 GLB");
    } catch (err) {
      setStatusBanner(err instanceof Error ? err.message : "导出 GLB 失败");
    } finally {
      setExportingGlb(false);
    }
  }, [exportingGlb, setStatusBanner, viewportActions]);

  const commitTitle = useCallback(() => {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== sceneName) {
      setSceneMeta({ sceneName: trimmed });
    }
  }, [sceneName, setSceneMeta, titleDraft]);

  return (
    <header className="flex h-11 shrink-0 select-none items-center justify-between gap-2 border-b border-white/[0.08] bg-[#0f1014]/95 px-2.5 text-[12px] text-zinc-200 backdrop-blur-md">
      {/* Left: Sidebar Toggle, Brand, Editable Scene Name, Undo/Redo, Save */}
      <div className="flex min-w-0 items-center gap-1.5">
        {onToggleSidebar ? (
          <button
            type="button"
            onClick={onToggleSidebar}
            title="切换会话抽屉"
            className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100"
          >
            <PanelLeft className="h-4 w-4" strokeWidth={1.6} />
          </button>
        ) : null}

        <div className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-white/[0.08] bg-[#16171e] px-2 py-1">
          <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded bg-gradient-to-br from-[#4f8cff] to-[#3461d6] text-[10px] font-bold text-white shadow-[0_0_10px_rgba(79,140,255,0.45)]">
            P
          </span>
          <span className="hidden whitespace-nowrap font-medium tracking-tight text-zinc-100 sm:inline">
            PCAgent Studio
          </span>
        </div>

        <div className="mx-0.5 h-4 w-px bg-white/[0.08]" />

        {editingTitle ? (
          <input
            type="text"
            autoFocus
            value={titleDraft}
            onChange={(e) => setTitleDraft(e.target.value)}
            onBlur={commitTitle}
            onKeyDown={(e) => {
              if (e.key === "Enter") commitTitle();
              if (e.key === "Escape") {
                setTitleDraft(sceneName);
                setEditingTitle(false);
              }
            }}
            className="h-7 w-44 rounded-md border border-[#4f8cff]/60 bg-[#171922] px-2 text-[12px] text-zinc-100 outline-none"
          />
        ) : (
          <button
            type="button"
            onClick={() => {
              setTitleDraft(sceneName);
              setEditingTitle(true);
            }}
            title="点击重命名场景"
            className="flex max-w-[200px] items-center gap-1.5 truncate rounded-md px-1.5 py-1 text-left text-zinc-200 transition-colors hover:bg-white/[0.06]"
          >
            <span className="truncate font-medium">{sceneName}</span>
            <span className="shrink-0 rounded border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-zinc-400">
              {versionLabel}
            </span>
          </button>
        )}

        <div className="mx-0.5 h-4 w-px bg-white/[0.08]" />

        <div className="flex items-center gap-0.5">
          <button
            type="button"
            disabled={undoStack.length === 0}
            onClick={undo}
            title={
              undoStack.length > 0
                ? `撤销: ${undoStack[undoStack.length - 1]?.label ?? ""} (Ctrl+Z)`
                : "无可撤销操作"
            }
            className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-300 transition-colors hover:bg-white/[0.06] hover:text-white disabled:pointer-events-none disabled:opacity-30"
          >
            <Undo2 className="h-3.5 w-3.5" strokeWidth={1.6} />
          </button>
          <button
            type="button"
            disabled={redoStack.length === 0}
            onClick={redo}
            title={
              redoStack.length > 0
                ? `重做: ${redoStack[redoStack.length - 1]?.label ?? ""} (Ctrl+Y)`
                : "无可重做操作"
            }
            className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-300 transition-colors hover:bg-white/[0.06] hover:text-white disabled:pointer-events-none disabled:opacity-30"
          >
            <Redo2 className="h-3.5 w-3.5" strokeWidth={1.6} />
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => void handleSave()}
            title="保存场景 JSON 到 pcagent_workspace/scenes/"
            className={`flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md px-2 text-[11.5px] transition-colors ${
              savedFlash
                ? "bg-emerald-500/15 text-emerald-300"
                : "text-zinc-300 hover:bg-white/[0.06] hover:text-white"
            }`}
          >
            {savedFlash ? (
              <Check className="h-3.5 w-3.5" strokeWidth={1.8} />
            ) : (
              <Save className="h-3.5 w-3.5" strokeWidth={1.6} />
            )}
            <span className="hidden xl:inline">{savedFlash ? "已保存" : "保存"}</span>
          </button>
        </div>
      </div>

      {/* Center: Spline Segmented Pill Preview | Edit | Code */}
      <div className="flex shrink-0 items-center whitespace-nowrap rounded-lg border border-white/[0.08] bg-[#14151a] p-0.5">
        {MODE_OPTIONS.map(({ id, label, Icon }) => {
          const active = mode === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setMode(id)}
              className={`flex h-[26px] shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2.5 text-[11.5px] font-medium transition-all ${
                active
                  ? "border-[#4f8cff]/40 bg-[#4f8cff]/15 text-[#7cb0ff] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]"
                  : "border-transparent text-zinc-400 hover:bg-white/[0.04] hover:text-zinc-200"
              }`}
            >
              <Icon className="h-3.5 w-3.5" strokeWidth={1.6} />
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      {/* Right: Workbench Drawer Pills + Export + Classic Layout + Inspector Toggle */}
      <div className="flex shrink-0 items-center gap-1">
        <DrawerPillButton
          active={overlayDrawer === "calibrate"}
          onClick={() => toggleDrawer("calibrate")}
          icon={<SlidersHorizontal className="h-3.5 w-3.5" strokeWidth={1.6} />}
          label="参数估计"
        />
        <DrawerPillButton
          active={overlayDrawer === "compute"}
          onClick={() => toggleDrawer("compute")}
          icon={<Cpu className="h-3.5 w-3.5" strokeWidth={1.6} />}
          label="算力"
        />
        <DrawerPillButton
          active={overlayDrawer === "runs"}
          onClick={() => toggleDrawer("runs")}
          icon={<ListChecks className="h-3.5 w-3.5" strokeWidth={1.6} />}
          label="任务"
        />
        <DrawerPillButton
          active={overlayDrawer === "mcp"}
          onClick={() => {
            if (onOpenMcpSettings) onOpenMcpSettings();
            else toggleDrawer("mcp");
          }}
          icon={<Plug className="h-3.5 w-3.5" strokeWidth={1.6} />}
          label="MCP"
        />

        <div className="mx-0.5 h-4 w-px bg-white/[0.08]" />

        <button
          type="button"
          disabled={!viewportActions || exportingGlb}
          onClick={() => void handleExportGlb()}
          title="将当前 3D 舞台导出为 GLB"
          className="flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-white/[0.08] bg-[#181920] px-2 text-[11.5px] text-zinc-200 transition-colors hover:border-white/[0.16] hover:bg-[#22242e] disabled:pointer-events-none disabled:opacity-40"
        >
          <Download className="h-3.5 w-3.5 text-[#7cb0ff]" strokeWidth={1.6} />
          <span className="hidden lg:inline">{exportingGlb ? "导出中..." : "导出 GLB"}</span>
        </button>

        {onSwitchClassicLayout ? (
          <button
            type="button"
            onClick={onSwitchClassicLayout}
            title="切换回经典 Pi 分屏布局"
            className="flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-transparent px-2 text-[11.5px] text-zinc-400 transition-colors hover:border-white/[0.08] hover:bg-white/[0.05] hover:text-zinc-100"
          >
            <LayoutPanelLeft className="h-3.5 w-3.5" strokeWidth={1.6} />
            <span className="hidden xl:inline">经典分屏</span>
          </button>
        ) : null}

        <button
          type="button"
          onClick={() => setInspectorOpen(!inspectorOpen)}
          title={inspectorOpen ? "隐藏右侧属性面板" : "展开右侧属性面板"}
          className={`flex h-7 w-7 items-center justify-center rounded-md border transition-colors ${
            inspectorOpen
              ? "border-[#4f8cff]/35 bg-[#4f8cff]/15 text-[#7cb0ff]"
              : "border-transparent text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100"
          }`}
        >
          <PanelRight className="h-4 w-4" strokeWidth={1.6} />
        </button>
      </div>
    </header>
  );
}

function DrawerPillButton({
  active,
  onClick,
  icon,
  label,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border px-2 text-[11.5px] font-medium transition-colors ${
        active
          ? "border-[#4f8cff]/40 bg-[#4f8cff]/15 text-[#7cb0ff]"
          : "border-transparent text-zinc-300 hover:border-white/[0.08] hover:bg-white/[0.05] hover:text-white"
      }`}
    >
      {icon}
      <span className="hidden md:inline">{label}</span>
    </button>
  );
}

export interface StudioFloatingToolbarProps {
  onSendToAgent?: (payload: StudioSelectionPayload) => void;
  className?: string;
}

const PRIMITIVE_ITEMS: Array<{ type: StudioPrimitiveType; label: string; Icon: typeof Box }> = [
  { type: "box", label: "立方体 Cube", Icon: Box },
  { type: "sphere", label: "球体 Sphere", Icon: Circle },
  { type: "plane", label: "平面 Plane", Icon: Square },
  { type: "cylinder", label: "圆柱 Cylinder", Icon: Cylinder },
  { type: "torus", label: "圆环 Torus", Icon: Orbit },
];

const LIGHT_ITEMS: Array<{ type: StudioLightType; label: string; Icon: typeof Sun }> = [
  { type: "directional", label: "平行光 Directional", Icon: Sun },
  { type: "point", label: "点光源 Point", Icon: Lightbulb },
  { type: "spot", label: "聚光灯 Spot", Icon: Flashlight },
];

const TOOL_BUTTONS: Array<{
  id: StudioTool;
  shortcut: string;
  label: string;
  Icon: typeof MousePointer2;
  accent?: boolean;
}> = [
  { id: "select", shortcut: "Q", label: "选择 (Q)", Icon: MousePointer2 },
  { id: "box_select", shortcut: "B", label: "框选发给 Agent (B)", Icon: BoxSelect, accent: true },
  { id: "translate", shortcut: "W", label: "移动 (W)", Icon: Move },
  { id: "rotate", shortcut: "E", label: "旋转 (E)", Icon: RotateCw },
  { id: "scale", shortcut: "R", label: "缩放 (R)", Icon: Maximize2 },
];

export function StudioFloatingToolbar({
  onSendToAgent,
  className = "",
}: StudioFloatingToolbarProps) {
  const tool = useStudioStore((s) => s.tool);
  const showGrid = useStudioStore((s) => s.showGrid);
  const wireframeAll = useStudioStore((s) => s.wireframeAll);
  const selectedIds = useStudioStore((s) => s.selectedIds);
  const nodes = useStudioStore((s) => s.nodes);
  const timeline = useStudioStore((s) => s.timeline);
  const code = useStudioStore((s) => s.code);
  const viewportActions = useStudioStore((s) => s.viewportActions);

  const setTool = useStudioStore((s) => s.setTool);
  const setShowGrid = useStudioStore((s) => s.setShowGrid);
  const setWireframeAll = useStudioStore((s) => s.setWireframeAll);
  const setStatusBanner = useStudioStore((s) => s.setStatusBanner);
  const addPrimitive = useStudioStore((s) => s.addPrimitive);
  const addLight = useStudioStore((s) => s.addLight);
  const addCamera = useStudioStore((s) => s.addCamera);

  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [renderingCycles, setRenderingCycles] = useState(false);

  const handleCyclesQuickRender = useCallback(async () => {
    if (renderingCycles) return;
    setRenderingCycles(true);
    try {
      const selectedNode = nodes.find((n) => selectedIds.includes(n.id));
      const activeRunId =
        (selectedNode?.kind === "nedo_rollout" ? selectedNode.runId : null) ??
        timeline.activeRunId;

      const payload = activeRunId
        ? {
            action: "render_nedo_rollout",
            sourceRunId: activeRunId,
            frame: timeline.frame,
            samples: 64,
            resolution: [1280, 720] as [number, number],
          }
        : {
            action: "run_script",
            caseName: "studio_cycles_quick",
            scriptContent: code.content,
            samples: 64,
            resolution: [1280, 720] as [number, number],
          };

      const res = await fetch("/api/pcagent/blender", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string; code?: string };

      if (res.ok && data.ok) {
        setStatusBanner("已提交 RTX 5090 Blender Cycles 渲染任务");
        return;
      }

      // If BlenderRunner isn't wired yet or user wants Agent orchestration, route cleanly to Agent!
      if (onSendToAgent) {
        const snapshot = viewportActions
          ? await viewportActions.captureViewportPng("cycles_render_ref")
          : null;
        const prompt = activeRunId
          ? `请使用远程 RTX 5090 Blender Cycles 渲染 NeDO 仿真 ${activeRunId}（第 ${timeline.frame} 帧，64 samples，1280×720），完成后生成 2×2 多视角 QA 图并展示结果。`
          : `请根据当前 3D 舞台场景（包含 ${nodes.length} 个对象${selectedNode ? `，当前选中 ${selectedNode.name}` : ""}）编写 Blender bpy 脚本并在 RTX 5090 上执行 Cycles 渲染（64 samples），导出 GLB 与渲染图。`;
        onSendToAgent({
          prompt,
          images: snapshot ? [snapshot] : undefined,
          chips: [
            {
              id: `cycles_${Date.now()}`,
              label: activeRunId ? `Cycles · ${activeRunId.slice(0, 16)}` : "Cycles 渲染请求",
              kind: activeRunId ? "rollout" : "render",
              objectName: selectedNode?.name,
              summary: activeRunId
                ? `runId=${activeRunId}, frame=${timeline.frame}`
                : `${nodes.length} objects in scene`,
              contextPrompt: prompt,
            },
          ],
          mode: "draft",
        });
        setStatusBanner("已将 Cycles 渲染指令填入左侧 Agent 对话框");
      } else {
        setStatusBanner(data.error || "Blender Cycles 渲染不可用");
      }
    } catch (err) {
      setStatusBanner(err instanceof Error ? err.message : "触发 Cycles 渲染失败");
    } finally {
      setRenderingCycles(false);
    }
  }, [
    code.content,
    nodes,
    onSendToAgent,
    renderingCycles,
    selectedIds,
    setStatusBanner,
    timeline.activeRunId,
    timeline.frame,
    viewportActions,
  ]);

  return (
    <div
      className={`pointer-events-auto inline-flex select-none items-center gap-1 rounded-xl border border-white/[0.1] bg-[#181920]/90 px-1.5 py-1 text-[12px] text-zinc-200 shadow-[0_10px_34px_rgba(0,0,0,0.55)] backdrop-blur-md ${className}`}
    >
      {/* + Add Object Popover */}
      <Popover.Root open={addMenuOpen} onOpenChange={setAddMenuOpen}>
        <Popover.Trigger asChild>
          <button
            type="button"
            className="flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-white/[0.08] bg-white/[0.05] px-2 text-[11.5px] font-medium text-zinc-100 transition-colors hover:border-[#4f8cff]/40 hover:bg-[#4f8cff]/15 hover:text-[#7cb0ff]"
          >
            <Plus className="h-3.5 w-3.5" strokeWidth={1.8} />
            <span>添加</span>
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            sideOffset={8}
            align="start"
            className="z-50 w-56 rounded-xl border border-white/[0.1] bg-[#16171e]/95 p-2 text-[12px] text-zinc-200 shadow-[0_16px_48px_rgba(0,0,0,0.65)] backdrop-blur-md outline-none"
          >
            <div className="px-2 py-1 text-[10.5px] font-semibold uppercase tracking-wider text-zinc-500">
              基础几何体
            </div>
            <div className="grid grid-cols-1 gap-0.5">
              {PRIMITIVE_ITEMS.map(({ type, label, Icon }) => (
                <button
                  key={type}
                  type="button"
                  onClick={() => {
                    addPrimitive(type);
                    setAddMenuOpen(false);
                  }}
                  className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-zinc-200 transition-colors hover:bg-[#4f8cff]/15 hover:text-[#7cb0ff]"
                >
                  <Icon className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.6} />
                  <span>{label}</span>
                </button>
              ))}
            </div>

            <div className="my-1.5 h-px bg-white/[0.08]" />
            <div className="px-2 py-1 text-[10.5px] font-semibold uppercase tracking-wider text-zinc-500">
              灯光与相机
            </div>
            <div className="grid grid-cols-1 gap-0.5">
              {LIGHT_ITEMS.map(({ type, label, Icon }) => (
                <button
                  key={type}
                  type="button"
                  onClick={() => {
                    addLight(type);
                    setAddMenuOpen(false);
                  }}
                  className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-zinc-200 transition-colors hover:bg-[#4f8cff]/15 hover:text-[#7cb0ff]"
                >
                  <Icon className="h-3.5 w-3.5 text-amber-300/80" strokeWidth={1.6} />
                  <span>{label}</span>
                </button>
              ))}
              <button
                type="button"
                onClick={() => {
                  addCamera();
                  setAddMenuOpen(false);
                }}
                className="flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-zinc-200 transition-colors hover:bg-[#4f8cff]/15 hover:text-[#7cb0ff]"
              >
                <Video className="h-3.5 w-3.5 text-violet-300/80" strokeWidth={1.6} />
                <span>摄像机 Camera</span>
              </button>
            </div>
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>

      <div className="mx-0.5 h-4 w-px bg-white/[0.08]" />

      {/* Transform & Selection Tools */}
      <div className="flex items-center gap-0.5">
        {TOOL_BUTTONS.map(({ id, shortcut, label, Icon, accent }) => {
          const active = tool === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setTool(id)}
              title={label}
              className={`flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border px-2 text-[11.5px] transition-all ${
                active
                  ? "border-[#4f8cff]/45 bg-[#4f8cff]/20 text-[#86b8ff] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]"
                  : accent
                    ? "border-[#4f8cff]/25 bg-[#4f8cff]/[0.08] text-[#7cb0ff] hover:border-[#4f8cff]/45 hover:bg-[#4f8cff]/15"
                    : "border-transparent text-zinc-300 hover:bg-white/[0.06] hover:text-white"
              }`}
            >
              <Icon className="h-3.5 w-3.5" strokeWidth={1.6} />
              {accent ? (
                <span className="hidden text-[11px] font-medium sm:inline">框选问 Agent</span>
              ) : null}
              <span className="font-mono text-[9.5px] text-zinc-500">{shortcut}</span>
            </button>
          );
        })}
      </div>

      <div className="mx-0.5 h-4 w-px bg-white/[0.08]" />

      {/* Viewport Display & Camera Controls */}
      <div className="flex items-center gap-0.5">
        <button
          type="button"
          onClick={() => setShowGrid(!showGrid)}
          title="显示/隐藏网格"
          className={`flex h-7 w-7 items-center justify-center rounded-lg border transition-colors ${
            showGrid
              ? "border-[#4f8cff]/35 bg-[#4f8cff]/15 text-[#7cb0ff]"
              : "border-transparent text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100"
          }`}
        >
          <Grid3x3 className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>
        <button
          type="button"
          onClick={() => setWireframeAll(!wireframeAll)}
          title="全局线框模式"
          className={`flex h-7 w-7 items-center justify-center rounded-lg border transition-colors ${
            wireframeAll
              ? "border-[#4f8cff]/35 bg-[#4f8cff]/15 text-[#7cb0ff]"
              : "border-transparent text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-100"
          }`}
        >
          <Hexagon className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>
        <button
          type="button"
          onClick={() => viewportActions?.focusObject(selectedIds[0])}
          title="聚焦选中对象 (F)"
          className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100"
        >
          <Crosshair className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>
        <button
          type="button"
          onClick={() => viewportActions?.resetCamera()}
          title="重置视角"
          className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-400 transition-colors hover:bg-white/[0.06] hover:text-zinc-100"
        >
          <RotateCcw className="h-3.5 w-3.5" strokeWidth={1.6} />
        </button>
      </div>

      <div className="mx-0.5 h-4 w-px bg-white/[0.08]" />

      {/* Cycles Quick Render CTA */}
      <button
        type="button"
        disabled={renderingCycles}
        onClick={() => void handleCyclesQuickRender()}
        title="触发 RTX 5090 Blender Cycles 渲染或发送给 Agent"
        className="flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg border border-[#4f8cff]/40 bg-gradient-to-r from-[#4f8cff]/20 to-[#6c63ff]/20 px-2.5 text-[11.5px] font-medium text-[#9cc2ff] transition-all hover:border-[#4f8cff]/70 hover:from-[#4f8cff]/30 hover:to-[#6c63ff]/30 hover:text-white disabled:opacity-50"
      >
        {renderingCycles ? (
          <Sparkles className="h-3.5 w-3.5 animate-pulse" strokeWidth={1.6} />
        ) : (
          <Camera className="h-3.5 w-3.5" strokeWidth={1.6} />
        )}
        <span>{renderingCycles ? "渲染中..." : "Cycles 渲染"}</span>
      </button>
    </div>
  );
}
