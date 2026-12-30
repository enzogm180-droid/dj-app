/**
 * Hilo aparte que escucha a rekordbox: aquí se hacen las cuentas pesadas para
 * que ni la pantalla ni el sonido se atasquen.
 */
import { beatsFromEnvelope } from './bpm';
import { EnergyMeter, FPS, matchSong, type Envelopes } from './song-match';

export type ToListener =
  | { type: 'sound'; samples: Float32Array; end: number }
  | { type: 'song'; key: number; samples: Float32Array; sampleRate: number }
  | { type: 'analyse'; key: number | null; sampleRate: number; knownBpm: number | null }
  | { type: 'reset' };

export interface Heard {
  /** Segundos seguidos que llevamos escuchando. */
  seconds: number;
  beats: { bpm: number; beatAt: number } | null;
  match: { key: number; at: number; position: number; rate: number; doubtful: boolean } | null;
}

/** Lo máximo que recordamos: 90 s. */
const MEMORY = 90 * FPS;
let meter: EnergyMeter | null = null;
let heardEnd = 0; // hasta dónde hemos escuchado (en muestras del reloj de audio)
let pending: Float32Array[] = [];
let song: { key: number; env: Envelopes } | null = null;

self.onmessage = ({ data }: MessageEvent<ToListener>) => {
  if (data.type === 'reset') {
    meter = null;
    pending = [];
  } else if (data.type === 'sound') {
    if (data.end - data.samples.length !== heardEnd) {
      meter = null; // hubo un hueco: empezamos de cero
      pending = [];
    }
    heardEnd = data.end;
    pending.push(data.samples);
  } else if (data.type === 'song') {
    const m = new EnergyMeter(data.sampleRate);
    m.push(data.samples);
    song = { key: data.key, env: m.envelopes() };
  } else {
    self.postMessage(analyse(data.key, data.sampleRate, data.knownBpm));
  }
};

let heardSamples = 0;

function analyse(key: number | null, sampleRate: number, knownBpm: number | null): Heard {
  if (!meter) {
    meter = new EnergyMeter(sampleRate);
    heardSamples = 0;
  }
  for (const p of pending) {
    meter.push(p);
    heardSamples += p.length;
  }
  pending = [];
  const extra = meter.frames[0].length - MEMORY;
  if (extra > 0) meter.drop(extra);

  const env = meter.envelopes();
  const frames = env.envelope.length;
  const seconds = frames / FPS;
  // Momento (reloj de audio) en que acaba el último trocito completo.
  const hop = Math.round(sampleRate / FPS);
  const end = (heardEnd - (heardSamples % hop)) / sampleRate;
  if (seconds < 8) return { seconds, beats: null, match: null };

  const found = song && song.key === key ? matchSong(env, song.env) : null;
  let beats: Heard['beats'] = null;
  if (knownBpm || seconds >= 12) {
    // Los golpes, con lo más reciente; el BPM, con todo lo que tenemos.
    const bpm = knownBpm ?? beatsFromEnvelope(env.envelope, env.kick)?.bpm;
    const recent = meter.envelopes(20 * FPS);
    const grid = bpm ? beatsFromEnvelope(recent.envelope, recent.kick, bpm) : null;
    if (grid) beats = { bpm: grid.bpm, beatAt: end - recent.kick.length / FPS + grid.firstBeat };
  }
  return {
    seconds,
    beats,
    match: found && { key: song!.key, at: end, position: found.position, rate: found.rate, doubtful: found.doubtful },
  };
}
