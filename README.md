# ChordFinder

Browser-only chord app (a Chordify-style mini app). Search YouTube or upload an audio file,
get chords laid out on a bar/beat grid that follows playback — guitar/ukulele/piano diagrams,
transpose, time signature, JSON export. No backend, no API keys, no cost.

## How it works

```
search (Invidious API) or upload
  -> audio download (Invidious companion proxy) or local file
  -> Web Audio decode -> mono 22050 Hz + 44100 Hz
  -> recursive CQT (librosa-equivalent, plain JS)
  -> chordnet.onnx (ChordMini 2E1D, 170 chords) via onnxruntime-web (wasm)
  -> 9-frame smoothing + rare-quality prior + Viterbi (170 states) -> emissions
  -> beat tracker (madmom port, plain JS, 2.7 MB): beats, BPM, meter 3/4/4/4/6, downbeat
  -> beat-synchronous Viterbi over the beat grid -> chords change on beat lines
  -> beat grid -> chord cells per beat, grouped into bars
  -> UI: current chord + diagram, beat pulse, bar/beat grid (auto-follow scroll), BPM,
     transpose, instrument, time signature override, favourites, export
```

Beat tracking runs in a Web Worker (`src/beat-worker.js`) so the page stays responsive
(~45 s for a 4-minute song on CPU).

- **Time signature is detected automatically** (3/4, 4/4 or 6/8) from the downbeat model and
  a run-length vote across 6 s windows. The dropdown shows `Auto — 4/4 detected`, and you can
  override it by hand (the bars re-lay out immediately).
- **Favourites** (IndexedDB): press the ☆ button on the result page. The chord analysis, beat
  grid and (when under 25 MB) the audio are saved in the browser, so a favourite reopens
  instantly with no download — even offline. Files with large/no audio re-download from
  YouTube on open.
- **Smooth playback**: audio time is read every animation frame, the current cell/cell glow,
  beat pulse pips and the grid scroll (lerped) follow playback. Scrolling the grid by hand
  pauses auto-follow; press **◎ Follow** (or play) to resume.
- **Chord sheet** (`📄 Chord sheet`): **4 bars per line**. Each bar shows one chord, or two
  when the chord changes on the half-bar (`| G Em | C D | G Em | C D |`), `–` = same chord
  list as the bar before; every line starts with a real chord. Sections: lines that repeat
  back-to-back are merged into one phrase section, a pattern that comes back later is named
  Verse / Chorus / Bridge (1, 2, …), single-use blocks are grouped 4 lines at a time. Bar
  origin is re-checked against the chord flow (half-bar changes + repeated 4-bar phrases);
  pickup (partial) and silence bars at the start/end are dropped.
- **Export** (`Export sheet`): popup to choose **Print / Save as PDF**, **PNG image** (A4), or
  **Copy text**. Header shows song title, artist, tempo, detected key and transpose; footer
  is `© Tharun Prabashwara`.
- **Audio transpose**: Transpose ± shifts the playing audio too (SoundTouch AudioWorklet,
  `src/player.js`), so you can play along in any key. At transpose 0 the element is routed
  straight out (no worklet in the path); when a transpose is active the ~133 ms worklet
  latency is subtracted from the playback clock so the chords stay in sync.
