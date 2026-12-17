/**
 * Pure-JavaScript EXT_meshopt_compression decoder (MIT, compatible with meshoptimizer codec v0/v1).
 *
 * Why this exists:
 * Antigravity MCP Apps execute inside a strict CSP iframe (`default-src 'none'; script-src 'unsafe-inline'`)
 * which forbids `WebAssembly.instantiate()` (no `'wasm-unsafe-eval'`) and `Worker(blob:)`.
 * Three.js's bundled `meshopt_decoder.module.js` relies exclusively on WebAssembly, causing all
 * Tripo v3.5+ (`gltfpack`) GLB models to fail preview under strict CSP.
 *
 * This decoder runs 100% in-memory in plain JavaScript with zero WASM, zero eval, zero Workers,
 * and zero network calls. If the host environment allows WebAssembly, `viewport.ts` still prefers
 * the native WASM fast-path and seamlessly falls back to this pure-JS decoder otherwise.
 */

const VERTEX_HEADER = 0xa0;
const INDEX_HEADER = 0xe0;
const SEQUENCE_HEADER = 0xd0;

const VERTEX_BLOCK_SIZE_BYTES = 8192;
const VERTEX_BLOCK_MAX_SIZE = 256;

function getVertexBlockSize(vertexSize: number): number {
  let result = Math.floor(VERTEX_BLOCK_SIZE_BYTES / vertexSize);
  result &= ~15;
  return result < VERTEX_BLOCK_MAX_SIZE ? result : VERTEX_BLOCK_MAX_SIZE;
}

function unzigzag8(v: number): number {
  return (-(v & 1) ^ (v >>> 1)) & 0xff;
}

function unzigzag32(v: number): number {
  return (-(v & 1) ^ (v >>> 1)) | 0;
}

function decodeVByte(data: Uint8Array, state: { pos: number }): number {
  const lead = data[state.pos++];
  if (lead < 128) return lead;

  let result = lead & 127;
  let shift = 7;
  for (;;) {
    const group = data[state.pos++];
    result |= (group & 127) << shift;
    shift += 7;
    if (group < 128) break;
  }
  return result >>> 0;
}

function decodeBytesGroup(
  data: Uint8Array,
  state: { pos: number },
  dest: Uint8Array,
  destOffset: number,
  bitslog2: number
): void {
  if (bitslog2 === 0) {
    for (let i = 0; i < 16; i++) dest[destOffset + i] = 0;
    return;
  }
  if (bitslog2 === 1) {
    // 2 bits per value: 4 packed bytes, sentinel 3 reads trailing literal byte
    const b0 = data[state.pos++];
    const b1 = data[state.pos++];
    const b2 = data[state.pos++];
    const b3 = data[state.pos++];
    const bytes = [b0, b1, b2, b3];
    let di = destOffset;
    for (let k = 0; k < 4; k++) {
      const b = bytes[k];
      let v = (b >>> 6) & 3;
      dest[di++] = v === 3 ? data[state.pos++] : v;
      v = (b >>> 4) & 3;
      dest[di++] = v === 3 ? data[state.pos++] : v;
      v = (b >>> 2) & 3;
      dest[di++] = v === 3 ? data[state.pos++] : v;
      v = b & 3;
      dest[di++] = v === 3 ? data[state.pos++] : v;
    }
    return;
  }
  if (bitslog2 === 2) {
    // 4 bits per value: 8 packed bytes, sentinel 15 reads trailing literal byte
    const start = state.pos;
    state.pos += 8;
    let di = destOffset;
    for (let k = 0; k < 8; k++) {
      const b = data[start + k];
      const hi = (b >>> 4) & 15;
      dest[di++] = hi === 15 ? data[state.pos++] : hi;
      const lo = b & 15;
      dest[di++] = lo === 15 ? data[state.pos++] : lo;
    }
    return;
  }
  // bitslog2 === 3: 16 literal bytes
  const start = state.pos;
  for (let i = 0; i < 16; i++) {
    dest[destOffset + i] = data[start + i];
  }
  state.pos += 16;
}

