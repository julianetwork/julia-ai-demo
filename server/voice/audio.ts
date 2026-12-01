/**
 * Small audio helpers for bridging the phone line (8 kHz µ-law) and
 * speech-to-speech models (16 kHz PCM in, 24 kHz PCM out). All PCM is
 * 16-bit little-endian mono.
 */

const BIAS = 0x84;
const CLIP = 32635;

/** G.711 µ-law byte → 16-bit linear sample. */
export function mulawToLinear(u: number): number {
  u = ~u & 0xff;
  const t = (((u & 0x0f) << 3) + BIAS) << ((u & 0x70) >> 4);
  return u & 0x80 ? BIAS - t : t - BIAS;
}

/** 16-bit linear sample → G.711 µ-law byte. */
export function linearToMulaw(sample: number): number {
  const sign = sample < 0 ? 0x80 : 0;
  let s = Math.min(Math.abs(sample), CLIP) + BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; mask >>= 1) exponent--;
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

export function pcmToSamples(buf: Buffer): Int16Array {
  const out = new Int16Array(Math.floor(buf.length / 2));
  for (let i = 0; i < out.length; i++) out[i] = buf.readInt16LE(i * 2);
  return out;
}

export function samplesToPcm(samples: Int16Array): Buffer {
  const out = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) out.writeInt16LE(samples[i], i * 2);
  return out;
}

/**
 * Linear-interpolation resampler. When downsampling it averages the input
 * samples each output sample covers (a simple low-pass), which keeps 24 kHz →
 * 8 kHz speech clear on the phone instead of aliased.
 */
export function resample(input: Int16Array, from: number, to: number): Int16Array {
  if (from === to || input.length === 0) return input;
  const ratio = from / to;
  const out = new Int16Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const pos = i * ratio;
    if (ratio > 1) {
      const start = Math.floor(pos);
      const end = Math.min(input.length, Math.floor(pos + ratio));
      let sum = 0;
      for (let j = start; j < end; j++) sum += input[j];
      out[i] = Math.round(sum / Math.max(1, end - start));
    } else {
      const j = Math.floor(pos);
      const f = pos - j;
      const a = input[j];
      const b = input[Math.min(j + 1, input.length - 1)];
      out[i] = Math.round(a + (b - a) * f);
    }
  }
  return out;
}

export function mulawToPcm16k(mulaw: Buffer): Buffer {
  const pcm8 = new Int16Array(mulaw.length);
  for (let i = 0; i < mulaw.length; i++) pcm8[i] = mulawToLinear(mulaw[i]);
  return samplesToPcm(resample(pcm8, 8000, 16000));
}

export function pcm24kToMulaw(pcm: Buffer): Buffer {
  const s8 = resample(pcmToSamples(pcm), 24000, 8000);
  const out = Buffer.alloc(s8.length);
  for (let i = 0; i < s8.length; i++) out[i] = linearToMulaw(s8[i]);
  return out;
}
