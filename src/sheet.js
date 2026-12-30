// Chord sheet generation: bars from the beat grid, half-bar chord slots,
// auto sections from the chord pattern, key detection from the chord
// histogram, plain-text layout.

const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const NOTE_INDEX = { C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11 };

export function parseChord(label) {
  if (!label || label === 'N' || label === 'X') return null;
  const c = label.indexOf(':');
  const root = c >= 0 ? label.slice(0, c) : label;
  const quality = c >= 0 ? label.slice(c + 1) : 'maj';
  const pc = NOTE_INDEX[root];
  if (pc === undefined) return null;
  return { root, quality, pc };
}

const QUALITY_SUFFIX = {
  maj: '', min: 'm', min6: 'm6', maj6: '6', min7: 'm7', minmaj7: 'mmaj7',
  maj7: 'maj7', '7': '7', dim7: 'dim7', hdim7: 'm7b5', dim: 'dim', aug: 'aug',
  sus2: 'sus2', sus4: 'sus4',
};

export function chordName(label, semitones = 0) {
  const p = parseChord(label);
  if (!p) return '';
  const name = NOTE_NAMES[(p.pc + semitones + 1200) % 12];
  const suffix = p.quality in QUALITY_SUFFIX ? QUALITY_SUFFIX[p.quality] : p.quality;
  return name + suffix;
}

/** Krumhansl-Schmuckler key estimate from a weighted chord histogram. */
export function detectKey(chords) {
  const maj = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const min = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  const hist = new Array(12).fill(0);
  for (const { chord, weight } of chords) {
    const p = parseChord(chord);
    if (!p) continue;
    const w = Math.max(0.05, weight || 1);
    hist[p.pc] += w;
    if (p.quality === 'min') hist[(p.pc + 3) % 12] += w * 0.6;
    else hist[(p.pc + 4) % 12] += w * 0.6;
    hist[(p.pc + 7) % 12] += w * 0.6;
  }
  const total = hist.reduce((a, b) => a + b, 0) || 1;
  for (let i = 0; i < 12; i++) hist[i] /= total;
  let best = { key: 'C', score: -Infinity };
  for (let k = 0; k < 12; k++) {
    let sMaj = 0;
    let sMin = 0;
    for (let i = 0; i < 12; i++) {
      sMaj += hist[(i + k) % 12] * maj[i];
      sMin += hist[(i + k) % 12] * min[i];
    }
    if (sMaj > best.score) best = { key: NOTE_NAMES[k], score: sMaj };
    if (sMin > best.score) best = { key: NOTE_NAMES[k] + 'm', score: sMin };
  }
  return best.key;
}

/** bars = [{ bar, cells: [{chord, start, end}] }] from buildBeatCells(). */
export function buildBars(beatMap) {
  const byBar = new Map();
  for (const c of beatMap) {
    if (!byBar.has(c.bar)) byBar.set(c.bar, []);
    byBar.get(c.bar).push(c);
  }
  return [...byBar.keys()].sort((a, b) => a - b).map((bar) => ({
    bar,
    cells: byBar.get(bar),
  }));
}

const cellChord = (c) => (c.chord === 'N' ? '' : c.chord);

const QUALITY_RANK = { maj: 0, min: 1, sus2: 2, sus4: 2, '7': 3, maj7: 4, min7: 4, dim: 9, aug: 9 };

/** The chord that dominates a run of beat cells (most beats; ties -> the
 *  lower-ranked quality, then the earlier chord). */
export function dominantChord(cells) {
  const count = new Map();
  const order = new Map();
  cells.forEach((c, i) => {
    const ch = cellChord(c);
    if (!ch) return;
    count.set(ch, (count.get(ch) || 0) + 1);
    if (!order.has(ch)) order.set(ch, i);
  });
  if (!count.size) return 'N';
  const rank = (ch) => {
    const p = parseChord(ch);
    return p ? (QUALITY_RANK[p.quality] ?? 5) : 99;
  };
  const sorted = [...count.keys()].sort((a, b) =>
    count.get(b) - count.get(a) || rank(a) - rank(b) || order.get(a) - order.get(b));
  return sorted[0];
}