function decodeBytes(
  data: Uint8Array,
  state: { pos: number },
  dest: Uint8Array,
  count: number
): void {
  const countAligned = (count + 15) & ~15;
  const headerSize = ((countAligned >> 4) + 3) >> 2;
  const headerStart = state.pos;
  state.pos += headerSize;

  for (let i = 0; i < count; i += 16) {
    const g = i >> 4;
    const hByte = data[headerStart + (g >> 2)];
    const bitslog2 = (hByte >>> ((g & 3) * 2)) & 3;
    decodeBytesGroup(data, state, dest, i, bitslog2);
  }
}

export function decodeVertexBufferPure(
  target: Uint8Array,
  vertexCount: number,
  vertexSize: number,
  source: Uint8Array
): void {
  if (vertexSize <= 0 || vertexSize > 256 || (vertexSize & 3) !== 0) {
    throw new Error(`Invalid meshopt vertex stride: ${vertexSize}`);
  }
  const tailSize = Math.max(vertexSize, 32);
  if (source.length < 1 + tailSize) {
    throw new Error('Truncated meshopt vertex buffer');
  }
  const header = source[0];
  if ((header & 0xf0) !== VERTEX_HEADER) {
    throw new Error(`Invalid meshopt vertex header: 0x${header.toString(16)}`);
  }
  const version = header & 0x0f;
  if (version !== 0) {
    throw new Error(`Unsupported meshopt vertex codec version: ${version}`);
  }

  const dataEnd = source.length - tailSize;
  const lastVertexStart = source.length - vertexSize;
  const lastVertex = new Uint8Array(vertexSize);
  for (let k = 0; k < vertexSize; k++) {
    lastVertex[k] = source[lastVertexStart + k];
  }

  const blockSize = getVertexBlockSize(vertexSize);
  const channelBuf = new Uint8Array(blockSize + 16);
  const state = { pos: 1 };

  let vertexOffset = 0;
  while (vertexOffset < vertexCount) {
    const blockCount = Math.min(vertexCount - vertexOffset, blockSize);
    for (let k = 0; k < vertexSize; k++) {
      decodeBytes(source, state, channelBuf, blockCount);
      let p = lastVertex[k];
      let outIdx = vertexOffset * vertexSize + k;
      for (let i = 0; i < blockCount; i++) {
        p = (p + unzigzag8(channelBuf[i])) & 0xff;
        target[outIdx] = p;
        outIdx += vertexSize;
      }
      lastVertex[k] = p;
    }
    vertexOffset += blockCount;
  }

  if (state.pos !== dataEnd) {
    throw new Error(`Meshopt vertex decode size mismatch: consumed ${state.pos}, expected ${dataEnd}`);
  }
}

