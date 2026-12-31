import { decodeBeatSync, snapSegmentsToGrid } from './chords.js';
import { searchYoutube, fetchAudio } from './yt.js';
import { loadDiagramDb, gripSvg, pianoSvg, transposeLabel } from './diagrams.js';
import { listFavorites, saveFavorite, deleteFavorite, getFavoriteAudio } from './store.js';
import { Player } from './player.js';
import { buildBars, buildSections, renderSheet as renderSheetText, detectKey, alignOrigin, dominantChord } from './sheet.js';

const $ = (id) => document.getElementById(id);
const TARGET_SR = 22050;

let config = null;
let chordDb = { guitar: null, ukulele: null };
let segments = [];
let emissions = null;
let frameDuration = 0;
let frameCount = 0;
let beatInfo = { grid: [], bpm: 0, detectedMeter: 4, meter: 4, origin: 0 };
let duration = 0;
let transpose = 0;
let instrument = 'guitar';
let meterOverride = 0;
let activeBeat = -1;
let beatMap = [];
let beatWorker = null;
let chordWorker = null;
let chordWorkerReady = null;
let chordWorkerLoading = new Map();
let currentObjectUrl = null;
let audioBlob = null;
let audioType = 'audio/wav';
let currentTrack = null;
let isFavorite = false;
let followMode = true;
let currentTime = 0;
let prevBeatTime = -1;
let lastUiBeatKey = '';
let player = null;
let sheetSections = null;
let detectedKey = 'C';
let speed = 1;

function toast(msg, isErr = false) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.toggle('err', isErr);
  t.classList.remove('hidden');
  t.classList.remove('pop');
  void t.offsetWidth;
  t.classList.add('pop');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), 4200);
}
const show = (id, on) => $(id).classList.toggle('hidden', !on);

function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return m + ':' + String(s).padStart(2, '0');
}

const QUALITY_SUFFIX = {
  maj: '', min: 'm', min6: 'm6', maj6: '6', min7: 'm7', minmaj7: 'mmaj7',
  maj7: 'maj7', '7': '7', dim7: 'dim7', hdim7: 'm7b5', dim: 'dim', aug: 'aug',
  sus2: 'sus2', sus4: 'sus4',
};

function chordParts(label) {
  if (label === 'N') return { root: 'N', suffix: '–' };
  if (label === 'X') return { root: 'X', suffix: '?' };
  const idx = label.indexOf(':');
  const root = idx >= 0 ? label.slice(0, idx) : label;
  const quality = idx >= 0 ? label.slice(idx + 1) : 'maj';
  const suffix = quality in QUALITY_SUFFIX ? QUALITY_SUFFIX[quality] : quality;
  return { root, suffix };
}

function displayChord(label) {
  if (!label || label === 'N') return 'N.C.';
  if (label === 'X') return '?';
  const { root, suffix } = chordParts(label);
  const shifted = transposeLabel(root + ':maj', transpose);
  const newRoot = shifted.split(':')[0];
  return newRoot + suffix;
}

function progress(label, frac, stepIdx) {
  const el = $('progressLabel');
  if (!el.querySelector('.eq')) {
    el.innerHTML = '<span class="eq" aria-hidden="true"><i></i><i></i><i></i></span><span></span>';
  }
  el.querySelector('span:last-child').textContent = label;
  const pct = Math.max(0, Math.min(1, frac)) * 100;
  $('progressFill').style.width = pct.toFixed(1) + '%';
  $('progressPct').textContent = Math.round(pct) + '%';
  document.querySelectorAll('#steps .step').forEach((el, i) => {
    el.classList.toggle('on', i === stepIdx);
    el.classList.toggle('done', i < stepIdx);
  });
}

function setBadge(text, kind) {
  const b = $('engineBadge');
  b.textContent = text;
  b.classList.toggle('ready', kind === 'ready');
  b.classList.toggle('error', kind === 'error');
}

async function loadEngine() {
  setBadge('loading engine…');
  config = await fetch('assets/models/config.json').then((r) => r.json());
  // The chord model loads in a worker (keeps the page responsive on phones).
  chordWorker = new Worker('src/chord-worker.js', { type: 'module' });
  chordWorkerLoading = new Map();
  let resolveReady;
  chordWorkerReady = new Promise((res) => { resolveReady = res; });
  chordWorker.addEventListener('message', (e) => {
    const d = e.data || {};
    if (d.type === 'ready') {
      setBadge('engine ready', 'ready');
      resolveReady();
      return;
    }
    if (d.type === 'load-error') {
      setBadge('engine error', 'error');
      return;
    }
    if (d.id && chordWorkerLoading.has(d.id)) {
      chordWorkerLoading.get(d.id)(d);
    }
  });
  chordWorker.addEventListener('error', (e) => {
    console.warn('chord worker error', e);
    setBadge('engine error', 'error');
  });
  chordWorker.postMessage({ type: 'warm' });
}

/** Run the chord pipeline (CQT + ONNX + Viterbi) in the worker. */
async function runChordWorker(pcm22, onProgress) {
  if (!chordWorkerReady) await loadEngine();
  await chordWorkerReady;
  const id = Math.random().toString(36).slice(2);
  return new Promise((resolve, reject) => {
    chordWorkerLoading.set(id, (d) => {
      if (d.error) {
        chordWorkerLoading.delete(id);
        reject(new Error(d.error));
        return;
      }
      if (d.progress !== undefined) {
        onProgress(d.label || 'Analyzing chords…', d.progress);
        return;
      }
      if (d.result) {
        chordWorkerLoading.delete(id);
        resolve(d.result);
      }
    });
    const copy = pcm22.slice();
    chordWorker.postMessage({ type: 'analyze', id, pcm: copy.buffer }, [copy.buffer]);
  });
}

async function loadDiagrams() {
  const [g, u] = await Promise.all([loadDiagramDb('guitar'), loadDiagramDb('ukulele')]);
  chordDb.guitar = g;
  chordDb.ukulele = u;
}

/* ---------------- audio helpers ---------------- */

function downmixToMono(buffer) {
  const ch = buffer.numberOfChannels;
  const len = buffer.length;
  const mono = new Float32Array(len);
  for (let c = 0; c < ch; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < len; i++) mono[i] += d[i] / ch;
  }
  return mono;
}

