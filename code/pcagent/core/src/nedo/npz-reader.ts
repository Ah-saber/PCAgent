import { readFileSync } from "node:fs";
import { deflateRawSync, inflateRawSync } from "node:zlib";

export interface NpyArrayHeader {
  descr: string;
  fortranOrder: boolean;
  shape: number[];
  dataOffset: number;
  byteLength: number;
}

export interface NpyArray extends NpyArrayHeader {
  data: Float32Array | Float64Array | Int32Array | BigInt64Array | Uint8Array | string;
}

export interface ZipEntryInfo {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const ZIP_LOCAL_SIG = 0x04034b50;

/**
 * Pure TypeScript ZIP reader for standard `.npz` archives (supports STORE and DEFLATE).
 */
export function listZipEntries(buffer: Buffer): ZipEntryInfo[] {
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === ZIP_EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP/NPZ archive: End of Central Directory not found");
  }

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  const entries: ZipEntryInfo[] = [];
  let cursor = cdOffset;
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > buffer.length || buffer.readUInt32LE(cursor) !== ZIP_CD_SIG) {
      throw new Error("Corrupted ZIP central directory");
    }
    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    entries.push({ name, compressionMethod, compressedSize, uncompressedSize, localHeaderOffset });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export function extractZipEntry(buffer: Buffer, entry: ZipEntryInfo): Buffer {
  const offset = entry.localHeaderOffset;
  if (offset + 30 > buffer.length || buffer.readUInt32LE(offset) !== ZIP_LOCAL_SIG) {
    throw new Error(`Invalid local ZIP header for ${entry.name}`);
  }
  const nameLen = buffer.readUInt16LE(offset + 26);
  const extraLen = buffer.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + nameLen + extraLen;
  const raw = buffer.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.compressionMethod === 0) return Buffer.from(raw);
  if (entry.compressionMethod === 8) return inflateRawSync(raw);
  throw new Error(`Unsupported ZIP compression method ${entry.compressionMethod} for ${entry.name}`);
}

export function parseNpyHeader(buf: Buffer): NpyArrayHeader {
  if (buf.length < 10 || buf[0] !== 0x93 || buf.subarray(1, 6).toString("ascii") !== "NUMPY") {
    throw new Error("Invalid NPY magic header");
  }
  const major = buf[6];
  const headerLen = major >= 2 ? buf.readUInt32LE(8) : buf.readUInt16LE(8);
  const headerStart = major >= 2 ? 12 : 10;
  const dataOffset = headerStart + headerLen;
  const headerText = buf.subarray(headerStart, dataOffset).toString("latin1").trim();

  const descrMatch = headerText.match(/'descr'\s*:\s*'([^']+)'/);
  const fortranMatch = headerText.match(/'fortran_order'\s*:\s*(True|False)/);
  const shapeMatch = headerText.match(/'shape'\s*:\s*\(([^)]*)\)/);
  if (!descrMatch || !fortranMatch || !shapeMatch) {
    throw new Error(`Unparseable NPY header: ${headerText}`);
  }

  const shape = shapeMatch[1]
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => Number.parseInt(s, 10));

  return {
    descr: descrMatch[1],
    fortranOrder: fortranMatch[1] === "True",
    shape,
    dataOffset,
    byteLength: buf.length - dataOffset,
  };
}

export function parseNpyBuffer(buf: Buffer): NpyArray {
  const header = parseNpyHeader(buf);
  const slice = buf.subarray(header.dataOffset);
  const aligned = new ArrayBuffer(slice.byteLength);
  new Uint8Array(aligned).set(slice);

  if (header.descr === "<f4" || header.descr === "|f4") {
    return { ...header, data: new Float32Array(aligned) };
  }
  if (header.descr === "<f8" || header.descr === "|f8") {
    return { ...header, data: new Float64Array(aligned) };
  }
  if (header.descr === "<i4" || header.descr === "|i4") {
    return { ...header, data: new Int32Array(aligned) };
  }
  if (header.descr === "<i8" || header.descr === "|i8") {
    return { ...header, data: new BigInt64Array(aligned) };
  }
  if (header.descr.startsWith("<U")) {
    const chars = Number.parseInt(header.descr.slice(2), 10);
    const codePoints: number[] = [];
    const view = new DataView(aligned);
    for (let i = 0; i < chars && i * 4 + 4 <= view.byteLength; i += 1) {
      const cp = view.getUint32(i * 4, true);
      if (cp === 0) break;
      codePoints.push(cp);
    }
    return { ...header, data: String.fromCodePoint(...codePoints) };
  }
  if (header.descr.startsWith("|S")) {
    return { ...header, data: Buffer.from(aligned).toString("utf8").replace(/\0+$/, "") };
  }
  return { ...header, data: new Uint8Array(aligned) };
}

