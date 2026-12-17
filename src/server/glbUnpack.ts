import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_CHUNK_JSON = 0x4e4f534a; // "JSON"
const GLB_CHUNK_BIN = 0x004e4942; // "BIN\0"

export type GlbUnpackMode = 'none' | 'draco' | 'all';

export interface GlbCompressionInfo {
  isGlb: boolean;
  hasMeshopt: boolean;
  hasDraco: boolean;
}

interface MeshoptExtDef {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride: number;
  count: number;
  mode: 'ATTRIBUTES' | 'TRIANGLES' | 'INDICES';
  filter?: 'NONE' | 'OCTAHEDRAL' | 'QUATERNION' | 'EXPONENTIAL';
}

interface DracoExtDef {
  bufferView: number;
  attributes: Record<string, number>;
}

interface GltfBuffer {
  byteLength: number;
  uri?: string;
  extensions?: Record<string, Record<string, unknown>>;
}

interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
  target?: number;
  name?: string;
  extensions?: {
    EXT_meshopt_compression?: MeshoptExtDef;
    [k: string]: unknown;
  };
}

interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  normalized?: boolean;
  count: number;
  type: string;
  min?: number[];
  max?: number[];
  sparse?: unknown;
  name?: string;
}

interface GltfPrimitive {
  attributes: Record<string, number>;
  indices?: number;
  material?: number;
  mode?: number;
  targets?: Array<Record<string, number>>;
  extensions?: {
    KHR_draco_mesh_compression?: DracoExtDef;
    [k: string]: unknown;
  };
}

interface GltfJson {
  asset?: Record<string, unknown>;
  extensionsUsed?: string[];
  extensionsRequired?: string[];
  buffers?: GltfBuffer[];
  bufferViews?: GltfBufferView[];
  accessors?: GltfAccessor[];
  meshes?: Array<{ name?: string; primitives?: GltfPrimitive[]; weights?: number[] }>;
  [k: string]: unknown;
}

interface MeshoptModule {
  ready: Promise<void>;
  supported: boolean;
  decodeGltfBuffer: (
    target: Uint8Array,
    count: number,
    size: number,
    source: Uint8Array,
    mode: string,
    filter: string
  ) => void;
}

interface DracoDecoderInstance {
  GetEncodedGeometryType: (arr: Int8Array) => number;
  DecodeArrayToMesh: (arr: Int8Array, len: number, mesh: unknown) => { ok: () => boolean; error_msg: () => string };
  DecodeArrayToPointCloud: (arr: Int8Array, len: number, pc: unknown) => { ok: () => boolean; error_msg: () => string };
  GetAttributeByUniqueId: (geom: unknown, uniqueId: number) => { num_components: () => number; ptr?: number } | null;
  GetTrianglesUInt32Array: (geom: unknown, byteLen: number, ptr: number) => boolean;
  GetAttributeDataArrayForAllPoints: (
    geom: unknown,
    attr: unknown,
    dataType: number,
    byteLen: number,
    ptr: number
  ) => boolean;
}

interface DracoModule {
  TRIANGULAR_MESH: number;
  POINT_CLOUD: number;
  DT_INT8: number;
  DT_UINT8: number;
  DT_INT16: number;
  DT_UINT16: number;
  DT_INT32: number;
  DT_UINT32: number;
  DT_FLOAT32: number;
  HEAPF32: Float32Array;
  Decoder: new () => DracoDecoderInstance;
  Mesh: new () => { num_points: () => number; num_faces: () => number; ptr: number };
  PointCloud: new () => { num_points: () => number; ptr: number };
  _malloc: (bytes: number) => number;
  _free: (ptr: number) => void;
  destroy: (obj: unknown) => void;
}

let meshoptPromise: Promise<MeshoptModule> | null = null;
let dracoPromise: Promise<DracoModule> | null = null;

