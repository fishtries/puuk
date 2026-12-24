// Short instrumental sketches generated locally. Keep a single HTMLAudioElement
// for native seeking, speed, volume and media events across screen changes.
export const duration = (id) => (64 * 60) / (88 + id * 4);

export function sketch(id) {
  return URL.createObjectURL(renderSketch(id));
}

export function renderSketch(id) {
  const rate = 22050;
  const beat = duration(id) / 64;
  const length = Math.round(duration(id) * rate);
  const bytes = new ArrayBuffer(44 + length * 2);
  const view = new DataView(bytes);
  const tag = (i, s) => [...s].forEach((c, j) => view.setUint8(i + j, c.charCodeAt(0)));
  tag(0, 'RIFF');
  view.setUint32(4, bytes.byteLength - 8, true);
  tag(8, 'WAVEfmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, length * 2, true);
  const mix = new Float32Array(length);
  const key = 48 + ((id * 5) % 12);
  const degrees = [0, 2, 3, 5, 7, 8, 10, 12, 14, 15, 17, 19, 20, 22];
  // Repeated bars share exactly the same note envelopes.
  const notes = new Map();
  function note(start, degree, octave, gain, decay) {
    const voice = [degree, octave, gain, decay].join('/');
    let samples = notes.get(voice);
    if (!samples) {
      const freq = 440 * 2 ** ((key + degrees[degree] + octave * 12 - 69) / 12);
      samples = new Float64Array(Math.ceil(rate * decay * 5));
      for (let i = 0; i < samples.length; i++) {
        const t = i / rate;
        const p = t * freq * 2 * Math.PI;
        samples[i] =
          gain *
          Math.min(t * 70, 1) *
          Math.exp(-t / decay) *
          (Math.sin(p) + 0.24 * Math.sin(2.003 * p) + 0.13 * Math.sin(0.998 * p));
      }
      notes.set(voice, samples);
    }
    const offset = Math.round(start * beat * rate);
    const count = Math.min(samples.length, length - offset);
    for (let i = 0; i < count; i++) mix[offset + i] += samples[i];
  }
  for (let bar = 0; bar < 16; bar++) {
    const root = [
      [0, 5, 2, 6],
      [5, 3, 0, 4],
      [2, 6, 0, 5],
    ][id % 3][bar % 4];
    const start = bar * 4;
    for (const n of [0, 2, 4, 6]) note(start + n * 0.02, root + n, 0, 0.063, 0.85);
    note(start, root, -2, 0.23, 0.6);
    note(start + 2.5, root, -2, 0.15, 0.32);
    for (const step of [0, 1.5, 2, 3.5]) {
      const d = root + [0, 4, 2, 6][(step * 2 + bar + id) % 4];
      note(start + step, d, 1, 0.077, 0.23);
      note(start + step + 0.75, d, 1, 0.026, 0.2);
    }
    for (let j = 0; j < 8; j++) {
      const offset = Math.round((start + j / 2) * rate * beat);
      for (let i = 0; i < rate * 0.22; i++) {
        const t = i / rate;
        if (j % 4 === 0)
          mix[offset + i] += 0.31 * Math.sin(310 * t + 7 * (1 - Math.exp(-40 * t))) * Math.exp(-19 * t);
        mix[offset + i] +=
          (Math.random() - 0.5) * (j % 4 === 2 ? 0.13 : 0.044) * Math.exp(-t * (j % 4 === 2 ? 25 : 115));
      }
    }
  }
  mix.forEach((v, i) =>
    view.setInt16(44 + 2 * i, Math.tanh(v) * Math.min(1, ((length - i) / rate) * 2) * 32767, true),
  );
  return new Blob([bytes], { type: 'audio/wav' });
}
