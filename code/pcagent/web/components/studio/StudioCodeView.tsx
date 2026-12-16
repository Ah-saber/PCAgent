"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  Eye,
  FileCode,
  Play,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Wrench,
} from "lucide-react";
import {
  DEFAULT_BPY_TEMPLATE,
  useStudioStore,
  type StudioSelectionPayload,
} from "@/lib/studio/studio-store";
import type { ComputeTarget, NedoRunRecord } from "../../../core/src/types";

export interface StudioCodeViewProps {
  onSendToAgent: (payload: StudioSelectionPayload) => void;
}

interface WorkspaceCodeFile {
  name: string;
  filePath: string;
  relativePath: string;
  language: "python" | "yaml" | "json";
  sizeBytes: number;
  updatedAt: string;
  writable: boolean;
}

const CLOTH_TURNTABLE_TEMPLATE = `import bpy
import math

# PCAgent Cloth Cycles Turntable Template (Blender 5.2 LTS headless)
bpy.ops.wm.read_factory_settings(use_empty=True)
scene = bpy.context.scene
scene.render.engine = "CYCLES"
scene.cycles.samples = 64

# Studio backdrop cyclorama
bpy.ops.mesh.primitive_plane_add(size=10.0, location=(0, 0, 0))
floor = bpy.context.active_object
floor.name = "CycloramaFloor"
mat_floor = bpy.data.materials.new("StudioMat")
mat_floor.use_nodes = True
mat_floor.node_tree.nodes["Principled BSDF"].inputs["Base Color"].default_value = (0.06, 0.07, 0.09, 1.0)
mat_floor.node_tree.nodes["Principled BSDF"].inputs["Roughness"].default_value = 0.55
floor.data.materials.append(mat_floor)

# Cloth mesh placeholder (replace with imported rollout frame or GLB)
bpy.ops.mesh.primitive_grid_add(x_subdivisions=48, y_subdivisions=48, size=1.0, location=(0, 0, 0.65))
cloth = bpy.context.active_object
cloth.name = "ClothSample"
bpy.ops.object.shade_smooth()
mat_cloth = bpy.data.materials.new("FabricMat")
mat_cloth.use_nodes = True
bsdf = mat_cloth.node_tree.nodes["Principled BSDF"]
bsdf.inputs["Base Color"].default_value = (0.85, 0.62, 0.28, 1.0)
bsdf.inputs["Roughness"].default_value = 0.72
if "Sheen Weight" in bsdf.inputs:
    bsdf.inputs["Sheen Weight"].default_value = 0.45
cloth.data.materials.append(mat_cloth)

# Three-point studio lighting
bpy.ops.object.light_add(type="AREA", location=(2.4, -2.2, 2.6))
key = bpy.context.active_object
key.name = "KeyArea"
key.data.energy = 320.0
key.data.size = 1.8
key.rotation_euler = (math.radians(52), 0, math.radians(44))

bpy.ops.object.light_add(type="AREA", location=(-2.4, 2.0, 1.8))
rim = bpy.context.active_object
rim.name = "RimArea"
rim.data.energy = 140.0
rim.data.color = (0.68, 0.82, 1.0)
rim.rotation_euler = (math.radians(65), 0, math.radians(-135))

bpy.ops.object.camera_add(location=(1.8, -2.0, 1.35))
cam = bpy.context.active_object
cam.name = "StudioCamera"
cam.rotation_euler = (math.radians(64), 0, math.radians(40))
scene.camera = cam
`;

function detectLanguage(name: string): "python" | "yaml" | "json" {
  const lower = name.toLowerCase();
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".yaml") || lower.endsWith(".yml")) return "yaml";
  return "python";
}

function toSceneFileUrl(absOrRelPath: string): string {
  return `/api/pcagent/scenes?file=${encodeURIComponent(absOrRelPath)}`;
}

