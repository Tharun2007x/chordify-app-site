const NOTE_INDEX = { C: 0, 'C#': 1, Db: 1, D: 2, 'D#': 3, Eb: 3, E: 4, F: 5, 'F#': 6, Gb: 6, G: 7, 'G#': 8, Ab: 8, A: 9, 'A#': 10, Bb: 10, B: 11 };
// display names: C#, Eb, F#, Ab, Bb (no Db / Gb / D# / G# / A#)
const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];

// Literal colours (not CSS vars): Safari/WebKit does not resolve var() inside
// SVG presentation attributes, which left iPhone/iPad diagrams blank.
const C = {
  accent: '#dc2626',
  amber: '#f59e0b',
  amberInk: '#3d2200',
  ink: '#141127',
  ink2: '#3b3552',
  stage: '#17132b',
  muted: '#a8a3c0',
  pianoWhite: '#fffdf8',
  white: '#ffffff',
};

const dbCache = {};

async function loadDb(name) {
  if (!dbCache[name]) {
    dbCache[name] = fetch(`assets/chords/${name}.json`).then((r) => r.json());
  }
  return dbCache[name];
}

export async function loadDiagramDb(kind) {
  if (kind === 'piano') return null;
  return loadDb(kind);
}

export function transposeLabel(label, semitones) {
  if (!label || label === 'N' || label === 'X') return label;
  const colon = label.indexOf(':');
  const root = colon >= 0 ? label.slice(0, colon) : label;
  const quality = colon >= 0 ? label.slice(colon + 1) : 'maj';
  const base = NOTE_INDEX[root];
  if (base === undefined) return label;
  const shifted = NOTE_NAMES[(base + semitones + 12) % 12];
  return quality === 'maj' ? shifted : `${shifted}:${quality}`;
}

const SUFFIX_MAP = {
  maj: 'major', min: 'minor', dim: 'dim', aug: 'aug', min6: 'm6', maj6: '6',
  min7: 'm7', minmaj7: 'mmaj7', maj7: 'maj7', '7': '7', dim7: 'dim7',
  hdim7: 'm7b5', sus2: 'sus2', sus4: 'sus4',
};

// The guitar db spells its keys Csharp / Fsharp; the ukulele db uses Db / Gb.
const ENHARMONIC = {
  'C#': ['Db', 'Csharp'], Db: ['C#', 'Csharp'], 'D#': ['Eb'], Eb: ['D#'],
  'F#': ['Gb', 'Fsharp'], Gb: ['F#', 'Fsharp'], 'G#': ['Ab'], Ab: ['G#'],
  'A#': ['Bb'], Bb: ['A#'],
};

const dbKey = (db, root) => {
  if (root in db.chords) return root;
  for (const alt of ENHARMONIC[root] || []) if (alt in db.chords) return alt;
  return null;
};

/** Returns the chord-db entry { frets, fingers, baseFret, barres } or null. */
export function findGrip(db, label) {
  if (!db || !label || label === 'N' || label === 'X') return null;
  const colon = label.indexOf(':');
  const root = colon >= 0 ? label.slice(0, colon) : label;
  const quality = colon >= 0 ? label.slice(colon + 1) : 'maj';
  const suffix = SUFFIX_MAP[quality];
  if (!suffix) return null;
  const key = dbKey(db, root);
  if (!key) return null;
  const list = db.chords[key];
  if (!list) return null;
  const entry = list.find((c) => c.suffix === suffix);
  if (!entry || !entry.positions || !entry.positions.length) return null;
  return { ...entry.positions[0], strings: db.main.strings };
}

