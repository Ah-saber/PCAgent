"use client";

import { useCallback, useMemo, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import {
  Box,
  Circle,
  Copy,
  Crosshair,
  Cylinder,
  Eye,
  EyeOff,
  FileBox,
  Layers,
  Lightbulb,
  Lock,
  Orbit,
  Plus,
  Search,
  Send,
  Sparkles,
  Square,
  Sun,
  Trash2,
  Unlock,
  Video,
  X,
} from "lucide-react";
import {
  useStudioStore,
  type StudioNodeKind,
  type StudioSceneNode,
  type StudioSelectionPayload,
} from "@/lib/studio/studio-store";

export interface StudioOutlinerProps {
  onSendToAgent: (payload: StudioSelectionPayload) => void;
}

function formatCompactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

function NodeKindIcon({ kind }: { kind: StudioNodeKind }) {
  switch (kind) {
    case "nedo_rollout":
      return <Sparkles className="h-3.5 w-3.5 shrink-0 text-amber-400" strokeWidth={1.6} />;
    case "glb":
      return <FileBox className="h-3.5 w-3.5 shrink-0 text-sky-400" strokeWidth={1.6} />;
    case "light":
      return <Sun className="h-3.5 w-3.5 shrink-0 text-yellow-300" strokeWidth={1.6} />;
    case "camera":
      return <Video className="h-3.5 w-3.5 shrink-0 text-violet-400" strokeWidth={1.6} />;
    case "group":
      return <Layers className="h-3.5 w-3.5 shrink-0 text-emerald-400" strokeWidth={1.6} />;
    case "mesh":
    case "primitive":
    default:
      return <Box className="h-3.5 w-3.5 shrink-0 text-[#7cb0ff]" strokeWidth={1.6} />;
  }
}

function summarizeNode(node: StudioSceneNode): string {
  const pos = node.position.map((v) => v.toFixed(2)).join(", ");
  const parts = [`kind=${node.kind}`, `pos=[${pos}]`];
  if (node.primitiveType) parts.push(`primitive=${node.primitiveType}`);
  if (node.runId) parts.push(`runId=${node.runId}`);
  if (node.modelId) parts.push(`modelId=${node.modelId}`);
  if (node.sourcePath) parts.push(`path=${node.sourcePath}`);
  if (node.meshStats) parts.push(`${node.meshStats.vertices}v/${node.meshStats.faces}f`);
  return parts.join(" · ");
}

export function StudioOutliner({ onSendToAgent }: StudioOutlinerProps) {
  const nodes = useStudioStore((s) => s.nodes);
  const selectedIds = useStudioStore((s) => s.selectedIds);
  const hoveredId = useStudioStore((s) => s.hoveredId);
  const viewportActions = useStudioStore((s) => s.viewportActions);

  const selectNodes = useStudioStore((s) => s.selectNodes);
  const toggleSelectNode = useStudioStore((s) => s.toggleSelectNode);
  const setHoveredId = useStudioStore((s) => s.setHoveredId);
  const addPrimitive = useStudioStore((s) => s.addPrimitive);
  const addLight = useStudioStore((s) => s.addLight);
  const addCamera = useStudioStore((s) => s.addCamera);
  const renameNode = useStudioStore((s) => s.renameNode);
  const toggleNodeVisible = useStudioStore((s) => s.toggleNodeVisible);
  const toggleNodeLocked = useStudioStore((s) => s.toggleNodeLocked);
  const duplicateNode = useStudioStore((s) => s.duplicateNode);
  const removeNode = useStudioStore((s) => s.removeNode);

  const [query, setQuery] = useState("");
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [addOpen, setAddOpen] = useState(false);

  const filteredNodes = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return nodes;
    return nodes.filter(
      (n) =>
        n.name.toLowerCase().includes(q) ||
        n.kind.toLowerCase().includes(q) ||
        (n.runId && n.runId.toLowerCase().includes(q)),
    );
  }, [nodes, query]);

  const selectedNodes = useMemo(
    () => nodes.filter((n) => selectedIds.includes(n.id)),
    [nodes, selectedIds],
  );

  const commitRename = useCallback(() => {
    if (renamingId && renameDraft.trim()) {
      renameNode(renamingId, renameDraft);
    }
    setRenamingId(null);
  }, [renameDraft, renameNode, renamingId]);

  const sendNodesToAgent = useCallback(
    async (targetNodes: StudioSceneNode[]) => {
      if (targetNodes.length === 0) return;
      const snapshot = viewportActions
        ? await viewportActions.captureViewportPng(`obj_${targetNodes[0].name}`)
        : null;
      const chips = targetNodes.map((n) => ({
        id: `obj_${n.id}_${Date.now()}`,
        label: n.name,
        kind: (n.kind === "nedo_rollout" ? "rollout" : "object") as "object" | "rollout",
        objectName: n.name,
        summary: summarizeNode(n),
        contextPrompt: `场景对象 ${n.name} (${summarizeNode(n)})`,
      }));
      const names = targetNodes.map((n) => `\`${n.name}\``).join("、");
      const prompt =
        targetNodes.length === 1
          ? `请针对场景对象 ${names}（${summarizeNode(targetNodes[0])}）进行修改或优化：`
          : `请针对选中的 ${targetNodes.length} 个场景对象（${names}）进行协同调整：`;

      onSendToAgent({
        prompt,
        images: snapshot ? [snapshot] : undefined,
        chips,
        mode: "draft",
      });
    },
    [onSendToAgent, viewportActions],
  );

  return (
    <div className="flex h-full flex-col bg-[#121318] text-[12px] text-zinc-200 select-none">
      {/* Search + Quick Add Header */}
      <div className="flex items-center gap-1.5 border-b border-white/[0.08] px-2.5 py-2">
        <div className="relative flex flex-1 items-center">
          <Search
            className="pointer-events-none absolute left-2 h-3.5 w-3.5 text-zinc-500"
            strokeWidth={1.6}
          />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索对象..."
            className="h-7 w-full rounded-md border border-white/[0.08] bg-[#17181f] pl-7 pr-6 text-[11.5px] text-zinc-200 placeholder:text-zinc-500 outline-none focus:border-[#4f8cff]/50"
          />
          {query ? (
            <button
              type="button"
              onClick={() => setQuery("")}
              className="absolute right-1.5 text-zinc-500 hover:text-zinc-200"
            >
              <X className="h-3 w-3" strokeWidth={1.6} />
            </button>
          ) : null}
        </div>

        <Popover.Root open={addOpen} onOpenChange={setAddOpen}>
          <Popover.Trigger asChild>
            <button
              type="button"
              title="快速添加几何体或灯光"
              className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-white/[0.08] bg-[#1a1c24] text-zinc-300 transition-colors hover:border-[#4f8cff]/40 hover:bg-[#4f8cff]/15 hover:text-[#7cb0ff]"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={1.7} />
            </button>
          </Popover.Trigger>
          <Popover.Portal>
            <Popover.Content
              sideOffset={6}
              align="end"
              className="z-50 w-48 rounded-xl border border-white/[0.1] bg-[#16171e]/95 p-1.5 text-[12px] text-zinc-200 shadow-[0_14px_40px_rgba(0,0,0,0.6)] backdrop-blur-md outline-none"
            >
              <button
                type="button"
                onClick={() => {
                  addPrimitive("box");
                  setAddOpen(false);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-[#4f8cff]/15 hover:text-[#7cb0ff]"
              >
                <Box className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.6} />
                <span>Cube 立方体</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  addPrimitive("sphere");
                  setAddOpen(false);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-[#4f8cff]/15 hover:text-[#7cb0ff]"
              >
                <Circle className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.6} />
                <span>Sphere 球体</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  addPrimitive("plane");
                  setAddOpen(false);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-[#4f8cff]/15 hover:text-[#7cb0ff]"
              >
                <Square className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.6} />
                <span>Plane 平面</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  addPrimitive("cylinder");
                  setAddOpen(false);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-[#4f8cff]/15 hover:text-[#7cb0ff]"
              >
                <Cylinder className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.6} />
                <span>Cylinder 圆柱</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  addPrimitive("torus");
                  setAddOpen(false);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-[#4f8cff]/15 hover:text-[#7cb0ff]"
              >
                <Orbit className="h-3.5 w-3.5 text-zinc-400" strokeWidth={1.6} />
                <span>Torus 圆环</span>
              </button>
              <div className="my-1 h-px bg-white/[0.08]" />
              <button
                type="button"
                onClick={() => {
                  addLight("directional");
                  setAddOpen(false);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-[#4f8cff]/15 hover:text-[#7cb0ff]"
              >
                <Sun className="h-3.5 w-3.5 text-amber-300" strokeWidth={1.6} />
                <span>平行光 Directional</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  addLight("point");
                  setAddOpen(false);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-[#4f8cff]/15 hover:text-[#7cb0ff]"
              >
                <Lightbulb className="h-3.5 w-3.5 text-amber-300" strokeWidth={1.6} />
                <span>点光源 Point</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  addCamera();
                  setAddOpen(false);
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 hover:bg-[#4f8cff]/15 hover:text-[#7cb0ff]"
              >
                <Video className="h-3.5 w-3.5 text-violet-300" strokeWidth={1.6} />
                <span>摄像机 Camera</span>
              </button>
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      </div>

      {/* Summary count */}
      <div className="flex items-center justify-between border-b border-white/[0.05] px-3 py-1.5 text-[10.5px] text-zinc-500">
        <span>场景对象树</span>
        <span className="font-mono tabular-nums">{nodes.length} objects</span>
      </div>

      {/* Node list */}
      <div className="flex-1 overflow-y-auto px-1.5 py-1.5">
        {filteredNodes.length === 0 ? (
          <div className="px-3 py-8 text-center text-[11.5px] text-zinc-500">
            {query ? "未匹配到场景对象" : "场景为空，点击上方 + 添加几何体"}
          </div>
        ) : (
          <ul className="space-y-0.5">
            {filteredNodes.map((node) => {
              const selected = selectedIds.includes(node.id);
              const hovered = hoveredId === node.id;
              const isRenaming = renamingId === node.id;

              return (
                <li
                  key={node.id}
                  onMouseEnter={() => setHoveredId(node.id)}
                  onMouseLeave={() => {
                    if (hoveredId === node.id) setHoveredId(null);
                  }}
                  onClick={(e) => {
                    if (isRenaming) return;
                    if (e.shiftKey || e.metaKey || e.ctrlKey) {
                      toggleSelectNode(node.id);
                    } else {
                      selectNodes([node.id]);
                    }
                  }}
                  onDoubleClick={() => {
                    setRenamingId(node.id);
                    setRenameDraft(node.name);
                  }}
                  className={`group flex h-8 cursor-pointer items-center gap-1.5 rounded-md border px-2 transition-colors ${
                    selected
                      ? "border-[#4f8cff]/40 bg-[#4f8cff]/15 text-[#9cc2ff]"
                      : hovered
                        ? "border-white/[0.06] bg-white/[0.04] text-zinc-100"
                        : "border-transparent text-zinc-300 hover:bg-white/[0.04]"
                  } ${!node.visible ? "opacity-50" : ""}`}
                >
                  <NodeKindIcon kind={node.kind} />

                  {isRenaming ? (
                    <input
                      type="text"
                      autoFocus
                      value={renameDraft}
                      onClick={(e) => e.stopPropagation()}
                      onChange={(e) => setRenameDraft(e.target.value)}
                      onBlur={commitRename}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitRename();
                        if (e.key === "Escape") setRenamingId(null);
                      }}
                      className="h-5 min-w-0 flex-1 rounded border border-[#4f8cff]/60 bg-[#0f1014] px-1 text-[11.5px] text-zinc-100 outline-none"
                    />
                  ) : (
                    <span className="min-w-0 flex-1 truncate font-medium">{node.name}</span>
                  )}

                  {node.meshStats && !isRenaming ? (
                    <span className="hidden shrink-0 rounded bg-white/[0.04] px-1 py-0.5 font-mono text-[9.5px] tabular-nums text-zinc-500 group-hover:hidden sm:inline">
                      {formatCompactCount(node.meshStats.vertices)}v
                    </span>
                  ) : null}

                  {/* Action icons */}
                  <div
                    className={`flex shrink-0 items-center gap-0.5 ${
                      selected ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                    } transition-opacity`}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      onClick={() => viewportActions?.focusObject(node.id)}
                      title="聚焦视角"
                      className="flex h-5 w-5 items-center justify-center rounded text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100"
                    >
                      <Crosshair className="h-3 w-3" strokeWidth={1.6} />
                    </button>
                    <button
                      type="button"
                      onClick={() => duplicateNode(node.id)}
                      title="复制对象"
                      className="flex h-5 w-5 items-center justify-center rounded text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100"
                    >
                      <Copy className="h-3 w-3" strokeWidth={1.6} />
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleNodeVisible(node.id)}
                      title={node.visible ? "隐藏对象" : "显示对象"}
                      className="flex h-5 w-5 items-center justify-center rounded text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100"
                    >
                      {node.visible ? (
                        <Eye className="h-3 w-3" strokeWidth={1.6} />
                      ) : (
                        <EyeOff className="h-3 w-3 text-zinc-500" strokeWidth={1.6} />
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => toggleNodeLocked(node.id)}
                      title={node.locked ? "解锁对象" : "锁定对象"}
                      className="flex h-5 w-5 items-center justify-center rounded text-zinc-400 hover:bg-white/[0.08] hover:text-zinc-100"
                    >
                      {node.locked ? (
                        <Lock className="h-3 w-3 text-amber-400" strokeWidth={1.6} />
                      ) : (
                        <Unlock className="h-3 w-3" strokeWidth={1.6} />
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={node.locked}
                      onClick={() => removeNode(node.id)}
                      title={node.locked ? "对象已锁定" : "删除对象"}
                      className="flex h-5 w-5 items-center justify-center rounded text-zinc-400 hover:bg-rose-500/20 hover:text-rose-300 disabled:pointer-events-none disabled:opacity-30"
                    >
                      <Trash2 className="h-3 w-3" strokeWidth={1.6} />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Bottom contextual action bar */}
      <div className="border-t border-white/[0.08] bg-[#14151a] p-2">
        {selectedNodes.length > 0 ? (
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-[11px] text-zinc-400">
              已选 <span className="font-mono tabular-nums text-zinc-200">{selectedNodes.length}</span>{" "}
              项
            </span>
            <button
              type="button"
              onClick={() => void sendNodesToAgent(selectedNodes)}
              className="flex h-7 items-center gap-1.5 rounded-md border border-[#4f8cff]/45 bg-[#4f8cff]/18 px-2.5 text-[11.5px] font-medium text-[#8abaff] transition-colors hover:bg-[#4f8cff]/28 hover:text-white"
            >
              <Send className="h-3 w-3" strokeWidth={1.7} />
              <span>发给 Agent</span>
            </button>
          </div>
        ) : (
          <div className="text-center text-[11px] text-zinc-500">
            单击选中对象 · Shift 多选 · 双击重命名
          </div>
        )}
      </div>
    </div>
  );
}
