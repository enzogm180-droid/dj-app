/**
 * ESCUCHAR A REKORDBOX: ¿a qué ritmo va? ¿Es LA MISMA canción que está cargada
 * en Stemzo? ¿Y por qué segundo va?
 *
 * No comparamos el sonido tal cual (rekordbox puede llevarla más rápida, con
 * otro volumen o con ecualizador), sino el "dibujo de sus golpes": en qué
 * momentos sube la energía, por separado en graves, medios y agudos.
 *
 *  1. Con los últimos 12 s buscamos por TODA la canción y a muchas velocidades.
 *  2. Muchas canciones repiten la misma base: salen varios sitios que encajan.
 *     Entre ellos decide todo lo que llevamos escuchado (hasta 90 s).
 *
 * Son muchas cuentas: se hacen en un hilo aparte (ver listen-worker.ts).
 */
import { peaksOnly } from './bpm';

export const FPS = 100; // trocitos de 10 ms, como en bpm.ts
/**
 * Parecido mínimo (de 0 a 1), con todo lo escuchado, para dar por hecho que es la
 * misma canción. Si además hay otra parte casi igual, pedimos más.
 * Medido con canciones de la biblioteca: la correcta suele dar entre 0,70 y 0,96.
 */
export const MIN_SCORE = 0.7;
const MIN_SCORE_DOUBTFUL = 0.78;
/** Con menos segundos escuchados es fácil confundirse: canciones con la misma base, trozos repetidos… */
export const MIN_SECONDS = 20;
/** rekordbox puede llevar la canción hasta un 10 % más lenta o más rápida. */
const MAX_CHANGE = 0.1;

export interface SongMatch {
  /** Segundo de la canción por el que iba rekordbox al ACABAR el trozo escuchado. */
  position: number;
  /** Velocidad de rekordbox respecto a la canción original (1 = igual). */
  rate: number;
  /** Parecido, de 0 a 1. */
  score: number;
  /** Otra parte de la canción encaja casi igual de bien: podríamos equivocarnos de trozo. */
  doubtful: boolean;
}

export interface Envelopes {
  /** Todos los golpes (para el BPM y la primera búsqueda). */
  envelope: Float32Array;
  /** Solo el bombo (para saber dónde cae el golpe). */
  kick: Float32Array;
  /** Graves, medios y agudos por separado. */
  bands: Float32Array[];
}

/** Va midiendo la energía de cada trocito de 10 ms, según llega el sonido. */
export class EnergyMeter {
  /** Por trocito: total, graves, bombo, medios, agudos. */
  readonly frames: number[][] = [[], [], [], [], []];
  private readonly hop: number;
  private readonly alphas: number[];
  private readonly state = [0, 0, 0, 0];
  private sums = [0, 0, 0, 0, 0];
  private count = 0;

  constructor(sampleRate: number) {
    this.hop = Math.round(sampleRate / FPS);
    this.alphas = [150, 120, 2000].map((hz) => 1 - Math.exp((-2 * Math.PI * hz) / sampleRate));
  }

  push(samples: Float32Array): void {
    const [a150, a120, a2000] = this.alphas;
    let [low, k1, k2, body] = this.state;
    let [s0, s1, s2, s3, s4] = this.sums;
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i];
      low += a150 * (v - low);
      k1 += a120 * (v - k1);
      k2 += a120 * (k1 - k2);
      body += a2000 * (v - body);
      const mid = body - low;
      const high = v - body;
      s0 += v * v;
      s1 += low * low;
      s2 += k2 * k2;
      s3 += mid * mid;
      s4 += high * high;
      if (++this.count === this.hop) {
        [s0, s1, s2, s3, s4].forEach((s, n) => this.frames[n].push(Math.log1p(1000 * (s / this.hop))));
        s0 = s1 = s2 = s3 = s4 = 0;
        this.count = 0;
      }
    }
    this.state.splice(0, 4, low, k1, k2, body);
    this.sums = [s0, s1, s2, s3, s4];
  }

  /** Olvida los `n` trocitos más viejos. */
  drop(n: number): void {
    for (const f of this.frames) f.splice(0, n);
  }

  /** Los últimos `count` trocitos, convertidos en "dibujo de golpes" (solo las subidas de energía). */
  envelopes(count = Infinity): Envelopes {
    const rises = this.frames.map((all) => {
      const f = all.slice(-count);
      return Float32Array.from(f, (v, i) => (i ? Math.max(0, v - f[i - 1]) : 0));
    });
    const [full, low, kick, mid, high] = rises;
    return {
      envelope: peaksOnly(full.map((v, i) => v + low[i])),
      kick: peaksOnly(kick),
      bands: [low, mid, high].map(peaksOnly),
    };
  }
}

/** Los últimos `count` trocitos de `heard`, estirados a la velocidad de la canción. El final queda al final. */
function stretchEnd(heard: Float32Array, count: number, rate: number): Float32Array {
  const last = heard.length - 1;
  const out = new Float32Array(Math.max(0, Math.floor((Math.min(count, heard.length) - 1) * rate)));
  for (let i = 0; i < out.length; i++) {
    const at = last - i / rate;
    const k = Math.floor(at);
    const t = at - k;
    out[out.length - 1 - i] = heard[k] * (1 - t) + (t ? heard[k + 1] * t : 0);
  }
  return out;
}

/** Parecido de `part` con la canción, si el final de `part` cae en el trocito `end`. */
function similarity(part: Float32Array, song: Float32Array, end: number): number {
  const from = end - part.length + 1;
  let ab = 0;
  let aa = 0;
  let bb = 0;
  // Si lo escuchado empieza antes que la canción, o sigue después, esa parte cuenta como distinta.
  for (let i = 0; i < part.length; i++) {
    const a = part[i];
    const b = song[from + i] ?? 0;
    ab += a * b;
    aa += a * a;
    bb += b * b;
  }
  return aa && bb ? ab / Math.sqrt(aa * bb) : 0;
}

