/**
 * La parte VISUAL de un plato: título, BPM, tiempos, onda, CUE/PLAY/SYNC,
 * tempo, los pads de stems y los loops.
 *
 * Es una función que sirve para cualquier plato: la llamamos una vez para
 * el A y otra para el B, cada una con su propio Deck (motor de audio).
 */
import { LoadCancelled, type Deck, type StemName } from '../audio/deck';
import { audioHealth } from '../audio/health';
import type { Library } from '../library/library';
import { SAMPLES, type Sampler } from '../audio/sampler';
import { consumeShift, isShift, onShift, registerControl, setLight } from '../midi/controls';
import { Jog } from './jog';
import { HOT_CUE_COLORS } from './stem-draw';
import { Waveform } from './waveform';

/**
 * Rangos del fader de tempo (en %). El botón "±8%" va pasando de uno a otro.
 * ±8 % es lo típico y da más precisión; los grandes sirven para juntar
 * canciones con BPM muy distintos.
 */
const TEMPO_RANGES = [8, 16, 33, 50];

/** Velocidad del SYNC: cuánto tempo cambia por segundo (en %). */
const SYNC_SPEED = 2;

/** Las 4 páginas de pads, en el orden de los botones de modo de la controladora. */
const PAD_PAGES = ['stems', 'hotcues', 'beatjump', 'sampler'] as const;
type PadPage = (typeof PAD_PAGES)[number];

/** Saltos del BEAT JUMP, en golpes: fila de arriba hacia atrás, fila de abajo hacia adelante. */
const BEAT_JUMPS = [-2, -4, -8, -16, 2, 4, 8, 16];

/** Tamaños de loop, en golpes. */
const LOOP_SIZES = [1 / 8, 1 / 4, 1 / 2, 1, 2, 4, 8, 16, 32];

/** "4", "1/2"… para enseñar un tamaño de loop. */
function formatBeats(beats: number): string {
  beats = Math.round(beats * 100) / 100; // 3.9999 → 4
  if (beats >= 1) return Number.isInteger(beats) ? String(beats) : beats.toFixed(1);
  const inverse = Math.round(1 / beats);
  return Math.abs(1 / inverse - beats) < 0.01 ? `1/${inverse}` : beats.toFixed(2);
}

/**
 * Ajustes compartidos por los dos platos.
 * `assist`: asistencia de golpe. Al dar PLAY con la otra canción sonando, se
 * arranca justo en su golpe; y SYNC, además del BPM, cuadra los golpes.
 */
export const deckSettings = {
  assist: true,
  /** ¿Este PLAY da el salto desde rekordbox? Si es así, lo da y devuelve true (lo pone main.ts). */
  playJumps: (_deck: Deck): boolean => false,
};

const PADS: { stem: StemName; label: string }[] = [
  { stem: 'vocals', label: 'Voces' },
  { stem: 'other', label: 'Melodía' },
  { stem: 'bass', label: 'Bajo' },
  { stem: 'drums', label: 'Batería' },
];

/**
 * Lo que puede hacer una carga con el plato. No es el plato entero: sus
 * load/loadStems solo se aplican si esta sigue siendo la ÚLTIMA canción que
 * pediste (si mientras se leía pediste otra, gana la otra).
 */
export type DeckLoader = Pick<Deck, 'load' | 'loadStems' | 'bpm'>;

/** Qué cargar en el plato: un nombre para mostrar y una función que lo carga. */
export interface LoadRequest {
  title: string;
  artist: string;
  load: (deck: DeckLoader) => Promise<void>;
}

export interface DeckView {
  /** Play/pausa desde fuera (por ejemplo, desde el teclado). */
  toggle(): Promise<void>;
  /** Botón CUE desde fuera (teclado): pulsar y soltar. */
  cueDown(): void;
  cueUp(): void;
  /** Carga una canción (desde la biblioteca o desde un archivo). */
  load(request: LoadRequest): Promise<void>;
  /** Refresca onda y tiempo; se llama unas 60 veces por segundo. */
  render(): void;
}

/** Convierte segundos en texto "m:ss.d", p. ej. 83.4 → "1:23.4". */
export function formatTime(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = (seconds % 60).toFixed(1).padStart(4, '0');
  return `${m}:${s}`;
}

/** BPM con 2 decimales: "124.00". */
function formatBpm(bpm: number | null): string {
  return bpm === null ? '—' : bpm.toFixed(2);
}

