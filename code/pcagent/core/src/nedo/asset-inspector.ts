import { readFileSync, statSync } from "node:fs";
import { basename, extname } from "node:path";
import type { AssetSummary } from "../types.ts";
import { inspectNpzBuffer, listZipEntries, parseNpyHeader } from "./npz-reader.ts";
import { parseSimpleYaml, validateNedoYaml } from "./yaml-validator.ts";

/**
 * Pure local asset inspector for drag-and-drop chat uploads (`.npz`, `.yaml`, `.pt`).
 * Runs with zero Python dependencies on Windows and produces concise structured metadata for the LLM.
 */
export function inspectAsset(localPath: string, bufferOverride?: Buffer): AssetSummary {
  const fileName = basename(localPath);
  const ext = extname(fileName).toLowerCase();
  const buf = bufferOverride ?? readFileSync(localPath);
  const sizeBytes = bufferOverride ? bufferOverride.byteLength : statSync(localPath).size;

  if (ext === ".npz") {
    return inspectNpzAsset(localPath, fileName, sizeBytes, buf);
  }
  if (ext === ".npy") {
    return inspectNpyAsset(localPath, fileName, sizeBytes, buf);
  }
  if (ext === ".yaml" || ext === ".yml") {
    return inspectYamlAsset(localPath, fileName, sizeBytes, buf.toString("utf8"));
  }
  if (ext === ".pt" || ext === ".pth") {
    return inspectTorchCheckpoint(localPath, fileName, sizeBytes, buf);
  }

  return {
    fileName,
    localPath,
    sizeBytes,
    kind: "unknown",
    valid: false,
    summaryText: `不支持的资产格式 (${ext || "无后缀"})，支持 .npz / .npy / .yaml / .pt`,
    metadata: { ext },
    warnings: ["Unsupported extension for asset inspection"],
  };
}

function formatDtype(descr: string): string {
  const map: Record<string, string> = {
    "<f4": "float32",
    "|f4": "float32",
    "<f8": "float64",
    "|f8": "float64",
    "<i4": "int32",
    "|i4": "int32",
    "<i8": "int64",
    "|i8": "int64",
    "<u2": "uint16",
    "|u1": "uint8",
    "|b1": "bool",
  };
  return map[descr] ?? descr;
}

function inspectNpyAsset(localPath: string, fileName: string, sizeBytes: number, buf: Buffer): AssetSummary {
  try {
    const header = parseNpyHeader(buf);
    const dtype = formatDtype(header.descr);
    return {
      fileName,
      localPath,
      sizeBytes,
      kind: "npy_array",
      valid: true,
      summaryText: `NumPy 数组 (${fileName})：shape=[${header.shape.join(", ")}]，dtype=${dtype}`,
      metadata: { shape: header.shape, dtype, descr: header.descr, fortranOrder: header.fortranOrder },
      warnings: [],
    };
  } catch (err) {
    return {
      fileName,
      localPath,
      sizeBytes,
      kind: "npy_array",
      valid: false,
      summaryText: `损坏或非法的 NPY 文件：${err instanceof Error ? err.message : String(err)}`,
      metadata: {},
      warnings: [err instanceof Error ? err.message : String(err)],
    };
  }
}

