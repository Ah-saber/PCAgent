import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { NextResponse } from "next/server";
import { getPcagentRuntime } from "@/lib/pcagent-runtime";
import type { NedoRunRecord } from "../../../../../core/src/types";
import type { StudioRenderItem, StudioSceneDocument } from "@/lib/studio/studio-store";

export const runtime = "nodejs";

const ALLOWED_BINARY_EXTS = new Set([
  ".glb",
  ".gltf",
  ".obj",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".mp4",
  ".json",
  ".py",
  ".yaml",
  ".yml",
]);

const ALLOWED_TEXT_EXTS = new Set([".py", ".yaml", ".yml", ".json", ".md"]);

const MIME_BY_EXT: Record<string, string> = {
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".obj": "text/plain; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".json": "application/json; charset=utf-8",
  ".py": "text/x-python; charset=utf-8",
  ".yaml": "application/x-yaml; charset=utf-8",
  ".yml": "application/x-yaml; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
};

const MAX_TEXT_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_SCAN_DEPTH = 6;

export interface SceneSummary {
  id: string;
  name: string;
  versionLabel: string;
  updatedAt: string;
  nodeCount: number;
  filePath: string;
  relativePath: string;
}

export interface WorkspaceGlbAsset {
  id: string;
  name: string;
  filePath: string;
  relativePath: string;
  url: string;
  sizeBytes: number;
  updatedAt: string;
  runId?: string;
  caseName?: string;
  sourceRunId?: string;
  runStatus?: NedoRunRecord["status"];
  previewUrl?: string;
}

export interface WorkspaceCodeFile {
  name: string;
  filePath: string;
  relativePath: string;
  language: "python" | "yaml" | "json";
  sizeBytes: number;
  updatedAt: string;
  writable: boolean;
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

function sanitizeSlug(raw: string, fallback = "default_studio"): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return cleaned || fallback;
}

function isInsideRoot(rootReal: string, targetPath: string): boolean {
  const rel = relative(rootReal, targetPath);
  return Boolean(rel) && rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function getRealRoot(dir: string): string {
  mkdirSync(dir, { recursive: true });
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

/**
 * Strictly resolves a requested path inside `stateDir` (`pcagent_workspace/`).
 * Prevents `..` traversal, Windows drive escapes, null bytes, and symlink escapes.
 */
function resolveSafeWorkspaceFile(stateDir: string, requestedPath: string): string | null {
  if (!requestedPath || requestedPath.includes("\0")) return null;
  const trimmed = requestedPath.trim();
  if (!trimmed) return null;

  const rootReal = getRealRoot(stateDir);
  const candidate = isAbsolute(trimmed) ? resolve(trimmed) : resolve(rootReal, trimmed);

  if (!isInsideRoot(rootReal, candidate)) {
    return null;
  }

  if (existsSync(candidate)) {
    try {
      const realTarget = realpathSync(candidate);
      if (!isInsideRoot(rootReal, realTarget)) {
        return null;
      }
      return realTarget;
    } catch {
      return null;
    }
  }

  // For non-existent target paths (e.g. write_text), verify nearest existing ancestor is inside rootReal
  let probe = dirname(candidate);
  while (probe && probe !== dirname(probe)) {
    if (existsSync(probe)) {
      try {
        const realAncestor = realpathSync(probe);
        if (realAncestor !== rootReal && !isInsideRoot(rootReal, realAncestor)) {
          return null;
        }
      } catch {
        return null;
      }
      break;
    }
    probe = dirname(probe);
  }

  return candidate;
}

interface ScannedFile {
  fullPath: string;
  relativePath: string;
  name: string;
  ext: string;
  sizeBytes: number;
  mtimeMs: number;
  updatedAt: string;
}

function scanWorkspaceSubdir(
  rootReal: string,
  subdirName: string,
  allowedExts: Set<string>,
  depthLimit = MAX_SCAN_DEPTH,
): ScannedFile[] {
  const startDir = join(rootReal, subdirName);
  if (!existsSync(startDir)) return [];

  const results: ScannedFile[] = [];

  function walk(dir: string, depth: number) {
    if (depth > depthLimit) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if (!allowedExts.has(ext)) continue;
        try {
          const st = statSync(fullPath);
          const relPosix = toPosix(relative(rootReal, fullPath));
          if (relPosix.startsWith("..")) continue;
          results.push({
            fullPath,
            relativePath: relPosix,
            name: entry.name,
            ext,
            sizeBytes: st.size,
            mtimeMs: st.mtimeMs,
            updatedAt: st.mtime.toISOString(),
          });
        } catch {
          // Ignore transient stat failures
        }
      }
    }
  }

  walk(startDir, 0);
  return results;
}