/**
 * The chord list of one bar: [chord] when the whole bar is one chord, or
 * [firstHalf, secondHalf] when it changes on the half-bar (the usual
 * 2-beat harmonic rhythm in 4/4). Extra chords that only fill a beat are
 * dropped; the dominant chord of each half wins.
 */
export function barChords(cells, meter = 4) {
  if (!cells || !cells.length) return ['N'];
  const half = meter >= 4 ? Math.floor(meter / 2) : meter;
  const a = dominantChord(cells.slice(0, half));
  const b = cells.length > half ? dominantChord(cells.slice(half)) : 'N';
  if (a === 'N' && b === 'N') return ['N'];
  if (a === 'N') return [b];
  if (b === 'N' || b === a) return [a];
  return [a, b];
}

/**
 * Pick the bar origin (0..meter-1) that makes the song look most like a song:
 * bars with a steady half-bar chord rhythm, and repeated 4-bar phrases.
 * Fixes cases where the meter vote landed on the right length but the wrong
 * beat for "1" (and where the downbeat model's phase is off).
 */
export function alignOrigin(cells, meter, preferred = 0) {
  if (!cells.length || !meter) return 0;
  let best = { origin: preferred, score: -Infinity };
  const half = meter >= 4 ? Math.floor(meter / 2) : meter;
  for (let origin = 0; origin < meter; origin++) {
    const bars = new Map();
    for (let i = 0; i < cells.length; i++) {
      const k = i - origin;
      const bar = Math.floor(k / meter);
      if (!bars.has(bar)) bars.set(bar, []);
      bars.get(bar).push(cells[i]);
    }
    const keys = [...bars.keys()].sort((a, b) => a - b);
    const sigs = keys.map((k) => barChords(bars.get(k), meter).join(' '));

    // repeated 4-bar phrases
    const counts = new Map();
    for (let p = 0; p + 4 <= sigs.length; p++) {
      const s = sigs.slice(p, p + 4).join('|');
      counts.set(s, (counts.get(s) || 0) + 1);
    }
    let rep = 0;
    for (const [, n] of counts) if (n > 1) rep += (n - 1) * 4;

    // chord changes belong on bar / half-bar lines, not in the middle of a beat
    let onGrid = 0;
    let offGrid = 0;
    for (let i = 1; i < cells.length; i++) {
      if (cells[i].chord === cells[i - 1].chord) continue;
      const pos = (((i - origin) % meter) + meter) % meter;
      if (pos % half === 0) onGrid++;
      else offGrid++;
    }

    const score = rep + onGrid - offGrid * 2 + (origin === preferred ? 1.5 : 0);
    if (score > best.score) best = { origin, score };
  }
  return best.origin;
}

/**
 * Chord sheet sections.
 *
 * A line is 4 bars, each bar carrying its chord list ("G" or "Em C").
 * Lines that repeat back-to-back form a phrase section; a pattern that comes
 * back later is named Verse / Chorus / Bridge (1, 2, …); single-use blocks are
 * grouped 4 lines at a time.
 */