- **Note names** are written `C#, Eb, F#, Ab, Bb` (never Db, Gb, D#, G#, A#).
- **Piano keyboard**: a full-width keyboard under the player with note names on the keys,
  the root marked `R` and every chord tone lit (root in accent red, others in amber). It is
  shown on phones too (guitar/ukulele grips are hidden on small screens).
- **Section jump**: buttons under the player (Intro · Chorus 1 · Bridge 2 · …) jump straight
  to that section's start.
- **Playback speed**: 0.5× / 0.75× / 1× / 1.25× / 1.5×. Pitch stays the same (the SoundTouch
  worklet compensates while a transpose is active; the browser's preservesPitch otherwise).
- **Palette**: musical red + warm amber on a cream background; touch targets ≥44 px on mobile.
- **Opening splash**: the brand mark pops in, then the name and credit rise, and it fades
  out (once per browser session; `?nosplash` skips it).
- **iPhone / iPad**: the whole chord pipeline (CQT + ONNX) runs in a Web Worker
  (`src/chord-worker.js`), so the page never freezes. `el.play()` is called synchronously
  inside the tap (iOS gesture rule) and the SoundTouch worklet loads in the background.
  SVG diagrams use literal colours (WebKit ignores `var()` in SVG presentation attributes).
- **Piano keyboard**: one octave (C–B), 7 white + 5 black keys with note names.
- **Auto-follow**: the grid scrolls to keep the active red cell centred (the scroll is
  rect-based so it works regardless of page scroll); scrolling by hand pauses it, press
  **◎ Follow** or play to resume.
- **PWA**: `manifest.webmanifest` + `sw.js` — installable on Android / iPhone home screen;
  app shell + heavy assets cached, app code is network-first (updates land immediately).

## Run it

```
powershell -ExecutionPolicy Bypass -File http.ps1 -Port 8765
```

Open http://127.0.0.1:8765/ in Chrome or Edge. Type a song name and pick a result, press
**Upload an audio file**, or **Try a demo**.

## Files

| Path | Purpose |
|---|---|
| `index.html`, `src/style.css` | UI + animations |
| `src/app.js` | flow: search/upload, decode, progress, rAF playback sync, grid, favourites |
| `src/yt.js` | YouTube search + audio download via Invidious |
| `src/beats.js`, `src/beat-worker.js` | beat/downbeat analysis, grid cleanup, meter voting |
| `src/chords.js` | CQT windows, ONNX run, smoothing, prior, Viterbi, beat-sync decode |
| `src/store.js` | IndexedDB favourites store |
| `src/cqt.js`, `src/fft.js`, `src/plan.js` | CQT feature extraction (matches librosa 0.11) |
| `src/diagrams.js` | guitar/ukulele fretboard SVG, piano keys SVG |
| `src/sheet.js` | chord sheet: bars, auto sections, key detection, `–` layout, origin alignment |
| `src/player.js` | SoundTouch AudioWorklet pitch shift (audio transpose) + plain fallback |
| `manifest.webmanifest`, `sw.js`, `assets/icons/` | PWA manifest, service worker, icons |
| `assets/soundtouch/` | SoundTouchJS AudioWorklet (MPL-2.0) |
| `src/diag.html` | self-test: `?mode=cqt` compares CQT with librosa reference, `?mode=model` runs a C-major triad |
| `assets/models/chordnet.onnx` + `cqt-plan.bin` + `config.json` | from [musetric/chordmini-onnx](https://huggingface.co/musetric/chordmini-onnx) (MIT) |
| `assets/models/beat/` | madmom beat/downbeat weights ported to JS by [BeatTrackerJS](https://github.com/mathigatti/BeatTrackerJS) (MIT / BSD) |
| `assets/beatjs/` | BeatTrackerJS runtime modules (MIT) |
| `assets/chords/` | guitar + ukulele chord shapes from `@tombatossals/chords-db` (MIT) |
| `assets/ort/` | onnxruntime-web 1.31.1 wasm bundle (MIT) |

## Notes / limits

- **YouTube** goes through a public Invidious instance + its companion audio proxy. These are
  community-run and can be slow or down; when they fail, use file upload. YouTube audio
  downloads are subject to YouTube's terms — fine for personal use.
- **CPU (wasm)** inference: chords ~10 s and beats ~45 s for a 4-minute song.
- Accuracy is "as good as the model": dense mixes and unusual harmony can produce wrong
  chords; the model was trained on instrumental stems. Rare qualities (dim, aug, 6th) get a
  small prior so they do not win by a hair. If the detected time signature sounds wrong, pick
  another one in the dropdown.
- Beat cells show the chord of each beat; bars are numbered from the detected downbeat.
- Deploy as a static site: total size ~34 MB (17 MB chord model + 15 MB wasm + 2.7 MB beat model).