function inspectNpzAsset(localPath: string, fileName: string, sizeBytes: number, buf: Buffer): AssetSummary {
  try {
    const headers = inspectNpzBuffer(buf);
    const keys = [...headers.keys()];
    const shapes: Record<string, number[]> = {};
    const dtypes: Record<string, string> = {};
    for (const [k, h] of headers) {
      shapes[k] = h.shape;
      dtypes[k] = formatDtype(h.descr);
    }
    const arraySpecs = keys.map((k) => `${k}=[${shapes[k].join("×")}] ${dtypes[k]}`);
    const warnings: string[] = [];

    if (headers.has("positions") && headers.has("faces") && headers.get("positions")!.shape.length === 3) {
      const [frames, verts] = headers.get("positions")!.shape;
      const faces = headers.get("faces")!.shape[0] ?? 0;
      const bodyVerts = headers.get("body_positions")?.shape[1] ?? 0;
      return {
        fileName,
        localPath,
        sizeBytes,
        kind: "nedo_rollout_npz",
        valid: true,
        summaryText: `NeDO 仿真轨迹 rollout.npz：${frames} 帧，${verts} 顶点，${faces} 三角面片${bodyVerts ? `，刚体 ${bodyVerts} 顶点` : ""}`,
        metadata: { frames, vertices: verts, faces, bodyVertices: bodyVerts, keys, shapes },
        warnings,
      };
    }

    if (headers.has("rest") && headers.has("triangles") && headers.has("cloth_positions")) {
      const verts = headers.get("rest")!.shape[0] ?? 0;
      const faces = headers.get("triangles")!.shape[0] ?? 0;
      const hasStitches = headers.has("stitch_indices");
      const hasAttachments = headers.has("cloth_vertex_ids");
      return {
        fileName,
        localPath,
        sizeBytes,
        kind: "nedo_garment_npz",
        valid: true,
        summaryText: `NeDO 布料资产 (garment.npz)：${verts} 顶点，${faces} 三角面片${hasStitches ? "，含缝合约束" : ""}${hasAttachments ? "，含附着点" : ""}`,
        metadata: { vertices: verts, faces, hasStitches, hasAttachments, keys, shapes },
        warnings,
      };
    }

    if (headers.has("vertices") && headers.has("body_triangles") && headers.has("timestamps")) {
      const vShape = headers.get("vertices")!.shape;
      const frames = vShape.length === 3 ? vShape[0] : 1;
      const verts = vShape.length === 3 ? vShape[1] : vShape[0] ?? 0;
      const faces = headers.get("body_triangles")!.shape[0] ?? 0;
      return {
        fileName,
        localPath,
        sizeBytes,
        kind: "nedo_body_npz",
        valid: true,
        summaryText: `NeDO 碰撞体轨迹 (body.npz)：${frames} 帧，${verts} 顶点，${faces} 三角面片`,
        metadata: { frames, vertices: verts, faces, keys, shapes },
        warnings,
      };
    }

    if (headers.has("tets") && (headers.has("rest") || headers.has("vertices"))) {
      const vKey = headers.has("rest") ? "rest" : "vertices";
      const verts = headers.get(vKey)!.shape[0] ?? 0;
      const tets = headers.get("tets")!.shape[0] ?? 0;
      const hasSkin = headers.has("skin_tets");
      return {
        fileName,
        localPath,
        sizeBytes,
        kind: "nedo_tet_npz",
        valid: true,
        summaryText: `NeDO 四面体体网格 (.npz)：${verts} 顶点，${tets} 四面体${hasSkin ? "，含蒙皮表面" : ""}`,
        metadata: { vertices: verts, tets, hasSkin, keys, shapes },
        warnings,
      };
    }

    if (headers.has("timestamps") && (headers.has("cloth_points") || headers.has("tracked_points"))) {
      const frames = headers.get("timestamps")!.shape[0] ?? 0;
      const cloudPts = headers.get("cloth_points")?.shape[1] ?? 0;
      const trackedPts = headers.get("tracked_points")?.shape[1] ?? 0;
      const pins = headers.get("pin_positions")?.shape[1] ?? headers.get("pin_vertex_ids")?.shape[0] ?? 0;
      return {
        fileName,
        localPath,
        sizeBytes,
        kind: "obs_tracks_npz",
        valid: true,
        summaryText: `三维观测轨迹 (${fileName})：${frames} 帧${cloudPts ? `，每帧 ${cloudPts} 点云` : ""}${trackedPts ? `，${trackedPts} 跟踪点` : ""}${pins ? `，${pins} 抓手/固定点轨迹` : ""}；数组明细: ${arraySpecs.join(", ")}`,
        metadata: { frames, cloudPoints: cloudPts, trackedPoints: trackedPts, pins, keys, shapes, dtypes },
        warnings,
      };
    }

    warnings.push("未能识别为标准 NeDO garment/body/tet/rollout 布局，请核对数组键名");
    return {
      fileName,
      localPath,
      sizeBytes,
      kind: "generic_npz",
      valid: keys.length > 0,
      summaryText: `通用 NPZ 文件 (${fileName})：包含 ${keys.length} 个数组 (${arraySpecs.slice(0, 8).join(", ")})`,
      metadata: { keys, shapes, dtypes },
      warnings,
    };
  } catch (err) {
    return {
      fileName,
      localPath,
      sizeBytes,
      kind: "generic_npz",
      valid: false,
      summaryText: `损坏或非法的 NPZ 文件：${err instanceof Error ? err.message : String(err)}`,
      metadata: {},
      warnings: [err instanceof Error ? err.message : String(err)],
    };
  }
}