export function decodeIndexBufferPure(
  target: Uint8Array,
  indexCount: number,
  indexSize: number,
  source: Uint8Array
): void {
  if (indexCount % 3 !== 0) {
    throw new Error(`Invalid meshopt triangle index count: ${indexCount}`);
  }
  if (indexSize !== 2 && indexSize !== 4) {
    throw new Error(`Invalid meshopt index size: ${indexSize}`);
  }
  if (source.length < 1 + indexCount / 3 + 16) {
    throw new Error('Truncated meshopt index buffer');
  }

  const header = source[0];
  if ((header & 0xf0) !== INDEX_HEADER) {
    throw new Error(`Invalid meshopt index header: 0x${header.toString(16)}`);
  }
  const version = header & 0x0f;
  if (version > 1) {
    throw new Error(`Unsupported meshopt index codec version: ${version}`);
  }

  const triCount = indexCount / 3;
  const codeStart = 1;
  const dataStart = codeStart + triCount;
  const codeauxTableStart = source.length - 16;
  const state = { pos: dataStart };

  const edgeFifoA = new Uint32Array(16);
  const edgeFifoB = new Uint32Array(16);
  const vertexFifo = new Uint32Array(16);
  let edgeFifoOffset = 0;
  let vertexFifoOffset = 0;

  let next = 0;
  let last = 0;
  const fecMax = version >= 1 ? 13 : 15;

  const pushEdge = (a: number, b: number) => {
    edgeFifoA[edgeFifoOffset] = a;
    edgeFifoB[edgeFifoOffset] = b;
    edgeFifoOffset = (edgeFifoOffset + 1) & 15;
  };
  const pushVertex = (v: number) => {
    vertexFifo[vertexFifoOffset] = v;
    vertexFifoOffset = (vertexFifoOffset + 1) & 15;
  };
  const decodeIndexVal = (): number => {
    const v = decodeVByte(source, state);
    const d = unzigzag32(v);
    last = (last + d) >>> 0;
    return last;
  };

  const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
  const writeTri = (idx: number, a: number, b: number, c: number) => {
    if (indexSize === 2) {
      const off = idx * 2;
      view.setUint16(off, a, true);
      view.setUint16(off + 2, b, true);
      view.setUint16(off + 4, c, true);
    } else {
      const off = idx * 4;
      view.setUint32(off, a, true);
      view.setUint32(off + 4, b, true);
      view.setUint32(off + 8, c, true);
    }
  };

  for (let i = 0; i < indexCount; i += 3) {
    const codetri = source[codeStart + i / 3];

    if (codetri < 0xf0) {
      const fe = codetri >>> 4;
      const eIdx = (edgeFifoOffset - 1 - fe) & 15;
      const a = edgeFifoA[eIdx];
      const b = edgeFifoB[eIdx];
      const fec = codetri & 15;

      let c: number;
      if (fec < fecMax) {
        if (fec === 0) {
          c = next;
          next = (next + 1) >>> 0;
          pushVertex(c);
        } else {
          c = vertexFifo[(vertexFifoOffset - 1 - fec) & 15];
        }
      } else {
        if (fec !== 15) {
          // version >= 1: 13 => last - 1, 14 => last + 1
          last = (last + (fec === 13 ? -1 : 1)) >>> 0;
          c = last;
        } else {
          c = decodeIndexVal();
        }
        pushVertex(c);
      }

      writeTri(i, a, b, c);
      pushEdge(c, b);
      pushEdge(a, c);
    } else if (codetri < 0xfe) {
      const codeaux = source[codeauxTableStart + (codetri & 15)];
      const feb = codeaux >>> 4;
      const fec = codeaux & 15;

      const a = next;
      next = (next + 1) >>> 0;
      const b = feb === 0 ? next : vertexFifo[(vertexFifoOffset - feb) & 15];
      if (feb === 0) next = (next + 1) >>> 0;
      const c = fec === 0 ? next : vertexFifo[(vertexFifoOffset - fec) & 15];
      if (fec === 0) next = (next + 1) >>> 0;

      writeTri(i, a, b, c);
      pushVertex(a);
      if (feb === 0) pushVertex(b);
      if (fec === 0) pushVertex(c);
      pushEdge(b, a);
      pushEdge(c, b);
      pushEdge(a, c);
    } else {
      const codeaux = source[state.pos++];
      const fea = codetri === 0xfe ? 0 : 15;
      const feb = codeaux >>> 4;
      const fec = codeaux & 15;

      let a: number;
      if (fea === 0) {
        a = next;
        next = (next + 1) >>> 0;
      } else {
        a = decodeIndexVal();
      }

      let b: number;
      if (feb === 0) {
        b = next;
        next = (next + 1) >>> 0;
      } else if (feb === 15) {
        b = decodeIndexVal();
      } else {
        b = vertexFifo[(vertexFifoOffset - feb) & 15];
      }

      let c: number;
      if (fec === 0) {
        c = next;
        next = (next + 1) >>> 0;
      } else if (fec === 15) {
        c = decodeIndexVal();
      } else {
        c = vertexFifo[(vertexFifoOffset - fec) & 15];
      }

      writeTri(i, a, b, c);
      pushVertex(a);
      if (feb === 0 || feb === 15) pushVertex(b);
      if (fec === 0 || fec === 15) pushVertex(c);
      pushEdge(b, a);
      pushEdge(c, b);
      pushEdge(a, c);
    }
  }

  if (state.pos !== codeauxTableStart) {
    throw new Error(`Meshopt index decode size mismatch: consumed ${state.pos}, expected ${codeauxTableStart}`);
  }
}