export function StudioCodeView({ onSendToAgent }: StudioCodeViewProps) {
  const code = useStudioStore((s) => s.code);
  const setCodeState = useStudioStore((s) => s.setCodeState);
  const setMode = useStudioStore((s) => s.setMode);
  const addGlbNode = useStudioStore((s) => s.addGlbNode);
  const addRenderItem = useStudioStore((s) => s.addRenderItem);
  const setStatusBanner = useStudioStore((s) => s.setStatusBanner);

  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceCodeFile[]>([]);
  const [targets, setTargets] = useState<ComputeTarget[]>([]);
  const [selectedTargetId, setSelectedTargetId] = useState("media_5090_8");
  const [readOnly, setReadOnly] = useState(false);
  const [loadingFiles, setLoadingFiles] = useState(false);
  const [saving, setSaving] = useState(false);
  const [running, setRunning] = useState(false);
  const [runNotice, setRunNotice] = useState<{
    tone: "info" | "success" | "warn" | "error";
    text: string;
    canFallbackToAgent?: boolean;
    loadedAssets?: boolean;
  } | null>(null);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const gutterRef = useRef<HTMLDivElement | null>(null);

  const refreshSidebar = useCallback(async () => {
    setLoadingFiles(true);
    try {
      const [scenesRes, blenderRes] = await Promise.all([
        fetch("/api/pcagent/scenes"),
        fetch("/api/pcagent/blender"),
      ]);
      if (scenesRes.ok) {
        const data = (await scenesRes.json()) as { workspaceFiles?: WorkspaceCodeFile[] };
        setWorkspaceFiles(data.workspaceFiles ?? []);
      }
      if (blenderRes.ok) {
        const data = (await blenderRes.json()) as { targets?: ComputeTarget[] };
        const list = data.targets ?? [];
        setTargets(list);
        if (list.length > 0) {
          const preferred = list.find((t) => t.id === "media_5090_8") ?? list[0];
          setSelectedTargetId((prev) =>
            list.some((t) => t.id === prev) ? prev : preferred.id,
          );
        }
      }
    } catch {
      // ignore offline
    } finally {
      setLoadingFiles(false);
    }
  }, []);

  useEffect(() => {
    void refreshSidebar();
  }, [refreshSidebar]);

  const lineCount = useMemo(() => Math.max(1, code.content.split("\n").length), [code.content]);

  const openTemplate = useCallback(
    (name: string, content: string) => {
      setReadOnly(false);
      setRunNotice(null);
      setCodeState({
        filePath: null,
        fileName: name,
        language: detectLanguage(name),
        content,
        dirty: false,
      });
    },
    [setCodeState],
  );

  const openRemoteFile = useCallback(
    async (filePath: string, displayName: string) => {
      try {
        const res = await fetch("/api/pcagent/scenes", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "read_text", filePath }),
        });
        const data = (await res.json()) as {
          ok?: boolean;
          content?: string;
          filePath?: string;
          readOnly?: boolean;
          error?: string;
        };
        if (!res.ok || !data.ok || typeof data.content !== "string") {
          throw new Error(data.error || "读取文件失败");
        }
        setReadOnly(Boolean(data.readOnly));
        setRunNotice(null);
        setCodeState({
          filePath: data.filePath ?? filePath,
          fileName: displayName,
          language: detectLanguage(displayName),
          content: data.content,
          dirty: false,
        });
      } catch (err) {
        setRunNotice({
          tone: "error",
          text: err instanceof Error ? err.message : "读取文件失败",
        });
      }
    },
    [setCodeState],
  );

  const handleCreateNewScript = useCallback(() => {
    const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12);
    const fileName = `scene_${stamp}.py`;
    setReadOnly(false);
    setRunNotice(null);
    setCodeState({
      filePath: `scripts/${fileName}`,
      fileName,
      language: "python",
      content: DEFAULT_BPY_TEMPLATE,
      dirty: true,
    });
  }, [setCodeState]);

  const handleSave = useCallback(async () => {
    if (saving || readOnly) return;
    setSaving(true);
    try {
      const targetPath =
        code.filePath && (code.filePath.startsWith("scripts/") || code.filePath.startsWith("scenes/"))
          ? code.filePath
          : `scripts/${code.fileName || "studio_scene.py"}`;
      const res = await fetch("/api/pcagent/scenes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "write_text",
          filePath: targetPath,
          content: code.content,
        }),
      });
      const data = (await res.json()) as { ok?: boolean; relativePath?: string; error?: string };
      if (!res.ok || !data.ok) {
        throw new Error(data.error || "保存脚本失败");
      }
      setCodeState({
        filePath: data.relativePath ?? targetPath,
        dirty: false,
      });
      setRunNotice({
        tone: "success",
        text: `已保存至 pcagent_workspace/${data.relativePath ?? targetPath}`,
      });
      void refreshSidebar();
    } catch (err) {
      setRunNotice({
        tone: "error",
        text: err instanceof Error ? err.message : "保存脚本失败",
      });
    } finally {
      setSaving(false);
    }
  }, [code.content, code.fileName, code.filePath, readOnly, refreshSidebar, saving, setCodeState]);

  const handleAskAgentReview = useCallback(
    (executeDirectly = false) => {
      const snippet = code.content.slice(0, 6000);
      const label = code.filePath || code.fileName;
      const prompt = executeDirectly
        ? `请在远程 RTX 5090 (${selectedTargetId}) 上使用无头 Blender 执行以下 \`${label}\` 脚本并渲染 Cycles 图像、导出 GLB 及 2×2 多视角 QA 图：\n\n\`\`\`${code.language}\n${snippet}\n\`\`\``
        : `请审阅并优化下面的 \`${label}\` 脚本（检查 Blender 5.2 LTS 兼容性、Cycles 打光与材质参数）：\n\n\`\`\`${code.language}\n${snippet}\n\`\`\``;

      onSendToAgent({
        prompt,
        chips: [
          {
            id: `code_${Date.now()}`,
            label,
            kind: "object",
            summary: `${code.language} · ${lineCount} lines`,
            contextPrompt: `File: ${label} (${code.language}, ${lineCount} lines)`,
          },
        ],
        mode: "draft",
      });
      setStatusBanner("已将脚本上下文发送至左侧 Agent 对话框");
    },
    [code.content, code.fileName, code.filePath, code.language, lineCount, onSendToAgent, selectedTargetId, setStatusBanner],
  );

  const handleExecuteOnBlender = useCallback(async () => {
    if (running) return;
    setRunning(true);
    setRunNotice({
      tone: "info",
      text: `正在向 ${selectedTargetId} 提交无头 Blender Cycles 任务...`,
    });

    try {
      const caseName = (code.fileName || "studio_script").replace(/\.[^.]+$/, "");
      const res = await fetch("/api/pcagent/blender", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "run_script",
          targetId: selectedTargetId,
          caseName,
          scriptContent: code.content,
          samples: 64,
          resolution: [1280, 720],
        }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        run?: NedoRunRecord;
        error?: string;
        code?: string;
      };

      if (!res.ok || !data.ok) {
        setRunNotice({
          tone: "warn",
          text: data.error || "Blender 无头执行服务暂未连接",
          canFallbackToAgent: true,
        });
        return;
      }

      const run = data.run;
      let loadedAny = false;

      if (run) {
        // Auto-load resulting GLB if available
        const glbArtifact = run.artifacts?.find(
          (a) => a.kind === "glb_asset" || a.name.toLowerCase().endsWith(".glb"),
        );
        const glbPath = run.blender?.glbPath || glbArtifact?.localPath;
        if (glbPath) {
          addGlbNode({
            name: `${run.caseName || caseName}.glb`,
            sourceUrl: toSceneFileUrl(glbPath),
            sourcePath: glbPath,
            replaceStarter: false,
          });
          loadedAny = true;
        }

        // Auto-register resulting PNG renders
        const primaryImg = run.blender?.primaryImagePath;
        if (primaryImg) {
          addRenderItem({
            id: `run_img_${run.runId}`,
            title: `${run.caseName || caseName} · Cycles`,
            kind: "render",
            runId: run.runId,
            filePath: primaryImg,
            url: toSceneFileUrl(primaryImg),
            createdAt: new Date().toISOString(),
            engine: run.blender?.renderEngine || "CYCLES",
            resolution: run.blender?.resolution,
          });
          loadedAny = true;
        }

        const multiviewImg = run.blender?.multiviewImagePath;
        if (multiviewImg) {
          addRenderItem({
            id: `run_qa_${run.runId}`,
            title: `${run.caseName || caseName} · 2×2 QA`,
            kind: "multiview",
            runId: run.runId,
            filePath: multiviewImg,
            url: toSceneFileUrl(multiviewImg),
            createdAt: new Date().toISOString(),
            engine: run.blender?.renderEngine || "CYCLES",
          });
          loadedAny = true;
        }
      }

      setRunNotice({
        tone: "success",
        text: loadedAny
          ? `Blender 任务完成 (${run?.runId ?? ""})，已自动载入 GLB 与渲染图！`
          : `已提交 Blender 任务 ${run?.runId ?? ""}（状态：${run?.status ?? "running"}）`,
        loadedAssets: loadedAny,
      });
      setStatusBanner(`Blender 任务已提交：${run?.caseName ?? caseName}`);
      void refreshSidebar();
    } catch (err) {
      setRunNotice({
        tone: "error",
        text: err instanceof Error ? err.message : "提交 Blender 脚本执行失败",
        canFallbackToAgent: true,
      });
    } finally {
      setRunning(false);
    }
  }, [
    addGlbNode,
    addRenderItem,
    code.content,
    code.fileName,
    refreshSidebar,
    running,
    selectedTargetId,
    setStatusBanner,
  ]);

  const handleEditorKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        void handleSave();
        return;
      }
      if (e.key === "Tab" && !readOnly) {
        e.preventDefault();
        const ta = e.currentTarget;
        const start = ta.selectionStart;
        const end = ta.selectionEnd;
        const next = `${code.content.slice(0, start)}  ${code.content.slice(end)}`;
        setCodeState({ content: next, dirty: true });
        requestAnimationFrame(() => {
          ta.selectionStart = ta.selectionEnd = start + 2;
        });
      }
    },
    [code.content, handleSave, readOnly, setCodeState],
  );

  return (
    <div className="flex h-full w-full overflow-hidden bg-[#0f1014] text-[12px] text-zinc-200">
      {/* Left mini file browser */}
      <aside className="flex w-[224px] shrink-0 flex-col border-r border-white/[0.08] bg-[#121318] select-none">
        <div className="flex h-10 items-center justify-between border-b border-white/[0.08] px-2.5">
          <span className="text-[11px] font-semibold uppercase tracking-wider text-zinc-400">
            脚本与配置
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={handleCreateNewScript}
              title="新建 bpy 脚本"
              className="flex h-6 w-6 items-center justify-center rounded border border-white/[0.08] bg-[#181920] text-zinc-300 hover:border-[#4f8cff]/40 hover:text-[#8abaff]"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.6} />
            </button>
            <button
              type="button"
              onClick={() => void refreshSidebar()}
              title="刷新工作区脚本"
              className="flex h-6 w-6 items-center justify-center rounded border border-white/[0.08] bg-[#181920] text-zinc-400 hover:text-zinc-100"
            >
              <RefreshCw
                className={`h-3 w-3 ${loadingFiles ? "animate-spin" : ""}`}
                strokeWidth={1.6}
              />
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-3">
          {/* Built-in Templates */}
          <div>
            <div className="mb-1 px-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              内建模板
            </div>
            <div className="space-y-0.5">
              <FileRowButton
                active={!code.filePath && code.fileName === "studio_scene.py"}
                icon={<FileCode className="h-3.5 w-3.5 text-sky-400" strokeWidth={1.6} />}
                label="studio_scene.py"
                tag="bpy"
                onClick={() => openTemplate("studio_scene.py", DEFAULT_BPY_TEMPLATE)}
              />
              <FileRowButton
                active={!code.filePath && code.fileName === "cloth_turntable.py"}
                icon={<FileCode className="h-3.5 w-3.5 text-amber-400" strokeWidth={1.6} />}
                label="cloth_turntable.py"
                tag="cloth"
                onClick={() => openTemplate("cloth_turntable.py", CLOTH_TURNTABLE_TEMPLATE)}
              />
            </div>
          </div>

          {/* MCP & Repo Config */}
          <div>
            <div className="mb-1 px-1.5 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
              MCP 配置
            </div>
            <FileRowButton
              active={code.filePath === ".pi/mcp.json"}
              icon={<Wrench className="h-3.5 w-3.5 text-emerald-400" strokeWidth={1.6} />}
              label=".pi/mcp.json"
              tag="ro"
              onClick={() => void openRemoteFile(".pi/mcp.json", "mcp.json")}
            />
          </div>

          {/* Workspace Scripts & Run Configs */}
          <div>
            <div className="mb-1 flex items-center justify-between px-1.5">
              <span className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                工作区文件
              </span>
              <span className="font-mono text-[9.5px] tabular-nums text-zinc-600">
                {workspaceFiles.length}
              </span>
            </div>
            {workspaceFiles.length === 0 ? (
              <div className="px-2 py-2 text-[11px] text-zinc-500">
                保存脚本后将显示在 scripts/ 目录
              </div>
            ) : (
              <div className="space-y-0.5">
                {workspaceFiles.map((wf) => (
                  <FileRowButton
                    key={wf.relativePath}
                    active={code.filePath === wf.relativePath}
                    icon={
                      <FileCode
                        className={`h-3.5 w-3.5 ${
                          wf.language === "python"
                            ? "text-sky-400"
                            : wf.language === "yaml"
                              ? "text-amber-300"
                              : "text-emerald-400"
                        }`}
                        strokeWidth={1.6}
                      />
                    }
                    label={wf.name}
                    subtitle={wf.relativePath}
                    tag={wf.writable ? undefined : "ro"}
                    onClick={() => void openRemoteFile(wf.relativePath, wf.name)}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      </aside>

      {/* Editor column */}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Top Action Bar */}
        <div className="flex min-h-10 shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-white/[0.08] bg-[#14151a] px-3 py-1.5 select-none">
          <div className="flex min-w-0 items-center gap-2">
            <FileCode className="h-4 w-4 shrink-0 text-[#7cb0ff]" strokeWidth={1.6} />
            <span className="truncate font-mono text-[12px] font-medium text-zinc-100">
              {code.filePath || code.fileName}
            </span>
            <span className="shrink-0 rounded border border-white/[0.08] bg-white/[0.04] px-1.5 py-0.5 font-mono text-[10px] uppercase text-zinc-400">
              {code.language}
            </span>
            {readOnly ? (
              <span className="shrink-0 rounded border border-amber-500/30 bg-amber-500/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                只读
              </span>
            ) : code.dirty ? (
              <span className="h-2 w-2 shrink-0 rounded-full bg-[#4f8cff]" title="有未保存更改" />
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <select
              value={selectedTargetId}
              onChange={(e) => setSelectedTargetId(e.target.value)}
              title="选择执行 Blender 的 RTX 5090 节点"
              className="h-7 shrink-0 rounded-md border border-white/[0.08] bg-[#181920] px-2 font-mono text-[11px] text-zinc-200 outline-none focus:border-[#4f8cff]/60"
            >
              {targets.length === 0 ? (
                <option value="media_5090_8">media_5090_8</option>
              ) : (
                targets.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.id}
                  </option>
                ))
              )}
            </select>

            <button
              type="button"
              disabled={saving || readOnly}
              onClick={() => void handleSave()}
              title="保存脚本到 pcagent_workspace/scripts/ (Ctrl+S)"
              className="flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-white/[0.08] bg-[#191b22] px-2 text-[11.5px] text-zinc-200 transition-colors hover:border-white/[0.16] hover:bg-[#232530] disabled:pointer-events-none disabled:opacity-40"
            >
              <Save className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
              <span>{saving ? "保存中..." : "保存"}</span>
            </button>

            <button
              type="button"
              onClick={() => handleAskAgentReview(false)}
              className="flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-white/[0.08] bg-[#191b22] px-2 text-[11.5px] text-zinc-200 transition-colors hover:border-[#4f8cff]/40 hover:text-[#8abaff]"
            >
              <Sparkles className="h-3.5 w-3.5 shrink-0 text-[#7cb0ff]" strokeWidth={1.6} />
              <span>Agent 审阅</span>
            </button>

            <button
              type="button"
              disabled={running || code.language !== "python"}
              onClick={() => void handleExecuteOnBlender()}
              title={
                code.language !== "python"
                  ? "仅 Python (.py) bpy 脚本可直接提交给 Blender 执行"
                  : "在远程 RTX 5090 上无头运行此 bpy 脚本并渲染"
              }
              className="flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border border-[#4f8cff]/55 bg-[#4f8cff]/22 px-2.5 text-[11.5px] font-medium text-[#9cc2ff] transition-colors hover:bg-[#4f8cff]/35 hover:text-white disabled:pointer-events-none disabled:opacity-40"
            >
              <Play className={`h-3.5 w-3.5 shrink-0 ${running ? "animate-pulse" : ""}`} strokeWidth={1.7} />
              <span>
                {running ? "执行中..." : "RTX 5090 运行渲染"}
              </span>
            </button>
          </div>
        </div>

        {/* Status banner for run / save feedback */}
        {runNotice ? (
          <div
            className={`flex items-center justify-between gap-2 border-b px-3 py-1.5 text-[11.5px] ${
              runNotice.tone === "success"
                ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-300"
                : runNotice.tone === "warn"
                  ? "border-amber-500/25 bg-amber-500/10 text-amber-300"
                  : runNotice.tone === "error"
                    ? "border-rose-500/25 bg-rose-500/10 text-rose-300"
                    : "border-[#4f8cff]/25 bg-[#4f8cff]/10 text-[#8abaff]"
            }`}
          >
            <div className="flex min-w-0 items-center gap-1.5">
              {runNotice.tone === "success" ? (
                <Check className="h-3.5 w-3.5 shrink-0" strokeWidth={1.8} />
              ) : (
                <AlertCircle className="h-3.5 w-3.5 shrink-0" strokeWidth={1.6} />
              )}
              <span className="truncate">{runNotice.text}</span>
            </div>

            <div className="flex shrink-0 items-center gap-1.5">
              {runNotice.loadedAssets ? (
                <button
                  type="button"
                  onClick={() => setMode("edit")}
                  className="flex h-6 items-center gap-1 rounded border border-emerald-400/40 bg-emerald-500/20 px-2 text-[11px] font-medium text-emerald-200 hover:bg-emerald-500/30"
                >
                  <Eye className="h-3 w-3" strokeWidth={1.6} />
                  <span>切回 3D 视口查看</span>
                </button>
              ) : null}
              {runNotice.canFallbackToAgent ? (
                <button
                  type="button"
                  onClick={() => handleAskAgentReview(true)}
                  className="flex h-6 items-center gap-1 rounded border border-[#4f8cff]/45 bg-[#4f8cff]/20 px-2 text-[11px] font-medium text-[#9cc2ff] hover:bg-[#4f8cff]/30"
                >
                  <Sparkles className="h-3 w-3" strokeWidth={1.6} />
                  <span>转交 Agent 执行</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Code Editor Body with Synchronized Line Number Gutter */}
        <div className="relative flex flex-1 overflow-hidden bg-[#0f1014]">
          <div
            ref={gutterRef}
            aria-hidden="true"
            className="w-12 shrink-0 overflow-hidden border-r border-white/[0.06] bg-[#111217] py-3 pr-2.5 text-right font-mono text-[12px] leading-[1.6] tabular-nums text-zinc-600 select-none"
          >
            {Array.from({ length: lineCount }, (_, idx) => (
              <div key={idx}>{idx + 1}</div>
            ))}
          </div>

          <textarea
            ref={textareaRef}
            value={code.content}
            readOnly={readOnly}
            spellCheck={false}
            autoCapitalize="off"
            autoComplete="off"
            autoCorrect="off"
            onScroll={(e) => {
              if (gutterRef.current) {
                gutterRef.current.scrollTop = e.currentTarget.scrollTop;
              }
            }}
            onChange={(e) => setCodeState({ content: e.target.value, dirty: true })}
            onKeyDown={handleEditorKeyDown}
            className="h-full flex-1 resize-none overflow-auto bg-transparent p-3 font-mono text-[12.5px] leading-[1.6] text-zinc-100 outline-none selection:bg-[#4f8cff]/35"
          />
        </div>
      </div>
    </div>
  );
}

function FileRowButton({
  active,
  icon,
  label,
  subtitle,
  tag,
  onClick,
}: {
  active: boolean;
  icon: React.ReactNode;
  label: string;
  subtitle?: string;
  tag?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={subtitle || label}
      className={`flex w-full items-center gap-1.5 rounded-md border px-2 py-1.5 text-left transition-colors ${
        active
          ? "border-[#4f8cff]/40 bg-[#4f8cff]/15 text-[#9cc2ff]"
          : "border-transparent text-zinc-300 hover:bg-white/[0.05] hover:text-zinc-100"
      }`}
    >
      <span className="shrink-0">{icon}</span>
      <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{label}</span>
      {tag ? (
        <span className="shrink-0 rounded bg-white/[0.05] px-1 py-0.5 font-mono text-[9px] uppercase text-zinc-500">
          {tag}
        </span>
      ) : null}
    </button>
  );
}
