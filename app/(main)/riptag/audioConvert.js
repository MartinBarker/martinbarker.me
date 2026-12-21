// Converts audio FFmpeg.wasm can't decode (32-bit FLAC) into a 24-bit WAV it can.

function runConversion(file, onProgress) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL("./flacWorker.js", import.meta.url));
    const finish = (settle, value) => { worker.terminate(); settle(value); };
    // Each chunk becomes a Blob straight away: the browser can move those to
    // disk, so a 700 MB result doesn't have to sit in memory.
    const parts = [];
    worker.onerror = (e) => finish(reject, new Error(e.message || "the converter failed to start"));
    worker.onmessage = ({ data }) => {
      if (data.progress != null) onProgress(data.progress);
      else if (data.chunk) parts.push(new Blob([data.chunk]));
      else if (data.error) finish(reject, new Error(data.error));
      else finish(resolve, new File([data.header, ...parts], file.name.replace(/\.[^.]+$/, "") + ".wav", { type: "audio/wav" }));
    };
    worker.postMessage(file);
  });
}

const jobs = new WeakMap(); // source File -> { result: Promise<File>, listeners }
let lastJob = Promise.resolve();

// Resolves to the converted File. One file at a time, and each file only once
// however many places ask for it; a failed attempt can be retried.
export function convertToWav(file, onProgress = () => {}) {
  let job = jobs.get(file);
  if (!job) {
    const listeners = new Set();
    const result = lastJob.then(() => runConversion(file, (p) => listeners.forEach((fn) => fn(p))));
    lastJob = result.catch(() => {});
    result.catch(() => jobs.delete(file));
    job = { result, listeners };
    jobs.set(file, job);
  }
  job.listeners.add(onProgress);
  return job.result;
}
