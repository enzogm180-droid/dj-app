/**
 * IGUALAR EL VOLUMEN DE LAS CANCIONES ("normalizar").
 *
 * Cada canción viene de su padre: unas están masterizadas muy fuertes y otras
 * flojas. Al mezclar, la floja "desaparece" debajo de la fuerte. Para que todas
 * suenen igual de fuertes, al cargar una canción medimos su SONORIDAD (lo fuerte
 * que la oye el oído, no sus picos) y le ponemos una ganancia para llevarla al
 * mismo nivel que las demás: TARGET_LUFS.
 *
 * La medida es la de la norma de la radio/tele y de Spotify o YouTube (EBU R128 /
 * ITU-R BS.1770, en "LUFS"):
 *   1. Un filtro que imita al oído ("ponderación K"): los graves muy graves
 *      cuentan menos y los agudos un poco más.
 *   2. Se mide la energía en trozos de 0,4 s.
 *   3. Se ignoran los silencios y las partes muy flojas (intros, cortes), para
 *      que una intro larga y suave no engañe a la medida.
 *   4. La mitad de la nota es la media de la canción y la otra mitad, lo fuerte
 *      que suenan sus MEJORES partes (estribillo, drop), que es lo que se pincha.
 *      Solo con la media, una canción con estrofas flojas acababa con un
 *      estribillo mucho más fuerte que el de las demás.
 *
 * Si hay que SUBIR una canción floja, sus picos pueden pasarse un poco del máximo
 * (MAX_OVER_DB): esos instantes los recoge el limitador del master (mixer.ts).
 *
 * La medida tarda un poco (décimas de segundo), así que se guarda: la segunda
 * vez que cargas una canción ya se sabe al instante.
 */

/**
 * Nivel al que dejamos todas las canciones: −14 LUFS, el de Spotify y YouTube.
 * Casi toda la música descargada ya viene así; las que vienen "a tope" (−7, −8…)
 * se bajan hasta aquí. Así casi nunca hay que SUBIR ninguna (subir tiene el
 * límite de los picos y no siempre se podría): todas quedan igualadas de verdad.
 * (El volumen general sale un poco más bajo: se compensa con el MASTER o el equipo.)
 */
export const TARGET_LUFS = -14;
/** Lo máximo que subimos o bajamos una canción (en dB). */
const MAX_BOOST_DB = 8;
const MAX_CUT_DB = 14;
/** Al subir una canción, cuánto pueden pasarse sus picos del máximo (en dB). */
const MAX_OVER_DB = 4;
/** En una canción normal, las partes fuertes suenan esto por encima de la media (en dB). */
const LOUD_PARTS_DB = 1.2;

export interface Loudness {
  /** Sonoridad de la canción, en LUFS (p. ej. −8 = muy fuerte, −16 = floja). */
  lufs: number;
  /** El pico más alto (1 = el máximo antes de romperse). */
  peak: number;
}

