"use client";

import { useCallback, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  Box,
  BoxSelect,
  Check,
  Circle,
  Ellipsis,
  Menu,
  Cpu,
  Crosshair,
  Cylinder,
  Download,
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
  PanelRight,
  Plug,
  Plus,
  Redo2,
  RotateCcw,
  RotateCw,
  Save,
  SlidersHorizontal,
  Square,
  Sun,
  Undo2,
  Video,
} from "lucide-react";
import {
  useStudioStore,
  type StudioDomainMode,
  type StudioLightType,
  type StudioOverlayDrawer,
  type StudioPrimitiveType,
  type StudioTool,
} from "@/lib/studio/studio-store";
import { useMedicalStore } from "@/lib/medical/medical-store";

export interface StudioTopBarProps {
  onToggleSidebar?: () => void;
  onSwitchClassicLayout?: () => void;
  onOpenMcpSettings?: () => void;
  onSaveScene?: () => Promise<void> | void;
}

export function StudioProjectBar({ onToggleSidebar, onSaveScene }: StudioTopBarProps) {
  const domainMode = useStudioStore((s) => s.domainMode);
  const medicalCaseId = useMedicalStore((s) => s.activeCaseId);
  const medicalVisit = useMedicalStore((s) => s.manifest?.visits[s.activeVisitIndex]);
  const sceneName = useStudioStore((s) => s.sceneName);
  const undoStack = useStudioStore((s) => s.undoStack);
  const redoStack = useStudioStore((s) => s.redoStack);
  const setSceneMeta = useStudioStore((s) => s.setSceneMeta);
  const setStatusBanner = useStudioStore((s) => s.setStatusBanner);
  const undo = useStudioStore((s) => s.undo);
  const redo = useStudioStore((s) => s.redo);
  const exportSceneDocument = useStudioStore((s) => s.exportSceneDocument);

  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(sceneName);
  const [saving, setSaving] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);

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

  const commitTitle = useCallback(() => {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (trimmed && trimmed !== sceneName) {
      setSceneMeta({ sceneName: trimmed });
    }
  }, [sceneName, setSceneMeta, titleDraft]);

  return (
    <header className="studio-project-bar studio-bar">
      <button type="button" onClick={onToggleSidebar} title="会话与文件" aria-label="切换会话抽屉">
        <Menu size={16} />
      </button>
      {domainMode === "medical" ? (
        <div className="flex min-w-0 flex-1 items-center gap-1.5 truncate px-1.5 text-zinc-100">
          <span className="truncate font-medium">{medicalCaseId || "医学工作台"}</span>
          {medicalVisit && (
            <span className="shrink-0 rounded bg-white/[0.07] px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-zinc-300">
              {medicalVisit.label} · {medicalVisit.day}d
            </span>
          )}
        </div>
      ) : editingTitle ? (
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
          className="h-7 min-w-0 flex-1 rounded-md border border-[#4f8cff]/60 bg-[#171922] px-2 text-[12px] text-zinc-100 outline-none"
        />
      ) : (
        <button
          type="button"
          onClick={() => {
            setTitleDraft(sceneName);
            setEditingTitle(true);
          }}
          title="点击重命名场景"
          className="flex min-w-0 flex-1 items-center gap-1.5 truncate rounded-md px-1.5 py-1 text-left text-zinc-200 transition-colors hover:bg-white/[0.06]"
        >
          <span className="truncate font-medium">{sceneName}</span>
        </button>
      )}
      {domainMode === "physics" && (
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
        </button>
      </div>
      )}
    </header>
  );
}

