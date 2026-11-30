/** Original instrumental loop. Composition and synthesis are defined entirely here. */
const loopRate = 16_000;
const beat = 0.75;
const progression = [[45, 57, 60, 64], [41, 53, 57, 60], [48, 55, 60, 64], [43, 55, 59, 62]];
const relativeGain = 10 ** (-25 / 20);
const ceiling = 0.98;
let loop: Float32Array | undefined;

function instrumental() {
  if (loop) return loop;
  const notes = new Float32Array(loopRate * beat * progression.length * 4);
  const step = loopRate * beat;
  for (const [bar, chord] of progression.entries()) {
    for (const [index, note] of chord.entries()) {
      const frequency = 440 * 2 ** ((note - 69) / 12);
      const begin = (bar * 4 + index) * step;
      for (let i = 0; i < step; i++) {
        const t = i / loopRate;
        const attack = Math.min(1, t / 0.04);
        const release = Math.min(1, (beat - t) / 0.16);
        const envelope = attack * release * Math.exp(-2.8 * t);
        const phase = 2 * Math.PI * frequency * t;
        notes[begin + i] = envelope * (Math.sin(phase) + 0.21 * Math.sin(phase * 2));
      }
    }
  }
  let energy = 0;
  for (const value of notes) energy += value * value;
  const rms = Math.sqrt(energy / notes.length);
  for (let i = 0; i < notes.length; i++) notes[i] /= rms;
  return loop = notes;
}

/** Mix only the export buffer. Original samples and timeline remain untouched. */
export function createQuietBgm(sampleRate: number, durationSec: number) {
  const bed = instrumental();
  const ratio = loopRate / sampleRate;
  const smoothing = 1 - Math.exp(-1 / (0.12 * sampleRate));
  const fade = Math.min(1.5, durationSec / 2);
  let energy = 0;
  return (channels: Float32Array[], count: number, startFrame: number) => {
    for (let i = 0; i < count; i++) {
      const time = (startFrame + i) / sampleRate;
      const position = ((startFrame + i) * ratio) % bed.length;
      const index = Math.floor(position);
      let power = 0;
      let min = Infinity;
      let max = -Infinity;
      for (const channel of channels) {
        const voice = channel[i];
        power += voice * voice;
        min = Math.min(min, voice);
        max = Math.max(max, voice);
      }
      power /= channels.length;
      energy += (power - energy) * smoothing;
      const envelope = Math.max(0, Math.min(1, time / fade, (durationSec - time) / fade));
      const tone = bed[index] + (bed[(index + 1) % bed.length] - bed[index]) * (position - index);
      const music = tone * Math.sqrt(energy) * relativeGain * envelope;
      // Limit only the contribution of the music; peaks of the recording are preserved.
      const addition = Math.max(Math.min(0, -ceiling - min), Math.min(Math.max(0, ceiling - max), music));
      for (const channel of channels) channel[i] += addition;
    }
  };
}
