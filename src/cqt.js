import { fftR2C, FFT_SIZE, SPECTRUM_STRIDE } from './fft.js';

const tick = () => new Promise((r) => setTimeout(r, 0));

function downsample(input, inputCount, half, tapCount, delay, gain) {
  const outputCount = Math.ceil(inputCount / 2);
  const output = new Float32Array(outputCount);
  for (let o = 0; o < outputCount; o++) {
    const center = 2 * o;
    let sum = 0;
    for (let t = 0; t < tapCount; t++) {
      const src = center + t - delay;
      if (src < 0 || src >= inputCount) continue;
      const d = t > delay ? t - delay : delay - t;
      sum += input[src] * half[d];
    }
    output[o] = sum * gain;
  }
  return output;
}

export async function computeCqt(pcm, plan, onProgress) {
  const { config, octaves, downsample: ds } = plan;
  const sampleCount = pcm.length;
  const levelCount = plan.earlyDownsampleCount + octaves.length - 1;
  const levels = [];
  let cur = pcm;
  let curCount = sampleCount;
  for (let level = 0; level < levelCount; level++) {
    cur = downsample(cur, curCount, ds.halfCoefficients, ds.tapCount, ds.delay, ds.gain);
    curCount = cur.length;
    levels.push(cur);
    if (onProgress) onProgress('CQT downsample', (level + 1) / levelCount * 0.2);
    await tick();
  }

  const frameCount = (() => {
    let min = Infinity;
    for (const octave of octaves) {
      const n = levels[plan.earlyDownsampleCount + octave.index - 1].length;
      min = Math.min(min, 1 + Math.floor(n / octave.hopLength));
    }
    return min;
  })();

  const features = new Float32Array(frameCount * config.nBins);
  const wave = new Float32Array(FFT_SIZE);
  const spectrum = new Float32Array(SPECTRUM_STRIDE);

  for (let oi = 0; oi < octaves.length; oi++) {
    const octave = octaves[oi];
    const src = levels[plan.earlyDownsampleCount + octave.index - 1];
    const srcCount = src.length;
    const hop = octave.hopLength;
    const half = FFT_SIZE / 2;
    const { binStart, binCount } = octave;
    const rowOffsets = plan.rowOffsets;

    for (let f = 0; f < frameCount; f++) {
      if ((f & 255) === 255) await tick();
      const base = f * hop - half;
      for (let j = 0; j < FFT_SIZE; j++) {
        const idx = base + j;
        wave[j] = idx >= 0 && idx < srcCount ? src[idx] : 0;
      }
      fftR2C(wave, 0, FFT_SIZE, spectrum, 0);

      const outBase = f * config.nBins;
      for (let local = 0; local < binCount; local++) {
        const g = binStart + local;
        const c0 = rowOffsets[g];
        const c1 = rowOffsets[g + 1];
        let sx = 0;
        let sy = 0;
        for (let c = c0; c < c1; c++) {
          const k = plan.fftBins[c];
          const cr = plan.coefficients[2 * c];
          const ci = plan.coefficients[2 * c + 1];
          const sr = spectrum[2 * k];
          const si = spectrum[2 * k + 1];
          sx += cr * sr - ci * si;
          sy += cr * si + ci * sr;
        }
        const mag = Math.sqrt(sx * sx + sy * sy);
        features[outBase + g] = Math.log(mag + 1e-6);
      }
    }
    if (onProgress) onProgress('CQT octave ' + oi, 0.2 + 0.8 * ((oi + 1) / octaves.length));
    await tick();
  }
  return { frameCount, features };
}
