// Runs the FLAC decoder off the main thread so the page stays usable during
// the several seconds a long rip takes. See audioConvert.js for the other end.
import { flacToWav } from "./flacToWav";

self.onmessage = async ({ data: blob }) => {
  try {
    const header = await flacToWav(blob, {
      onChunk: (chunk) => self.postMessage({ chunk }, [chunk]),
      onProgress: (progress) => self.postMessage({ progress }),
    });
    self.postMessage({ header }, [header]);
  } catch (e) {
    self.postMessage({ error: e?.message || String(e) });
  }
};