/** Junta los trocitos de dos en dos (para buscar 4 veces más rápido). */
function halve(x: Float32Array): Float32Array {
  // Emparejamos desde el final, para que el final siga siendo el final.
  const out = new Float32Array(x.length >> 1);
  for (let i = 0; i < out.length; i++) {
    const at = x.length - 1 - 2 * i;
    out[out.length - 1 - i] = x[at] + x[at - 1];
  }
  return out;
}

interface Candidate {
  /** Trocito de la canción en el que cae el final de lo escuchado. */
  end: number;
  rate: number;
  score: number;
}

/** Paso 1: los sitios de la canción que mejor encajan con los últimos 12 s. */
function search(heard: Float32Array, song: Float32Array): Candidate[] {
  const h = halve(heard);
  const s = halve(song);
  const shift = song.length - 1 - 2 * (s.length - 1); // de trocitos dobles a normales
  const best = new Float32Array(s.length);
  const rates = new Float32Array(s.length);
  const squares = new Float64Array(s.length + 1);
  for (let i = 0; i < s.length; i++) squares[i + 1] = squares[i] + s[i] * s[i];
  for (let rate = 1 - MAX_CHANGE; rate <= 1 + MAX_CHANGE + 1e-9; rate += 0.0025) {
    const part = stretchEnd(h, 6 * FPS, rate);
    const n = part.length;
    let aa = 0;
    for (const v of part) aa += v * v;
    if (!aa) return [];
    for (let end = n - 1; end < s.length; end++) {
      const from = end - n + 1;
      let ab = 0;
      for (let i = 0; i < n; i++) ab += part[i] * s[from + i];
      const bb = squares[end + 1] - squares[from];
      const score = bb > 0 ? ab / Math.sqrt(aa * bb) : 0;
      if (score > best[end]) {
        best[end] = score;
        rates[end] = rate;
      }
    }
  }
  const list: Candidate[] = [];
  while (list.length < 150) {
    let end = 0;
    for (let i = 1; i < best.length; i++) if (best[i] > best[end]) end = i;
    if (best[end] < 0.4) break;
    list.push({ end: end * 2 + shift, rate: rates[end], score: best[end] });
    best.fill(0, Math.max(0, end - 6), end + 7);
  }
  return list;
}

/** Paso 2: afina el sitio y la velocidad de un candidato, con las tres bandas. */
function refine(heard: Envelopes, song: Envelopes, start: Candidate, seconds: number, step: number, tries: number): Candidate {
  let best: Candidate = { ...start, score: -1 };
  const reach = 4;
  for (let d = -tries; d <= tries; d++) {
    const rate = start.rate + d * step;
    const parts = heard.bands.map((b) => stretchEnd(b, seconds * FPS, rate));
    const middle = Math.round(start.end);
    const scores: number[] = [];
    for (let o = -reach; o <= reach; o++) {
      let sum = 0;
      parts.forEach((part, b) => (sum += similarity(part, song.bands[b], middle + o)));
      scores.push(sum / parts.length);
    }
    const i = scores.indexOf(Math.max(...scores));
    if (scores[i] <= best.score) continue;
    // Entre trocito y trocito (10 ms), una parábola nos da el punto fino.
    let fine = 0;
    if (i > 0 && i < scores.length - 1) {
      const curve = scores[i - 1] - 2 * scores[i] + scores[i + 1];
      if (curve < 0) fine = (0.5 * (scores[i - 1] - scores[i + 1])) / curve;
    }
    best = { end: middle + i - reach + fine, rate, score: scores[i] };
  }
  return best;
}

export function matchSong(heard: Envelopes, song: Envelopes): SongMatch | null {
  const length = heard.envelope.length / FPS;
  if (length < MIN_SECONDS || song.envelope.length < 20 * FPS) return null;
  const near = search(heard.envelope, song.envelope)
    // Primero una pasada rápida a todos; luego, afinar solo los mejores.
    .map((c) => ({ c, quick: refine(heard, song, c, 16, 0.0005, 1).score }))
    .sort((a, b) => b.quick - a.quick)
    .slice(0, 16)
    .map(({ c }) => refine(heard, song, c, 16, 0.0005, 5))
    .sort((a, b) => b.score - a.score);
  if (!near.length) return null;

  // Los que encajan casi igual con lo último: decide todo lo escuchado.
  const ties = near.filter((c) => c.score > near[0].score - 0.12);
  const long = ties
    .map((c) => {
      const medium = refine(heard, song, c, 40, 0.0002, 3);
      return { near: c, long: refine(heard, song, medium, 90, 0.0001, 3) };
    })
    .sort((a, b) => b.long.score - a.long.score);
  const winner = long[0];
  const rival = long.find((c) => Math.abs(c.near.end - winner.near.end) > FPS / 2);
  const doubtful = !!rival && rival.long.score > winner.long.score - 0.03;
  if (winner.long.score < (doubtful ? MIN_SCORE_DOUBTFUL : MIN_SCORE)) return null;
  // La velocidad, con todo lo escuchado (más precisa); el punto, con lo más reciente.
  const fine = refine(heard, song, { ...winner.near, rate: winner.long.rate }, 16, 0, 0);
  return {
    position: (fine.end + 1) / FPS, // el final del último trocito
    rate: fine.rate,
    score: winner.long.score,
    doubtful,
  };
}