/** Render a vertical fretboard diagram as an SVG string. */
export function gripSvg(db, label) {
  const grip = findGrip(db, label);
  if (!grip) return '';
  const n = grip.strings;
  const frets = grip.frets;
  const fingers = grip.fingers || [];
  const BASE = grip.baseFret || 1;
  const top = BASE <= 1 ? 1 : BASE;
  const maxFret = Math.max(...frets.filter((f) => f > 0), top + 3);
  const rows = Math.min(5, maxFret - top + 1);
  const W = 60;
  const H = 84;
  const padL = 12;
  const padT = 16;
  const gap = (W - padL * 2) / (n - 1);
  const rowH = (H - padT - 8) / rows;
  let s = `<svg viewBox="0 0 ${W} ${H}" class="grip" xmlns="http://www.w3.org/2000/svg">`;
  for (let i = 0; i < n; i++) {
    const x = padL + i * gap;
    s += `<line x1="${x}" y1="${padT}" x2="${x}" y2="${H - 6}" stroke="currentColor" stroke-width="1"/>`;
  }
  for (let r = 0; r <= rows; r++) {
    const y = padT + r * rowH;
    s += `<line x1="${padL}" y1="${y}" x2="${W - padL}" y2="${y}" stroke="currentColor" stroke-width="${r === 0 && top === 1 ? 2.4 : 1}"/>`;
  }
  if (top > 1) s += `<text x="2" y="${padT + rowH - 2}" font-size="8" fill="currentColor">${top}</text>`;
  for (let i = 0; i < n; i++) {
    const f = frets[i];
    const x = padL + i * gap;
    if (f === -1) {
      s += `<text x="${x}" y="10" font-size="8" text-anchor="middle" fill="currentColor">×</text>`;
    } else if (f === 0) {
      s += `<circle cx="${x}" cy="8" r="3" fill="none" stroke="currentColor" stroke-width="1.2"/>`;
    } else {
      const rel = f - top;
      if (rel < 0 || rel >= rows) continue;
      const cy = padT + rel * rowH + rowH / 2;
      s += `<circle cx="${x}" cy="${cy}" r="${Math.min(7, gap * 0.42)}" fill="currentColor"/>`;
      if (fingers[i] > 0) s += `<text x="${x}" y="${cy + 3}" font-size="8" text-anchor="middle" fill="${C.stage}">${fingers[i]}</text>`;
    }
  }
  s += '</svg>';
  return s;
}

/** Single-octave piano keyboard (C–B) with the chord tones lit and note names on keys. */
export function pianoSvg(label) {
  const lab = label;
  if (!lab || lab === 'N' || lab === 'X') return '';
  const colon = lab.indexOf(':');
  const root = colon >= 0 ? lab.slice(0, colon) : lab;
  const quality = colon >= 0 ? lab.slice(colon + 1) : 'maj';
  const base = NOTE_INDEX[root];
  if (base === undefined) return '';
  const intervals = {
    maj: [0, 4, 7], min: [0, 3, 7], dim: [0, 3, 6], aug: [0, 4, 8],
    min6: [0, 3, 7, 9], maj6: [0, 4, 7, 9], min7: [0, 3, 7, 10], minmaj7: [0, 3, 7, 11],
    maj7: [0, 4, 7, 11], '7': [0, 4, 7, 10], dim7: [0, 3, 6, 9], hdim7: [0, 3, 6, 10],
    sus2: [0, 2, 7], sus4: [0, 5, 7],
  }[quality] || [0, 4, 7];

  const rootPc = base % 12;
  const tones = new Set();
  for (const iv of intervals) tones.add((base + iv) % 12);

  const whitePcs = [0, 2, 4, 5, 7, 9, 11];
  const blackAfter = { 0: 1, 2: 3, 5: 6, 7: 8, 9: 10 };
  const W = 364;
  const H = 136;
  const whiteW = W / 7;
  const nbW = whiteW * 0.6;
  let s = `<svg viewBox="0 0 ${W} ${H}" class="piano" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${label}">`;

  // white keys (one octave)
  for (let i = 0; i < 7; i++) {
    const pc = whitePcs[i];
    const isRoot = pc === rootPc;
    const on = tones.has(pc);
    const fill = isRoot ? C.accent : on ? C.amber : C.pianoWhite;
    const textFill = isRoot ? C.white : on ? C.amberInk : C.ink2;
    const x = i * whiteW;
    s += `<rect x="${x + 1}" y="1" width="${whiteW - 2}" height="${H - 2}" rx="7" fill="${fill}" stroke="${C.stage}" stroke-width="1.4"/>`;
    s += `<text x="${x + whiteW / 2}" y="${H - 13}" text-anchor="middle" font-size="14" font-weight="700" fill="${textFill}">${NOTE_NAMES[pc]}</text>`;
    if (isRoot) s += `<text x="${x + whiteW / 2}" y="21" text-anchor="middle" font-size="10" font-weight="800" fill="${C.white}">R</text>`;
  }

  // black keys
  for (let i = 0; i < 7; i++) {
    const pc = whitePcs[i];
    const black = blackAfter[pc];
    if (black === undefined || i === 6) continue;
    const isRoot = black === rootPc;
    const on = tones.has(black);
    const fill = isRoot ? C.accent : on ? C.amber : C.stage;
    const textFill = isRoot ? C.white : on ? C.amberInk : C.muted;
    const bx = (i + 1) * whiteW - nbW / 2;
    s += `<rect x="${bx}" y="1" width="${nbW}" height="${H * 0.58}" rx="5" fill="${fill}" stroke="${C.stage}" stroke-width="1.2"/>`;
    s += `<text x="${bx + nbW / 2}" y="${H * 0.58 - 9}" text-anchor="middle" font-size="10" font-weight="700" fill="${textFill}">${NOTE_NAMES[black]}</text>`;
  }
  s += '</svg>';
  return s;
}
