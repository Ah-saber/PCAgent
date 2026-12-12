import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
import type {
  NedoRunRecord,
  WorkspaceAssetCategory,
  WorkspaceAssetRecord,
  WorkspaceSpec,
} from "../types.ts";
import { inspectAsset } from "../nedo/asset-inspector.ts";

export interface IngestAssetInput {
  fileName: string;
  buffer?: Buffer;
  sourcePath?: string;
  source: WorkspaceAssetRecord["source"];
  solver?: string;
  tags?: string[];
}

function sanitizeFileName(raw: string): string {
  const base = basename(raw).replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+/, "");
  return base || "asset.bin";
}

export function classifyAssetCategory(fileName: string): WorkspaceAssetCategory {
  const ext = extname(fileName).toLowerCase();
  if (ext === ".yaml" || ext === ".yml" || ext === ".json" || ext === ".toml") return "configs";
  if (ext === ".npz" || ext === ".obj" || ext === ".ply" || ext === ".stl" || ext === ".msh" || ext === ".vtk") {
    return "meshes";
  }
  if (ext === ".pt" || ext === ".pth" || ext === ".ckpt" || ext === ".safetensors") return "weights";
  if (ext === ".mp4" || ext === ".webm" || ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".gif") {
    return "media";
  }
  return "other";
}

export function ensureWorkspaceLayout(rootDir: string): WorkspaceSpec {
  const absRoot = resolve(rootDir);
  const observationsDir = join(absRoot, "observations");
  const modelsDir = join(absRoot, "models");
  const assetsDir = join(absRoot, "assets");
  const runsDir = join(absRoot, "runs");

  mkdirSync(absRoot, { recursive: true });
  mkdirSync(observationsDir, { recursive: true });
  mkdirSync(modelsDir, { recursive: true });
  mkdirSync(assetsDir, { recursive: true });
  mkdirSync(runsDir, { recursive: true });
  for (const cat of ["configs", "meshes", "weights", "media", "other"] as const) {
    mkdirSync(join(assetsDir, cat), { recursive: true });
  }

  const spec: WorkspaceSpec = {
    schemaVersion: "pcagent.workspace/v1",
    rootDir: absRoot,
    observationsDir,
    modelsDir,
    assetsDir,
    runsDir,
    manifestFiles: {
      workspace: join(absRoot, "workspace.json"),
      observations: join(observationsDir, "manifest.json"),
      models: join(modelsDir, "manifest.json"),
      assets: join(assetsDir, "manifest.json"),
      runsIndex: join(runsDir, "index.json"),
      weights: join(absRoot, "weights.json"),
      targets: join(absRoot, "targets.json"),
    },
  };

  if (!existsSync(spec.manifestFiles.workspace)) {
    writeFileSync(
      spec.manifestFiles.workspace,
      JSON.stringify(
        {
          schemaVersion: spec.schemaVersion,
          description:
            "PCAgent unified workspace storing read-only observations (observations/), versioned Physical Model IRs (models/), categorized simulation assets (assets/), immutable solver runs (runs/), weights, and compute targets.",
          directories: {
            observations: "observations/<obs_id>/raw/ + observations/manifest.json",
            models: "models/<model_id>/model.json + models/manifest.json",
            assets: "assets/{configs,meshes,weights,media,other}",
            runs: "runs/<kind>_<case>_<timestamp>_<id>/",
          },
          createdAt: new Date().toISOString(),
        },
        null,
        2,
      ),
      "utf8",
    );
  }
  if (!existsSync(spec.manifestFiles.observations)) {
    writeFileSync(spec.manifestFiles.observations, "[]\n", "utf8");
  }
  if (!existsSync(spec.manifestFiles.models)) {
    writeFileSync(spec.manifestFiles.models, "[]\n", "utf8");
  }
  if (!existsSync(spec.manifestFiles.assets)) {
    writeFileSync(spec.manifestFiles.assets, "[]\n", "utf8");
  }
  return spec;
}