function resample(pcm, srcRate, dstRate) {
  if (srcRate === dstRate) return pcm;
  const ratio = srcRate / dstRate;
  const outLength = Math.max(1, Math.round(pcm.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(pcm.length - 1, i0 + 1);
    const frac = pos - i0;
    out[i] = pcm[i0] * (1 - frac) + pcm[i1] * frac;
  }
  return out;
}

function setPlayerSource(buffer, type) {
  const audio = $('audio');
  if (currentObjectUrl) URL.revokeObjectURL(currentObjectUrl);
  const blob = new Blob([buffer], { type: type || 'audio/wav' });
  audioBlob = blob;
  audioType = type || 'audio/wav';
  currentObjectUrl = URL.createObjectURL(blob);
  player.load(currentObjectUrl);
  player.setSemitones(signedTranspose());
  player.setSpeed(speed);
}

function signedTranspose() {
  return transpose > 6 ? transpose - 12 : transpose;
}

/* ---------------- beat worker ---------------- */

function runBeatWorker(pcm44) {
  return new Promise((resolve, reject) => {
    if (!beatWorker) beatWorker = new Worker('src/beat-worker.js', { type: 'module' });
    const id = Math.random().toString(36).slice(2);
    const onMsg = (e) => {
      if (e.data.id !== id) return;
      if (e.data.progress !== undefined) {
        progress('Detecting beats & bars…', 0.45 + e.data.progress * 0.5, 2);
        return;
      }
      beatWorker.removeEventListener('message', onMsg);
      if (e.data.error) reject(new Error(e.data.error));
      else resolve(e.data.result);
    };
    beatWorker.addEventListener('message', onMsg);
    beatWorker.postMessage({ id, pcm: pcm44 });
  });
}

/* ---------------- bars & beats ---------------- */

function buildBeatCells() {
  const { grid, meter, origin } = beatInfo;
  if (!grid.length) return [];
  const cells = [];
  let prevChord = null;
  for (let i = 0; i < grid.length; i++) {
    const start = grid[i];
    const end = i + 1 < grid.length ? grid[i + 1] : Math.min(duration, start + (grid[i] - (grid[i - 1] ?? grid[i] - 0.5)));
    if (end <= start + 0.01) continue;
    const mid = (start + end) / 2;
    let chord = 'N';
    for (const s of segments) {
      if (mid >= s.start && mid < s.end) { chord = s.label; break; }
    }
    const idxFromOrigin = i - origin;
    const bar = Math.floor(idxFromOrigin / meter + 1000) - 1000;
    const pos = ((idxFromOrigin % meter) + meter) % meter;
    const changed = chord !== prevChord;
    cells.push({ i, start, end, chord, bar, pos, changed });
    prevChord = chord;
  }
  return cells;
}

function renderGrid() {
  const grid = $('grid');
  grid.innerHTML = '';
  beatMap = buildBeatCells();
  if (!beatMap.length) {
    grid.innerHTML = '<div class="grid-empty">No beat grid — chords are shown below.</div>';
    renderSegmentsFallback();
    lastUiBeatKey = '';
    return;
  }
  const byBar = new Map();
  for (const c of beatMap) {
    if (!byBar.has(c.bar)) byBar.set(c.bar, []);
    byBar.get(c.bar).push(c);
  }
  const bars = [...byBar.keys()].sort((a, b) => a - b);
  for (const bar of bars) {
    const cells = byBar.get(bar);
    const row = document.createElement('div');
    row.className = 'bar-row';
    row.dataset.bar = bar;
    const num = document.createElement('div');
    num.className = 'bar-num';
    num.textContent = bar >= 0 ? bar + 1 : '';
    row.appendChild(num);
    const wrap = document.createElement('div');
    wrap.className = 'bar-cells';
    wrap.style.gridTemplateColumns = `repeat(${Math.max(cells.length, beatInfo.meter || 4)}, 1fr)`;
    for (const c of cells) {
      const cell = document.createElement('div');
      cell.className = 'cell' + (c.changed ? ' chg' : ' same') + (c.chord === 'N' ? ' rest' : '');
      cell.textContent = c.chord === 'N' ? '–' : displayChord(c.chord);
      cell.dataset.i = c.i;
      cell.addEventListener('click', () => {
        const audio = $('audio');
        audio.currentTime = c.start + 0.01;
        // player.play() is synchronous for iOS (keeps the user-gesture context)
        (player || audio).play().catch?.(() => {});
        followMode = true;
        updateFollowButton();
      });
      wrap.appendChild(cell);
    }
    row.appendChild(wrap);
    grid.appendChild(row);
  }
  activeBeat = -1;
  lastUiBeatKey = '';
  renderPulse();
  updatePlayback(true);
}

function renderSegmentsFallback() {
  const grid = $('grid');
  const wrap = document.createElement('div');
  wrap.className = 'grid';
  for (const s of segments) {
    const cell = document.createElement('div');
    cell.className = 'cell chg';
    cell.style.marginBottom = '4px';
    cell.textContent = displayChord(s.label) + '  ·  ' + fmtTime(s.start);
    cell.addEventListener('click', () => { const a = $('audio'); a.currentTime = s.start + 0.01; (player || a).play().catch?.(() => {}); });
    wrap.appendChild(cell);
  }
  grid.appendChild(wrap);
}

function renderPulse() {
  const wrap = $('pulseBars');
  wrap.innerHTML = '';
  const n = beatInfo.meter || 4;
  wrap.style.gridTemplateColumns = `repeat(${n}, 1fr)`;
  for (let i = 0; i < n; i++) {
    const d = document.createElement('div');
    d.className = 'pulse-pip';
    wrap.appendChild(d);
  }
}

/* ---------------- diagrams ---------------- */

function updateDiagram(label) {
  const d = $('diagram');
  const card = d.closest('.player-card');
  if (card) card.classList.toggle('piano-mode', instrument === 'piano');
  if (instrument === 'piano') {
    d.innerHTML = '<div class="piano-wrap">' + pianoSvg(label) + '</div>';
  } else {
    const db = chordDb[instrument];
    const svg = db ? gripSvg(db, label) : '';
    d.innerHTML = svg || '';
  }
  d.classList.remove('pop');
  void d.offsetWidth;
  d.classList.add('pop');
}

/* ---------------- smooth playback ---------------- */

function beatIndexAt(t) {
  let lo = 0;
  let hi = beatMap.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (beatMap[mid].end <= t) lo = mid + 1;
    else if (beatMap[mid].start > t) hi = mid - 1;
    else return mid;
  }
  if (beatMap.length && t >= beatMap[beatMap.length - 1].end) return beatMap.length - 1;
  return -1;
}