export function inspectNpzBuffer(buffer: Buffer): Map<string, NpyArrayHeader> {
  const entries = listZipEntries(buffer);
  const headers = new Map<string, NpyArrayHeader>();
  for (const entry of entries) {
    if (!entry.name.endsWith(".npy")) continue;
    const key = entry.name.slice(0, -4);
    const content = extractZipEntry(buffer, entry);
    headers.set(key, parseNpyHeader(content));
  }
  return headers;
}

export function readNpzArrays(buffer: Buffer, keys?: string[]): Map<string, NpyArray> {
  const entries = listZipEntries(buffer);
  const wanted = keys ? new Set(keys) : null;
  const out = new Map<string, NpyArray>();
  for (const entry of entries) {
    if (!entry.name.endsWith(".npy")) continue;
    const key = entry.name.slice(0, -4);
    if (wanted && !wanted.has(key)) continue;
    out.set(key, parseNpyBuffer(extractZipEntry(buffer, entry)));
  }
  return out;
}

export interface RolloutPlaybackPayload {
  totalFrames: number;
  returnedFrames: number;
  frameStride: number;
  downsampled: boolean;
  warning?: string;
  dt: number;
  vertexCount: number;
  bodyVertexCount: number;
  faces: number[];
  bodyFaces: number[];
  componentId: number[];
  faceComponentId?: number[];
  /** Flattened [returnedFrames * vertexCount * 3] float numbers (rounded to 5 decimals for compact JSON or raw Float32). */
  positions: number[];
  bodyPositions: number[];
  metadata?: Record<string, unknown>;
}

function toNumberArray(arr: NpyArray["data"]): number[] {
  if (typeof arr === "string") return [];
  if (arr instanceof BigInt64Array) return Array.from(arr, (v) => Number(v));
  return Array.from(arr);
}

/**
 * Decode a NeDO `rollout.npz` into a Three.js-ready playback payload with automatic frame-stride
 * downsampling when frame count or buffer size exceeds browser-safe thresholds.
 */
