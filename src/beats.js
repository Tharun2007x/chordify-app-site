import { loadModel } from '../assets/beatjs/model.js';
import { BeatTracker } from '../assets/beatjs/tracker.js';
import { DownbeatFeatures } from '../assets/beatjs/downbeat_features.js';
import { DownbeatNetwork } from '../assets/beatjs/downbeat_net.js';
import { estimateBar, MeterTally, CANDIDATES } from '../assets/beatjs/downbeat_decode.js';

const HOP = 441;
const FPS = 100;
const WINDOW = 600; // 6 s window for the downbeat model
const MAX_WINDOWS = 10;

const assetUrl = (p) => new URL('../assets/' + p, import.meta.url).href;

export async function loadBeatEngine() {
  const get = async (url) => {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`beat model fetch failed: ${url} (${r.status})`);
    return r;
  };
  const [bm, bb, dm, db] = await Promise.all([
    get(assetUrl('models/beat/madmom-beats.json')).then((r) => r.json()),
    get(assetUrl('models/beat/madmom-beats.bin')).then((r) => r.arrayBuffer()),
    get(assetUrl('models/beat/madmom-downbeats.json')).then((r) => r.json()),
    get(assetUrl('models/beat/madmom-downbeats.bin')).then((r) => r.arrayBuffer()),
  ]);
  return {
    beatManifest: bm,
    beatBuf: bb,
    beatModel: loadModel(bm, bb),
    features: new DownbeatFeatures(dm, db),
    network: new DownbeatNetwork(dm, db),
  };
}

/** Turn the online tracker's beat list into a stable, gap-free beat grid.
 *  Drops double triggers, interpolates missed beats and extrapolates back to
 *  the start of the track so the grid begins before the first real beat. */
export function cleanBeatGrid(beatLog) {
  const times = beatLog.map((b) => b.time).filter((t) => Number.isFinite(t) && t >= 0);
  if (times.length < 4) return { grid: [], period: 0 };
  const ibis = [];
  for (let i = 1; i < times.length; i++) ibis.push(times[i] - times[i - 1]);
  const sorted = ibis.slice().sort((a, b) => a - b);
  const p = sorted[Math.floor(sorted.length / 2)];
  if (!(p > 0.15 && p < 2.5)) return { grid: [], period: 0 };

  // the online tracker wanders for the first seconds: start at the first run
  // of 4 consecutive gaps that agree with the median period
  let start = 0;
  let run = 0;
  for (let i = 1; i < times.length; i++) {
    const g = times[i] - times[i - 1];
    if (g >= 0.72 * p && g <= 1.4 * p) run++;
    else run = 0;
    if (run >= 4) { start = i - 4; break; }
  }

  const grid = [times[start]];
  for (let i = start + 1; i < times.length; i++) {
    const t = times[i];
    const last = grid[grid.length - 1];
    const gap = t - last;
    if (gap < 0.55 * p) continue;
    if (gap > 1.6 * p) {
      const k = Math.max(2, Math.round(gap / p));
      for (let j = 1; j < k; j++) grid.push(last + (gap * j) / k);
    }
    grid.push(t);
  }

  while (grid[0] - p > 0.04) grid.unshift(grid[0] - p);
  return { grid, period: p };
}

export function analyzeBeats(pcm44k, engine, onProgress) {
  const numHops = Math.floor(pcm44k.length / HOP);
  if (numHops < 300) return { bpm: 0, grid: [], meter: 0, origin: 0 };

  const tracker = new BeatTracker(engine.beatModel, engine.beatManifest, engine.beatBuf);
  const beatLog = [];
  for (let i = 0; i < numHops; i++) {
    const beat = tracker.pushHop(pcm44k.subarray(i * HOP, (i + 1) * HOP));
    if (beat !== null) beatLog.push({ time: beat, frame: i });
    if (onProgress && (i & 511) === 0) onProgress((i / numHops) * 0.85);
  }

  const { grid, period } = cleanBeatGrid(beatLog);
  const bpm = period > 0 ? 60 / period : 0;
  if (grid.length < 8) return { bpm, grid, meter: 0, origin: 0 };

  // downbeat activations vote for the meter (3/4, 4/4 or 6) and the "1".
  // Each window is scored separately, then we take the meter of the longest,
  // strongest run of agreeing windows — one odd window (a quiet bridge, a
  // switch section) cannot flip the whole song.
  const gridBeats = grid.map((t, i) => ({ index: i, frame: Math.round(t * FPS), time: t }));
  const winCount = Math.max(1, Math.min(MAX_WINDOWS, Math.floor(numHops / WINDOW)));
  const tally = new MeterTally(4, CANDIDATES);
  const windows = [];
  for (let w = 0; w < winCount; w++) {
    const startFrame = Math.round((w * (numHops - WINDOW)) / Math.max(1, winCount - 1));
    const T = Math.min(WINDOW, numHops - startFrame);
    const { feats, numFrames } = engine.features.process(
      pcm44k.subarray(startFrame * HOP, (startFrame + T) * HOP),
      T,
    );
    const acts = engine.network.process(feats, numFrames);
    const inWindow = gridBeats.filter((x) => x.frame >= startFrame && x.frame < startFrame + T);
    const est = estimateBar(acts, numFrames, startFrame, inWindow, CANDIDATES);
    if (onProgress) onProgress(0.85 + 0.15 * ((w + 1) / winCount));
    if (!est) { windows.push(null); continue; }
    const stateMeter = tally.push(est.ranking);
    windows.push({ est, stateMeter });
  }

  const valid = windows.filter(Boolean);
  if (!valid.length) return { bpm, grid, meter: 4, origin: 0 };

  // runs of consecutive windows whose stateful vote agrees
  const runs = [];
  let run = [];
  for (let k = 0; k <= windows.length; k++) {
    const w = windows[k];
    if (w && (!run.length || w.stateMeter === run[0].stateMeter)) {
      run.push(w);
      continue;
    }
    if (run.length >= 2) runs.push(run);
    run = w ? [w] : [];
  }

  const runWeight = new Map();
  for (const r of runs) {
    const m = r[0].stateMeter;
    let weight = 0;
    for (const w of r) {
      const hit = w.est.ranking.find((x) => x.meter === m);
      weight += hit ? hit.contrast : 0;
    }
    // longer runs count more
    const score = weight * Math.sqrt(r.length);
    if (!runWeight.has(m) || score > runWeight.get(m)) runWeight.set(m, score);
  }

  let meter = valid[0].est.meter;
  let best = -1;
  for (const [m, score] of [...runWeight.entries()].sort((a, b) => a[0] - b[0])) {
    if (score > best) { best = score; meter = m; }
  }

  // the bar origin: contrast-weighted average of each window's phase scores
  const sums = new Array(meter).fill(0);
  const counts = new Array(meter).fill(0);
  for (const w of valid) {
    const r = w.est.ranking.find((x) => x.meter === meter);
    if (!r) continue;
    for (let p = 0; p < meter; p++) {
      sums[p] += r.contrast * r.scores[p];
      counts[p] += r.contrast;
    }
  }
  let origin = 0;
  for (let p = 1; p < meter; p++) {
    if (counts[p] && sums[p] / counts[p] > sums[origin] / Math.max(counts[origin], 1e-6)) origin = p;
  }
  return { bpm, grid, meter, origin, meterScores: Object.fromEntries(runWeight) };
}