function heardTime() {
  const audio = $('audio');
  const raw = player ? player.currentTime : (audio.currentTime || 0);
  // transposed audio comes out of the worklet ~133 ms late: show what is heard
  return Math.max(0, raw - (audio.paused ? 0 : (player ? player.latency : 0)));
}

function updatePlayback(force = false) {
  const audio = $('audio');
  const t = heardTime();
  currentTime = t;
  $('curTime').textContent = fmtTime(t);
  $('durTime').textContent = fmtTime(duration);

  const idx = beatIndexAt(t);
  let label = 'N';
  if (idx >= 0 && beatMap[idx]) label = beatMap[idx].chord;
  else {
    for (const s of segments) {
      if (t >= s.start && t < s.end) { label = s.label; break; }
    }
  }
  const key = idx + '|' + label;
  if (!force && key === lastUiBeatKey) return;
  lastUiBeatKey = key;
  activeBeat = idx;

  $('nowChord').textContent = label === 'N' ? 'N.C.' : displayChord(label);
  const chordEl = $('nowChord');
  chordEl.classList.remove('pop');
  void chordEl.offsetWidth;
  chordEl.classList.add('pop');
  updateDiagram(label);

  let prevActive = document.querySelector('.cell.active');
  if (prevActive) prevActive.classList.remove('active');
  if (idx >= 0) {
    const cell = document.querySelector(`.cell[data-i="${beatMap[idx].i}"]`);
    if (cell) cell.classList.add('active');
    const row = cell ? cell.closest('.bar-row') : null;
    if (row) {
      document.querySelectorAll('.bar-row.active').forEach((r) => r.classList.remove('active'));
      row.classList.add('active');
      if (followMode) scrollToRow(row);
    }
  }

  const c = beatMap[idx];
  if (c) {
    $('nowMeta').textContent = (beatInfo.bpm ? beatInfo.bpm.toFixed(0) + ' BPM · ' : '') +
      `${beatInfo.meter}/4 · bar ${c.bar + 1} · beat ${c.pos + 1}`;
  } else {
    $('nowMeta').textContent = beatInfo.bpm ? beatInfo.bpm.toFixed(0) + ' BPM' : '';
  }
}

let scrollTarget = null;
function scrollToRow(row) {
  const wrap = $('gridWrap');
  if (!wrap) return;
  // rect-based math: offsetTop is relative to the page, not the scroll box
  const wr = wrap.getBoundingClientRect();
  const rr = row.getBoundingClientRect();
  const rowTopInContent = wrap.scrollTop + (rr.top - wr.top) - wrap.clientTop;
  const top = rowTopInContent + rr.height / 2 - wrap.clientHeight / 2;
  scrollTarget = Math.max(0, Math.min(wrap.scrollHeight - wrap.clientHeight, top));
}

// smooth lerp scroll driven from the rAF loop so it never fights the user
function tickScroll() {
  if (scrollTarget === null) return;
  const wrap = $('gridWrap');
  if (!wrap) return;
  const diff = scrollTarget - wrap.scrollTop;
  if (Math.abs(diff) < 1) { wrap.scrollTop = scrollTarget; scrollTarget = null; return; }
  wrap.scrollTop += diff * 0.16;
}

function pulseBeat(t) {
  if (!beatMap.length) return;
  const idx = beatIndexAt(t);
  if (idx < 0) return;
  const c = beatMap[idx];
  if (c.start === prevBeatTime) return;
  prevBeatTime = c.start;
  const pips = document.querySelectorAll('.pulse-pip');
  pips.forEach((p, i) => {
    p.classList.toggle('on', i === c.pos);
    if (i === c.pos) {
      p.classList.remove('tick');
      void p.offsetWidth;
      p.classList.add('tick');
    }
  });
  const el = $('beatPulse');
  el.classList.remove('tick');
  void el.offsetWidth;
  el.classList.add('tick');
  const now = $('nowChord');
  now.classList.remove('tick');
  void now.offsetWidth;
  now.classList.add('tick');
}