export function StudioTopBar({
  onSwitchClassicLayout,
  onOpenMcpSettings,
}: StudioTopBarProps) {
  const mode = useStudioStore((s) => s.mode);
  const setMode = useStudioStore((s) => s.setMode);
  const domainMode = useStudioStore((s) => s.domainMode);
  const setDomainMode = useStudioStore((s) => s.setDomainMode);
  const medicalViewLayout = useMedicalStore((s) => s.viewLayout);
  const setMedicalViewLayout = useMedicalStore((s) => s.setViewLayout);
  const medicalTool = useMedicalStore((s) => s.tool);
  const setMedicalTool = useMedicalStore((s) => s.setTool);
  const overlayVisible = useMedicalStore((s) => s.overlayVisible);
  const setOverlayVisible = useMedicalStore((s) => s.setOverlayVisible);
  const inspectorOpen = useStudioStore((s) => s.inspectorOpen);
  const setInspectorOpen = useStudioStore((s) => s.setInspectorOpen);
  const overlayDrawer = useStudioStore((s) => s.overlayDrawer);
  const setOverlayDrawer = useStudioStore((s) => s.setOverlayDrawer);
  const setStatusBanner = useStudioStore((s) => s.setStatusBanner);
  const viewportActions = useStudioStore((s) => s.viewportActions);
  const [menuOpen, setMenuOpen] = useState(false);
  const [exportingGlb, setExportingGlb] = useState(false);
  const toggleDrawer = (drawer: Exclude<StudioOverlayDrawer, null>) => {
    setOverlayDrawer(overlayDrawer === drawer ? null : drawer);
    setMenuOpen(false);
  };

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

  const domainOptions: Array<{ id: StudioDomainMode; label: string }> = [
    { id: "physics", label: "物理" },
    { id: "medical", label: "医学" },
  ];

  return (
    <header className="studio-stage-bar studio-bar">
      <div className="flex items-center gap-2">
        <div className="studio-domain-switch" role="group" aria-label="领域模式">
          {domainOptions.map((opt) => (
            <button
              key={opt.id}
              type="button"
              aria-pressed={domainMode === opt.id}
              onClick={() => setDomainMode(opt.id)}
              data-domain-mode={opt.id}
            >
              {opt.label}
            </button>
          ))}
        </div>
        <span className="h-4 w-px shrink-0 bg-white/[0.12]" aria-hidden="true" />
        {domainMode === "physics" ? (
          <div className="studio-modes" role="group" aria-label="工作模式">
            {(["preview", "edit", "code"] as const).map((id) => (
              <button key={id} type="button" aria-pressed={mode === id && !overlayDrawer}
                onClick={() => setMode(id)}>
                {id[0].toUpperCase() + id.slice(1)}
              </button>
            ))}
          </div>
        ) : (
          <div className="studio-modes" role="group" aria-label="医学视图布局">
            {(
              [
                { id: "quad", label: "联动" },
                { id: "3d", label: "3D" },
                { id: "slices", label: "切片" },
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={medicalViewLayout === opt.id}
                onClick={() => setMedicalViewLayout(opt.id)}
                data-medical-layout={opt.id}
              >
                {opt.label}
              </button>
            ))}
          </div>
        )}
      </div>
      {domainMode === "physics" && mode === "edit" && !overlayDrawer && <StudioTools />}
      <div className="studio-stage-actions">
        {domainMode === "medical" ? (
          <>
            {medicalViewLayout !== "3d" && (
              <button
                type="button"
                aria-pressed={medicalTool === "box_select"}
                onClick={() => setMedicalTool(medicalTool === "box_select" ? "inspect" : "box_select")}
                title="框选 MRI 切片区域向 Agent 提问 (B)"
                data-medical-box-select="true"
              >
                <BoxSelect size={14} />
                <span>框选</span>
              </button>
            )}
            <button
              type="button"
              aria-pressed={overlayVisible}
              onClick={() => setOverlayVisible(!overlayVisible)}
              title="切换切片肿瘤细胞密度叠加"
              data-medical-overlay-toggle="true"
            >
              <span>叠加</span>
            </button>
          </>
        ) : (
          <>
        <Popover.Root open={menuOpen} onOpenChange={setMenuOpen}>
          <Popover.Trigger asChild>
            <button type="button" title="工作台 · 参数估计、算力、任务与 MCP" aria-label="工作台" aria-pressed={!!overlayDrawer}>
              <Ellipsis size={17} />
            </button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content align="end" sideOffset={8} className="studio-work-menu" aria-label="工作台">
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
                  setMenuOpen(false);
                  if (onOpenMcpSettings) onOpenMcpSettings();
                  else toggleDrawer("mcp");
                }}
                icon={<Plug className="h-3.5 w-3.5" strokeWidth={1.6} />}
                label="本地 Blender 与 MCP"
              />
              <DrawerPillButton active={false} onClick={() => { setMenuOpen(false); onSwitchClassicLayout?.(); }}
                icon={<LayoutPanelLeft size={15} />} label="经典分屏" />
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
        <button type="button" disabled={!viewportActions || exportingGlb}
          onClick={() => void handleExportGlb()} title="导出当前场景为 GLB" className="studio-export" aria-label="导出 GLB">
          <Download size={14} /><span>{exportingGlb ? "导出中…" : "导出"}</span>
        </button>
          </>
        )}
        <button type="button" aria-pressed={inspectorOpen} onClick={() => setInspectorOpen(!inspectorOpen)}
          title={inspectorOpen ? "隐藏右侧属性面板" : "展开右侧属性面板"}>
          <PanelRight size={16} />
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
      aria-pressed={active}
    >
      {icon}{label}
    </button>
  );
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
  label: string;
  Icon: typeof MousePointer2;
}> = [
  { id: "select", label: "选择 (Q)", Icon: MousePointer2 },
  { id: "box_select", label: "框选问 Agent (B)", Icon: BoxSelect },
  { id: "translate", label: "移动 (W)", Icon: Move },
  { id: "rotate", label: "旋转 (E)", Icon: RotateCw },
  { id: "scale", label: "缩放 (R)", Icon: Maximize2 },
];

