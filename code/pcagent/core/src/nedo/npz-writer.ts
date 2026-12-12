import { buildZipBuffer } from "./npz-reader.ts";

export type NpyTypedArray = Float32Array | Float64Array | Int32Array | BigInt64Array | Uint8Array;

export interface NpzArraySpec {
  data: NpyTypedArray;
  shape: number[];
}

function getDtypeDescr(data: NpyTypedArray): string {
  if (data instanceof Float32Array) return "<f4";
  if (data instanceof Float64Array) return "<f8";
  if (data instanceof Int32Array) return "<i4";
  if (data instanceof BigInt64Array) return "<i8";
  if (data instanceof Uint8Array) return "|u1";
  throw new Error("Unsupported NPY typed array");
}

/**
 * Pure TypeScript NumPy `.npy` v1.0 encoder (supports Float32, Float64, Int32, BigInt64, Uint8).
 * Guarantees 16-byte header alignment matching NumPy specification so `np.load` reads it directly.
 */
export function writeNpyBuffer(data: NpyTypedArray, shape: number[]): Buffer {
  const expectedCount = shape.reduce((acc, dim) => acc * dim, 1);
  if (data.length !== expectedCount) {
    throw new Error(`NPY shape [${shape.join(", ")}] expects ${expectedCount} elements, got ${data.length}`);
  }
  const descr = getDtypeDescr(data);
  const shapeTuple = shape.length === 0 ? "()" : shape.length === 1 ? `(${shape[0]},)` : `(${shape.join(", ")})`;
  const dict = `{'descr': '${descr}', 'fortran_order': False, 'shape': ${shapeTuple}, }`;
  const magic = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0]);
  const padLen = (16 - ((magic.length + 2 + dict.length + 1) % 16)) % 16;
  const headerStr = dict + " ".repeat(padLen) + "\n";
  const headerLenBuf = Buffer.alloc(2);
  headerLenBuf.writeUInt16LE(headerStr.length, 0);
  const rawBytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.concat([magic, headerLenBuf, Buffer.from(headerStr, "latin1"), rawBytes]);
}

/**
 * Pure TypeScript `.npz` archive writer (defaults to uncompressed ZIP STORE for deterministic,
 * zero-dependency binary output readable by both NumPy `np.load` and `@pcagent/core` `npz-reader`).
 */
export function writeNpzBuffer(
  arrays: Record<string, NpzArraySpec>,
  options: { compress?: boolean } = {},
): Buffer {
  const entries: Record<string, Buffer> = {};
  for (const [key, spec] of Object.entries(arrays)) {
    const fileName = key.endsWith(".npy") ? key : `${key}.npy`;
    entries[fileName] = writeNpyBuffer(spec.data, spec.shape);
  }
  return buildZipBuffer(entries, options.compress ?? false);
}
