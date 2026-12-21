// A streaming FLAC → 24-bit WAV decoder, for the FLACs FFmpeg.wasm can't read.
//
// The FFmpeg build this page uses decodes nothing from a 32-bit FLAC, so it
// can't be the one to convert it. Decoding with the browser's decodeAudioData
// isn't an option either: it needs the whole file, plus all of it decoded to
// floats, in memory at once. This reads and writes a few MB at a time.
//
// Format reference: RFC 9639. Samples are held as doubles because a 32-bit
// file needs more than 32 bits along the way: the side channel is 33 bits and
// a prediction sum can reach 52, which a double still represents exactly.

const READ_CHUNK = 8 * 1024 * 1024;
const WRITE_CHUNK = 16 * 1024 * 1024;
const PAD = 8; // zero bytes after the data, so a 32-bit read at the end is safe
const MAX_WAV_BYTES = 2 ** 31 - 1; // the most the render step can load as one file

const CRC8 = new Uint8Array(256);
const CRC16 = new Uint16Array(256);
for (let i = 0; i < 256; i++) {
  let a = i, b = i << 8;
  for (let k = 0; k < 8; k++) {
    a = a & 0x80 ? (a << 1) ^ 0x07 : a << 1;
    b = b & 0x8000 ? (b << 1) ^ 0x8005 : b << 1;
  }
  CRC8[i] = a;
  CRC16[i] = b;
}

const FIXED_COEFS = [[], [1], [2, -1], [3, -3, 1], [4, -6, 4, -1]];
const DEPTH_CODES = [0, 8, 12, -1, 16, 20, 24, 32]; // 0 = as in STREAMINFO

// Ran off the end of what has been read so far — not an error until the file
// itself has ended.
class NeedMore extends Error {}
const damaged = (what) => new Error(`the file is damaged (${what})`);

class FrameReader {
  constructor(info) {
    this.info = info;
    this.setData(new Uint8Array(0));
    this.channels = [];
  }

  // `bytes` becomes the readable window; reading starts at its first byte.
  setData(bytes) {
    this.buf = new Uint8Array(bytes.length + PAD);
    this.buf.set(bytes);
    this.view = new DataView(this.buf.buffer);
    this.end = bytes.length;
    this.pos = 0; // in bits
  }

  bits(n) {
    if (n === 0) return 0;
    const at = this.pos >>> 3, off = this.pos & 7;
    if (at >= this.end) throw new NeedMore();
    this.pos += n;
    const word = this.view.getUint32(at);
    if (off + n <= 32) return (word << off) >>> (32 - n);
    const rest = off + n - 32;
    return ((word << off) >>> off) * 2 ** rest + (this.buf[at + 4] >>> (8 - rest));
  }

  signed(n) {
    if (n > 32) return -this.bits(1) * 2 ** 32 + this.bits(32); // 33-bit side channel
    const v = this.bits(n);
    return v >= 2 ** (n - 1) ? v - 2 ** n : v;
  }

  unary() {
    let zeros = 0;
    for (;;) {
      const at = this.pos >>> 3, off = this.pos & 7;
      if (at >= this.end) throw new NeedMore();
      const word = this.view.getUint32(at) << off;
      if (word !== 0) {
        const n = Math.clz32(word);
        this.pos += n + 1;
        return zeros + n;
      }
      zeros += 32 - off;
      this.pos += 32 - off;
    }
  }

  residual(out, order, size) {
    const method = this.bits(2);
    if (method > 1) throw damaged("unknown residual coding");
    const paramBits = method ? 5 : 4;
    const escape = method ? 31 : 15;
    const partitionOrder = this.bits(4);
    const partitionSize = size >>> partitionOrder;
    if (partitionSize << partitionOrder !== size || partitionSize < order) throw damaged("bad partition size");
    let i = order;
    for (let p = 1; p <= 1 << partitionOrder; p++) {
      const stop = p * partitionSize;
      const k = this.bits(paramBits);
      if (k === escape) {
        const n = this.bits(5);
        for (; i < stop; i++) out[i] = n ? this.signed(n) : 0;
      } else {
        const scale = 2 ** k;
        for (; i < stop; i++) {
          const q = this.unary();
          const u = (q * scale + this.bits(k)) >>> 0;
          out[i] = (u >>> 1) ^ -(u & 1);
        }
      }
    }
  }