function extractRunIdFromRelPath(relPosix: string): string | undefined {
  const parts = relPosix.split("/");
  if (parts[0] === "runs" && parts.length >= 3 && parts[1]) {
    return parts[1];
  }
  return undefined;
}

function buildSceneUrl(relativePath: string): string {
  return `/api/pcagent/scenes?file=${encodeURIComponent(toPosix(relativePath))}`;
}

function listSavedScenes(rootReal: string): SceneSummary[] {
  const scenesDir = join(rootReal, "scenes");
  mkdirSync(scenesDir, { recursive: true });
  let entries;
  try {
    entries = readdirSync(scenesDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const summaries: SceneSummary[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || extname(entry.name).toLowerCase() !== ".json") continue;
    const fullPath = join(scenesDir, entry.name);
    try {
      const raw = readFileSync(fullPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<StudioSceneDocument>;
      if (parsed.schemaVersion !== "pcagent.studio_scene/v1" && !Array.isArray(parsed.nodes)) {
        continue;
      }
      const st = statSync(fullPath);
      const id = typeof parsed.id === "string" && parsed.id.trim()
        ? parsed.id.trim()
        : entry.name.replace(/\.json$/i, "");
      summaries.push({
        id,
        name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : id,
        versionLabel: typeof parsed.versionLabel === "string" ? parsed.versionLabel : "v1",
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : st.mtime.toISOString(),
        nodeCount: Array.isArray(parsed.nodes) ? parsed.nodes.length : 0,
        filePath: fullPath,
        relativePath: toPosix(relative(rootReal, fullPath)),
      });
    } catch {
      // Skip malformed scene json
    }
  }

  return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function hasRolloutAvailable(run: NedoRunRecord): boolean {
  if (run.localRunDir && existsSync(join(run.localRunDir, "rollout.npz"))) {
    return true;
  }
  return run.artifacts.some(
    (a) => a.kind === "rollout_npz" || a.name === "rollout.npz" || a.name.endsWith("rollout.npz"),
  );
}

export async function GET(request: Request) {
  const rt = getPcagentRuntime();
  const rootReal = getRealRoot(rt.stateDir);
  mkdirSync(join(rootReal, "scenes"), { recursive: true });

  const url = new URL(request.url);
  const requestedFile = url.searchParams.get("file");

  if (requestedFile !== null) {
    const ext = extname(requestedFile).toLowerCase();
    if (!ALLOWED_BINARY_EXTS.has(ext)) {
      return NextResponse.json(
        { error: `File extension "${ext || "(none)"}" is not permitted.` },
        { status: 403 },
      );
    }
    const resolved = resolveSafeWorkspaceFile(rootReal, requestedFile);
    if (!resolved) {
      return NextResponse.json(
        { error: "Access denied: path must remain strictly inside pcagent_workspace." },
        { status: 403 },
      );
    }
    if (!existsSync(resolved)) {
      return NextResponse.json({ error: "File not found." }, { status: 404 });
    }
    try {
      const st = statSync(resolved);
      if (!st.isFile()) {
        return NextResponse.json({ error: "Requested path is not a regular file." }, { status: 400 });
      }
      const buffer = readFileSync(resolved);
      const mimeType = MIME_BY_EXT[ext] ?? "application/octet-stream";
      return new Response(buffer, {
        status: 200,
        headers: {
          "Content-Type": mimeType,
          "Content-Length": String(buffer.byteLength),
          "Cache-Control": "no-store",
        },
      });
    } catch (err) {
      return NextResponse.json(
        { error: err instanceof Error ? err.message : String(err) },
        { status: 500 },
      );
    }
  }

  // Listing mode
  const allRuns = rt.runManager.listRuns();
  const runMap = new Map<string, NedoRunRecord>(allRuns.map((r) => [r.runId, r]));

  const scenes = listSavedScenes(rootReal);

  // Scan 3D mesh assets across runs/, assets/, scenes/
  const glbExts = new Set([".glb", ".gltf", ".obj"]);
  const rawGlbFiles = [
    ...scanWorkspaceSubdir(rootReal, "runs", glbExts),
    ...scanWorkspaceSubdir(rootReal, "assets", glbExts),
    ...scanWorkspaceSubdir(rootReal, "scenes", glbExts),
  ].sort((a, b) => b.mtimeMs - a.mtimeMs);

  const glbAssets: WorkspaceGlbAsset[] = rawGlbFiles.map((f) => {
    const runId = extractRunIdFromRelPath(f.relativePath);
    const run = runId ? runMap.get(runId) : undefined;
    const preview = run?.blender?.primaryImagePath;
    return {
      caseName: run?.caseName,
      runStatus: run?.status,
      sourceRunId: run?.blender?.sourceRunId,
      previewUrl: preview ? buildSceneUrl(toPosix(relative(rootReal, preview))) : undefined,
      id: `glb_${f.relativePath.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
      name: f.name,
      filePath: f.fullPath,
      relativePath: f.relativePath,
      url: buildSceneUrl(f.relativePath),
      sizeBytes: f.sizeBytes,
      updatedAt: f.updatedAt,
      ...(runId ? { runId } : {}),
    };
  });

  // Scan renders (.png/.jpg/.jpeg/.webp/.mp4) under runs/
  const renderExts = new Set([".png", ".jpg", ".jpeg", ".webp", ".mp4"]);
  const rawRenderFiles = scanWorkspaceSubdir(rootReal, "runs", renderExts).sort(
    (a, b) => b.mtimeMs - a.mtimeMs,
  );

  const renders: StudioRenderItem[] = rawRenderFiles.map((f) => {
    const runId = extractRunIdFromRelPath(f.relativePath);
    const run = runId ? runMap.get(runId) : undefined;
    const lowerName = f.name.toLowerCase();
    const kind: StudioRenderItem["kind"] =
      f.ext === ".mp4"
        ? "video"
        : lowerName.includes("multiview") || lowerName.startsWith("qa_")
          ? "multiview"
          : "render";
    const titlePrefix = run?.caseName ? `${run.caseName} · ` : runId ? `${runId.slice(0, 18)} · ` : "";
    return {
      id: `render_${f.relativePath.replace(/[^a-zA-Z0-9_-]/g, "_")}`,
      title: `${titlePrefix}${f.name}`,
      kind,
      ...(runId ? { runId } : {}),
      filePath: f.fullPath,
      url: buildSceneUrl(f.relativePath),
      createdAt: f.updatedAt,
      ...(run?.blender?.resolution ? { resolution: run.blender.resolution } : {}),
      ...(run?.blender?.renderEngine
        ? { engine: run.blender.renderEngine }
        : lowerName.includes("cycles")
          ? { engine: "CYCLES" }
          : undefined),
    };
  });

  const rolloutRuns = allRuns.filter(hasRolloutAvailable);

  // Also scan workspace code/config files for StudioCodeView
  const codeExts = new Set([".py", ".yaml", ".yml", ".json"]);
  const rawScriptFiles = [
    ...scanWorkspaceSubdir(rootReal, "scripts", codeExts),
    ...scanWorkspaceSubdir(rootReal, "runs", codeExts, 3),
  ]
    .filter((f) => f.sizeBytes <= MAX_TEXT_BYTES)
    .sort((a, b) => b.mtimeMs - a.mtimeMs)
    .slice(0, 50);

  const workspaceFiles: WorkspaceCodeFile[] = rawScriptFiles.map((f) => ({
    name: f.name,
    filePath: f.fullPath,
    relativePath: f.relativePath,
    language: f.ext === ".py" ? "python" : f.ext === ".json" ? "json" : "yaml",
    sizeBytes: f.sizeBytes,
    updatedAt: f.updatedAt,
    writable: f.relativePath.startsWith("scripts/") || f.relativePath.startsWith("scenes/"),
  }));

  return NextResponse.json({
    scenes,
    glbAssets,
    renders,
    rolloutRuns,
    workspaceFiles,
  });
}

export async function POST(request: Request) {
  const rt = getPcagentRuntime();
  const rootReal = getRealRoot(rt.stateDir);
  const scenesDir = join(rootReal, "scenes");
  mkdirSync(scenesDir, { recursive: true });

  try {
    const body = (await request.json()) as {
      action?: "save" | "load" | "read_text" | "write_text";
      scene?: StudioSceneDocument;
      sceneId?: string;
      filePath?: string;
      content?: string;
    };

    const action = body.action;

    if (action === "save") {
      const scene = body.scene;
      if (!scene || typeof scene !== "object" || !Array.isArray(scene.nodes)) {
        return NextResponse.json({ error: "Invalid scene document payload." }, { status: 400 });
      }
      const safeId = sanitizeSlug(typeof scene.id === "string" ? scene.id : "default_studio");
      const normalized: StudioSceneDocument = {
        ...scene,
        schemaVersion: "pcagent.studio_scene/v1",
        id: safeId,
        name: typeof scene.name === "string" && scene.name.trim() ? scene.name.trim() : safeId,
        versionLabel: typeof scene.versionLabel === "string" && scene.versionLabel.trim() ? scene.versionLabel.trim() : "v1",
        updatedAt: new Date().toISOString(),
        background: typeof scene.background === "string" ? scene.background : "#131419",
        showGrid: typeof scene.showGrid === "boolean" ? scene.showGrid : true,
        nodes: scene.nodes,
      };
      const outPath = resolveSafeWorkspaceFile(rootReal, join("scenes", `${safeId}.json`));
      if (!outPath) {
        return NextResponse.json({ error: "Invalid scene target path." }, { status: 400 });
      }
      writeFileSync(outPath, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
      return NextResponse.json({
        ok: true,
        scene: normalized,
        relativePath: `scenes/${safeId}.json`,
      });
    }

    if (action === "load") {
      if (!body.sceneId || typeof body.sceneId !== "string") {
        return NextResponse.json({ error: "sceneId is required." }, { status: 400 });
      }
      const safeId = sanitizeSlug(body.sceneId, "");
      if (!safeId) {
        return NextResponse.json({ error: "Invalid sceneId." }, { status: 400 });
      }
      const targetPath = resolveSafeWorkspaceFile(rootReal, join("scenes", `${safeId}.json`));
      if (!targetPath || !existsSync(targetPath)) {
        return NextResponse.json({ error: `Scene not found: ${safeId}` }, { status: 404 });
      }
      const parsed = JSON.parse(readFileSync(targetPath, "utf8")) as StudioSceneDocument;
      return NextResponse.json({ ok: true, scene: parsed });
    }

    if (action === "read_text") {
      const requestedPath = typeof body.filePath === "string" ? body.filePath.trim() : "";
      if (!requestedPath || requestedPath.includes("\0")) {
        return NextResponse.json({ error: "filePath is required." }, { status: 400 });
      }
      const ext = extname(requestedPath).toLowerCase();
      if (!ALLOWED_TEXT_EXTS.has(ext)) {
        return NextResponse.json(
          { error: `Extension "${ext}" is not readable as text.` },
          { status: 403 },
        );
      }

      // Allow reading repo's `.pi/mcp.json` explicitly for Code mode inspection
      const repoRoot = resolve(rootReal, "..");
      const repoMcpPath = resolve(repoRoot, ".pi", "mcp.json");
      const normalizedReq = toPosix(requestedPath);
      const isRepoMcpRequest =
        normalizedReq === ".pi/mcp.json" || resolve(requestedPath) === repoMcpPath;

      let targetPath: string | null = null;
      let readOnly = false;

      if (isRepoMcpRequest) {
        if (!existsSync(repoMcpPath)) {
          return NextResponse.json({
            ok: true,
            filePath: ".pi/mcp.json",
            content: '{\n  "mcpServers": {}\n}\n',
            readOnly: true,
            exists: false,
          });
        }
        targetPath = repoMcpPath;
        readOnly = true;
      } else {
        targetPath = resolveSafeWorkspaceFile(rootReal, requestedPath);
        if (!targetPath) {
          return NextResponse.json(
            { error: "Access denied: read_text is restricted to pcagent_workspace and .pi/mcp.json." },
            { status: 403 },
          );
        }
        if (!existsSync(targetPath)) {
          return NextResponse.json({ error: "File not found." }, { status: 404 });
        }
        const relPosix = toPosix(relative(rootReal, targetPath));
        readOnly = !(relPosix.startsWith("scripts/") || relPosix.startsWith("scenes/"));
      }

      const st = statSync(targetPath);
      if (!st.isFile()) {
        return NextResponse.json({ error: "Target is not a regular file." }, { status: 400 });
      }
      if (st.size > MAX_TEXT_BYTES) {
        return NextResponse.json({ error: "File exceeds 2 MiB text read limit." }, { status: 413 });
      }

      const content = readFileSync(targetPath, "utf8");
      return NextResponse.json({
        ok: true,
        filePath: isRepoMcpRequest ? ".pi/mcp.json" : toPosix(relative(rootReal, targetPath)),
        content,
        readOnly,
        exists: true,
      });
    }

    if (action === "write_text") {
      const requestedPath = typeof body.filePath === "string" ? body.filePath.trim() : "";
      const content = typeof body.content === "string" ? body.content : null;
      if (!requestedPath || requestedPath.includes("\0") || content === null) {
        return NextResponse.json({ error: "filePath and content are required." }, { status: 400 });
      }
      if (Buffer.byteLength(content, "utf8") > MAX_TEXT_BYTES) {
        return NextResponse.json({ error: "Content exceeds 2 MiB limit." }, { status: 413 });
      }
      const ext = extname(requestedPath).toLowerCase();
      if (!ALLOWED_TEXT_EXTS.has(ext)) {
        return NextResponse.json(
          { error: `Extension "${ext}" is not permitted for write_text.` },
          { status: 403 },
        );
      }

      const resolved = resolveSafeWorkspaceFile(rootReal, requestedPath);
      if (!resolved) {
        return NextResponse.json(
          { error: "Access denied: write_text is strictly workspace-scoped." },
          { status: 403 },
        );
      }

      const relPosix = toPosix(relative(rootReal, resolved));
      const allowedWritePrefix =
        relPosix.startsWith("scripts/") || relPosix.startsWith("scenes/");
      if (!allowedWritePrefix) {
        return NextResponse.json(
          { error: "Access denied: write_text may only write under scripts/ or scenes/." },
          { status: 403 },
        );
      }

      mkdirSync(dirname(resolved), { recursive: true });
      writeFileSync(resolved, content, "utf8");
      return NextResponse.json({
        ok: true,
        filePath: resolved,
        relativePath: relPosix,
      });
    }

    return NextResponse.json({ error: `Unsupported action: ${String(action)}` }, { status: 400 });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : String(err) },
      { status: 400 },
    );
  }
}