export function createDeckView(
  root: HTMLElement,
  letter: string,
  deck: Deck,
  /** El otro plato: el que ya suena, al que nos sincronizamos con SYNC. */
  other: Deck,
  getLibrary: () => Library | null,
  /** El sampler (compartido por los dos platos: los mismos 8 sonidos). */
  sampler: Sampler,
): DeckView {
  root.classList.add('deck', `deck-${letter.toLowerCase()}`);
  root.setAttribute('aria-label', `Plato ${letter}`);
  root.innerHTML = `
    <div class="deck-head">
      <span class="deck-letter">${letter}</span>
      <div class="track">
        <div class="track-title"><span class="track-name" data-el="title">Sin canción</span><span class="badge" data-el="badge" hidden>STEMS</span></div>
        <div class="track-artist" data-el="artist"></div>
      </div>
      <div class="bpm-box" title="BPM actual (y el original de la canción)">
        <span class="bpm" data-el="bpm">—</span>
        <span class="bpm-orig" data-el="bpm-orig">BPM</span>
      </div>
      <div class="track-time">
        <span data-el="time">0:00.0</span>
        <span class="remaining" data-el="remaining">-0:00.0</span>
      </div>
      <label class="load">
        Cargar
        <input type="file" data-el="file" accept="audio/*" hidden />
      </label>
    </div>

    <canvas class="wave" data-el="wave"></canvas>

    <div class="deck-body">
    <div class="deck-main">

    <div class="pad-pages">
      <div class="pad-tabs" role="group" aria-label="Qué hacen los pads del plato ${letter}">
        <button data-pad-page="stems" aria-pressed="true">STEMS</button>
        <button data-pad-page="hotcues" aria-pressed="false">HOT CUES</button>
        <button data-pad-page="beatjump" aria-pressed="false">BEAT JUMP</button>
        <button data-pad-page="sampler" aria-pressed="false">SAMPLER</button>
      </div>

      <div class="pads" data-page="stems" role="group" aria-label="Stems del plato ${letter}">
        ${PADS.map(({ stem, label }) => `<button class="pad" data-stem="${stem}" disabled aria-pressed="false">${label}</button>`).join('')}
        <button class="pad mode-pad vocal-fx" data-el="vocal-echo" disabled aria-pressed="false" title="Eco muy marcado solo en la voz, al ritmo (pulsa para encender o apagar)">Vocal eco</button>
        <button class="pad mode-pad vocal-fx" data-el="vocal-reverb" disabled aria-pressed="false" title="Reverb solo en la voz (pulsa para encender o apagar)">Vocal reverb</button>
        <button class="pad mode-pad" data-el="acapella" disabled aria-pressed="false">Acapella</button>
        <button class="pad mode-pad" data-el="instrumental" disabled aria-pressed="false">Instrumental</button>
      </div>

      <div class="pads" data-page="hotcues" role="group" aria-label="Hot cues del plato ${letter}" hidden>
        ${HOT_CUE_COLORS.map(
          (color, i) =>
            `<button class="pad hotcue" data-hotcue="${i}" style="--hc: ${color}" disabled
              title="Vacío: guarda aquí el punto · Lleno: salta a él">${i + 1}</button>`,
        ).join('')}
        ${HOT_CUE_COLORS.map(
          (color, i) =>
            `<button class="pad hotcue-delete" data-hotcue-delete="${i}" style="--hc: ${color}" disabled
              aria-label="Borrar hot cue ${i + 1}" title="Borra el hot cue ${i + 1}">✕ ${i + 1}</button>`,
        ).join('')}
      </div>

      <div class="pads" data-page="beatjump" role="group" aria-label="Beat jump del plato ${letter}" hidden>
        ${BEAT_JUMPS.map(
          (beats) =>
            `<button class="pad beatjump" data-jump="${beats}" disabled
              aria-label="Saltar ${Math.abs(beats)} golpes ${beats < 0 ? 'atrás' : 'adelante'}">${beats < 0 ? '◀' : '▶'} ${Math.abs(beats)}</button>`,
        ).join('')}
      </div>

      <div class="pads" data-page="sampler" role="group" aria-label="Sampler" hidden>
        ${SAMPLES.map(
          ({ name, color }, i) =>
            `<button class="pad sample" data-sample="${i}" style="--pad: ${color}" aria-pressed="false">${name}</button>`,
        ).join('')}
      </div>
    </div>

    <div class="loops">
      <div class="loop-tabs" role="group" aria-label="Tipo de loop del plato ${letter}">
        <button data-loop-mode="snap" aria-pressed="false" title="Loop ajustado: empieza y acaba justo en un golpe">L.AJUST</button>
        <button data-loop-mode="free" aria-pressed="true" title="Loop personalizado: empieza justo cuando pulsas, haya golpe o no">L.PERS</button>
      </div>
      <div class="loop-row">
        <button data-el="loop-in" disabled title="Marca el inicio del loop">IN</button>
        <button data-el="loop-out" disabled title="Marca el final y empieza a repetirse">OUT</button>
        <button class="small" data-el="loop-half" disabled aria-label="Loop a la mitad">‹</button>
        <button class="loop-btn" data-el="loop" disabled>LOOP <span data-el="loop-size">4</span></button>
        <button class="small" data-el="loop-double" disabled aria-label="Loop al doble">›</button>
      </div>
    </div>
    </div>

    <div class="jog-col">
      <canvas class="jog" data-el="jog" aria-label="Plato ${letter}: arrastra en círculo para mover o empujar la canción"></canvas>
      <div class="transport">
        <button class="cue" data-el="cue" disabled title="Mantén pulsado para escuchar; al soltar vuelve al punto CUE">CUE</button>
        <button class="play" data-el="play" disabled aria-label="Play">▶</button>
        <button class="sync" data-el="sync" disabled title="Iguala poco a poco el BPM al del otro plato">SYNC</button>
      </div>
    </div>

    <div class="tempo" role="group" aria-label="Tempo del plato ${letter}">
      <output data-el="tempo-value">0.0 %</output>
      <input type="range" data-el="tempo" min="${-TEMPO_RANGES[0]}" max="${TEMPO_RANGES[0]}" step="0.05" value="0"
        aria-label="Tempo del plato ${letter}" />
      <button class="small" data-el="tempo-range" title="Rango del fader de tempo">±${TEMPO_RANGES[0]}%</button>
      <button class="small" data-el="tempo-reset" title="Tempo a 0 %">0%</button>
    </div>
    </div>
  `;

  // Buscamos cada elemento DENTRO de este plato (así A y B no se mezclan).
  const el = <T extends HTMLElement>(name: string) => root.querySelector(`[data-el="${name}"]`) as T;
  const fileInput = el<HTMLInputElement>('file');
  const playBtn = el<HTMLButtonElement>('play');
  const cueBtn = el<HTMLButtonElement>('cue');
  const syncBtn = el<HTMLButtonElement>('sync');
  const rangeBtn = el<HTMLButtonElement>('tempo-range');
  const tempoInput = el<HTMLInputElement>('tempo');
  const tempoValue = el<HTMLOutputElement>('tempo-value');
  const titleEl = el('title');
  const artistEl = el('artist');
  const badge = el('badge');
  const bpmEl = el('bpm');
  const bpmOrigEl = el('bpm-orig');
  const timeEl = el('time');
  const remainingEl = el('remaining');
  const pads = [...root.querySelectorAll<HTMLButtonElement>('.pad[data-stem]')];
  const acapellaBtn = el<HTMLButtonElement>('acapella');
  const instrumentalBtn = el<HTMLButtonElement>('instrumental');
  const vocalEchoBtn = el<HTMLButtonElement>('vocal-echo');
  const vocalReverbBtn = el<HTMLButtonElement>('vocal-reverb');
  /** Los 8 pads de la página STEMS, en el orden de la mesa (fila de arriba y de abajo). */
  const stemPageBtns = () => [...pads, vocalEchoBtn, vocalReverbBtn, acapellaBtn, instrumentalBtn];
  const waveform = new Waveform(el<HTMLCanvasElement>('wave'));
  const jog = new Jog(el<HTMLCanvasElement>('jog'), deck, letter);

  function updatePlayButton(): void {
    playBtn.textContent = deck.isPlaying ? '❚❚' : '▶';
    playBtn.setAttribute('aria-label', deck.isPlaying ? 'Pausa' : 'Play');
    playBtn.classList.toggle('on', deck.isPlaying);
    setLight(`${letter}.play`, deck.isPlaying);
  }

  function updatePads(): void {
    for (const pad of pads) {
      const on = deck.hasStems && deck.isStemOn(pad.dataset.stem as StemName);
      pad.disabled = !deck.hasStems;
      pad.classList.toggle('muted', deck.hasStems && !on);
      pad.setAttribute('aria-pressed', String(on));
    }
    const acapella = deck.hasStems && deck.isOnly(['vocals']);
    const instrumental = deck.hasStems && deck.isOnly(['other', 'bass', 'drums']);
    acapellaBtn.disabled = instrumentalBtn.disabled = !deck.hasStems;
    acapellaBtn.classList.toggle('active', acapella);
    acapellaBtn.setAttribute('aria-pressed', String(acapella));
    instrumentalBtn.classList.toggle('active', instrumental);
    instrumentalBtn.setAttribute('aria-pressed', String(instrumental));
    // VOCAL ECO / VOCAL REVERB: encendidos o apagados (solo con stems: necesitan la voz suelta).
    for (const [btn, on] of [
      [vocalEchoBtn, deck.vocalEchoOn],
      [vocalReverbBtn, deck.vocalReverbOn],
    ] as const) {
      btn.disabled = !deck.hasStems;
      btn.classList.toggle('active', deck.hasStems && on);
      btn.setAttribute('aria-pressed', String(deck.hasStems && on));
    }
    updatePadLights();
  }

  function updateBpm(): void {
    bpmEl.textContent = formatBpm(deck.currentBpm);
    bpmOrigEl.textContent = deck.bpm !== null && deck.tempo !== 1 ? `orig. ${formatBpm(deck.bpm)}` : 'BPM';
    bpmEl.classList.toggle('changed', deck.tempo !== 1);
  }

  // --- Tempo ---------------------------------------------------------------------
  let range = TEMPO_RANGES[0];

  function setRange(next: number): void {
    range = next;
    tempoInput.min = String(-range);
    tempoInput.max = String(range);
    rangeBtn.textContent = `±${range}%`;
    // Si el tempo actual no cabe en el rango nuevo, lo recortamos al borde.
    const pct = (deck.tempo - 1) * 100;
    if (Math.abs(pct) > range) deck.setTempo(1 + (Math.sign(pct) * range) / 100);
    showTempo();
  }

  /** Coloca el fader y los textos según el tempo real del plato. */
  function showTempo(): void {
    const pct = (deck.tempo - 1) * 100;
    // Si el tempo se sale del rango del fader (p. ej. tras un SYNC), lo ampliamos.
    if (Math.abs(pct) > range + 0.01) {
      const fits = TEMPO_RANGES.find((r) => r >= Math.abs(pct));
      if (fits) return setRange(fits);
    }
    tempoInput.value = String(pct);
    tempoValue.textContent = `${pct > 0.005 ? '+' : ''}${pct.toFixed(1)} %`;
    updateSync();
    updateBpm();
  }

  function setTempo(percent: number): void {
    deck.setTempo(1 + percent / 100);
  }

  // --- SYNC ----------------------------------------------------------------------

  /**
   * El BPM del otro plato al que deberíamos ir. Si la diferencia es muy grande,
   * probamos también la mitad y el doble (147 BPM encaja con 73,5): se elige
   * el que pide cambiar menos el tempo.
   */
  function syncTarget(): number | null {
    if (deck.bpm === null || other.currentBpm === null) return null;
    const target = other.currentBpm;
    const options = [target, target / 2, target * 2];
    const bpm = deck.bpm;
    return options.reduce((a, b) => (Math.abs(Math.log(b / bpm)) < Math.abs(Math.log(a / bpm)) ? b : a));
  }

  /**
   * "Desincronizar" (SHIFT + SYNC): vuelve poco a poco al BPM ORIGINAL de la
   * canción (tempo 0 %), igual de suave que el SYNC pero al revés.
   */
  /** true = el fader de tempo de la mesa no manda hasta que lo "recojas" (ver más abajo). */
  let needsPickup = false;

  function unsync(): void {
    if (!deck.loaded) return;
    const change = Math.abs(1 - deck.tempo) * 100;
    if (change < 0.01) return; // ya está en su BPM original
    const seconds = Math.min(8, Math.max(1, change / SYNC_SPEED));
    needsPickup = true; // que el fader de la mesa no lo deshaga (ver "recoger el fader")
    deck.glideTempo(1, seconds * 1000);
  }

  function sync(): void {
    if (isShift()) return unsync(); // SHIFT + SYNC = desincronizar
    const target = syncTarget();
    if (target === null || deck.bpm === null) return;
    const rate = target / deck.bpm;
    const pct = Math.abs(rate - 1) * 100;
    // Si hace falta más rango, lo ampliamos solo.
    if (pct > range) setRange(TEMPO_RANGES.find((r) => r >= pct) ?? TEMPO_RANGES[TEMPO_RANGES.length - 1]);
    const finalRate = 1 + (Math.sign(rate - 1) * Math.min(pct, range)) / 100;
    // Poco a poco: SYNC_SPEED % por segundo (mínimo 1 s, máximo 8 s).
    const change = Math.abs(finalRate - deck.tempo) * 100;
    if (change < 0.01) {
      // El BPM ya está igualado: solo falta (si sonando las dos) cuadrar los golpes.
      if (deckSettings.assist) deck.alignPhaseTo(other);
      return;
    }
    const seconds = Math.min(8, Math.max(1, change / SYNC_SPEED));
    needsPickup = true; // que el fader de la mesa no lo deshaga (ver "recoger el fader")
    deck.glideTempo(finalRate, seconds * 1000);
    // Con la asistencia, al terminar de igualar el BPM cuadramos también los golpes.
    if (deckSettings.assist) {
      setTimeout(() => {
        if (!deck.isGliding) deck.alignPhaseTo(other);
      }, seconds * 1000 + 100);
    }
  }

  /** ¿Están ya los dos platos al mismo BPM? (para encender el botón SYNC) */
  function inSync(): boolean {
    const target = syncTarget();
    return target !== null && deck.currentBpm !== null && Math.abs(deck.currentBpm - target) < 0.02;
  }

  /** SYNC: se puede usar si los dos platos tienen BPM; se enciende si ya están igualados. */
  function updateSync(): void {
    // Con SHIFT, el botón pasa a ser "OFF" (desincronizar = volver al BPM original).
    const shift = isShift();
    syncBtn.textContent = shift ? 'OFF' : 'SYNC';
    syncBtn.title = shift
      ? 'SHIFT + SYNC: vuelve poco a poco al BPM original de la canción'
      : 'Iguala poco a poco el BPM al del otro plato';
    syncBtn.disabled = shift ? !deck.loaded : syncTarget() === null;
    syncBtn.classList.toggle('on', !deck.isGliding && inSync());
    syncBtn.classList.toggle('gliding', deck.isGliding);
    setLight(`${letter}.sync`, !deck.isGliding && inSync());
  }

  /**
   * SHIFT + CUE: vuelve al PRINCIPIO de la canción. Si sonaba, sigue sonando
   * desde el principio; si estaba parada, se queda parada ahí.
   */
  function backToStart(): void {
    if (!deck.loaded) return;
    void deck.seek(0);
  }

  async function toggle(): Promise<void> {
    if (!deck.loaded) return;
    // Si manda rekordbox, PLAY da el SALTO (lo decide main.ts).
    if (deckSettings.playJumps(deck)) return;
    // Con la asistencia y la otra canción sonando, PLAY arranca justo en su golpe.
    if (!deck.isPlaying && deckSettings.assist && other.isPlaying) await deck.playAlignedTo(other);
    else await deck.toggle();
    updatePlayButton();
  }

  // --- Loops ---------------------------------------------------------------------
  const loopInBtn = el<HTMLButtonElement>('loop-in');
  const loopOutBtn = el<HTMLButtonElement>('loop-out');
  const loopBtn = el<HTMLButtonElement>('loop');
  const loopSizeEl = el('loop-size');
  const loopHalfBtn = el<HTMLButtonElement>('loop-half');
  const loopDoubleBtn = el<HTMLButtonElement>('loop-double');
  const loopButtons = [loopInBtn, loopOutBtn, loopBtn, loopHalfBtn, loopDoubleBtn];
  /** true = L.AJUST (al golpe), false = L.PERS (libre). Empieza en L.PERS. */
  let snap = false;
  let sizeIndex = LOOP_SIZES.indexOf(4);

  function updateLoop(): void {
    const loop = deck.loop;
    loopBtn.classList.toggle('on', loop !== null);
    setLight(`${letter}.loop`, loop !== null);
    loopInBtn.classList.toggle('on', deck.loopIn !== null);
    // Con un loop activo enseñamos su tamaño real; si no, el elegido.
    loopSizeEl.textContent = formatBeats(loop ? (loop.end - loop.start) / deck.beatLength : LOOP_SIZES[sizeIndex]);
    for (const btn of root.querySelectorAll<HTMLButtonElement>('[data-loop-mode]')) {
      btn.setAttribute('aria-pressed', String((btn.dataset.loopMode === 'snap') === snap));
    }
  }

  function changeSize(step: number): void {
    sizeIndex = Math.min(LOOP_SIZES.length - 1, Math.max(0, sizeIndex + step));
    deck.resizeLoop(LOOP_SIZES[sizeIndex]); // si hay un loop sonando, cambia ya
    updateLoop();
  }

  for (const btn of root.querySelectorAll<HTMLButtonElement>('[data-loop-mode]')) {
    btn.addEventListener('click', () => {
      snap = btn.dataset.loopMode === 'snap';
      updateLoop();
    });
  }
  loopBtn.addEventListener('click', () => {
    if (deck.loop) deck.exitLoop();
    else deck.autoLoop(LOOP_SIZES[sizeIndex], snap);
  });
  loopInBtn.addEventListener('click', () => deck.markLoopIn(snap));
  loopOutBtn.addEventListener('click', () => deck.markLoopOut(snap));
  loopHalfBtn.addEventListener('click', () => changeSize(-1));
  loopDoubleBtn.addEventListener('click', () => changeSize(1));
  deck.addEventListener('loop', updateLoop);

  // --- Páginas de pads: STEMS, HOT CUES, BEAT JUMP o SAMPLER ------------------
  let padPage: PadPage = 'stems';

  function showPadPage(page: PadPage): void {
    padPage = page;
    updatePadLights();
    // En la controladora, se enciende el botón del modo elegido.
    for (const p of PAD_PAGES) setLight(`${letter}.padPage.${p}`, p === page);
    for (const tab of root.querySelectorAll<HTMLButtonElement>('[data-pad-page]')) {
      tab.setAttribute('aria-pressed', String(tab.dataset.padPage === page));
    }
    for (const grid of root.querySelectorAll<HTMLElement>('[data-page]')) {
      grid.hidden = grid.dataset.page !== page;
    }
  }
  for (const tab of root.querySelectorAll<HTMLButtonElement>('[data-pad-page]')) {
    tab.addEventListener('click', () => showPadPage(tab.dataset.padPage as PadPage));
  }

  // --- Beat jump -----------------------------------------------------------------
  //  Fila de arriba: ◀ saltar atrás 2, 4, 8 o 16 golpes.
  //  Fila de abajo:  ▶ saltar adelante 2, 4, 8 o 16 golpes.
  const jumpBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-jump]')];
  jumpBtns.forEach((btn) => btn.addEventListener('click', () => deck.beatJump(Number(btn.dataset.jump))));
  deck.addEventListener('loaded', () => jumpBtns.forEach((btn) => (btn.disabled = !deck.loaded)));

  // --- Sampler -------------------------------------------------------------------
  //  Cada pad lanza un sonido (bocina, sirena…). Mientras suena, el pad se ilumina.
  const sampleBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-sample]')];
  sampleBtns.forEach((btn, i) => btn.addEventListener('click', () => void sampler.trigger(i)));
  sampler.addEventListener('change', () => {
    sampleBtns.forEach((btn, i) => btn.setAttribute('aria-pressed', String(sampler.isPlaying(i))));
    if (padPage === 'sampler') updatePadLights();
  });

  // --- Hot cues ------------------------------------------------------------------
  //  Fila de arriba:  vacío → guarda el punto (ajustado al golpe con L.AJUST);
  //                   lleno → salta a ese punto sin perder el ritmo.
  //  Fila de abajo:   ✕ borra el hot cue que tiene encima.
  const hotCueBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-hotcue]')];
  const deleteBtns = [...root.querySelectorAll<HTMLButtonElement>('[data-hotcue-delete]')];

  function updateHotCues(): void {
    hotCueBtns.forEach((btn, i) => {
      const t = deck.hotCues[i];
      btn.disabled = !deck.loaded;
      btn.classList.toggle('set', t !== null);
      btn.textContent = t === null ? String(i + 1) : `${i + 1} · ${formatTime(t).replace(/\.\d$/, '')}`;
      btn.setAttribute('aria-label', t === null ? `Hot cue ${i + 1} vacío` : `Hot cue ${i + 1} en ${formatTime(t)}`);
      deleteBtns[i].disabled = t === null; // solo se puede borrar si hay algo
    });
    updatePadLights();
  }

  // --- Controladora MIDI -----------------------------------------------------------
  // La mesa tiene 8 pads por plato. Hacen lo mismo que los pads de la pantalla
  // según la página que esté elegida:
  //   STEMS:     1-4 = Voces, Melodía, Bajo, Batería
  //              5-8 = Vocal eco, Vocal reverb, Acapella, Instrumental
  //   HOT CUES:  1-4 = hot cues (guardar / saltar)  · 5-8 = borrar el de encima
  //   BEAT JUMP: 1-4 = ◀ 2, 4, 8, 16 golpes         · 5-8 = ▶ 2, 4, 8, 16 golpes
  //   SAMPLER:   1-8 = los 8 sonidos
  function padButton(n: number): HTMLButtonElement | null {
    if (padPage === 'hotcues') return n < 4 ? hotCueBtns[n] : (deleteBtns[n - 4] ?? null);
    if (padPage === 'beatjump') return jumpBtns[n] ?? null;
    if (padPage === 'sampler') return sampleBtns[n] ?? null;
    return stemPageBtns()[n] ?? null;
  }

  /** Luces de los pads de la mesa: encendido = stem sonando / hot cue guardado / sonido sonando. */
  function updatePadLights(): void {
    for (let n = 0; n < 8; n++) {
      let on = false;
      if (padPage === 'hotcues') on = n < 4 && deck.hotCues[n] !== null;
      else if (padPage === 'beatjump') on = deck.loaded; // todos encendidos: así se ve el modo
      else if (padPage === 'sampler') on = sampler.isPlaying(n);
      else if (n < 4) on = deck.hasStems && deck.isStemOn(pads[n].dataset.stem as StemName);
      else on = stemPageBtns()[n].classList.contains('active');
      setLight(`${letter}.pad${n + 1}`, on);
    }
  }

  /** Un botón de la mesa = un clic en el botón de la pantalla (si está activo). */
  const clickOnPress = (btn: () => HTMLButtonElement | null) => ({
    press: (down: boolean) => {
      const b = btn();
      if (down && b && !b.disabled) b.click();
    },
  });
  registerControl(`${letter}.play`, { press: (down) => down && void toggle() });
  registerControl(`${letter}.cue`, {
    press: (down) => {
      if (!deck.loaded) return;
      if (down && isShift()) return backToStart(); // SHIFT + CUE = al principio
      if (down) void deck.cueDown();
      else deck.cueUp();
    },
  });
  // Con SHIFT pulsado, la FLX4 manda OTRO número para el CUE: también va al principio.
  registerControl(`${letter}.cueStart`, { press: (down) => down && backToStart() });
  // SYNC (con SHIFT pulsado, desincroniza: ver sync()). Algunas controladoras
  // mandan un mensaje distinto para SHIFT + SYNC: ese va directo a desincronizar.
  // SHIFT + SYNC de la mesa: vale tanto manteniendo SHIFT como pulsando SHIFT y,
  // seguidamente (en menos de 1,5 s), SYNC → vuelve poco a poco al BPM original.
  registerControl(`${letter}.sync`, {
    press: (down) => down && (consumeShift() ? unsync() : !syncBtn.disabled && sync()),
  });
  registerControl(`${letter}.syncOff`, { press: (down) => down && unsync() });
  onShift(updateSync);
  // Fader de tempo: de 0 (un extremo) a 1 (el otro); el centro = 0 %.
  // Con una pequeña "zona muerta" en el centro: así el fader en medio da 0 % exacto.
  //
  // "RECOGER EL FADER": cuando SYNC o SHIFT + SYNC (OFF) cambian el tempo, el
  // fader de la mesa se queda donde estaba. Si le hiciéramos caso al primer roce,
  // el tempo SALTARÍA a esa posición y deshacería el SYNC o el OFF. Por eso, tras
  // un cambio automático, ignoramos el fader de la mesa hasta que lo pases por el
  // punto donde va de verdad la canción (entonces vuelve a mandar él).
  let lastFaderPct: number | null = null;
  registerControl(`${letter}.tempo`, {
    value: (p) => {
      const pct = Math.abs(p - 0.5) < 0.004 ? 0 : (p * 2 - 1) * range;
      const previous = lastFaderPct;
      lastFaderPct = pct;
      if (needsPickup) {
        const now = (deck.tempo - 1) * 100;
        const close = Math.abs(pct - now) < 0.3;
        const crossed = previous !== null && (previous - now) * (pct - now) <= 0;
        if (!close && !crossed) return; // todavía no lo ha "recogido"
        needsPickup = false;
      }
      setTempo(pct);
    },
  });
  registerControl(`${letter}.loopIn`, clickOnPress(() => loopInBtn));
  registerControl(`${letter}.loopOut`, clickOnPress(() => loopOutBtn));
  registerControl(`${letter}.loop`, clickOnPress(() => loopBtn));
  registerControl(`${letter}.loopHalf`, clickOnPress(() => loopHalfBtn));
  registerControl(`${letter}.loopDouble`, clickOnPress(() => loopDoubleBtn));
  // Ruedecita de loop (Inpulse 500): cada "clic" a la derecha = loop el doble
  // de largo; a la izquierda = la mitad. Solo miramos el SENTIDO del giro, así
  // un giro rápido no se salta tamaños.
  registerControl(`${letter}.loopSize`, { turn: (delta) => delta !== 0 && changeSize(delta > 0 ? 1 : -1) });
  // Los 4 botones de modo de encima de los pads (en la FLX4: HOT CUE, PAD FX 1,
  // BEAT JUMP y SAMPLER) eligen, por orden, STEMS, HOT CUES, BEAT JUMP y SAMPLER.
  for (const p of PAD_PAGES) registerControl(`${letter}.padPage.${p}`, { press: (down) => down && showPadPage(p) });
  for (let n = 0; n < 8; n++) registerControl(`${letter}.pad${n + 1}`, clickOnPress(() => padButton(n)));
  registerControl(`${letter}.jogTouch`, { press: (down) => jog.midiTouch(down) });
  registerControl(`${letter}.jogTop`, { turn: (ticks) => jog.midiTurn(ticks) });
  registerControl(`${letter}.jogSide`, { turn: (ticks) => jog.midiTurn(ticks) });

  hotCueBtns.forEach((btn, i) => btn.addEventListener('click', () => deck.hotCue(i, snap)));
  deleteBtns.forEach((btn, i) => btn.addEventListener('click', () => deck.deleteHotCue(i)));
  deck.addEventListener('hotcues', updateHotCues);
  deck.addEventListener('loaded', updateHotCues);

  // ⚠ SEGURO DE CARGA: si el plato está SONANDO, un LOAD (de la mesa o de la
  // pantalla) no cambia la canción a la primera: avisa, y solo carga si vuelves
  // a pulsar LOAD con la misma canción en 3 segundos. Antes, un toque sin querer
  // al botón LOAD cortaba la canción que estaba sonando para todo el mundo.
  let loadWarning: { title: string; until: number; timer: ReturnType<typeof setTimeout> } | null = null;
  /** Número de la última carga pedida (para que gane siempre la última). */
  let loadSeq = 0;

  function warnPlayingLoad(request: LoadRequest): boolean {
    if (!deck.isPlaying) return false;
    const now = Date.now();
    if (loadWarning && loadWarning.title === request.title && now < loadWarning.until) {
      clearTimeout(loadWarning.timer);
      loadWarning = null;
      return false; // segunda vez: ahora sí
    }
    if (loadWarning) clearTimeout(loadWarning.timer);
    const shown = { title: titleEl.textContent, artist: artistEl.textContent };
    titleEl.textContent = `⚠ El plato ${letter} está sonando`;
    artistEl.textContent = `Pulsa LOAD otra vez para cambiarla por "${request.title}"`;
    titleEl.classList.add('load-warning');
    const timer = setTimeout(() => {
      loadWarning = null;
      titleEl.classList.remove('load-warning');
      titleEl.textContent = shown.title;
      artistEl.textContent = shown.artist;
    }, 3000);
    loadWarning = { title: request.title, until: now + 3000, timer };
    return true;
  }

  async function load(request: LoadRequest): Promise<void> {
    if (warnPlayingLoad(request)) return;
    titleEl.classList.remove('load-warning');
    const token = ++loadSeq;
    const stillWanted = () => token === loadSeq;
    const loader: DeckLoader = {
      load: (data, info) => deck.load(data, info, stillWanted),
      loadStems: (files, info) => deck.loadStems(files, info, stillWanted),
      get bpm() {
        return deck.bpm;
      },
    };
    titleEl.textContent = `Cargando ${request.title}…`;
    artistEl.textContent = '';
    playBtn.disabled = true;
    try {
      await request.load(loader);
      if (!stillWanted()) return; // mientras tanto pediste otra: la pantalla es de esa
      waveform.setVisual(deck.visual);
      titleEl.textContent = request.title;
      artistEl.textContent = request.artist;
      playBtn.disabled = cueBtn.disabled = false;
      for (const btn of loopButtons) btn.disabled = false;
      updateLoop();
    } catch (err) {
      if (err instanceof LoadCancelled || !stillWanted()) return; // ganó otra canción: nada que hacer
      console.error(err);
      audioHealth.log(`Plato ${letter}: no se pudo cargar "${request.title}" (${err})`, 'aviso');
      titleEl.textContent = 'No se pudo leer esa canción. Prueba con un MP3 o WAV.';
      // Si había una canción cargada, sigue ahí: que se pueda seguir usando.
      if (deck.loaded) playBtn.disabled = cueBtn.disabled = false;
    }
    updatePlayButton();
  }

  // --- Cargar canción desde un archivo ------------------------------------------
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = ''; // permite volver a cargar el mismo archivo
    if (!file) return;
    await load({
      title: file.name.replace(/\.[^.]+$/, ''),
      artist: '',
      async load(d) {
        const data = await file.arrayBuffer();
        // Si hay biblioteca abierta y esta canción está preparada, usamos sus stems.
        const library = getLibrary();
        const track = library && (await library.findByContent(data));
        if (library && track) {
          await d.loadStems(await library.readStems(track), {
            id: track.stems!.folder,
            bpm: track.bpm,
            beat: track.beat,
            ...(await library.readLyrics(track)), // letra (de internet o de Whisper)
          });
        } else {
          await d.load(data, { id: `archivo:${file.name}:${file.size}` });
        }
      },
    });
  });

  playBtn.addEventListener('click', toggle);
  waveform.onSeek = (fraction) => deck.seek(fraction * deck.duration);

  tempoInput.addEventListener('input', () => setTempo(Number(tempoInput.value)));
  tempoInput.addEventListener('dblclick', () => setTempo(0));
  el('tempo-reset').addEventListener('click', () => setTempo(0));
  rangeBtn.addEventListener('click', () => {
    setRange(TEMPO_RANGES[(TEMPO_RANGES.indexOf(range) + 1) % TEMPO_RANGES.length]);
  });
  syncBtn.addEventListener('click', sync);

  // CUE: hay que distinguir pulsar y soltar (por eso no es un simple "click").
  cueBtn.addEventListener('pointerdown', (e) => {
    try {
      cueBtn.setPointerCapture(e.pointerId); // así "soltar" llega aunque muevas el ratón fuera
    } catch {
      // Algunos dispositivos no lo permiten; no pasa nada.
    }
    if (isShift()) backToStart(); // SHIFT + CUE = al principio
    else deck.cueDown();
  });
  cueBtn.addEventListener('pointerup', () => deck.cueUp());
  cueBtn.addEventListener('pointercancel', () => deck.cueUp());

  for (const pad of pads) {
    pad.addEventListener('click', () => deck.toggleStem(pad.dataset.stem as StemName));
  }
  acapellaBtn.addEventListener('click', () => deck.acapella());
  instrumentalBtn.addEventListener('click', () => deck.instrumental());
  vocalEchoBtn.addEventListener('click', () => deck.toggleVocalEcho());
  vocalReverbBtn.addEventListener('click', () => deck.toggleVocalReverb());

  // El motor nos avisa cuando algo cambia.
  deck.addEventListener('ended', updatePlayButton);
  deck.addEventListener('transport', updatePlayButton);
  deck.addEventListener('stems', updatePads);
  deck.addEventListener('tempo', showTempo);
  // Si el otro plato carga canción o cambia de tempo, revisamos el SYNC.
  other.addEventListener('loaded', updateSync);
  other.addEventListener('tempo', updateSync);
  deck.addEventListener('loaded', () => {
    badge.hidden = !deck.hasStems;
    updatePads();
    updateBpm();
    updateSync();
  });

  return {
    toggle,
    load,
    cueDown: () => (isShift() ? backToStart() : void deck.cueDown()),
    cueUp: () => deck.cueUp(),
    render() {
      const position = deck.position;
      timeEl.textContent = formatTime(position);
      remainingEl.textContent = `-${formatTime(Math.max(0, deck.duration - position))}`;
      const d = deck.duration;
      waveform.draw(d ? position / d : 0, d ? deck.cuePoint / d : null, deck.loop, deck.hotCues);
      jog.draw();
      const cueOn = deck.isPlaying && Math.abs(deck.position - deck.cuePoint) < 0.05;
      cueBtn.classList.toggle('on', cueOn);
      setLight(`${letter}.cue`, cueOn);
    },
  };
}
