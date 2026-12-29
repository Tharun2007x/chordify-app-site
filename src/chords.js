import { computeCqt } from './cqt.js';

const SEQ_LEN = 108;
const WINDOWS_PER_RUN = 16;
const N_BINS = 144;
const N_CHORDS = 170;
const SMOOTH_RADIUS = 4;

export function buildSamples(frameCount, features) {
  const windowCount = Math.ceil(frameCount / SEQ_LEN);
  const runCount = Math.ceil(windowCount / WINDOWS_PER_RUN);
  const paddedWindows = runCount * WINDOWS_PER_RUN;
  const samples = new Float32Array(paddedWindows * SEQ_LEN * N_BINS);
  samples.set(features);
  return { samples, windowCount, runCount, paddedWindows };
}

// 9-frame box smoothing of the per-frame logits, over the whole song (not
// resetting at the 108-frame window seams like the reference runtime).
export function smoothLogits(logits, frameCount) {
  const out = new Float32Array(frameCount * N_CHORDS);
  for (let c = 0; c < N_CHORDS; c++) {
    let sum = 0;
    let lo = 0;
    let hi = -1;
    for (let f = 0; f < frameCount; f++) {
      const wantLo = Math.max(0, f - SMOOTH_RADIUS);
      const wantHi = Math.min(frameCount - 1, f + SMOOTH_RADIUS);
      while (hi < wantHi) sum += logits[++hi * N_CHORDS + c];
      while (lo < wantLo) sum -= logits[lo++ * N_CHORDS + c];
      out[f * N_CHORDS + c] = sum;
    }
  }
  return out;
}

export function smoothArgmax(logits, frameCount) {
  const em = smoothLogits(logits, frameCount);
  const indices = new Int32Array(frameCount);
  for (let f = 0; f < frameCount; f++) {
    let best = 0;
    let bestVal = -Infinity;
    for (let c = 0; c < N_CHORDS; c++) {
      const v = em[f * N_CHORDS + c];
      if (v > bestVal) { bestVal = v; best = c; }
    }
    indices[f] = best;
  }
  return indices;
}

// Viterbi over the 170 chord classes: stay free (0), change costs `penalty`
// (in logit units). Kills single-frame flicker and short spurious chords.
// Rare chord qualities (dim, aug, 6th chords, …) are far more often false
// positives than real chords in pop/rock. A small prior keeps them from
// winning by a hair when the logits are flat.
const RARE_QUALITIES = new Set(['dim', 'aug', 'min6', 'maj6', 'minmaj7', 'dim7', 'hdim7']);

export function qualityPrior(vocab, rarePenalty = 0.25) {
  const prior = new Float32Array(N_CHORDS);
  for (let i = 0; i < N_CHORDS && i < vocab.length; i++) {
    const label = vocab[i];
    const colon = label.indexOf(':');
    const q = colon >= 0 ? label.slice(colon + 1) : 'maj';
    if (RARE_QUALITIES.has(q)) prior[i] = rarePenalty;
  }
  return prior;
}

export function viterbiDecode(em, frameCount, penalty) {
  const N = N_CHORDS;
  const dp = new Float64Array(N);
  const ndp = new Float64Array(N);
  const back = new Int16Array(frameCount * N);
  for (let c = 0; c < N; c++) dp[c] = em[c];
  for (let f = 1; f < frameCount; f++) {
    let i1 = 0;
    let v1 = -Infinity;
    let i2 = 0;
    let v2 = -Infinity;
    for (let c = 0; c < N; c++) {
      const v = dp[c];
      if (v > v1) { v2 = v1; i2 = i1; v1 = v; i1 = c; }
      else if (v > v2) { v2 = v; i2 = c; }
    }
    const base = f * N;
    for (let c = 0; c < N; c++) {
      const fromSwitch = (c === i1 ? v2 : v1) - penalty;
      const fromStay = dp[c];
      if (fromStay >= fromSwitch) {
        ndp[c] = fromStay + em[base + c];
        back[base + c] = c;
      } else {
        ndp[c] = fromSwitch + em[base + c];
        back[base + c] = c === i1 ? i2 : i1;
      }
    }
    dp.set(ndp);
  }
  let state = 0;
  let bestVal = -Infinity;
  for (let c = 0; c < N; c++) {
    if (dp[c] > bestVal) { bestVal = dp[c]; state = c; }
  }
  const indices = new Int32Array(frameCount);
  for (let f = frameCount - 1; f >= 0; f--) {
    indices[f] = state;
    if (f > 0) state = back[f * N + state];
  }
  return indices;
}

export function buildEmissions(logits, frameCount, vocab, rarePenalty = 0.25) {
  const em = smoothLogits(logits, frameCount);
  if (vocab && rarePenalty > 0) {
    const prior = qualityPrior(vocab, rarePenalty);
    for (let f = 0; f < frameCount; f++) {
      const base = f * N_CHORDS;
      for (let c = 0; c < N_CHORDS; c++) em[base + c] -= prior[c];
    }
  }
  return em;
}

export function decode(logits, frameCount, vocab, penalty = 1.2, rarePenalty = 0.25) {
  const em = buildEmissions(logits, frameCount, vocab, rarePenalty);
  return viterbiDecode(em, frameCount, penalty);
}