let rafStarted = false;
function startClock() {
  if (rafStarted) return;
  rafStarted = true;
  const loop = () => {
    const audio = $('audio');
    if (!audio.paused && resultVisible()) {
      updatePlayback();
      pulseBeat(heardTime());
    }
    tickScroll();
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

const resultVisible = () => !$('result').classList.contains('hidden');

/* ---------------- back to home ---------------- */

function goHome() {
  const audio = $('audio');
  audio.pause();
  show('result', false);
  show('analysis', false);
  show('home', true);
  // reset the search state: clear box, results and status, then show favourites
  searchStatusReset();
  loadFavorites();
}

function searchStatusReset() {
  $('searchInput').value = '';
  $('searchClear').classList.add('hidden');
  $('results').classList.add('hidden');
  $('results').innerHTML = '';
  $('searchStatus').classList.add('hidden');
  $('searchStatus').textContent = '';
}

/* ---------------- analysis flow ---------------- */

function showSteps(names) {
  $('steps').innerHTML = names.map((n) => `<span class="step">${n}</span>`).join('');
}

async function decodeToPcm(arrayBuffer) {
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  const audio = await ctx.decodeAudioData(arrayBuffer);
  const mono = downmixToMono(audio);
  const srcRate = audio.sampleRate;
  ctx.close();
  return { mono, srcRate };
}

function applyMeter() {
  const auto = beatInfo.detectedMeter || 4;
  const autoOpt = $('meterSel').querySelector('option[value="auto"]');
  autoOpt.textContent = `Auto — ${auto}/4 detected`;
  beatInfo.meter = meterOverride || auto;
  const prevOrigin = beatInfo.origin || 0;
  if (meterOverride) {
    beatInfo.origin = beatInfo.origin % beatInfo.meter;
  } else if (beatInfo.grid.length) {
    // with the meter settled, re-check which beat is "1" from the chord flow
    const probe = buildBeatCells();
    beatInfo.origin = alignOrigin(probe, beatInfo.meter, prevOrigin) % beatInfo.meter;
  }
  renderGrid();
  updateSheet();
}

/** Rebuild the auto section structure from the current bars and key. */
function refreshSheetData() {
  const bars = buildBars(beatMap);
  sheetSections = buildSections(bars, 4, beatInfo.meter || 4);
  const weighted = bars.map((b) => ({ chord: dominantChord(b.cells), weight: b.cells.length }));
  detectedKey = detectKey(weighted);
}

function updateSheet() {
  refreshSheetData();
  const text = renderSheetText(sheetSections, { semitones: signedTranspose() });
  const sheet = $('sheetText');
  if (sheet) sheet.textContent = text;
  const meta = $('sheetMeta');
  if (meta) meta.textContent = sheetMeta();
  renderSectionJump();
  return text;
}

/** Buttons to jump to each section (Intro, Verse 1, Chorus 1, …). */
function renderSectionJump() {
  const wrap = $('sectionJump');
  if (!wrap) return;
  wrap.innerHTML = '';
  const secs = (sheetSections || []).filter((s) => s.start !== null && s.start !== undefined);
  wrap.classList.toggle('hidden', secs.length < 2);
  for (const sec of secs) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'jump-btn';
    b.textContent = sec.title;
    b.title = 'Jump to ' + sec.title + ' (' + fmtTime(sec.start) + ')';
    b.addEventListener('click', () => jumpToTime(sec.start));
    wrap.appendChild(b);
  }
}

function jumpToTime(t) {
  const audio = $('audio');
  if (!Number.isFinite(t)) return;
  const target = Math.max(0, Math.min(duration - 0.05, t));
  audio.currentTime = target;
  followMode = true;
  updateFollowButton();
  lastUiBeatKey = '';
  updatePlayback(true);
  if (audio.paused) player.play().catch(() => {});
}

function sheetMeta() {
  const t = signedTranspose();
  const sign = t > 0 ? '+' + t : '' + t;
  const keyShifted = t ? `${detectedKey} → ${transposeLabel(detectedKey.replace(/m$/, '') + ':maj', t).replace(/:maj$/, '')}${/m$/.test(detectedKey) ? 'm' : ''}` : detectedKey;
  const parts = [];
  if (currentTrack && currentTrack.title) parts.push(currentTrack.title);
  if (currentTrack && currentTrack.author) parts.push('by ' + currentTrack.author.split(' · ')[0]);
  if (beatInfo.bpm) parts.push('Tempo: ' + Math.round(beatInfo.bpm) + ' BPM');
  if (detectedKey) parts.push('Key: ' + (t ? `${detectedKey} (${sign} → ${keyShifted.split('→')[1].trim()})` : detectedKey));
  if (t) parts.push('Transpose: ' + sign);
  parts.push(beatInfo.meter + '/4');
  return parts.join(' · ');
}

function sheetExportText() {
  const body = renderSheetText(sheetSections, { semitones: signedTranspose() });
  const head = sheetMeta();
  const foot = '© Tharun Prabashwara — ChordFinder';
  return `${head}\n${'='.repeat(Math.min(80, head.length))}\n\n${body}\n\n${foot}`;
}

function updateMeterHint() {
  const guess = $('meterGuess');
  if (!guess) return;
  guess.textContent = '';
}

async function processAudio({ arrayBuffer, audioTypeHint, title, sub, thumb, kind, videoId }) {
  try {
    show('home', false);
    show('result', false);
    show('analysis', true);
    showSteps(['Audio', 'Chords', 'Beats & bars', 'Ready']);
    progress('Decoding audio…', 0.02, 0);

    if (!chordWorker) await loadEngine();
    if (!chordDb.guitar) await loadDiagrams();

    // decodeAudioData detaches its input buffer, so build the player blob first
    const playerCopy = arrayBuffer.slice(0);
    setPlayerSource(playerCopy, audioTypeHint || 'audio/wav');

    const { mono, srcRate } = await decodeToPcm(arrayBuffer);
    const pcm22 = resample(mono, srcRate, TARGET_SR);
    const pcm44 = resample(mono, srcRate, 44100);
    const totalDuration = mono.length / srcRate;

    const chordStart = performance.now();
    const res = await runChordWorker(pcm22, (label, frac) => {
      progress(label, 0.05 + frac * 0.42, 1);
    });
    segments = res.segments;
    emissions = res.emissions;
    frameCount = res.frameCount;
    frameDuration = res.frameDuration;
    duration = totalDuration;
    progress('Detecting beats & bars…', 0.48, 2);

    beatInfo = { grid: [], bpm: 0, detectedMeter: 4, meter: 4, origin: 0, meterScores: null };
    try {
      const b = await runBeatWorker(pcm44);
      beatInfo = {
        grid: b.grid || [],
        bpm: b.bpm || 0,
        detectedMeter: b.meter || 4,
        meter: b.meter || 4,
        origin: b.origin || 0,
        meterScores: b.meterScores || null,
      };
    } catch (e) {
      console.warn('beat analysis failed', e);
    }

    // Beat-synchronous re-decode: chord changes land exactly on beat boundaries.
    if (beatInfo.grid.length >= 4 && emissions) {
      const beatSegs = decodeBeatSync(emissions, frameCount, frameDuration, beatInfo.grid, duration, config.chordVocab);
      if (beatSegs && beatSegs.length) segments = beatSegs;
      else segments = snapSegmentsToGrid(segments, beatInfo.grid);
    }

    currentTrack = { kind: kind || 'file', videoId: videoId || null, title, author: sub || '', thumb: thumb || '' };
    meterOverride = 0;
    $('meterSel').value = 'auto';
    if (beatInfo.grid.length && beatInfo.meter) {
      const probe = buildBeatCells();
      beatInfo.origin = alignOrigin(probe, beatInfo.meter, beatInfo.origin || 0) % beatInfo.meter;
    }
    applyMeter();
    refreshFavButton();

    progress('Ready', 1, 3);
    await new Promise((r) => setTimeout(r, 160));

    show('analysis', false);
    show('result', true);
    $('result').classList.remove('enter');
    void $('result').offsetWidth;
    $('result').classList.add('enter');

    $('trackTitle').textContent = title || 'Audio';
    const metaBits = [];
    if (sub) metaBits.push(sub);
    if (beatInfo.grid.length) metaBits.push(beatInfo.bpm.toFixed(0) + ' BPM', beatInfo.detectedMeter + '/4');
    $('trackSub').textContent = metaBits.join(' · ');
    if (thumb) { $('trackThumb').src = thumb; $('trackThumb').hidden = false; } else { $('trackThumb').hidden = true; }

    activeBeat = -1;
    lastUiBeatKey = '';
    prevBeatTime = -1;
    followMode = true;
    updateFollowButton();
    renderGrid();
    updateSheet();
    $('gridWrap').scrollTop = 0;
    scrollTarget = null;
    startClock();
    console.log(`chords+beats done: ${(performance.now() - chordStart).toFixed(0)} ms, ${segments.length} segs, ${beatInfo.grid.length} beats, meter ${beatInfo.detectedMeter}`);
  } catch (e) {
    console.error(e);
    show('analysis', false);
    show('home', true);
    toast('Could not analyze: ' + (e && e.message ? e.message : e), true);
  }
}

/* ---------------- favourites ---------------- */

function trackId() {
  if (!currentTrack) return null;
  if (currentTrack.kind === 'youtube') return 'yt:' + currentTrack.videoId;
  if (currentTrack.kind === 'demo') return 'demo';
  return 'file:' + currentTrack.title + ':' + Math.round(duration);
}

async function refreshFavButton() {
  const id = trackId();
  let fav = false;
  if (id) {
    try { fav = !!(await listFavorites()).find((r) => r.id === id); } catch {}
  }
  isFavorite = fav;
  const b = $('favBtn');
  b.textContent = fav ? '★' : '☆';
  b.classList.toggle('on', fav);
  b.title = fav ? 'Remove from favourites' : 'Save to favourites';
}

async function toggleFavorite() {
  const id = trackId();
  if (!id || !currentTrack) return;
  if (isFavorite) {
    try { await deleteFavorite(id); } catch (e) { console.warn(e); }
    isFavorite = false;
    refreshFavButton();
    toast('Removed from favourites');
    loadFavorites();
    return;
  }
  const record = {
    id,
    kind: currentTrack.kind,
    videoId: currentTrack.videoId,
    title: currentTrack.title,
    author: currentTrack.author || '',
    thumb: currentTrack.thumb || '',
    duration,
    bpm: beatInfo.bpm,
    meter: beatInfo.detectedMeter,
    origin: beatInfo.origin,
    grid: beatInfo.grid,
    segments: segments.map((s) => ({ start: s.start, end: s.end, label: s.label })),
    createdAt: Date.now(),
  };
  let savedAudio = false;
  if (audioBlob && audioBlob.size < 25 * 1024 * 1024) {
    try { record.audio = audioBlob; savedAudio = true; } catch {}
  }
  try {
    await saveFavorite(record);
    isFavorite = true;
    refreshFavButton();
    $('favBtn').classList.remove('pop');
    void $('favBtn').offsetWidth;
    $('favBtn').classList.add('pop');
    toast(savedAudio ? 'Saved to favourites (with audio — opens instantly, offline too)' : 'Saved to favourites');
    loadFavorites();
  } catch (e) {
    console.warn('save favourite failed', e);
    toast('Could not save favourite: ' + (e && e.message ? e.message : e), true);
  }
}

async function openFavorite(record) {
  try {
    if (!chordWorker) await loadEngine();
    if (!chordDb.guitar) await loadDiagrams();
    show('home', false);
    show('result', false);
    show('analysis', true);
    showSteps(['Audio', 'Chords', 'Beats & bars', 'Ready']);
    progress('Opening favourite…', 0.3, 0);

    const savedAudio = record.hasAudio ? await getFavoriteAudio(record.id) : null;
    if (savedAudio) {
      setPlayerSource(await savedAudio.arrayBuffer(), savedAudio.type || 'audio/mp4');
    } else if (record.kind === 'youtube' && record.videoId) {
      const { buffer, type } = await fetchAudio(record.videoId, (f) => progress('Downloading audio… ' + Math.round(f * 100) + '%', 0.05 + f * 0.3, 0));
      setPlayerSource(buffer, type);
    } else {
      toast('This favourite has no saved audio — press back and re-add it from a file.', true);
      show('analysis', false);
      show('home', true);
      return;
    }

    segments = record.segments.map((s) => ({ start: s.start, end: s.end, label: s.label }));
    duration = record.duration;
    beatInfo = {
      grid: record.grid || [],
      bpm: record.bpm || 0,
      detectedMeter: record.meter || 4,
      meter: record.meter || 4,
      origin: record.origin || 0,
      meterScores: null,
    };
    currentTrack = { kind: record.kind, videoId: record.videoId, title: record.title, author: record.author, thumb: record.thumb };
    meterOverride = 0;
    $('meterSel').value = 'auto';
    applyMeter();
    refreshFavButton();

    show('analysis', false);
    show('result', true);
    $('result').classList.remove('enter');
    void $('result').offsetWidth;
    $('result').classList.add('enter');
    $('trackTitle').textContent = record.title;
    const bits = [];
    if (record.author) bits.push(record.author);
    if (beatInfo.grid.length) bits.push(beatInfo.bpm.toFixed(0) + ' BPM', beatInfo.detectedMeter + '/4');
    $('trackSub').textContent = bits.join(' · ');
    if (record.thumb) { $('trackThumb').src = record.thumb; $('trackThumb').hidden = false; } else $('trackThumb').hidden = true;

    activeBeat = -1;
    lastUiBeatKey = '';
    prevBeatTime = -1;
    followMode = true;
    updateFollowButton();
    renderGrid();
    updateSheet();
    $('gridWrap').scrollTop = 0;
    scrollTarget = null;
    startClock();
  } catch (e) {
    console.error(e);
    show('analysis', false);
    show('home', true);
    toast('Could not open favourite: ' + (e && e.message ? e.message : e), true);
  }
}

async function loadFavorites() {
  let list = [];
  try { list = await listFavorites(); } catch (e) { console.warn('favourites', e); }
  const sec = $('favSection');
  const wrap = $('favList');
  wrap.innerHTML = '';
  if (!list.length) { sec.classList.add('hidden'); return; }
  sec.classList.remove('hidden');
  for (const r of list) {
    const row = document.createElement('div');
    row.className = 'fav-row';
    row.innerHTML =
      `<button class="fav-open" type="button">` +
      (r.thumb ? `<img src="${r.thumb}" alt="" onerror="this.style.visibility='hidden'">` : `<span class="fav-noimg">♪</span>`) +
      `<span class="fav-info"><span class="fav-title"></span><span class="fav-sub"></span></span></button>` +
      `<button class="fav-del" type="button" title="Remove">×</button>`;
    row.querySelector('.fav-title').textContent = r.title;
    row.querySelector('.fav-sub').textContent = (r.author ? r.author.split(' · ')[0] + ' · ' : '') +
      fmtTime(r.duration) + (r.bpm ? ' · ' + Math.round(r.bpm) + ' BPM' : '') + ' · ' + r.meter + '/4' + (r.hasAudio ? ' · saved offline' : '');
    row.querySelector('.fav-open').addEventListener('click', () => openFavorite(r));
    row.querySelector('.fav-del').addEventListener('click', async (e) => {
      e.stopPropagation();
      try { await deleteFavorite(r.id); } catch {}
      loadFavorites();
    });
    wrap.appendChild(row);
  }
}

/* ---------------- search ---------------- */

async function doSearch(e) {
  if (e) e.preventDefault();
  const q = $('searchInput').value.trim();
  if (!q) return;
  const status = $('searchStatus');
  status.classList.remove('hidden');
  status.classList.add('loading');
  status.textContent = 'Searching YouTube…';
  $('results').classList.add('hidden');
  $('results').innerHTML = '';
  try {
    const list = await searchYoutube(q, 7);
    status.classList.remove('loading');
    if (!list.length) { status.textContent = 'No results found.'; return; }
    status.textContent = `Pick the right version for "${q}"`;
    $('results').classList.remove('hidden');
    let i = 0;
    for (const v of list) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'res';
      b.style.animationDelay = (i++ * 55) + 'ms';
      b.innerHTML = `<img src="${v.thumb}" alt="" loading="lazy" onerror="this.style.visibility='hidden'">` +
        `<span><div class="res-title"></div><div class="res-sub"></div></span>` +
        `<span class="res-dur">${fmtTime(v.seconds)}</span>`;
      b.querySelector('.res-title').textContent = v.title;
      b.querySelector('.res-sub').textContent = v.author + ' · ' + (v.views ? (v.views / 1e6).toFixed(1) + 'M views' : '');
      b.addEventListener('click', () => pickVideo(v, b));
      $('results').appendChild(b);
    }
  } catch (err) {
    status.classList.remove('loading');
    status.textContent = 'Search failed: ' + (err.message || err) + '. Try the upload button instead.';
  }
}