function resolveDecoderAsset(relDist: string, relNodeModules: string): string {
  const candidates = [
    join(__dirname, 'decoders', relDist),
    join(PLUGIN_ROOT, 'dist', 'decoders', relDist),
    join(PLUGIN_ROOT, 'node_modules', 'three', 'examples', 'jsm', 'libs', relNodeModules),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error(`未找到内置 3D 解码器组件: ${relDist}`);
}

async function getMeshoptDecoder(): Promise<MeshoptModule> {
  if (!meshoptPromise) {
    meshoptPromise = (async () => {
      const modPath = resolveDecoderAsset('meshopt_decoder.module.js', 'meshopt_decoder.module.js');
      const imported = (await import(pathToFileURL(modPath).href)) as { MeshoptDecoder: MeshoptModule };
      const decoder = imported.MeshoptDecoder;
      await decoder.ready;
      return decoder;
    })();
  }
  return meshoptPromise;
}

async function getDracoDecoder(): Promise<DracoModule> {
  if (!dracoPromise) {
    dracoPromise = (async () => {
      const wrapperPath = resolveDecoderAsset('draco_wasm_wrapper.js', join('draco', 'gltf', 'draco_wasm_wrapper.js'));
      const wasmPath = resolveDecoderAsset('draco_decoder.wasm', join('draco', 'gltf', 'draco_decoder.wasm'));
      const wrapperSrc = readFileSync(wrapperPath, 'utf8');
      const wasmBinary = readFileSync(wasmPath);
      const req = createRequire(wrapperPath);
      const mod: { exports: unknown } = { exports: {} };
      const fn = vm.runInThisContext(
        `(function(module, exports, require, __dirname, __filename){ ${wrapperSrc} })`
      ) as (m: { exports: unknown }, e: unknown, r: NodeRequire, d: string, f: string) => void;
      fn(mod, mod.exports, req, dirname(wrapperPath), wrapperPath);
      const DracoDecoderModule = mod.exports as (cfg: Record<string, unknown>) => void;
      const wrapped = await new Promise<{ draco: DracoModule }>((resolveModule, rejectModule) => {
        try {
          DracoDecoderModule({
            wasmBinary,
            onModuleLoaded: (instance: DracoModule) => resolveModule({ draco: instance }),
          });
        } catch (err) {
          rejectModule(err);
        }
      });
      return wrapped.draco;
    })();
  }
  return dracoPromise;
}

function align4(n: number): number {
  return (n + 3) & ~3;
}

function parseGlbBuffer(buf: Buffer): { json: GltfJson; bin: Buffer } | null {
  if (buf.length < 20) return null;
  if (buf.readUInt32LE(0) !== GLB_MAGIC) return null;
  if (buf.readUInt32LE(4) !== 2) return null;
  const jsonLen = buf.readUInt32LE(12);
  const jsonType = buf.readUInt32LE(16);
  if (jsonType !== GLB_CHUNK_JSON || 20 + jsonLen > buf.length) return null;

  const json = JSON.parse(buf.toString('utf8', 20, 20 + jsonLen)) as GltfJson;
  let bin: Buffer = Buffer.alloc(0);
  const binHdrOffset = 20 + jsonLen;
  if (binHdrOffset + 8 <= buf.length) {
    const binLen = buf.readUInt32LE(binHdrOffset);
    const binType = buf.readUInt32LE(binHdrOffset + 4);
    if (binType === GLB_CHUNK_BIN && binHdrOffset + 8 + binLen <= buf.length) {
      bin = buf.subarray(binHdrOffset + 8, binHdrOffset + 8 + binLen);
    }
  }
  return { json, bin };
}

function packGlbBuffer(json: GltfJson, bin: Buffer): Buffer {
  const jsonRaw = Buffer.from(JSON.stringify(json), 'utf8');
  const jsonPadLen = align4(jsonRaw.length);
  const jsonPadded = Buffer.alloc(jsonPadLen, 0x20);
  jsonRaw.copy(jsonPadded);

  const hasBin = bin.length > 0;
  const binPadLen = hasBin ? align4(bin.length) : 0;
  const totalLen = 12 + 8 + jsonPadLen + (hasBin ? 8 + binPadLen : 0);

  const out = Buffer.alloc(totalLen);
  out.writeUInt32LE(GLB_MAGIC, 0);
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(totalLen, 8);

  out.writeUInt32LE(jsonPadLen, 12);
  out.writeUInt32LE(GLB_CHUNK_JSON, 16);
  jsonPadded.copy(out, 20);

  if (hasBin) {
    const binHdr = 20 + jsonPadLen;
    out.writeUInt32LE(binPadLen, binHdr);
    out.writeUInt32LE(GLB_CHUNK_BIN, binHdr + 4);
    bin.copy(out, binHdr + 8);
  }
  return out;
}

function detectCompressionFromJson(json: GltfJson): GlbCompressionInfo {
  const used = new Set([...(json.extensionsUsed || []), ...(json.extensionsRequired || [])]);
  const hasMeshopt =
    used.has('EXT_meshopt_compression') ||
    Boolean(json.bufferViews?.some((bv) => Boolean(bv.extensions?.EXT_meshopt_compression)));
  const hasDraco =
    used.has('KHR_draco_mesh_compression') ||
    Boolean(
      json.meshes?.some((m) =>
        m.primitives?.some((p) => Boolean(p.extensions?.KHR_draco_mesh_compression))
      )
    );
  return { isGlb: true, hasMeshopt, hasDraco };
}

export function inspectGlbFileCompression(filePath: string): GlbCompressionInfo {
  try {
    const st = statSync(filePath);
    if (st.size < 20) return { isGlb: false, hasMeshopt: false, hasDraco: false };
    const fd = openSync(filePath, 'r');
    try {
      const hdr = Buffer.alloc(20);
      readSync(fd, hdr, 0, 20, 0);
      if (hdr.readUInt32LE(0) !== GLB_MAGIC || hdr.readUInt32LE(4) !== 2) {
        return { isGlb: false, hasMeshopt: false, hasDraco: false };
      }
      const jsonLen = hdr.readUInt32LE(12);
      const jsonType = hdr.readUInt32LE(16);
      if (jsonType !== GLB_CHUNK_JSON || jsonLen <= 0 || 20 + jsonLen > st.size || jsonLen > 32 * 1024 * 1024) {
        return { isGlb: false, hasMeshopt: false, hasDraco: false };
      }
      const jsonBuf = Buffer.alloc(jsonLen);
      readSync(fd, jsonBuf, 0, jsonLen, 20);
      const json = JSON.parse(jsonBuf.toString('utf8')) as GltfJson;
      return detectCompressionFromJson(json);
    } finally {
      closeSync(fd);
    }
  } catch {
    return { isGlb: false, hasMeshopt: false, hasDraco: false };
  }
}

function removeExtensionName(json: GltfJson, extName: string): void {
  if (Array.isArray(json.extensionsUsed)) {
    json.extensionsUsed = json.extensionsUsed.filter((e) => e !== extName);
    if (json.extensionsUsed.length === 0) delete json.extensionsUsed;
  }
  if (Array.isArray(json.extensionsRequired)) {
    json.extensionsRequired = json.extensionsRequired.filter((e) => e !== extName);
    if (json.extensionsRequired.length === 0) delete json.extensionsRequired;
  }
}

function appendAlignedSegment(segments: Buffer[], currentOffset: number, data: Buffer): { offset: number; nextOffset: number } {
  const pad = align4(currentOffset) - currentOffset;
  if (pad > 0) {
    segments.push(Buffer.alloc(pad));
  }
  const start = currentOffset + pad;
  segments.push(data);
  return { offset: start, nextOffset: start + data.length };
}

async function unpackMeshoptInPlace(json: GltfJson, bin: Buffer): Promise<Buffer> {
  const decoder = await getMeshoptDecoder();
  const bufferViews = json.bufferViews || [];
  const buffers = json.buffers || [];

  const fallbackBufferIndices = new Set<number>();
  for (let i = 0; i < buffers.length; i++) {
    const b = buffers[i];
    if (b?.extensions?.EXT_meshopt_compression?.fallback) {
      fallbackBufferIndices.add(i);
    }
  }

  const segments: Buffer[] = [];
  let cursor = 0;

  for (const bv of bufferViews) {
    const ext = bv.extensions?.EXT_meshopt_compression;
    if (ext) {
      if (ext.buffer !== 0) {
        throw new Error(`暂不支持外部 buffer(${ext.buffer}) 的 EXT_meshopt_compression 资产`);
      }
      const srcOffset = ext.byteOffset || 0;
      const srcLen = ext.byteLength || 0;
      const src = new Uint8Array(bin.buffer, bin.byteOffset + srcOffset, srcLen);
      const decoded = Buffer.allocUnsafe(ext.count * ext.byteStride);
      decoder.decodeGltfBuffer(decoded, ext.count, ext.byteStride, src, ext.mode, ext.filter || 'NONE');

      const placed = appendAlignedSegment(segments, cursor, decoded);
      cursor = placed.nextOffset;
      bv.buffer = 0;
      bv.byteOffset = placed.offset;
      bv.byteLength = decoded.length;
      if (bv.extensions) {
        delete bv.extensions.EXT_meshopt_compression;
        if (Object.keys(bv.extensions).length === 0) delete bv.extensions;
      }
    } else if (bv.buffer === 0) {
      const srcOffset = bv.byteOffset || 0;
      const slice = bin.subarray(srcOffset, srcOffset + bv.byteLength);
      const placed = appendAlignedSegment(segments, cursor, slice);
      cursor = placed.nextOffset;
      bv.buffer = 0;
      bv.byteOffset = placed.offset;
    } else if (fallbackBufferIndices.has(bv.buffer)) {
      // Unreferenced fallback view; materialize zeros so indices stay valid if referenced
      const zeros = Buffer.alloc(bv.byteLength);
      const placed = appendAlignedSegment(segments, cursor, zeros);
      cursor = placed.nextOffset;
      bv.buffer = 0;
      bv.byteOffset = placed.offset;
    }
  }

  const newBin = Buffer.concat(segments, cursor);
  json.buffers = [{ byteLength: newBin.length }];
  removeExtensionName(json, 'EXT_meshopt_compression');
  return newBin;
}

type TypedArrayCtor =
  | Int8ArrayConstructor
  | Uint8ArrayConstructor
  | Int16ArrayConstructor
  | Uint16ArrayConstructor
  | Uint32ArrayConstructor
  | Float32ArrayConstructor;

function componentTypeToInfo(
  draco: DracoModule,
  componentType: number
): { Ctor: TypedArrayCtor; dracoType: number; bytesPerElem: number } {
  switch (componentType) {
    case 5120:
      return { Ctor: Int8Array, dracoType: draco.DT_INT8, bytesPerElem: 1 };
    case 5121:
      return { Ctor: Uint8Array, dracoType: draco.DT_UINT8, bytesPerElem: 1 };
    case 5122:
      return { Ctor: Int16Array, dracoType: draco.DT_INT16, bytesPerElem: 2 };
    case 5123:
      return { Ctor: Uint16Array, dracoType: draco.DT_UINT16, bytesPerElem: 2 };
    case 5125:
      return { Ctor: Uint32Array, dracoType: draco.DT_UINT32, bytesPerElem: 4 };
    case 5126:
    default:
      return { Ctor: Float32Array, dracoType: draco.DT_FLOAT32, bytesPerElem: 4 };
  }
}

function numComponentsToGltfType(n: number, fallback: string): string {
  if (n === 1) return 'SCALAR';
  if (n === 2) return 'VEC2';
  if (n === 3) return 'VEC3';
  if (n === 4) return fallback === 'MAT2' ? 'MAT2' : 'VEC4';
  if (n === 9) return 'MAT3';
  if (n === 16) return 'MAT4';
  return fallback;
}

function computeMinMax(arr: ArrayLike<number>, numPoints: number, numComponents: number): { min: number[]; max: number[] } {
  const min = new Array<number>(numComponents).fill(Infinity);
  const max = new Array<number>(numComponents).fill(-Infinity);
  for (let i = 0; i < numPoints; i++) {
    const base = i * numComponents;
    for (let c = 0; c < numComponents; c++) {
      const v = arr[base + c];
      if (v < min[c]) min[c] = v;
      if (v > max[c]) max[c] = v;
    }
  }
  return { min, max };
}

async function unpackDracoInPlace(json: GltfJson, bin: Buffer): Promise<Buffer> {
  const draco = await getDracoDecoder();
  const bufferViews = json.bufferViews || (json.bufferViews = []);
  const accessors = json.accessors || (json.accessors = []);
  const meshes = json.meshes || [];

  const consumedDracoBufferViews = new Set<number>();
  const writtenAccessors = new Set<number>();
  const decodedSegments: Array<{ bvIndex: number; data: Buffer }> = [];

  for (const mesh of meshes) {
    for (const prim of mesh.primitives || []) {
      const dracoExt = prim.extensions?.KHR_draco_mesh_compression;
      if (!dracoExt) continue;

      const compressedBv = bufferViews[dracoExt.bufferView];
      if (!compressedBv || compressedBv.buffer !== 0) {
        throw new Error(`无效的 Draco bufferView 索引: ${dracoExt.bufferView}`);
      }
      consumedDracoBufferViews.add(dracoExt.bufferView);

      const srcOffset = compressedBv.byteOffset || 0;
      const srcSlice = bin.subarray(srcOffset, srcOffset + compressedBv.byteLength);
      const int8View = new Int8Array(srcSlice.buffer, srcSlice.byteOffset, srcSlice.byteLength);

      const decoder = new draco.Decoder();
      let dracoGeom: { num_points: () => number; num_faces?: () => number; ptr: number } | null = null;

      try {
        const geomType = decoder.GetEncodedGeometryType(int8View);
        let status: { ok: () => boolean; error_msg: () => string };
        let isMesh = false;

        if (geomType === draco.TRIANGULAR_MESH) {
          isMesh = true;
          const m = new draco.Mesh();
          dracoGeom = m;
          status = decoder.DecodeArrayToMesh(int8View, int8View.byteLength, m);
        } else if (geomType === draco.POINT_CLOUD) {
          const pc = new draco.PointCloud();
          dracoGeom = pc;
          status = decoder.DecodeArrayToPointCloud(int8View, int8View.byteLength, pc);
        } else {
          throw new Error(`未知的 Draco 几何类型: ${geomType}`);
        }

        if (!status.ok() || !dracoGeom || dracoGeom.ptr === 0) {
          throw new Error(`Draco 解码失败: ${status.error_msg()}`);
        }

        const numPoints = dracoGeom.num_points();

        // 1. Decode triangle indices
        if (isMesh && typeof dracoGeom.num_faces === 'function') {
          const numFaces = dracoGeom.num_faces();
          const numIndices = numFaces * 3;
          const byteLen32 = numIndices * 4;
          const ptr = draco._malloc(byteLen32);
          let indices32: Uint32Array;
          try {
            decoder.GetTrianglesUInt32Array(dracoGeom, byteLen32, ptr);
            indices32 = new Uint32Array(draco.HEAPF32.buffer as ArrayBuffer, ptr, numIndices).slice();
          } finally {
            draco._free(ptr);
          }

          let idxAccIdx = prim.indices;
          let existingIdxAcc = idxAccIdx !== undefined ? accessors[idxAccIdx] : undefined;
          if (idxAccIdx !== undefined && writtenAccessors.has(idxAccIdx)) {
            existingIdxAcc = existingIdxAcc ? { ...existingIdxAcc } : undefined;
            idxAccIdx = undefined;
          }

          const useUint16 = numPoints <= 65535 && existingIdxAcc?.componentType !== 5125;
          let indexBuf: Buffer;
          let indexCompType: number;
          if (useUint16) {
            const u16 = new Uint16Array(numIndices);
            for (let k = 0; k < numIndices; k++) u16[k] = indices32[k];
            indexBuf = Buffer.from(u16.buffer, u16.byteOffset, u16.byteLength);
            indexCompType = 5123;
          } else {
            indexBuf = Buffer.from(indices32.buffer, indices32.byteOffset, indices32.byteLength);
            indexCompType = 5125;
          }

          const newBvIndex = bufferViews.length;
          bufferViews.push({
            buffer: 0,
            byteOffset: 0,
            byteLength: indexBuf.length,
            target: 34963,
          });
          decodedSegments.push({ bvIndex: newBvIndex, data: indexBuf });

          const updatedIdxAcc: GltfAccessor = {
            ...(existingIdxAcc || {}),
            bufferView: newBvIndex,
            byteOffset: 0,
            componentType: indexCompType,
            count: numIndices,
            type: 'SCALAR',
          };
          delete updatedIdxAcc.min;
          delete updatedIdxAcc.max;

          if (idxAccIdx !== undefined) {
            accessors[idxAccIdx] = updatedIdxAcc;
            writtenAccessors.add(idxAccIdx);
          } else {
            const newIdx = accessors.length;
            accessors.push(updatedIdxAcc);
            prim.indices = newIdx;
            writtenAccessors.add(newIdx);
          }
        }

        // 2. Decode every compressed vertex attribute
        for (const [attrName, uniqueId] of Object.entries(dracoExt.attributes)) {
          let accIdx = prim.attributes[attrName];
          if (accIdx === undefined) continue;

          const dracoAttr = decoder.GetAttributeByUniqueId(dracoGeom, uniqueId);
          if (!dracoAttr || dracoAttr.ptr === 0) continue;

          let origAcc = accessors[accIdx];
          if (!origAcc) continue;
          if (writtenAccessors.has(accIdx)) {
            origAcc = { ...origAcc };
            accIdx = accessors.length;
            accessors.push(origAcc);
            prim.attributes[attrName] = accIdx;
          }

          const numComponents = dracoAttr.num_components();
          const numValues = numPoints * numComponents;
          const { Ctor, dracoType, bytesPerElem } = componentTypeToInfo(draco, origAcc.componentType);
          const byteLen = numValues * bytesPerElem;
          const ptr = draco._malloc(byteLen);
          let typedArr: InstanceType<TypedArrayCtor>;
          try {
            decoder.GetAttributeDataArrayForAllPoints(dracoGeom, dracoAttr, dracoType, byteLen, ptr);
            typedArr = new Ctor(draco.HEAPF32.buffer as ArrayBuffer, ptr, numValues).slice();
          } finally {
            draco._free(ptr);
          }

          const attrBuf = Buffer.from(typedArr.buffer as ArrayBuffer, typedArr.byteOffset, typedArr.byteLength);
          const newBvIndex = bufferViews.length;
          bufferViews.push({
            buffer: 0,
            byteOffset: 0,
            byteLength: attrBuf.length,
            target: 34962,
          });
          decodedSegments.push({ bvIndex: newBvIndex, data: attrBuf });

          const updatedAcc: GltfAccessor = {
            ...origAcc,
            bufferView: newBvIndex,
            byteOffset: 0,
            count: numPoints,
            type: numComponentsToGltfType(numComponents, origAcc.type),
          };
          if (attrName === 'POSITION' && numPoints > 0) {
            const bounds = computeMinMax(typedArr, numPoints, numComponents);
            updatedAcc.min = bounds.min;
            updatedAcc.max = bounds.max;
          } else {
            delete updatedAcc.min;
            delete updatedAcc.max;
          }
          accessors[accIdx] = updatedAcc;
          writtenAccessors.add(accIdx);
        }

        if (prim.extensions) {
          delete prim.extensions.KHR_draco_mesh_compression;
          if (Object.keys(prim.extensions).length === 0) delete prim.extensions;
        }
      } finally {
        if (dracoGeom) draco.destroy(dracoGeom);
        draco.destroy(decoder);
      }
    }
  }

  // Repack BIN chunk cleanly, excluding orphaned compressed Draco bufferViews
  const decodedByBv = new Map<number, Buffer>();
  for (const item of decodedSegments) {
    decodedByBv.set(item.bvIndex, item.data);
  }

  const segments: Buffer[] = [];
  let cursor = 0;

  for (let i = 0; i < bufferViews.length; i++) {
    const bv = bufferViews[i];
    const decoded = decodedByBv.get(i);
    if (decoded) {
      const placed = appendAlignedSegment(segments, cursor, decoded);
      cursor = placed.nextOffset;
      bv.buffer = 0;
      bv.byteOffset = placed.offset;
      bv.byteLength = decoded.length;
    } else if (consumedDracoBufferViews.has(i)) {
      // Zero-length stub keeps bufferView indices stable without bloating BIN chunk
      bv.buffer = 0;
      bv.byteOffset = 0;
      bv.byteLength = 0;
    } else if (bv.buffer === 0) {
      const srcOffset = bv.byteOffset || 0;
      const slice = bin.subarray(srcOffset, srcOffset + bv.byteLength);
      const placed = appendAlignedSegment(segments, cursor, slice);
      cursor = placed.nextOffset;
      bv.buffer = 0;
      bv.byteOffset = placed.offset;
    }
  }

  const newBin = Buffer.concat(segments, cursor);
  if (!json.buffers || json.buffers.length === 0) {
    json.buffers = [{ byteLength: newBin.length }];
  } else {
    json.buffers[0] = { ...json.buffers[0], byteLength: newBin.length };
  }
  removeExtensionName(json, 'KHR_draco_mesh_compression');
  return newBin;
}

export async function unpackGlbBuffer(
  rawBuf: Buffer,
  mode: GlbUnpackMode = 'all'
): Promise<{ buffer: Buffer; unpackedMeshopt: boolean; unpackedDraco: boolean }> {
  if (mode === 'none') {
    return { buffer: rawBuf, unpackedMeshopt: false, unpackedDraco: false };
  }
  const parsed = parseGlbBuffer(rawBuf);
  if (!parsed) {
    return { buffer: rawBuf, unpackedMeshopt: false, unpackedDraco: false };
  }

  const info = detectCompressionFromJson(parsed.json);
  const needMeshopt = mode === 'all' && info.hasMeshopt;
  const needDraco = (mode === 'draco' || mode === 'all') && info.hasDraco;

  if (!needMeshopt && !needDraco) {
    return { buffer: rawBuf, unpackedMeshopt: false, unpackedDraco: false };
  }

  // If Draco is layered on top of Meshopt bufferViews, unpack Meshopt first so Draco bytes are readable
  const doMeshopt = needMeshopt || (needDraco && info.hasMeshopt);
  let bin = parsed.bin;

  if (doMeshopt) {
    bin = await unpackMeshoptInPlace(parsed.json, bin);
  }
  if (needDraco) {
    bin = await unpackDracoInPlace(parsed.json, bin);
  }

  const repacked = packGlbBuffer(parsed.json, bin);
  return {
    buffer: repacked,
    unpackedMeshopt: doMeshopt,
    unpackedDraco: needDraco,
  };
}

interface CachedPreviewEntry {
  key: string;
  buffer: Buffer;
  unpackedMeshopt: boolean;
  unpackedDraco: boolean;
}

export class GlbPreviewCache {
  private readonly entries: CachedPreviewEntry[] = [];
  private readonly maxBytes = 128 * 1024 * 1024;
  private readonly maxEntries = 3;

  async getOrUnpackFile(
    filePath: string,
    mtimeMs: number,
    size: number,
    mode: GlbUnpackMode
  ): Promise<{ buffer: Buffer; unpackedMeshopt: boolean; unpackedDraco: boolean } | null> {
    if (mode === 'none') return null;

    const info = inspectGlbFileCompression(filePath);
    if (!info.isGlb) return null;

    const needMeshopt = mode === 'all' && info.hasMeshopt;
    const needDraco = (mode === 'draco' || mode === 'all') && info.hasDraco;
    if (!needMeshopt && !needDraco) return null;

    const key = `${filePath}|${mtimeMs}|${size}|${needMeshopt ? 'm' : ''}${needDraco ? 'd' : ''}`;
    const existingIdx = this.entries.findIndex((e) => e.key === key);
    if (existingIdx >= 0) {
      const [hit] = this.entries.splice(existingIdx, 1);
      this.entries.push(hit);
      return {
        buffer: hit.buffer,
        unpackedMeshopt: hit.unpackedMeshopt,
        unpackedDraco: hit.unpackedDraco,
      };
    }

    const rawBuf = readFileSync(filePath);
    const result = await unpackGlbBuffer(rawBuf, mode);
    this.entries.push({
      key,
      buffer: result.buffer,
      unpackedMeshopt: result.unpackedMeshopt,
      unpackedDraco: result.unpackedDraco,
    });
    this.evictIfNeeded();
    return result;
  }

  private evictIfNeeded(): void {
    let total = this.entries.reduce((acc, e) => acc + e.buffer.length, 0);
    while (this.entries.length > 1 && (this.entries.length > this.maxEntries || total > this.maxBytes)) {
      const oldest = this.entries.shift();
      if (oldest) total -= oldest.buffer.length;
    }
  }
}