export function buildSections(bars, blockSize = 4, meter = 4) {
  if (!bars.length) return [];
  const info = bars.map((b) => ({
    bar: b.bar,
    chords: barChords(b.cells, meter),
    full: b.cells.length >= meter,
    start: b.cells.length ? b.cells[0].start : null,
    end: b.cells.length ? b.cells[b.cells.length - 1].end : null,
  }));
  const isRest = (x) => x.chords.length === 1 && x.chords[0] === 'N';
  let from = 0;
  let to = info.length;
  // drop leading/trailing pickup (partial) bars and silence bars — they would
  // shift every 4-bar line off the song's real phrase grid
  while (from < to && (isRest(info[from]) || !info[from].full)) from++;
  while (to > from && (isRest(info[to - 1]) || !info[to - 1].full)) to--;
  if (from >= to) return [];
  const list = info.slice(from, to);

  const lines = [];
  for (let i = 0; i < list.length; i += blockSize) {
    const slice = list.slice(i, i + blockSize);
    lines.push({
      bars: slice,
      sig: slice.map((b) => b.chords.join(' ')).join(' | '),
      start: slice[0].start,
      end: slice[slice.length - 1].end,
    });
  }

  // a phrase is a run of `p` lines that repeats back-to-back at least twice
  const findPhrase = (start) => {
    for (let p = 1; p <= 4; p++) {
      if (start + 2 * p > lines.length) break;
      let ok = true;
      for (let k = 0; k < p; k++) {
        if (lines[start + k].sig !== lines[start + p + k].sig) { ok = false; break; }
      }
      if (!ok) continue;
      let reps = 2;
      while (start + (reps + 1) * p <= lines.length) {
        let same = true;
        for (let k = 0; k < p; k++) {
          if (lines[start + k].sig !== lines[start + reps * p + k].sig) { same = false; break; }
        }
        if (!same) break;
        reps++;
      }
      return { p, reps };
    }
    return null;
  };

  const raw = [];
  let i = 0;
  while (i < lines.length) {
    const ph = findPhrase(i);
    if (ph) {
      raw.push({ lines: lines.slice(i, i + ph.p * ph.reps), phrase: true });
      i += ph.p * ph.reps;
      continue;
    }
    const start = i;
    i++;
    while (i < lines.length && i - start < 4 && !findPhrase(i)) i++;
    raw.push({ lines: lines.slice(start, i), phrase: false });
  }

  const sigOf = (r) => r.lines.map((l) => l.sig).join(' | ');
  const occurrences = new Map();
  for (const r of raw) { const s = sigOf(r); occurrences.set(s, (occurrences.get(s) || 0) + 1); }
  const order = [];
  for (const r of raw) { const s = sigOf(r); if (!order.includes(s)) order.push(s); }

  // a pattern that comes back later is Verse / Chorus / Bridge by first use;
  // a phrase section (repeats within itself) is a Chorus; the rest are Bridge
  const repeated = order.filter((s) => occurrences.get(s) > 1);
  const nameOf = new Map();
  ['Verse', 'Chorus', 'Bridge'].forEach((n, k) => { if (repeated[k]) nameOf.set(repeated[k], n); });

  const counts = {};
  return raw.map((r, idx) => {
    const s = sigOf(r);
    let name = nameOf.get(s);
    if (!name) {
      if (r.phrase) name = 'Chorus';
      else if (idx === 0 && r.lines.length <= 2) name = 'Intro';
      else if (idx === raw.length - 1 && r.lines.length <= 2) name = 'Outro';
      else name = 'Bridge';
    }
    counts[name] = (counts[name] || 0) + 1;
    const first = r.lines[0];
    const last = r.lines[r.lines.length - 1];
    return {
      name,
      title: name === 'Intro' || name === 'Outro' ? name : name + ' ' + counts[name],
      start: first.start,
      end: last.end,
      lines: r.lines,
    };
  });
}

/**
 * Plain-text chord sheet, 4 bars per line:
 *   [Verse 1]
 *   | Em C | D G | Em C | D G |
 *   | G | – | C | G |
 * A bar shows one chord, or two when the chord changes on the half-bar.
 * "–" = the same chord (list) as the bar before. `semitones` transposes.
 */
export function renderSheet(sections, opts = {}) {
  const { semitones = 0, barsPerLine = 4 } = opts;
  const lines = [];
  for (const sec of sections) {
    lines.push(`[${sec.title}]`);
    for (const line of sec.lines) {
      // every line starts fresh: its first bar always shows the chord, never "–"
      let prev = null;
      const row = [];
      for (const bar of line.bars) {
        const chords = bar.chords || [];
        if (!chords.length || (chords.length === 1 && chords[0] === 'N')) {
          row.push(' ');
          prev = null;
          continue;
        }
        const names = chords.map((c) => chordName(c, semitones));
        let dash = false;
        if (prev) {
          if (prev.length === names.length && prev.every((x, k) => x === names[k])) dash = true;
          else if (names.length === 1 && prev[prev.length - 1] === names[0]) dash = true;
        }
        row.push(dash ? '–' : names.join(' '));
        prev = names;
      }
      while (row.length < barsPerLine) row.push(' ');
      lines.push('| ' + row.join(' | ') + ' |');
    }
    lines.push('');
  }
  return lines.join('\n').trimEnd();
}