async function pickVideo(v, btn) {
  document.querySelectorAll('.res').forEach((el) => el.classList.remove('picked'));
  btn.classList.add('picked');
  show('home', false);
  show('analysis', true);
  showSteps(['Audio', 'Chords', 'Beats & bars', 'Ready']);
  progress('Downloading audio…', 0.02, 0);
  try {
    if (!chordWorker) await loadEngine();
    if (!chordDb.guitar) await loadDiagrams();
    const { buffer: buf, type } = await fetchAudio(v.id, (frac) => {
      progress('Downloading audio… ' + Math.round(frac * 100) + '%', 0.02 + frac * 0.03, 0);
    });
    await processAudio({
      arrayBuffer: buf,
      audioTypeHint: type,
      title: v.title,
      sub: v.author + ' · ' + fmtTime(v.seconds),
      thumb: v.thumb,
      kind: 'youtube',
      videoId: v.id,
    });
  } catch (err) {
    console.error(err);
    show('analysis', false);
    show('home', true);
    document.querySelectorAll('.res').forEach((el) => el.classList.remove('picked'));
    toast('Could not get audio: ' + (err.message || err), true);
  }
}

/* ---------------- file upload & demo ---------------- */

async function handleFile(file) {
  if (!file) return;
  try {
    const arrayBuffer = await file.arrayBuffer();
    await processAudio({
      arrayBuffer,
      audioTypeHint: file.type || 'audio/wav',
      title: file.name.replace(/\.[^.]+$/, ''),
      sub: 'Uploaded file · ' + (file.size / 1048576).toFixed(1) + ' MB',
      kind: 'file',
    });
  } catch (e) {
    toast('Could not read the file: ' + e, true);
  }
}

