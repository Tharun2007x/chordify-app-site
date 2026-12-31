// Audio playback with live pitch shifting (transpose) using the SoundTouchJS
// AudioWorklet, plus playback speed.
//
// iOS Safari rules baked in:
//  - el.play() must be called SYNCHRONOUSLY inside the user gesture. The
//    Web Audio graph is built synchronously too (no awaits before play()).
//  - The worklet module is registered asynchronously afterwards; until it is
//    ready (or if it fails) the element goes straight to the destination.
//  - If the worklet graph can't be built, the element is reconnected to the
//    destination so audio is never silenced.
//
// The worklet's WSOLA stretcher adds a fixed ~133 ms delay between the
// <audio> element's clock and what you hear, so we expose `latency` while
// the worklet is in the path.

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
    this.workletTried = false;
    this.workletLoading = null;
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

  _resume() {
    if (this.ctx && this.ctx.state === 'suspended') {
      try { this.ctx.resume(); } catch {}
    }
  }

  /** Synchronous: create the context, source node and direct route. */
  _build() {
    if (this.graphTried) return;
    this.graphTried = true;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      this.ctx = new Ctx();
      this._resume();
      this.source = this.ctx.createMediaElementSource(this.el);
      this.source.connect(this.ctx.destination);
      this.graphOk = true;
      this.routedWorklet = false;
      this._applyPlayback();
      // Worklet (pitch shift) loads in the background; never blocks play().
      this._loadWorklet();
    } catch (e) {
      console.warn('audio graph unavailable, using plain audio', e);
      this.graphOk = false;
      this.source = null;
      this.stNode = null;
    }
  }

  /** Async: register the SoundTouch processor and create its node. */
  _loadWorklet() {
    if (this.workletTried || !this.ctx) return this.workletLoading;
    this.workletTried = true;
    this.workletLoading = (async () => {
      try {
        await SoundTouchNode.register(this.ctx, PROCESSOR_URL);
        this.stNode = new SoundTouchNode({ context: this.ctx });
        this.stNode.playbackRate.value = 1.0;
        this._applyRoute();
      } catch (e) {
        console.warn('audio worklet unavailable, using plain audio', e);
        this.stNode = null;
        this.routedWorklet = false;
      }
    })();
    return this.workletLoading;
  }

  /** Route through the worklet only while a transpose is active. */
  _applyRoute() {
    if (!this.graphOk || !this.ctx || !this.source) return;
    const wantWorklet = !!this.stNode && this.semitones % 12 !== 0;
    if (wantWorklet !== this.routedWorklet) {
      try { this.source.disconnect(); } catch {}
      if (wantWorklet) {
        try { this.stNode.disconnect(); } catch {}
        this.source.connect(this.stNode);
        this.stNode.connect(this.ctx.destination);
      } else {
        this.source.connect(this.ctx.destination);
      }
      this.routedWorklet = wantWorklet;
    }
    this._applyPlayback();
  }

  _applyPlayback() {
    // worklet in path: it compensates pitch for the element's playbackRate
    const native = !this.routedWorklet;
    try { this.el.preservesPitch = native; } catch {}
    try { this.el.webkitPreservesPitch = native; } catch {}
    try { this.el.mozPreservesPitch = native; } catch {}
    try { this.el.playbackRate = this.speed; } catch {}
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
    if (this.stNode) this._applyRoute();
  }

  /** Playback speed, e.g. 0.5, 0.75, 1, 1.25, 1.5 (pitch stays the same). */
  setSpeed(speed) {
    this.speed = Number(speed) || 1;
    this._applyPlayback();
    if (this.stNode) this._applyRoute();
  }

  /**
   * Start playback. el.play() is called synchronously (no await before it)
   * so iOS Safari keeps the user-gesture context.
   */
  play() {
    this._build();
    this._resume();
    let p;
    try {
      p = this.el.play();
    } catch (e) {
      return Promise.reject(e);
    }
    return p;
  }

  pause() { this.el.pause(); }
  get currentTime() { return this.el.currentTime || 0; }
  get duration() { return this.el.duration || 0; }
  get paused() { return this.el.paused; }
  seek(t) { try { this.el.currentTime = t; } catch {} }
}
