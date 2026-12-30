// Audio playback with live pitch shifting (transpose) using the SoundTouchJS
// AudioWorklet, plus playback speed. Falls back to the plain <audio> element
// when the worklet or AudioContext is unavailable.
//
// The worklet's WSOLA stretcher adds a fixed ~133 ms delay between the
// <audio> element's clock and what you hear. So at transpose 0 we route the
// element straight to the output (no worklet in the path, no delay), and while
// a transpose is active we expose `latency` so the UI can compensate.
//
// For speed: with the worklet in the path the source's playbackRate must equal
// the node's `playbackRate` param (the processor compensates pitch itself, so
// the element's own preservesPitch is turned off). Without the worklet the
// browser's native preservesPitch handles the tempo change.

import { SoundTouchNode } from '../assets/soundtouch/SoundTouchNode.js';

const PROCESSOR_URL = new URL('../assets/soundtouch/soundtouch-processor.js', import.meta.url).href;
const WORKLET_LATENCY = 0.133;

export class Player {
  constructor(audioEl) {
    this.el = audioEl;
    this.ctx = null;
    this.source = null;
    this.stNode = null;
    this.graphTried = false;
    this.graphOk = false;
    this.semitones = 0;
    this.speed = 1;
    this.routedWorklet = false;
  }

  get usingShift() {
    return this.graphOk && this.routedWorklet;
  }

  /** Seconds the heard audio lags behind el.currentTime (media time). */
  get latency() {
    return this.routedWorklet ? WORKLET_LATENCY * (this.el.playbackRate || 1) : 0;
  }

  /** Load a new source (blob URL). */
  load(src) {
    this.el.pause();
    this.el.src = src;
    this.el.load();
  }

  /** Build the Web Audio graph once. Must be called from a user gesture at least once to resume. */
  async _ensureGraph() {
    if (this.graphTried) return;
    this.graphTried = true;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      this.ctx = new Ctx();
      await SoundTouchNode.register(this.ctx, PROCESSOR_URL);
      this.source = this.ctx.createMediaElementSource(this.el);
      this.stNode = new SoundTouchNode({ context: this.ctx });
      this.graphOk = true;
      this.routedWorklet = null;
      this._applyRoute();
    } catch (e) {
      console.warn('audio worklet unavailable, using plain audio', e);
      this.graphOk = false;
      this.stNode = null;
    }
  }

  /** Route through the worklet only while a transpose is active. */
  _applyRoute() {
    if (!this.graphOk) {
      this.el.preservesPitch = true;
      this.el.playbackRate = this.speed;
      return;
    }
    const useWorklet = this.semitones % 12 !== 0;
    if (useWorklet !== this.routedWorklet) {
      try { this.source.disconnect(); } catch {}
      try { this.stNode.disconnect(); } catch {}
      if (useWorklet) {
        this.source.connect(this.stNode);
        this.stNode.connect(this.ctx.destination);
      } else {
        this.source.connect(this.ctx.destination);
      }
      this.routedWorklet = useWorklet;
    }
    // worklet in path: it compensates pitch for the element's playbackRate
    this.el.preservesPitch = !useWorklet;
    if (this.el.webkitPreservesPitch !== undefined) this.el.webkitPreservesPitch = !useWorklet;
    this.el.playbackRate = this.speed;
    if (this.stNode) {
      try {
        this.stNode.playbackRate.value = this.speed;
        this.stNode.pitchSemitones.value = this.semitones;
      } catch (e) { console.warn('pitch shift', e); }
    }
  }

  /** Apply transpose in semitones to the playing audio (0 = original). */
  setSemitones(semitones) {
    this.semitones = semitones;
    this._applyRoute();
  }

  /** Playback speed, e.g. 0.5, 0.75, 1, 1.25, 1.5 (pitch stays the same). */
  setSpeed(speed) {
    this.speed = Number(speed) || 1;
    this._applyRoute();
  }

  async play() {
    await this._ensureGraph();
    if (this.ctx && this.ctx.state === 'suspended') {
      try { await this.ctx.resume(); } catch {}
    }
    if (this.stNode) {
      try { this.stNode.playbackRate.value = this.speed; } catch {}
    }
    return this.el.play();
  }

  pause() { this.el.pause(); }
  get currentTime() { return this.el.currentTime || 0; }
  get duration() { return this.el.duration || 0; }
  get paused() { return this.el.paused; }
  seek(t) { try { this.el.currentTime = t; } catch {} }
}