function buildDemo() {
  const sr = TARGET_SR;
  const chords = [
    [196.0, 246.94, 293.66], // G
    [146.83, 185.0, 220.0],  // D
    [164.81, 196.0, 246.94], // Em
    [130.81, 164.81, 196.0], // C
  ];
  const segDur = 2.6;
  const total = Math.round(sr * segDur * chords.length);
  const pcm = new Float32Array(total);
  for (let i = 0; i < total; i++) {
    const t = i / sr;
    const ci = Math.min(chords.length - 1, Math.floor(t / segDur));
    const lt = t - ci * segDur;
    const env = Math.min(1, lt / 0.02) * Math.exp(-lt * 0.35);
    let v = 0;
    for (let n = 0; n < 3; n++) {
      v += 0.22 * Math.sin(2 * Math.PI * chords[ci][n] * t) * env;
      v += 0.08 * Math.sin(2 * Math.PI * chords[ci][n] * 2 * t) * env;
    }
    const beatPhase = (t % 0.5);
    if (beatPhase < 0.06) v += 0.35 * Math.sin(2 * Math.PI * 70 * beatPhase * 4) * Math.exp(-beatPhase * 60);
    pcm[i] = v * 0.8;
  }
  const buffer = new ArrayBuffer(44 + pcm.length * 2);
  const view = new DataView(buffer);
  const ws = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
  ws(0, 'RIFF'); view.setUint32(4, 36 + pcm.length * 2, true); ws(8, 'WAVE');
  ws(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sr, true); view.setUint32(28, sr * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  ws(36, 'data'); view.setUint32(40, pcm.length * 2, true);
  for (let i = 0; i < pcm.length; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}

async function handleDemo() {
  try {
    const buf = buildDemo();
    await processAudio({ arrayBuffer: buf, audioTypeHint: 'audio/wav', title: 'Demo — G · D · Em · C', sub: 'Synthesised test progression', kind: 'demo' });
  } catch (e) {
    toast('Demo failed: ' + (e && e.message ? e.message : e), true);
  }
}

/* ---------------- follow toggle ---------------- */

function updateFollowButton() {
  const b = $('followBtn');
  if (!b) return;
  b.classList.toggle('on', followMode);
  b.innerHTML = '<svg class="ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="3" fill="currentColor" stroke="none"/></svg> ' +
    (followMode ? 'Following' : 'Follow');
  b.title = followMode ? 'Grid follows playback' : 'Click to follow playback again';
}

/* ---------------- wire up ---------------- */

function wire() {
  $('searchForm').addEventListener('submit', doSearch);
  const si = $('searchInput');
  const sc = $('searchClear');
  si.addEventListener('input', () => {
    sc.classList.toggle('hidden', si.value.length === 0);
  });
  sc.addEventListener('click', () => {
    si.value = '';
    sc.classList.add('hidden');
    $('results').classList.add('hidden');
    $('results').innerHTML = '';
    $('searchStatus').classList.add('hidden');
    si.focus();
  });
  $('pickBtn').addEventListener('click', () => $('fileInput').click());
  $('fileInput').addEventListener('change', () => {
    if ($('fileInput').files[0]) handleFile($('fileInput').files[0]);
    $('fileInput').value = '';
  });
  $('demoBtn').addEventListener('click', handleDemo);
  $('backBtn').addEventListener('click', goHome);
  $('favBtn').addEventListener('click', toggleFavorite);

  const audio = $('audio');
  player = new Player(audio);
  $('playBtn').addEventListener('click', () => {
    if (audio.paused) player.play().catch(() => {}); else player.pause();
  });
  audio.addEventListener('play', () => {
    $('playBtn').textContent = '❚❚';
    $('playBtn').classList.add('playing');
    if (!followMode) { followMode = true; updateFollowButton(); }
    startClock();
  });
  audio.addEventListener('pause', () => {
    $('playBtn').textContent = '▶';
    $('playBtn').classList.remove('playing');
  });
  audio.addEventListener('timeupdate', () => { if (!audio.paused) return; updatePlayback(); });
  audio.addEventListener('seeked', () => { lastUiBeatKey = ''; updatePlayback(true); });
  audio.addEventListener('loadedmetadata', () => {
    if (isFinite(audio.duration) && audio.duration > 0) duration = audio.duration;
    $('durTime').textContent = fmtTime(duration);
  });
  audio.addEventListener('ended', () => {
    $('playBtn').textContent = '▶';
    $('playBtn').classList.remove('playing');
  });

  // user scrolling takes over until they press Follow (or play again)
  const stopFollow = (e) => {
    if (!e.isTrusted || !followMode) return;
    followMode = false;
    scrollTarget = null;
    updateFollowButton();
  };
  const wrap = $('gridWrap');
  wrap.addEventListener('wheel', stopFollow, { passive: true });
  wrap.addEventListener('touchmove', stopFollow, { passive: true });
  wrap.addEventListener('pointerdown', stopFollow);
  $('followBtn').addEventListener('click', () => {
    followMode = true;
    updateFollowButton();
    updatePlayback(true);
  });

  const setTranspose = (v) => {
    transpose = ((v % 12) + 12) % 12;
    const signed = transpose > 6 ? transpose - 12 : transpose;
    $('trVal').textContent = signed;
    const tv = $('trVal');
    tv.classList.remove('pop');
    void tv.offsetWidth;
    tv.classList.add('pop');
    lastUiBeatKey = '';
    player.setSemitones(signed);
    renderGrid();
    updateSheet();
  };
  $('trDown').addEventListener('click', () => setTranspose(transpose - 1));
  $('trUp').addEventListener('click', () => setTranspose(transpose + 1));

  $('instrument').addEventListener('change', () => {
    instrument = $('instrument').value;
    lastUiBeatKey = '';
    updatePlayback(true);
  });

  // playback speed: 0.5x / 0.75x / 1x / 1.25x / 1.5x
  const speedBtn = $('speedBtn');
  const speedMenu = $('speedMenu');
  const setSpeed = (v) => {
    speed = Number(v) || 1;
    speedBtn.textContent = speed + '× ▾';
    speedBtn.classList.toggle('on', speed !== 1);
    player.setSpeed(speed);
    document.querySelectorAll('.speed-opt').forEach((el) =>
      el.classList.toggle('sel', Number(el.dataset.speed) === speed));
    speedMenu.classList.add('hidden');
    speedBtn.setAttribute('aria-expanded', 'false');
  };
  speedBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = speedMenu.classList.contains('hidden');
    speedMenu.classList.toggle('hidden', !open);
    speedBtn.setAttribute('aria-expanded', String(open));
  });
  speedMenu.addEventListener('click', (e) => {
    const opt = e.target.closest('.speed-opt');
    if (opt) { e.stopPropagation(); setSpeed(opt.dataset.speed); }
  });
  document.addEventListener('click', () => {
    speedMenu.classList.add('hidden');
    speedBtn.setAttribute('aria-expanded', 'false');
  });
  setSpeed(1);
  $('meterSel').addEventListener('change', () => {
    meterOverride = Number($('meterSel').value) || 0;
    applyMeter();
  });

  $('exportBtn').addEventListener('click', openExportModal);
  $('expCancel').addEventListener('click', closeExportModal);
  $('exportModal').addEventListener('click', (e) => { if (e.target === $('exportModal')) closeExportModal(); });
  $('expTxt').addEventListener('click', () => {
    copySheetText();
    closeExportModal();
  });
  $('expPdf').addEventListener('click', () => {
    closeExportModal();
    printSheet();
  });
  $('expPng').addEventListener('click', () => {
    closeExportModal();
    exportSheetPng();
  });
  $('sheetToggleBtn').addEventListener('click', () => {
    const p = $('sheetPanel');
    p.classList.toggle('hidden');
    $('sheetToggleBtn').classList.toggle('on', !p.classList.contains('hidden'));
    if (!p.classList.contains('hidden')) updateSheet();
  });
  $('sheetPrintBtn').addEventListener('click', openExportModal);
}