function StudioTools() {
  const tool = useStudioStore((s) => s.tool);
  const showGrid = useStudioStore((s) => s.showGrid);
  const wireframeAll = useStudioStore((s) => s.wireframeAll);
  const selectedIds = useStudioStore((s) => s.selectedIds);
  const viewportActions = useStudioStore((s) => s.viewportActions);

  const setTool = useStudioStore((s) => s.setTool);
  const setShowGrid = useStudioStore((s) => s.setShowGrid);
  const setWireframeAll = useStudioStore((s) => s.setWireframeAll);
  const addPrimitive = useStudioStore((s) => s.addPrimitive);
  const addLight = useStudioStore((s) => s.addLight);
  const addCamera = useStudioStore((s) => s.addCamera);
  const [addMenuOpen, setAddMenuOpen] = useState(false);

  return (
    <div className="studio-tools" role="toolbar" aria-label="编辑工具">
      {/* + Add Object Popover */}
      <Popover.Root open={addMenuOpen} onOpenChange={setAddMenuOpen}>
        <Popover.Trigger asChild>
          <button
            type="button"
            title="添加" aria-label="添加" className="flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-white/[0.08] bg-white/[0.05] px-2 text-[11.5px] font-medium text-zinc-100 transition-colors hover:border-[#4f8cff]/40 hover:bg-[#4f8cff]/15 hover:text-[#7cb0ff]"
          >
            <Plus size={17} />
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
                    const node = addPrimitive(type);
                    viewportActions?.focusObject(node.id);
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
        {TOOL_BUTTONS.map(({ id, label, Icon }) => {
          const active = tool === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setTool(id)}
              title={label}
              aria-label={label}
              aria-pressed={active}
            >
              <Icon size={16} strokeWidth={1.65} />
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
          aria-pressed={showGrid} title="显示/隐藏网格"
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
          aria-pressed={wireframeAll} title="全局线框模式"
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

    </div>
  );
}