function inspectYamlAsset(localPath: string, fileName: string, sizeBytes: number, text: string): AssetSummary {
  try {
    const parsed = parseSimpleYaml(text);
    const validation = validateNedoYaml(parsed);
    const sceneType = (parsed.scene as Record<string, unknown> | undefined)?.type;
    const sequence = parsed.sequence;
    const isTrain = Boolean(parsed.train && typeof parsed.train === "object");
    const modeLabel = isTrain ? "训练配置" : sceneType ? `程序化场景 (${String(sceneType)})` : sequence ? `序列场景 (${String(sequence)})` : "通用 NeDO 配置";

    return {
      fileName,
      localPath,
      sizeBytes,
      kind: "nedo_yaml",
      valid: validation.valid,
      summaryText: `NeDO YAML ${modeLabel}：包含字段 [${Object.keys(parsed).join(", ")}]${validation.errors.length ? `（校验错误 ${validation.errors.length} 项）` : ""}`,
      metadata: {
        mode: isTrain ? "train" : "infer",
        topLevelKeys: Object.keys(parsed),
        sceneType: sceneType ?? null,
        sequence: sequence ?? null,
        material: parsed.material ?? null,
        physics: parsed.physics ?? null,
        solver: parsed.solver ?? null,
        validationErrors: validation.errors,
      },
      warnings: [...validation.warnings, ...validation.errors],
    };
  } catch (err) {
    return {
      fileName,
      localPath,
      sizeBytes,
      kind: "nedo_yaml",
      valid: false,
      summaryText: `YAML 解析失败：${err instanceof Error ? err.message : String(err)}`,
      metadata: {},
      warnings: [err instanceof Error ? err.message : String(err)],
    };
  }
}

function inspectTorchCheckpoint(localPath: string, fileName: string, sizeBytes: number, buf: Buffer): AssetSummary {
  const warnings: string[] = [];
  const isZip = buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  if (!isZip) {
    return {
      fileName,
      localPath,
      sizeBytes,
      kind: "torch_checkpoint",
      valid: false,
      summaryText: `非标准 PyTorch ZIP 权重文件 (${(sizeBytes / 1024).toFixed(1)} KB)`,
      metadata: { isZip: false },
      warnings: ["File does not start with PyTorch ZIP signature (PK\\x03\\x04)"],
    };
  }

  try {
    const entries = listZipEntries(buf);
    const hasDataPkl = entries.some((e) => e.name.endsWith("data.pkl"));
    const dataTensors = entries.filter((e) => /\/data\/\d+$/.test(e.name)).length;
    const isLikelyInferWeights = sizeBytes < 5 * 1024 * 1024;
    const roleHint = isLikelyInferWeights ? "轻量推理权重 (类似官方 ~462 KB weights)" : "完整训练检查点 (可能含 optimizer/pool 状态)";
    return {
      fileName,
      localPath,
      sizeBytes,
      kind: "torch_checkpoint",
      valid: hasDataPkl,
      summaryText: `PyTorch 权重 ${fileName}：${(sizeBytes / 1024).toFixed(1)} KB，${dataTensors} 个张量分片，推测为${roleHint}`,
      metadata: {
        isZip: true,
        hasDataPkl,
        tensorStorageCount: dataTensors,
        sizeKB: Math.round((sizeBytes / 1024) * 10) / 10,
        likelyRole: isLikelyInferWeights ? "inference_weights" : "training_checkpoint",
      },
      warnings: hasDataPkl ? warnings : ["Archive missing data.pkl"],
    };
  } catch (err) {
    return {
      fileName,
      localPath,
      sizeBytes,
      kind: "torch_checkpoint",
      valid: false,
      summaryText: `损坏的 PyTorch 权重压缩包：${err instanceof Error ? err.message : String(err)}`,
      metadata: {},
      warnings: [err instanceof Error ? err.message : String(err)],
    };
  }
}
