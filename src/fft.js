export const FFT_SIZE = 512;
export const SPECTRUM_STRIDE = FFT_SIZE + 2;

const cosT = new Float64Array(FFT_SIZE / 2);
const sinT = new Float64Array(FFT_SIZE / 2);
for (let i = 0; i < FFT_SIZE / 2; i++) {
  cosT[i] = Math.cos((2 * Math.PI * i) / FFT_SIZE);
  sinT[i] = Math.sin((2 * Math.PI * i) / FFT_SIZE);
}

const re = new Float64Array(FFT_SIZE);
const im = new Float64Array(FFT_SIZE);
const bitrev = new Uint16Array(FFT_SIZE);
for (let i = 0; i < FFT_SIZE; i++) {
  let r = 0;
  for (let b = 0; b < 9; b++) r |= ((i >> b) & 1) << (8 - b);
  bitrev[i] = r;
}

export function fftR2C(input, inputOffset, inputCount, out, outOffset) {
  for (let i = 0; i < FFT_SIZE; i++) {
    const j = bitrev[i];
    const v = i < inputCount ? input[inputOffset + i] : 0;
    re[j] = v;
    im[j] = 0;
  }
  for (let size = 2; size <= FFT_SIZE; size <<= 1) {
    const half = size >> 1;
    const step = FFT_SIZE / size;
    for (let start = 0; start < FFT_SIZE; start += size) {
      for (let k = 0; k < half; k++) {
        const a = start + k;
        const b = a + half;
        const wr = cosT[k * step];
        const wi = -sinT[k * step];
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
  for (let k = 0; k <= FFT_SIZE / 2; k++) {
    out[outOffset + 2 * k] = re[k];
    out[outOffset + 2 * k + 1] = im[k];
  }
}