export function loadRolloutForPlayback(
  npzPathOrBuffer: string | Buffer,
  options: { maxFrames?: number; maxRawBytes?: number; stride?: number } = {},
): RolloutPlaybackPayload {
  const buffer = typeof npzPathOrBuffer === "string" ? readFileSync(npzPathOrBuffer) : npzPathOrBuffer;
  const maxFrames = options.maxFrames ?? 180;
  const maxRawBytes = options.maxRawBytes ?? 120 * 1024 * 1024;

  const arrays = readNpzArrays(buffer, [
    "positions",
    "body_positions",
    "faces",
    "body_faces",
    "component_id",
    "face_component_id",
    "dt",
    "metadata_json",
  ]);

  const posArr = arrays.get("positions");
  const facesArr = arrays.get("faces");
  if (!posArr || !facesArr || posArr.shape.length !== 3) {
    throw new Error("Invalid rollout.npz: missing 3D `positions` or `faces` array");
  }

  const [totalFrames, vertexCount] = posArr.shape;
  const bodyPosArr = arrays.get("body_positions");
  const bodyVertexCount = bodyPosArr && bodyPosArr.shape.length === 3 ? bodyPosArr.shape[1] : 0;

  let stride = options.stride && options.stride >= 1 ? Math.floor(options.stride) : 1;
  let warning: string | undefined;
  if (!options.stride && totalFrames > maxFrames) {
    stride = Math.ceil(totalFrames / maxFrames);
    warning = `Rollout has ${totalFrames} frames; auto-downsampled with stride=${stride} for smooth browser 3D playback.`;
  } else if (!options.stride && buffer.byteLength > maxRawBytes) {
    stride = Math.max(stride, Math.ceil(buffer.byteLength / maxRawBytes));
    warning = `Rollout size ${(buffer.byteLength / (1024 * 1024)).toFixed(1)} MB exceeds threshold; downsampled with stride=${stride}. Consider viewing rollout.mp4 for full frame rate.`;
  }

  const sampledIndices: number[] = [];
  for (let f = 0; f < totalFrames; f += stride) sampledIndices.push(f);
  if (totalFrames > 0 && sampledIndices[sampledIndices.length - 1] !== totalFrames - 1) {
    sampledIndices.push(totalFrames - 1);
  }

  const posValues = toNumberArray(posArr.data);
  const strideFloats = vertexCount * 3;
  const positions: number[] = [];
  for (const frameIdx of sampledIndices) {
    const base = frameIdx * strideFloats;
    for (let i = 0; i < strideFloats; i += 1) {
      positions.push(Math.round(posValues[base + i] * 1e5) / 1e5);
    }
  }

  const bodyPositions: number[] = [];
  if (bodyPosArr && bodyVertexCount > 0) {
    const bodyValues = toNumberArray(bodyPosArr.data);
    const bodyFloats = bodyVertexCount * 3;
    for (const frameIdx of sampledIndices) {
      const base = frameIdx * bodyFloats;
      for (let i = 0; i < bodyFloats; i += 1) {
        bodyPositions.push(Math.round(bodyValues[base + i] * 1e5) / 1e5);
      }
    }
  }

  const dtArr = arrays.get("dt");
  const dt = dtArr ? (toNumberArray(dtArr.data)[0] ?? 1 / 30) * stride : (1 / 30) * stride;

  let metadata: Record<string, unknown> | undefined;
  const metaArr = arrays.get("metadata_json");
  if (metaArr && typeof metaArr.data === "string") {
    try {
      metadata = JSON.parse(metaArr.data);
    } catch {
      // ignore malformed metadata json
    }
  }

  return {
    totalFrames,
    returnedFrames: sampledIndices.length,
    frameStride: stride,
    downsampled: stride > 1,
    ...(warning ? { warning } : {}),
    dt,
    vertexCount,
    bodyVertexCount,
    faces: toNumberArray(facesArr.data),
    bodyFaces: arrays.has("body_faces") ? toNumberArray(arrays.get("body_faces")!.data) : [],
    componentId: arrays.has("component_id") ? toNumberArray(arrays.get("component_id")!.data) : new Array(vertexCount).fill(0),
    ...(arrays.has("face_component_id") ? { faceComponentId: toNumberArray(arrays.get("face_component_id")!.data) } : {}),
    positions,
    bodyPositions,
    ...(metadata ? { metadata } : {}),
  };
}

/**
 * Helper for encoding NPY buffers and building valid `.npz` archives (used by tests and fixtures).
 */
export function encodeNpyBuffer(
  data: Float32Array | Int32Array | Float64Array,
  shape: number[],
): Buffer {
  const descr =
    data instanceof Float32Array ? "<f4" : data instanceof Float64Array ? "<f8" : "<i4";
  const shapeTuple = shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(", ")})`;
  const dict = `{'descr': '${descr}', 'fortran_order': False, 'shape': ${shapeTuple}, }`;
  const magic = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0]);
  const padLen = (16 - ((magic.length + 2 + dict.length + 1) % 16)) % 16;
  const headerStr = dict + " ".repeat(padLen) + "\n";
  const headerLenBuf = Buffer.alloc(2);
  headerLenBuf.writeUInt16LE(headerStr.length, 0);
  const rawBytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.concat([magic, headerLenBuf, Buffer.from(headerStr, "latin1"), rawBytes]);
}

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function buildZipBuffer(files: Record<string, Buffer>, compress = true): Buffer {
  const localChunks: Buffer[] = [];
  const cdChunks: Buffer[] = [];
  let offset = 0;

  for (const [name, content] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const method = compress ? 8 : 0;
    const payload = compress ? deflateRawSync(content) : content;
    const crc = crc32(content);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(ZIP_LOCAL_SIG, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localChunks.push(local, nameBuf, payload);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(ZIP_CD_SIG, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(payload.length, 20);
    cd.writeUInt32LE(content.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    cdChunks.push(cd, nameBuf);

    offset += local.length + nameBuf.length + payload.length;
  }

  const cdBuf = Buffer.concat(cdChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(ZIP_EOCD_SIG, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, cdBuf, eocd]);
}