export function decodeIndexSequencePure(
  target: Uint8Array,
  indexCount: number,
  indexSize: number,
  source: Uint8Array
): void {
  if (indexSize !== 2 && indexSize !== 4) {
    throw new Error(`Invalid meshopt sequence index size: ${indexSize}`);
  }
  if (source.length < 5) {
    throw new Error('Truncated meshopt index sequence buffer');
  }

  const header = source[0];
  if ((header & 0xf0) !== SEQUENCE_HEADER) {
    throw new Error(`Invalid meshopt sequence header: 0x${header.toString(16)}`);
  }
  const version = header & 0x0f;
  if (version > 1) {
    throw new Error(`Unsupported meshopt sequence codec version: ${version}`);
  }

  const dataEnd = source.length - 4;
  const last = [0, 0];
  const state = { pos: 1 };

  const view = new DataView(target.buffer, target.byteOffset, target.byteLength);

  for (let i = 0; i < indexCount; i++) {
    const v = decodeVByte(source, state);
    const op = v & 1;
    const delta = unzigzag32(v >>> 1);
    last[op] = (last[op] + delta) >>> 0;
    const index = last[op];

    if (indexSize === 2) {
      view.setUint16(i * 2, index, true);
    } else {
      view.setUint32(i * 4, index, true);
    }
  }

  if (state.pos !== dataEnd) {
    throw new Error(`Meshopt sequence decode mismatch: consumed ${state.pos}, expected ${dataEnd}`);
  }
}

function decodeFilterOct4(target: Uint8Array, count: number): void {
  const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
  for (let i = 0; i < count; i++) {
    const off = i * 4;
    let x = view.getInt8(off);
    let y = view.getInt8(off + 1);
    const one = view.getInt8(off + 2);
    const w = view.getInt8(off + 3);

    let fx = x;
    let fy = y;
    const fz = one - Math.abs(fx) - Math.abs(fy);
    const t = fz < 0 ? fz : 0;
    fx += fx >= 0 ? t : -t;
    fy += fy >= 0 ? t : -t;

    const len = Math.sqrt(fx * fx + fy * fy + fz * fz);
    const scale = len > 0 ? 127 / len : 0;

    const rx = Math.round(fx * scale);
    const ry = Math.round(fy * scale);
    const rz = Math.round(fz * scale);

    view.setInt8(off, Math.max(-127, Math.min(127, rx)));
    view.setInt8(off + 1, Math.max(-127, Math.min(127, ry)));
    view.setInt8(off + 2, Math.max(-127, Math.min(127, rz)));
    view.setInt8(off + 3, w);
  }
}

function decodeFilterOct8(target: Uint8Array, count: number): void {
  const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
  for (let i = 0; i < count; i++) {
    const off = i * 8;
    let fx = view.getInt16(off, true);
    let fy = view.getInt16(off + 2, true);
    const one = view.getInt16(off + 4, true);
    const w = view.getInt16(off + 6, true);

    const fz = one - Math.abs(fx) - Math.abs(fy);
    const t = fz < 0 ? fz : 0;
    fx += fx >= 0 ? t : -t;
    fy += fy >= 0 ? t : -t;

    const len = Math.sqrt(fx * fx + fy * fy + fz * fz);
    const scale = len > 0 ? 32767 / len : 0;

    view.setInt16(off, Math.max(-32767, Math.min(32767, Math.round(fx * scale))), true);
    view.setInt16(off + 2, Math.max(-32767, Math.min(32767, Math.round(fy * scale))), true);
    view.setInt16(off + 4, Math.max(-32767, Math.min(32767, Math.round(fz * scale))), true);
    view.setInt16(off + 6, w, true);
  }
}