/**
 * Unified local asset store backed by `<workspace>/assets/` and `assets/manifest.json`.
 * Supports deduplication by SHA-256 + filename, automatic NeDO asset inspection, and
 * uniform metadata for both the Web Workbench and Pi agent tools.
 */
export class WorkspaceAssetStore {
  public readonly spec: WorkspaceSpec;
  private readonly manifestFile: string;

  constructor(rootDir: string) {
    this.spec = ensureWorkspaceLayout(rootDir);
    this.manifestFile = this.spec.manifestFiles.assets;
  }

  listAssets(filter?: { category?: WorkspaceAssetCategory; solver?: string; query?: string }): WorkspaceAssetRecord[] {
    let items = this.readManifest().filter((item) => existsSync(item.localPath));
    if (filter?.category) {
      items = items.filter((a) => a.category === filter.category);
    }
    if (filter?.solver) {
      const targetSolver = filter.solver.toLowerCase();
      items = items.filter((a) => a.solver.toLowerCase() === targetSolver);
    }
    if (filter?.query?.trim()) {
      const q = filter.query.trim().toLowerCase();
      items = items.filter(
        (a) =>
          a.name.toLowerCase().includes(q) ||
          a.assetId.toLowerCase().includes(q) ||
          a.summary.kind.toLowerCase().includes(q) ||
          a.tags.some((t) => t.toLowerCase().includes(q)),
      );
    }
    return items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getAsset(assetId: string): WorkspaceAssetRecord | null {
    return this.readManifest().find((a) => a.assetId === assetId) ?? null;
  }

  ingestAsset(input: IngestAssetInput): WorkspaceAssetRecord {
    const safeName = sanitizeFileName(input.fileName);
    let data: Buffer;
    if (input.buffer) {
      data = input.buffer;
    } else if (input.sourcePath && existsSync(input.sourcePath)) {
      data = readFileSync(input.sourcePath);
    } else {
      throw new Error(`ingestAsset requires either buffer or existing sourcePath for "${input.fileName}"`);
    }

    const sha256 = createHash("sha256").update(data).digest("hex");
    const existingList = this.readManifest();
    const duplicate = existingList.find(
      (a) => a.sha256 === sha256 && a.name === safeName && existsSync(a.localPath),
    );
    if (duplicate) {
      return duplicate;
    }

    const category = classifyAssetCategory(safeName);
    const catDir = join(this.spec.assetsDir, category);
    mkdirSync(catDir, { recursive: true });

    const assetId = `ast_${Date.now().toString(36)}_${randomBytes(2).toString("hex")}`;
    let destPath = join(catDir, safeName);
    if (existsSync(destPath)) {
      const ext = extname(safeName);
      const stem = safeName.slice(0, safeName.length - ext.length);
      destPath = join(catDir, `${stem}_${assetId.slice(-4)}${ext}`);
    }
    writeFileSync(destPath, data);

    const summary = inspectAsset(destPath, data);
    const relPath = relative(this.spec.rootDir, destPath).replace(/\\/g, "/");
    const record: WorkspaceAssetRecord = {
      assetId,
      name: safeName,
      category,
      solver: input.solver ?? "nedo",
      relativePath: relPath,
      localPath: destPath,
      sizeBytes: data.byteLength,
      sha256,
      createdAt: new Date().toISOString(),
      source: input.source,
      tags: Array.from(new Set([...(input.tags ?? []), summary.kind])),
      summary,
    };

    existingList.unshift(record);
    this.writeManifest(existingList);
    return record;
  }

  removeAsset(assetId: string, deleteFile = false): boolean {
    const items = this.readManifest();
    const idx = items.findIndex((a) => a.assetId === assetId);
    if (idx === -1) return false;
    const [removed] = items.splice(idx, 1);
    this.writeManifest(items);
    if (deleteFile && removed.localPath && existsSync(removed.localPath)) {
      try {
        rmSync(removed.localPath, { force: true });
      } catch {
        // ignore file removal race
      }
    }
    return true;
  }

  private readManifest(): WorkspaceAssetRecord[] {
    if (!existsSync(this.manifestFile)) return [];
    try {
      const parsed = JSON.parse(readFileSync(this.manifestFile, "utf8"));
      return Array.isArray(parsed) ? (parsed as WorkspaceAssetRecord[]) : [];
    } catch {
      return [];
    }
  }

  private writeManifest(items: WorkspaceAssetRecord[]): void {
    mkdirSync(this.spec.assetsDir, { recursive: true });
    writeFileSync(this.manifestFile, JSON.stringify(items, null, 2), "utf8");
  }
}

/**
 * Safely migrate valid runs (with run.json) and weights from legacy `.scratch/pcagent-state/`
 * into the unified `<workspace>/` directory, skipping empty orphan run folders.
 * Idempotent and non-destructive to source files.
 */
export function migrateLegacyStateDir(
  legacyStateDir: string,
  targetWorkspaceDir: string,
): { migratedRuns: string[]; cleanedOrphans: number } {
  const absLegacy = resolve(legacyStateDir);
  const absTarget = resolve(targetWorkspaceDir);
  const spec = ensureWorkspaceLayout(absTarget);

  let cleanedOrphans = 0;
  const migratedRuns: string[] = [];

  if (absLegacy === absTarget || !existsSync(absLegacy)) {
    return { migratedRuns, cleanedOrphans };
  }

  const legacyRunsDir = join(absLegacy, "runs");
  if (existsSync(legacyRunsDir)) {
    const targetIndexPath = spec.manifestFiles.runsIndex;
    let targetIds: string[] = [];
    if (existsSync(targetIndexPath)) {
      try {
        targetIds = JSON.parse(readFileSync(targetIndexPath, "utf8")) as string[];
      } catch {
        targetIds = [];
      }
    }

    for (const entry of readdirSync(legacyRunsDir)) {
      if (entry === "index.json") continue;
      const srcDir = join(legacyRunsDir, entry);
      if (!statSync(srcDir).isDirectory()) continue;
      const srcRunJson = join(srcDir, "run.json");
      if (!existsSync(srcRunJson)) {
        // Empty orphan directory from failed pre-fix spawn
        if (readdirSync(srcDir).length === 0) {
          try {
            rmSync(srcDir, { recursive: true, force: true });
            cleanedOrphans += 1;
          } catch {
            // ignore
          }
        }
        continue;
      }

      const dstDir = join(spec.runsDir, entry);
      if (existsSync(join(dstDir, "run.json"))) {
        if (!targetIds.includes(entry)) targetIds.push(entry);
        continue;
      }

      mkdirSync(dstDir, { recursive: true });
      for (const file of readdirSync(srcDir)) {
        const srcFile = join(srcDir, file);
        const dstFile = join(dstDir, file);
        if (statSync(srcFile).isFile()) {
          copyFileSync(srcFile, dstFile);
        }
      }

      try {
        const rec = JSON.parse(readFileSync(join(dstDir, "run.json"), "utf8")) as NedoRunRecord;
        rec.localRunDir = dstDir;
        if (Array.isArray(rec.artifacts)) {
          for (const art of rec.artifacts) {
            if (art.localPath) {
              const candidate = join(dstDir, art.name);
              if (existsSync(candidate)) {
                art.localPath = candidate;
                art.cached = true;
              }
            }
          }
        }
        writeFileSync(join(dstDir, "run.json"), JSON.stringify(rec, null, 2), "utf8");
        if (!targetIds.includes(rec.runId)) targetIds.unshift(rec.runId);
        migratedRuns.push(rec.runId);
      } catch {
        // leave copied files intact
      }
    }

    writeFileSync(targetIndexPath, JSON.stringify(targetIds, null, 2), "utf8");
  }

  for (const fileName of ["weights.json", "targets.json"] as const) {
    const src = join(absLegacy, fileName);
    const dst = join(absTarget, fileName);
    if (existsSync(src) && !existsSync(dst)) {
      copyFileSync(src, dst);
    }
  }

  return { migratedRuns, cleanedOrphans };
}