  subframe(out, size, depth) {
    if (this.bits(1)) throw damaged("bad subframe");
    const type = this.bits(6);
    const wasted = this.bits(1) ? this.unary() + 1 : 0;
    const bps = depth - wasted;
    if (bps < 1) throw damaged("bad sample size");

    if (type === 0) {
      out.fill(this.signed(bps), 0, size);
    } else if (type === 1) {
      for (let i = 0; i < size; i++) out[i] = this.signed(bps);
    } else {
      const lpc = type >= 32;
      const order = lpc ? type - 31 : type - 8;
      if (order < 0 || (!lpc && order > 4) || order > size) throw damaged("unknown subframe type");
      for (let i = 0; i < order; i++) out[i] = this.signed(bps);
      let coefs = FIXED_COEFS[order], scale = 1;
      if (lpc) {
        const precision = this.bits(4) + 1;
        const shift = this.signed(5);
        if (precision === 16 || shift < 0) throw damaged("bad predictor");
        coefs = [];
        for (let i = 0; i < order; i++) coefs.push(this.signed(precision));
        scale = 2 ** -shift;
      }
      this.residual(out, order, size);
      const c = Float64Array.from(coefs);
      for (let i = order; i < size; i++) {
        let sum = 0;
        for (let j = 0; j < order; j++) sum += c[j] * out[i - 1 - j];
        out[i] += Math.floor(sum * scale);
      }
    }
    if (wasted) {
      const up = 2 ** wasted;
      for (let i = 0; i < size; i++) out[i] *= up;
    }
  }

  // Decodes the frame at the current position into this.channels and returns
  // how many samples per channel it held.
  frame() {
    const from = this.pos >>> 3;
    if (this.bits(15) !== 0x7ffc) throw damaged("lost its place");
    this.bits(1);
    const sizeCode = this.bits(4), rateCode = this.bits(4), layout = this.bits(4), depthCode = this.bits(3);
    this.bits(1);
    // Frame/sample number, UTF-8 style: only its length matters here.
    let lead = this.bits(8);
    if (lead >= 0xc0) for (lead <<= 1; lead & 0x80; lead <<= 1) this.bits(8);
    let size;
    if (sizeCode === 0) throw damaged("bad block size");
    else if (sizeCode === 1) size = 192;
    else if (sizeCode <= 5) size = 144 << sizeCode;
    else if (sizeCode === 6) size = this.bits(8) + 1;
    else if (sizeCode === 7) size = this.bits(16) + 1;
    else size = 1 << sizeCode;
    if (rateCode === 12) this.bits(8);
    else if (rateCode === 13 || rateCode === 14) this.bits(16);
    this.bits(8); // header checksum, included in the check below
    const headerEnd = this.pos >>> 3;
    if (headerEnd > this.end) throw new NeedMore();
    let crc8 = 0;
    for (let i = from; i < headerEnd; i++) crc8 = CRC8[crc8 ^ this.buf[i]];
    if (crc8 !== 0) throw damaged("bad frame header");

    const depth = DEPTH_CODES[depthCode] || this.info.bitsPerSample;
    const count = layout < 8 ? layout + 1 : 2;
    if (layout > 10 || count !== this.info.channels || depth !== this.info.bitsPerSample) {
      throw new Error("its audio format changes partway through");
    }
    for (let c = 0; c < count; c++) {
      if (!this.channels[c] || this.channels[c].length < size) this.channels[c] = new Float64Array(size);
      const isSide = (c === 1 && (layout === 8 || layout === 10)) || (c === 0 && layout === 9);
      this.subframe(this.channels[c], size, depth + (isSide ? 1 : 0));
    }
    this.pos = ((this.pos + 7) & ~7) + 16; // padding, then the frame checksum
    const to = this.pos >>> 3;
    if (to > this.end) throw new NeedMore();
    let crc = 0;
    for (let i = from; i < to; i++) crc = ((crc << 8) & 0xffff) ^ CRC16[(crc >>> 8) ^ this.buf[i]];
    if (crc !== 0) throw damaged("a checksum doesn't match");

    const [a, b] = this.channels;
    if (layout === 8) for (let i = 0; i < size; i++) b[i] = a[i] - b[i];
    else if (layout === 9) for (let i = 0; i < size; i++) a[i] += b[i];
    else if (layout === 10) {
      for (let i = 0; i < size; i++) {
        const side = b[i];
        b[i] = a[i] - Math.floor(side / 2);
        a[i] = b[i] + side;
      }
    }
    return size;
  }
}

