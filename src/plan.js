const MAGIC = 0x5451434d;
const HEADER_BYTES = 128;
const OCTAVE_BYTES = 32;

export function decodePlan(bytes) {
  const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const dv = new DataView(buf);
  if (dv.getUint32(0, true) !== MAGIC) throw new Error('bad CQT plan magic');
  if (dv.getUint32(8, true) !== HEADER_BYTES) throw new Error('bad CQT plan header');

  const outputKind = dv.getUint32(12, true);
  const config = {
    sampleRate: dv.getFloat64(16, true),
    hopLength: dv.getUint32(24, true),
    nBins: dv.getUint32(28, true),
    binsPerOctave: dv.getUint32(32, true),
    fmin: dv.getFloat64(40, true),
    output: outputKind === 0 ? 'magnitude' : 'logMagnitude',
  };
  const earlyDownsampleCount = dv.getUint32(36, true);
  const octaveCount = dv.getUint32(48, true);
  const tapCount = dv.getUint32(52, true);
  const coefficientCount = dv.getUint32(56, true);
  const generatorByteLength = dv.getUint32(64, true);
  const generatorOffset = dv.getUint32(68, true);
  const octavesOffset = dv.getUint32(72, true);
  const rowOffsetsOffset = dv.getUint32(76, true);
  const fftBinsOffset = dv.getUint32(80, true);
  const coefficientsOffset = dv.getUint32(84, true);
  const binLengthsOffset = dv.getUint32(88, true);
  const downsampleOffset = dv.getUint32(92, true);
  const halfCoefficientCount = (tapCount + 1) / 2;

  const octaves = [];
  for (let i = 0; i < octaveCount; i++) {
    const b = octavesOffset + i * OCTAVE_BYTES;
    octaves.push({
      index: dv.getUint32(b, true),
      sampleRate: dv.getFloat64(b + 4, true),
      hopLength: dv.getUint32(b + 12, true),
      fftSize: dv.getUint32(b + 16, true),
      binStart: dv.getUint32(b + 20, true),
      binCount: dv.getUint32(b + 24, true),
    });
  }

  let generator = '';
  for (let i = 0; i < generatorByteLength; i++) generator += String.fromCharCode(bytes[generatorOffset + i]);

  return {
    config,
    earlyDownsampleCount,
    octaves,
    rowOffsets: new Uint32Array(buf, rowOffsetsOffset, config.nBins + 1),
    fftBins: new Uint32Array(buf, fftBinsOffset, coefficientCount),
    coefficients: new Float32Array(buf, coefficientsOffset, coefficientCount * 2),
    binLengths: new Float32Array(buf, binLengthsOffset, config.nBins),
    downsample: {
      tapCount,
      halfCoefficients: new Float32Array(buf, downsampleOffset, halfCoefficientCount),
      gain: Math.SQRT2,
      delay: (tapCount - 1) / 2,
    },
    generator,
  };
}

export function getDownsampledSampleCount(n) {
  return Math.ceil(n / 2);
}

export function getCqtFrameCount(sampleCount, plan) {
  const octaveSamples = (octaveIndex) => {
    let n = sampleCount;
    for (let i = 0; i < plan.earlyDownsampleCount + octaveIndex; i++) n = getDownsampledSampleCount(n);
    return n;
  };
  let count = Infinity;
  for (const octave of plan.octaves) {
    const frames = 1 + Math.floor(octaveSamples(octave.index) / octave.hopLength);
    if (frames < count) count = frames;
  }
  return count;
}