// Move chord-change boundaries onto the nearest beat (when they are within
// ~1/3 beat of one) and merge segments that collapse. Chords in the bar
// grid then change exactly on beat lines instead of in the middle of a cell.
export function snapSegmentsToGrid(segments, grid) {
  if (!grid || grid.length < 4 || segments.length < 2) return segments;
  const period = (grid[grid.length - 1] - grid[0]) / (grid.length - 1);
  const maxSnap = period * 0.35;
  const nearest = (t) => {
    let lo = 0;
    let hi = grid.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (grid[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    const a = grid[Math.max(0, lo - 1)];
    const b = grid[lo];
    return Math.abs(t - a) <= Math.abs(b - t) ? a : b;
  };
  const out = [];
  let start = segments[0].start;
  for (let i = 0; i < segments.length; i++) {
    const last = i === segments.length - 1;
    let end = segments[i].end;
    if (!last) {
      const nextStart = segments[i + 1].start;
      const g = nearest(nextStart);
      end = Math.abs(g - nextStart) <= maxSnap ? g : nextStart;
    }
    if (end - start > 0.05) {
      const prev = out[out.length - 1];
      if (prev && prev.label === segments[i].label) {
        prev.end = end;
      } else {
        out.push({ start, end, label: segments[i].label });
      }
      start = end;
    }
  }
  return out.length ? out : segments;
}

// Beat-synchronous decoding: average the emissions of every frame that falls
// inside one beat, then run Viterbi over the beats. Chord changes land exactly
// on beat boundaries and the result is much calmer than per-frame decoding.
export function decodeBeatSync(em, frameCount, frameDuration, grid, duration, vocab, penalty = 1.8) {
  const n = grid && grid.length;
  if (!n || n < 4) return null;
  const beatEm = new Float32Array(n * N_CHORDS);
  for (let i = 0; i < n; i++) {
    const start = grid[i];
    const end = i + 1 < n ? grid[i + 1] : duration;
    const f0 = Math.max(0, Math.ceil(start / frameDuration));
    const f1 = Math.min(frameCount, Math.ceil(end / frameDuration));
    const out = i * N_CHORDS;
    if (f1 <= f0) {
      const f = Math.min(frameCount - 1, Math.max(0, Math.round((start + end) / 2 / frameDuration)));
      for (let c = 0; c < N_CHORDS; c++) beatEm[out + c] = em[f * N_CHORDS + c];
      continue;
    }
    for (let f = f0; f < f1; f++) {
      const base = f * N_CHORDS;
      for (let c = 0; c < N_CHORDS; c++) beatEm[out + c] += em[base + c];
    }
  }
  const idx = viterbiDecode(beatEm, n, penalty);
  const segs = [];
  let start = grid[0];
  let prev = idx[0];
  for (let i = 1; i <= n; i++) {
    const cur = i < n ? idx[i] : -1;
    if (cur !== prev) {
      const end = i < n ? grid[i] : duration;
      if (end - start > 0.04) {
        if (segs.length && segs[segs.length - 1].label === vocab[prev]) segs[segs.length - 1].end = end;
        else segs.push({ start, end, label: vocab[prev] });
      }
      if (i < n) { start = end; prev = cur; }
    }
  }
  return segs.length ? segs : null;
}

export function toSegments(indices, frameDuration, vocab) {
  const segments = [];
  if (!indices.length) return segments;
  let prev = indices[0];
  let start = 0;
  for (let i = 1; i <= indices.length; i++) {
    const cur = i < indices.length ? indices[i] : -1;
    if (cur !== prev) {
      segments.push({
        start: Math.round(start * frameDuration * 1000) / 1000,
        end: Math.round(i * frameDuration * 1000) / 1000,
        label: vocab[prev],
      });
      if (i < indices.length) {
        start = i;
        prev = cur;
      }
    }
  }
  return segments;
}

export async function analyze(pcm, plan, config, ort, session, onProgress) {
  onProgress('Computing CQT...', 0.1);
  const { frameCount, features } = await computeCqt(pcm, plan, (label, frac) =>
    onProgress('CQT features...', 0.1 + 0.55 * frac),
  );
  onProgress('Preparing windows...', 0.66);
  const { samples, runCount } = buildSamples(frameCount, features);

  const logits = new Float32Array((samples.length / N_BINS) * N_CHORDS);
  const perRun = WINDOWS_PER_RUN * SEQ_LEN * N_BINS;
  const perRunLogits = WINDOWS_PER_RUN * SEQ_LEN * N_CHORDS;

  for (let run = 0; run < runCount; run++) {
    const input = new ort.Tensor('float32', samples.subarray(run * perRun, (run + 1) * perRun), [
      WINDOWS_PER_RUN,
      SEQ_LEN,
      N_BINS,
    ]);
    const result = await session.run({ features: input });
    logits.set(result.logits.data, run * perRunLogits);
    onProgress(`Chord model ${run + 1}/${runCount}`, 0.66 + 0.22 * ((run + 1) / runCount));
    await new Promise((r) => setTimeout(r, 0));
  }

  onProgress('Decoding chords...', 0.9);
  const frameDuration = plan.config.hopLength / plan.config.sampleRate;
  const emissions = buildEmissions(logits, frameCount, config.chordVocab);
  const indices = viterbiDecode(emissions, frameCount, 1.2);
  return {
    frameCount,
    frameDuration,
    logits,
    emissions,
    segments: toSegments(indices, frameDuration, config.chordVocab),
  };
}
