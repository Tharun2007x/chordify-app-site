// Runs the whole chord pipeline (CQT -> ONNX -> Viterbi) off the main thread
// so the page stays responsive on phones.
import * as ort from '../assets/ort/ort.wasm.min.mjs';
import { analyze } from './chords.js';
import { decodePlan } from './plan.js';

let plan = null;
let config = null;
let session = null;
let enginePromise = null;

const base = new URL('../assets/', import.meta.url).href;

function loadEngine() {
  if (!enginePromise) {
    enginePromise = (async () => {
      const [planRes, cfgRes] = await Promise.all([
        fetch(base + 'models/cqt-plan.bin'),
        fetch(base + 'models/config.json'),
      ]);
      plan = decodePlan(new Uint8Array(await planRes.arrayBuffer()));
      config = await cfgRes.json();
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.wasmPaths = base + 'ort/';
      session = await ort.InferenceSession.create(base + 'models/chordnet.onnx', {
        executionProviders: ['wasm'],
      });
      self.postMessage({ type: 'ready' });
      return true;
    })();
    enginePromise.catch((err) => {
      self.postMessage({ type: 'load-error', error: String((err && err.message) || err) });
    });
  }
  return enginePromise;
}

self.onmessage = async (event) => {
  const msg = event.data || {};
  const id = msg.id;
  try {
    await loadEngine();
    if (msg.type === 'warm') {
      self.postMessage({ id, done: true });
      return;
    }
    if (msg.type === 'analyze') {
      const pcm = new Float32Array(msg.pcm);
      let last = 0;
      const res = await analyze(pcm, plan, config, ort, session, (label, frac) => {
        const now = Date.now();
        if (now - last < 120) return;
        last = now;
        self.postMessage({ id, progress: frac, label });
      });
      self.postMessage(
        { id, result: { segments: res.segments, emissions: res.emissions, frameCount: res.frameCount, frameDuration: res.frameDuration } },
        [res.emissions.buffer],
      );
    }
  } catch (err) {
    self.postMessage({ id, error: String((err && err.message) || err) });
  }
};
