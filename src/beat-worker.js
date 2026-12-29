import { loadBeatEngine, analyzeBeats } from './beats.js';

let enginePromise = null;

self.onmessage = async (event) => {
  const { id, pcm } = event.data;
  try {
    if (!enginePromise) enginePromise = loadBeatEngine();
    const engine = await enginePromise;
    let lastPost = 0;
    const result = analyzeBeats(pcm, engine, (frac) => {
      const now = Date.now();
      if (now - lastPost < 150) return;
      lastPost = now;
      self.postMessage({ id, progress: frac });
    });
    self.postMessage({ id, result });
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  }
};