function decodeFilterQuat8(target: Uint8Array, count: number): void {
  const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
  const invSqrt2 = 1 / Math.SQRT2;
  for (let i = 0; i < count; i++) {
    const off = i * 8;
    const x = view.getInt16(off, true);
    const y = view.getInt16(off + 2, true);
    const z = view.getInt16(off + 4, true);
    const w = view.getInt16(off + 6, true);

    const sf = w | 3;
    const scale = invSqrt2 / sf;
    const fx = x * scale;
    const fy = y * scale;
    const fz = z * scale;
    const fw = Math.sqrt(Math.max(0, 1 - fx * fx - fy * fy - fz * fz));

    const rx = Math.round(fx * 32767);
    const ry = Math.round(fy * 32767);
    const rz = Math.round(fz * 32767);
    const rw = Math.round(fw * 32767);

    const qc = w & 3;
    const out = [0, 0, 0, 0];
    out[(qc + 1) & 3] = rx;
    out[(qc + 2) & 3] = ry;
    out[(qc + 3) & 3] = rz;
    out[qc] = rw;
    view.setInt16(off, out[0], true);
    view.setInt16(off + 2, out[1], true);
    view.setInt16(off + 4, out[2], true);
    view.setInt16(off + 6, out[3], true);
  }
}

function decodeFilterExp(target: Uint8Array, count: number, stride: number): void {
  const view = new DataView(target.buffer, target.byteOffset, target.byteLength);
  const floats = (count * stride) >> 2;
  for (let i = 0; i < floats; i++) {
    const off = i * 4;
    const v = view.getInt32(off, true);
    const e = v >> 24;
    const m = (v << 8) >> 8;
    view.setFloat32(off, Math.pow(2, e) * m, true);
  }
}

function applyFilter(target: Uint8Array, count: number, stride: number, filter?: string): void {
  if (!filter || filter === 'NONE') return;
  if (filter === 'OCTAHEDRAL') {
    if (stride === 4) decodeFilterOct4(target, count);
    else if (stride === 8) decodeFilterOct8(target, count);
    else throw new Error(`Unsupported OCTAHEDRAL stride: ${stride}`);
    return;
  }
  if (filter === 'QUATERNION') {
    if (stride === 8) decodeFilterQuat8(target, count);
    else throw new Error(`Unsupported QUATERNION stride: ${stride}`);
    return;
  }
  if (filter === 'EXPONENTIAL') {
    decodeFilterExp(target, count, stride);
    return;
  }
  throw new Error(`Unsupported meshopt filter: ${filter}`);
}

export const PureJsMeshoptDecoder = {
  supported: true,
  ready: Promise.resolve(),

  decodeVertexBuffer(
    target: Uint8Array,
    count: number,
    size: number,
    source: Uint8Array,
    filter?: string
  ): void {
    decodeVertexBufferPure(target, count, size, source);
    applyFilter(target, count, size, filter);
  },

  decodeIndexBuffer(
    target: Uint8Array,
    count: number,
    size: number,
    source: Uint8Array
  ): void {
    decodeIndexBufferPure(target, count, size, source);
  },

  decodeIndexSequence(
    target: Uint8Array,
    count: number,
    size: number,
    source: Uint8Array
  ): void {
    decodeIndexSequencePure(target, count, size, source);
  },

  decodeGltfBuffer(
    target: Uint8Array,
    count: number,
    size: number,
    source: Uint8Array,
    mode: string,
    filter?: string
  ): void {
    if (mode === 'ATTRIBUTES') {
      decodeVertexBufferPure(target, count, size, source);
    } else if (mode === 'TRIANGLES') {
      decodeIndexBufferPure(target, count, size, source);
    } else if (mode === 'INDICES') {
      decodeIndexSequencePure(target, count, size, source);
    } else {
      throw new Error(`Unsupported meshopt mode: ${mode}`);
    }
    applyFilter(target, count, size, filter);
  },

  decodeGltfBufferAsync(
    count: number,
    size: number,
    source: Uint8Array,
    mode: string,
    filter?: string
  ): Promise<Uint8Array> {
    return Promise.resolve().then(() => {
      const target = new Uint8Array(count * size);
      PureJsMeshoptDecoder.decodeGltfBuffer(target, count, size, source, mode, filter);
      return target;
    });
  },
};
