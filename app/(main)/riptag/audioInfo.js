// Facts about an audio file read straight from its container header: how long
// it is, and whether the in-browser FFmpeg can decode it at all.
//
// Only a few KB are read, so this costs the same for a 3 MB single and a 2 GB
// rip, and it doesn't depend on which codecs the browser's <audio> supports.

const ascii = (view, at, n) => {
  let s = "";
  for (let i = 0; i < n; i++) s += String.fromCharCode(view.getUint8(at + i));
  return s;
};
const readView = async (blob, from, len) => new DataView(await blob.slice(from, from + len).arrayBuffer());

async function readFlac(blob, at) {
  // "fLaC", a 4-byte block header, then STREAMINFO — always the first block.
  const v = await readView(blob, at, 42);
  if (v.byteLength < 42 || (v.getUint8(4) & 0x7f) !== 0) return null;
  const packed = v.getUint32(18); // rate:20 | channels-1:3 | bits-1:5 | samples(high):4
  const sampleRate = packed >>> 12;
  const samples = (packed & 0xf) * 2 ** 32 + v.getUint32(22);
  return {
    format: "flac",
    sampleRate,
    channels: ((packed >>> 9) & 7) + 1,
    bitsPerSample: ((packed >>> 4) & 31) + 1,
    // 0 samples means "unknown" (a streamed encode), not an empty file.
    duration: sampleRate > 0 ? samples / sampleRate : 0,
  };
}

async function readWav(blob) {
  let at = 12, fmt = null;
  for (let i = 0; i < 64 && at + 8 <= blob.size; i++) {
    const h = await readView(blob, at, 8 + 16);
    const id = ascii(h, 0, 4);
    const size = h.getUint32(4, true);
    if (id === "fmt " && h.byteLength >= 24) {
      fmt = {
        format: "wav",
        tag: h.getUint16(8, true),
        channels: h.getUint16(10, true),
        sampleRate: h.getUint32(12, true),
        byteRate: h.getUint32(16, true),
        bitsPerSample: h.getUint16(22, true),
      };
    } else if (id === "data") {
      if (!fmt) return null;
      // Recorders that crash or stream leave the size as 0 or 0xFFFFFFFF, and
      // RF64 stores it elsewhere. The rest of the file is the audio then.
      const left = blob.size - at - 8;
      const bytes = size === 0 || size > left ? left : size;
      const pcm = fmt.tag === 1 || fmt.tag === 3 || fmt.tag === 0xfffe;
      return { ...fmt, duration: pcm && fmt.byteRate > 0 ? bytes / fmt.byteRate : 0 };
    }
    at += 8 + size + (size & 1);
  }
  return fmt && { ...fmt, duration: 0 };
}

// → { format, sampleRate, channels, bitsPerSample, duration } or null when the
// file isn't FLAC/WAV or its header can't be parsed. Never throws.
export async function readAudioHeader(blob) {
  try {
    let at = 0;
    let v = await readView(blob, 0, 12);
    if (v.byteLength < 12) return null;
    // Some taggers put an ID3v2 tag in front of a FLAC stream.
    if (ascii(v, 0, 3) === "ID3") {
      const size = [6, 7, 8, 9].reduce((n, i) => n * 128 + (v.getUint8(i) & 0x7f), 0);
      at = 10 + size + (v.getUint8(5) & 0x10 ? 10 : 0);
      v = await readView(blob, at, 12);
      if (v.byteLength < 12) return null;
    }
    const magic = ascii(v, 0, 4);
    if (magic === "fLaC") return await readFlac(blob, at);
    if ((magic === "RIFF" || magic === "RF64") && ascii(v, 8, 4) === "WAVE") return await readWav(blob);
    return null;
  } catch {
    return null;
  }
}

// Why this build of FFmpeg (5.1) can't use the file, or "" if it can.
// It accepts 32-bit FLAC, reports no error, and decodes zero samples — which
// used to produce a full-length video with a silent audio track.
export function unsupportedAudioReason(info) {
  return info?.format === "flac" && info.bitsPerSample > 24
    ? `it is a ${info.bitsPerSample}-bit FLAC, which the in-browser FFmpeg can't decode. `
      + "Re-save it as 24-bit FLAC or as WAV and add it again"
    : "";
}

// Duration via an <audio> metadata read. Resolves 0 when it can't be told,
// including when the browser never answers.
function probeWithAudioElement(url, timeoutMs = 15000) {
  return new Promise((resolve) => {
    const a = new Audio();
    let settled = false;
    const done = (v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      a.removeAttribute("src");
      resolve(Number.isFinite(v) && v > 0 ? v : 0);
    };
    const timer = setTimeout(() => done(0), timeoutMs);
    a.addEventListener("loadedmetadata", () => done(a.duration));
    a.addEventListener("error", () => done(0));
    a.preload = "metadata";
    a.src = url;
  });
}

// Header first, <audio> second. Decoding a file just to measure it costs ~6 GB
// of RAM for a multi-hour rip, so that is left to the caller as a last resort.
export async function probeAudioDuration(url, header) {
  return header?.duration > 0 ? header.duration : probeWithAudioElement(url);
}

// ---- Clip ranges ----
// Anything shorter than this isn't a clip anyone meant to make; it's a cleared
// field or a range left over from a different file.
export const MIN_CLIP_SEC = 0.05;

// The part of a track to use, in file-relative seconds. `clip` is
// { start, end, uid }: clips are stored by row number, so the uid is what ties
// one to the file it was made for. A clip for another file, or one that leaves
// nothing to play, is ignored in favour of the whole track.
export function resolveClipRange(track, clip) {
  const fullDur = track.end - track.start;
  // A file whose length couldn't be read is recorded as 0 seconds. Clamping
  // against that would snap every clip value the user types back to zero, so
  // an unknown length means "no upper bound" instead.
  const known = Number.isFinite(fullDur) && fullDur > 0;
  const limit = known ? fullDur : Infinity;
  const c = clip && (!clip.uid || !track.uid || clip.uid === track.uid) ? clip : null;
  let cs = c?.start != null ? Math.max(0, Math.min(limit, c.start)) : 0;
  let ce = c?.end != null ? Math.max(cs, Math.min(limit, c.end)) : Math.max(cs, known ? fullDur : 0);
  if (known && ce - cs < MIN_CLIP_SEC) { cs = 0; ce = fullDur; }
  return { fullDur, durKnown: known, clipStart: cs, clipEnd: ce, clipDur: ce - cs, isClipped: cs > 0 || ce < fullDur };
}