/* ---------------- export ---------------- */

function openExportModal() {
  updateSheet();
  $('exportModal').classList.remove('hidden');
  $('exportModal').classList.remove('in');
  void $('exportModal').offsetWidth;
  $('exportModal').classList.add('in');
}

function closeExportModal() {
  $('exportModal').classList.add('hidden');
}

async function copySheetText() {
  const text = sheetExportText();
  try {
    await navigator.clipboard.writeText(text);
    toast('Chord sheet copied to clipboard');
  } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); toast('Chord sheet copied to clipboard'); } catch { toast('Copy failed', true); }
    ta.remove();
  }
}

function sheetPrintHtml() {
  const meta = sheetMeta();
  const body = renderSheetText(sheetSections, { semitones: signedTranspose() });
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(currentTrack ? currentTrack.title : 'Chord sheet')}</title>
<style>
  body { font-family: Georgia, 'Times New Roman', serif; color: #111; margin: 28px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .meta { font-size: 12px; color: #444; margin-bottom: 16px; border-bottom: 1px solid #bbb; padding-bottom: 8px; }
  pre { font-family: 'Courier New', monospace; font-size: 12px; line-height: 1.55; white-space: pre-wrap; }
  .foot { margin-top: 24px; border-top: 1px solid #bbb; padding-top: 6px; font-size: 12px; color: #555; }
  @media print { body { margin: 14mm; } }
</style></head><body>
<h1>${esc(currentTrack ? currentTrack.title : 'Chord sheet')}</h1>
<div class="meta">${esc(meta)}</div>
<pre>${esc(body)}</pre>
<div class="foot">© Tharun Prabashwara — ChordFinder</div>
</body></html>`;
}

function printSheet() {
  const w = window.open('', '_blank', 'width=900,height=700');
  if (!w) { toast('Popup blocked — allow popups for printing', true); return; }
  w.document.write(sheetPrintHtml());
  w.document.close();
  w.focus();
  setTimeout(() => { try { w.print(); } catch {} }, 300);
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function exportSheetPng() {
  const scale = 2;
  const W = 1240;
  const H = 1754;
  const cv = document.createElement('canvas');
  cv.width = W * scale;
  cv.height = H * scale;
  const ctx = cv.getContext('2d');
  ctx.scale(scale, scale);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, W, H);

  const margin = 70;
  let y = 110;
  ctx.fillStyle = '#111';
  ctx.font = 'bold 40px Georgia, serif';
  ctx.fillText(currentTrack ? currentTrack.title : 'Chord sheet', margin, y);
  y += 40;
  ctx.font = '20px Georgia, serif';
  ctx.fillStyle = '#555';
  ctx.fillText(sheetMeta(), margin, y);
  y += 22;
  ctx.strokeStyle = '#c9c4b8';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(margin, y);
  ctx.lineTo(W - margin, y);
  ctx.stroke();
  y += 42;

  const body = renderSheetText(sheetSections, { semitones: signedTranspose() });
  ctx.font = '22px "Courier New", monospace';
  ctx.fillStyle = '#111';
  for (const line of body.split('\n')) {
    if (line.startsWith('[')) {
      ctx.font = 'bold 24px Georgia, serif';
      ctx.fillStyle = '#dc2626';
      ctx.fillText(line, margin, y);
      ctx.font = '22px "Courier New", monospace';
      ctx.fillStyle = '#111';
    } else {
      ctx.fillText(line, margin, y);
    }
    y += 30;
    if (y > H - 120) break;
  }
  ctx.strokeStyle = '#c9c4b8';
  ctx.beginPath();
  ctx.moveTo(margin, H - 70);
  ctx.lineTo(W - margin, H - 70);
  ctx.stroke();
  ctx.font = '18px Georgia, serif';
  ctx.fillStyle = '#666';
  ctx.fillText('© Tharun Prabashwara — ChordFinder', margin, H - 40);

  cv.toBlob((blob) => {
    if (!blob) { toast('PNG export failed', true); return; }
    const a = document.createElement('a');
    const name = ((currentTrack && currentTrack.title) || 'chord-sheet').replace(/[^\w\- ]+/g, '').trim() || 'chord-sheet';
    a.href = URL.createObjectURL(blob);
    a.download = name + '.png';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
    toast('PNG saved');
  }, 'image/png');
}

function registerServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch((e) => console.warn('sw register', e));
  });
}

/* ---------------- opening splash ---------------- */

function runSplash() {
  const s = $('splash');
  if (!s) return Promise.resolve();
  let seen = false;
  try { seen = sessionStorage.getItem('cf_splash') === '1'; } catch {}
  if (seen || new URLSearchParams(location.search).has('nosplash')) {
    s.remove();
    return Promise.resolve();
  }
  try { sessionStorage.setItem('cf_splash', '1'); } catch {}
  // animation runs ~1.6 s, then the splash fades out and is removed
  return new Promise((resolve) => {
    setTimeout(() => s.classList.add('splash-leaving'), 1550);
    setTimeout(() => { s.remove(); resolve(); }, 2000);
  });
}

/* ---------------- global feedback ---------------- */

function wireGlobalFeedback() {
  document.addEventListener('pointerdown', (e) => {
    const b = e.target.closest('button, .res, .fav-open, .cell');
    if (b) b.classList.add('pressed');
  });
  document.addEventListener('pointerup', () => {
    document.querySelectorAll('.pressed').forEach((el) => el.classList.remove('pressed'));
  });
  document.addEventListener('pointercancel', () => {
    document.querySelectorAll('.pressed').forEach((el) => el.classList.remove('pressed'));
  });
}

/* ---------------- iOS audio unlock ---------------- */

// iOS only starts Web Audio / media after a user gesture. Build the graph on
// the first tap so playback is ready when the user presses play.
function unlockAudioOnFirstGesture() {
  const unlock = () => {
    try { if (player) player._build(); } catch {}
    window.removeEventListener('pointerdown', unlock);
    window.removeEventListener('keydown', unlock);
  };
  window.addEventListener('pointerdown', unlock, { once: true });
  window.addEventListener('keydown', unlock, { once: true });
}

wire();
wireGlobalFeedback();
unlockAudioOnFirstGesture();
registerServiceWorker();

// Boot order: paint the home page + splash first (instant), then start the
// heavy work (worker: 15 MB wasm + 17 MB model, diagram JSON, favourites)
// only after the splash is gone — phones stay smooth while the page loads.
const splashDone = runSplash();
splashDone.then(() => {
  // small pause so the splash fade-out finishes painting before heavy work
  setTimeout(() => {
    loadFavorites().catch((e) => console.warn('favourites', e));
    loadEngine().then(() => {
      loadDiagrams().catch((e) => console.warn('diagram db', e));
      const q = new URLSearchParams(location.search);
      if (q.has('demo')) handleDemo();
    }).catch((e) => {
      console.error(e);
      setBadge('engine error', 'error');
      toast('Model load failed: ' + (e && e.message ? e.message : e), true);
    });
  }, 120);
});