function wavHeader({ channels, sampleRate }, dataBytes) {
  const v = new DataView(new ArrayBuffer(44));
  const text = (at, s) => { for (let i = 0; i < s.length; i++) v.setUint8(at + i, s.charCodeAt(i)); };
  text(0, "RIFF"); v.setUint32(4, 36 + dataBytes + (dataBytes & 1), true); text(8, "WAVE");
  text(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
  v.setUint16(22, channels, true); v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * channels * 3, true); v.setUint16(32, channels * 3, true); v.setUint16(34, 24, true);
  text(36, "data"); v.setUint32(40, dataBytes, true);
  return v.buffer;
}

// Position of the first audio frame, past the ID3 tag (if any) and the
// metadata blocks, plus the stream's format.
async function readStreamInfo(blob) {
  const view = async (from, len) => new DataView(await blob.slice(from, from + len).arrayBuffer());
  let at = 0;
  const id3 = await view(0, 10);
  if (id3.byteLength === 10 && (id3.getUint32(0) >>> 8) === 0x494433) {
    at = 10 + [6, 7, 8, 9].reduce((n, i) => n * 128 + (id3.getUint8(i) & 0x7f), 0) + (id3.getUint8(5) & 0x10 ? 10 : 0);
  }
  const v = await view(at, 42);
  if (v.byteLength < 42 || v.getUint32(0) !== 0x664c6143) throw new Error("it isn't a FLAC file");
  const packed = v.getUint32(18);
  const info = {
    sampleRate: packed >>> 12,
    channels: ((packed >>> 9) & 7) + 1,
    bitsPerSample: ((packed >>> 4) & 31) + 1,
    samples: (packed & 0xf) * 2 ** 32 + v.getUint32(22), // 0 = unknown
  };
  at += 4;
  for (let last = false; !last;) {
    const h = await view(at, 4);
    if (h.byteLength < 4) throw damaged("no audio in it");
    last = !!(h.getUint8(0) & 0x80);
    at += 4 + (h.getUint32(0) & 0xffffff);
  }
  return { ...info, audioStart: at };
}

// Calls onChunk(ArrayBuffer) with 24-bit PCM as it is produced and resolves to
// the WAV header that belongs in front of it. Rejects rather than hand back a
// file with audio missing.
export async function flacToWav(blob, { onChunk, onProgress = () => {} }) {
  const info = await readStreamInfo(blob);
  const { channels, bitsPerSample, samples: total } = info;
  const frameBytes = channels * 3;
  const tooBig = () => new Error("converted, it would be over 2 GB, which is more than the browser can render. "
    + "Split it into shorter files first");
  if (44 + total * frameBytes > MAX_WAV_BYTES) throw tooBig();

  const reader = new FrameReader(info);
  let next = info.audioStart;
  const readMore = async () => {
    const more = new Uint8Array(await blob.slice(next, next + READ_CHUNK).arrayBuffer());
    const left = reader.buf.subarray(reader.pos >>> 3, reader.end);
    const joined = new Uint8Array(left.length + more.length);
    joined.set(left);
    joined.set(more, left.length);
    next += more.length;
    reader.setData(joined);
    onProgress(Math.min(1, next / blob.size));
    return more.length > 0;
  };

  let out = new Uint8Array(WRITE_CHUNK), used = 0, done = 0;
  const flush = () => {
    if (!used) return;
    onChunk(used === out.length ? out.buffer : out.slice(0, used).buffer);
    out = new Uint8Array(WRITE_CHUNK);
    used = 0;
  };
  const down = 2 ** Math.max(0, bitsPerSample - 24);
  const up = 2 ** Math.max(0, 24 - bitsPerSample);

  while (!total || done < total) {
    const start = reader.pos;
    let size;
    try {
      size = reader.frame();
    } catch (e) {
      if (!(e instanceof NeedMore)) {
        // With no sample count to go by, whatever follows the last frame (a
        // tag, usually) is where the audio ends.
        if (!total && done && reader.pos - start < 128) break;
        throw e;
      }
      reader.pos = start;
      if (await readMore()) continue;
      if (!total && done && start >>> 3 >= reader.end) break;
      throw new Error("the file is cut short");
    }
    if (total) size = Math.min(size, total - done);
    if (44 + (done + size) * frameBytes > MAX_WAV_BYTES) throw tooBig();
    for (let i = 0; i < size; i++) {
      if (used + frameBytes > out.length) flush();
      for (let c = 0; c < channels; c++) {
        const s = Math.floor((reader.channels[c][i] * up) / down);
        out[used++] = s;
        out[used++] = s >> 8;
        out[used++] = s >> 16;
      }
    }
    done += size;
  }
  flush();
  const dataBytes = done * frameBytes;
  if (dataBytes & 1) onChunk(new ArrayBuffer(1)); // RIFF chunks are padded to even
  return wavHeader(info, dataBytes);
}