/** Coeficientes de un filtro (biquad), ya divididos por a0. */
interface Biquad {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

/** Los dos filtros de la "ponderación K" para esta frecuencia de muestreo. */
function kWeighting(rate: number): [Biquad, Biquad] {
  // 1) Realce de agudos (como la cabeza: oímos más los agudos).
  const G = 3.999843853973347;
  const f0 = 1681.974450955533;
  const Q = 0.7071752369554193;
  const A = Math.pow(10, G / 40);
  let w0 = (2 * Math.PI * f0) / rate;
  let alpha = Math.sin(w0) / (2 * Q);
  let c = Math.cos(w0);
  const sq = 2 * Math.sqrt(A) * alpha;
  let a0 = A + 1 - (A - 1) * c + sq;
  const shelf: Biquad = {
    b0: (A * (A + 1 + (A - 1) * c + sq)) / a0,
    b1: (-2 * A * (A - 1 + (A + 1) * c)) / a0,
    b2: (A * (A + 1 + (A - 1) * c - sq)) / a0,
    a1: (2 * (A - 1 - (A + 1) * c)) / a0,
    a2: (A + 1 - (A - 1) * c - sq) / a0,
  };
  // 2) Quitar los graves más graves (el oído casi no los oye como "volumen").
  const f1 = 38.13547087602444;
  const Q1 = 0.5003270373238773;
  w0 = (2 * Math.PI * f1) / rate;
  alpha = Math.sin(w0) / (2 * Q1);
  c = Math.cos(w0);
  a0 = 1 + alpha;
  const highpass: Biquad = {
    b0: (1 + c) / 2 / a0,
    b1: -(1 + c) / a0,
    b2: (1 + c) / 2 / a0,
    a1: (-2 * c) / a0,
    a2: (1 - alpha) / a0,
  };
  return [shelf, highpass];
}

/**
 * Mide la sonoridad de una canción. Con stems, se le pasan los 4 y se miden
 * SUMADOS (que es como suena la canción entera).
 */
export function measureLoudness(buffers: AudioBuffer[]): Loudness {
  const rate = buffers[0].sampleRate;
  const length = Math.min(...buffers.map((b) => b.length));
  const channels = Math.max(...buffers.map((b) => b.numberOfChannels));
  const [f1, f2] = kWeighting(rate);
  const block = Math.round(rate * 0.1); // trozos de 0,1 s (4 = una ventana de 0,4 s)
  const blocks = Math.floor(length / block);
  /** Energía de cada trozo de 0,1 s, sumando los canales. */
  const energy = new Float64Array(blocks);
  let peak = 0;

  for (let ch = 0; ch < channels; ch++) {
    const data = buffers.map((b) => b.getChannelData(Math.min(ch, b.numberOfChannels - 1)));
    // Estado de los dos filtros.
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0, z1 = 0, z2 = 0;
    let i = 0;
    for (let k = 0; k < blocks; k++) {
      let sum = 0;
      for (const end = i + block; i < end; i++) {
        let x = 0;
        for (let d = 0; d < data.length; d++) x += data[d][i];
        const ax = x < 0 ? -x : x;
        if (ax > peak) peak = ax;
        // Filtro 1
        const y = f1.b0 * x + f1.b1 * x1 + f1.b2 * x2 - f1.a1 * y1 - f1.a2 * y2;
        x2 = x1;
        x1 = x;
        // Filtro 2
        const z = f2.b0 * y + f2.b1 * y1 + f2.b2 * y2 - f2.a1 * z1 - f2.a2 * z2;
        y2 = y1;
        y1 = y;
        z2 = z1;
        z1 = z;
        sum += z * z;
      }
      energy[k] += sum / block;
    }
  }

  // Ventanas de 0,4 s que avanzan de 0,1 en 0,1 s.
  const windows: number[] = [];
  for (let k = 0; k + 4 <= blocks; k++) windows.push((energy[k] + energy[k + 1] + energy[k + 2] + energy[k + 3]) / 4);
  const toLufs = (e: number) => -0.691 + 10 * Math.log10(e);
  // Puerta 1: fuera los silencios (por debajo de −70 LUFS).
  const loud = windows.filter((e) => e > 0 && toLufs(e) > -70);
  if (!loud.length) return { lufs: -70, peak };
  // Puerta 2: fuera lo que esté 10 dB por debajo de la media (intros, cortes suaves).
  const mean = (list: number[]) => list.reduce((a, b) => a + b, 0) / list.length;
  const gate = toLufs(mean(loud)) - 10;
  const kept = loud.filter((e) => toLufs(e) > gate);
  const average = toLufs(mean(kept.length ? kept : loud));

  // Partes fuertes: ventanas de 3 s; nos quedamos con el nivel que solo supera el
  // 10 % más fuerte de la canción (así un golpe suelto no engaña).
  const long: number[] = [];
  for (let k = 0, sum = 0; k < blocks; k++) {
    sum += energy[k] - (k >= 30 ? energy[k - 30] : 0);
    if (k >= 29) long.push(sum / 30);
  }
  if (!long.length) return { lufs: average, peak }; // sonido de menos de 3 s
  long.sort((a, b) => a - b);
  const loudParts = toLufs(long[Math.floor(long.length * 0.9)]) - LOUD_PARTS_DB;
  // (Si casi todo es silencio, las partes fuertes no dicen nada: solo la media.)
  return { lufs: loudParts > average - 3 ? (average + loudParts) / 2 : average, peak };
}

/** La ganancia (multiplicador) para llevar esta canción a TARGET_LUFS. */
export function normalizeGain({ lufs, peak }: Loudness): number {
  let db = TARGET_LUFS - lufs;
  db = Math.max(-MAX_CUT_DB, Math.min(MAX_BOOST_DB, db));
  let gain = Math.pow(10, db / 20);
  // Si la subimos, que sus picos no se pasen demasiado del máximo (no "romperla").
  if (gain > 1 && peak > 0) gain = Math.max(1, Math.min(gain, Math.pow(10, MAX_OVER_DB / 20) / peak));
  return gain;
}

// --- Memoria de las medidas (para no medir dos veces la misma canción) ----------------

const STORAGE_KEY = 'dj-app:sonoridad';
/** Versión de la medida: si la cambiamos, se vuelven a medir todas. */
const VERSION = 2;
let memory: Record<string, Loudness> | null = null;

function loadMemory(): Record<string, Loudness> {
  if (memory) return memory;
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null');
    memory = saved?.version === VERSION ? saved.tracks : {};
  } catch {
    memory = {};
  }
  return memory!;
}

/** Sonoridad de una canción: la guardada si ya la medimos, si no la mide (y la guarda). */
export function loudnessOf(trackId: string | null, buffers: AudioBuffer[]): Loudness {
  const mem = loadMemory();
  if (trackId && mem[trackId]) return mem[trackId];
  const measured = measureLoudness(buffers);
  if (trackId) {
    mem[trackId] = { lufs: Math.round(measured.lufs * 100) / 100, peak: Math.round(measured.peak * 1000) / 1000 };
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ version: VERSION, tracks: mem }));
    } catch {
      // sin almacenamiento: se mide cada vez
    }
  }
  return measured;
}
