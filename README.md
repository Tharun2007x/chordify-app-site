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
