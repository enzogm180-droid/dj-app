/**
 * Punto de entrada de la app: monta los dos platos, el mixer y la
 * biblioteca, y los conecta.
 *
 *   Plato A ─┐
 *            ├─ Mixer (EQ, ruedita de efectos, faders) ─→ altavoces
 *   Plato B ─┘
 *       ↑
 *   Biblioteca (tu carpeta de música y sus stems)
 */
import './style.css';
import { Deck, setupDecks } from './audio/deck';
import { Mixer } from './audio/mixer';
import { Sampler } from './audio/sampler';
import { audioHealth, watchAudio } from './audio/health';
import { createAudioView } from './ui/audio-view';
import { AudioOutputs } from './audio/outputs';
import { ExternalInput } from './audio/external';
import { createJumpView } from './ui/jump-view';
import { createOutputsView } from './ui/outputs-view';
import { createDeckView, deckSettings, type DeckView } from './ui/deck-view';
import { createLibraryView } from './ui/library-view';
import { createMidiView } from './ui/midi-view';
import { simulateMidi } from './midi/midi';
import { setShift } from './midi/controls';
import { createMixerView } from './ui/mixer-view';
import { updateFaderFills } from './ui/fader-fill';
import { ScrollingWave } from './ui/scrolling-wave';
import { finishIntroWhenDone } from './ui/intro';

const app = document.querySelector<HTMLElement>('#app')!;
finishIntroWhenDone(app); // animación de inicio: la línea invisible que crea la app

/**
 * ¿Estamos dentro del PROGRAMA Stemzo (Electron) o en Chrome? El programa nos
 * da `window.stemzo` (ver electron/preload.cjs). Solo en el programa sale la X
 * de cerrar arriba a la derecha (en Chrome se cierra la pestaña).
 */
const stemzoProgram = (window as Window & { stemzo?: { cerrar(): void; alSaltar?(aviso: () => void): void; saltoActivo?(activo: boolean): void } }).stemzo ?? null;
app.innerHTML = `
  <header class="topbar">
    <h1>stem<span class="logo-rojo">zo</span></h1>
    <button class="assist" id="assist" aria-pressed="true"
      title="Al dar PLAY con la otra canción sonando, arranca justo en su golpe. SYNC también cuadra los golpes.">
      Asistencia de golpe: ON
    </button>
    <button class="assist midi-btn" id="midi" title="Conectar la controladora (y abrir/cerrar el monitor MIDI)">MIDI</button>
    <button class="assist audio-btn" id="audio-status" title="Estado del audio y registro de problemas">Audio OK</button>
    <button class="assist outputs-btn" id="outputs-btn" title="Elegir por dónde sale el sonido: altavoces y auriculares">🔊 Salidas</button>
    <button class="assist outputs-btn" id="jump-btn" aria-pressed="false" title="Pasar de rekordbox a Stemzo (y al revés) sin que pare la música">⇄ rekordbox</button>
    <span class="hint">A: Q play · W cue — B: P play · O cue — J salto — doble clic en un control = valor inicial</span>
    ${stemzoProgram ? '<button class="close-app" id="close-app" title="Cerrar Stemzo" aria-label="Cerrar Stemzo">✕</button>' : ''}
  </header>
  <section id="midi-panel" aria-label="Monitor MIDI"></section>
  <section id="audio-panel" aria-label="Registro de audio"></section>
  <section id="outputs-panel" aria-label="Salidas de audio"></section>
  <section id="jump-panel" aria-label="Salto entre rekordbox y Stemzo"></section>
  <section class="lanes" aria-label="Ondas de los dos platos">
    <div class="lane"><span class="lane-letter">A</span><canvas id="lane-a"></canvas></div>
    <div class="lane"><span class="lane-letter">B</span><canvas id="lane-b"></canvas></div>
    <div class="legend">
      <span><i style="background: var(--stem-vocals)"></i>Voces</span>
      <span><i style="background: var(--stem-other)"></i>Melodía</span>
      <span><i style="background: var(--stem-drums)"></i>Batería</span>
      <span><i style="background: var(--stem-bass)"></i>Bajo</span>
      <span><i style="background: var(--bass-mark)"></i>Booms (golpes graves)</span>
      <span><i style="background: var(--loop)"></i>Loop</span>
      <span><i style="background: rgba(255,255,255,0.35)"></i>Golpes</span>
      <span class="legend-hint">Arrastrar la onda = mover la canción · Rueda del ratón = zoom</span>
    </div>
  </section>
  <div class="console">
    <section id="deck-a"></section>
    <section id="mixer"></section>
    <section id="deck-b"></section>
  </div>
  <section id="library"></section>
`;

// Un único "motor de audio" (AudioContext) compartido por todo.
const ctx = new AudioContext();
await setupDecks(ctx); // prepara el key lock (mantener el tono al cambiar el tempo)
const mixer = new Mixer(ctx);
// Por dónde sale el sonido: master (altavoces) y cascos (pre-escucha). Se aplica
// lo que elegiste la última vez (si no, todo por la salida de Windows).
const outputs = new AudioOutputs(ctx, mixer);
await outputs.apply();
// Plato → canal del mixer. Los efectos están en la ruedita del filtro de cada
// canal (src/audio/cfx.ts); los que van al ritmo necesitan saber cuánto dura
// un golpe AHORA (BPM de la canción × tempo).
const beatSeconds = (deck: Deck) => deck.beatLength / deck.tempo;
const deckA: Deck = new Deck(ctx, mixer.a.input);
const deckB: Deck = new Deck(ctx, mixer.b.input);
// El eco y el gate de la ruedita del filtro van al ritmo de la canción de su canal.
mixer.a.beatSeconds = () => beatSeconds(deckA);
mixer.b.beatSeconds = () => beatSeconds(deckB);
// El GATE corta justo en los golpes: necesita saber cuándo cae el siguiente.
mixer.a.nextBeatAt = () => deckA.nextBeatTime();
mixer.b.nextBeatAt = () => deckB.nextBeatTime();

// REKORDBOX: entra por un cable virtual, y el botón SALTO pasa de un programa al otro.
let jumpDeck = deckA; // el plato con el que se entra en Stemzo (se elige en el panel)
const external = new ExternalInput(ctx, mixer, outputs, () => {
  // Si ya hay un plato sonando, es ese.
  if (jumpDeck.isPlaying) return jumpDeck;
  return deckA.isPlaying ? deckA : deckB.isPlaying ? deckB : jumpDeck;
});
external.anyDeckPlaying = () => deckA.isPlaying || deckB.isPlaying;
// Al volver a rekordbox, los platos se paran cuando acaba la mezcla.
external.addEventListener('leaving', (e) => {
  setTimeout(() => {
    if (external.side !== 'rekordbox' || !external.connected) return;
    deckA.pause();
    deckB.pause();
  }, (e as CustomEvent<number>).detail);
});

const libraryView = createLibraryView(document.getElementById('library')!, (track, library, letter) => {
  const view = letter === 'A' ? viewA : viewB;
  view.load({
    title: track.title,
    artist: track.artist,
    load: async (deck) => {
      // Con rekordbox sonando, lo último que cargas es con lo que vas a entrar.
      if (external.waiting) jumpDeck = letter === 'A' ? deckA : deckB;
      if (track.stems) {
        await deck.loadStems(await library.readStems(track), {
          id: track.stems.folder, // la huella del archivo: no cambia aunque lo renombres
          bpm: track.bpm,
          beat: track.beat,
          ...(await library.readLyrics(track)), // letra (de internet o de Whisper)
        });
      } else {
        await deck.load(await library.readTrack(track), {
          id: `ruta:${track.path}`,
          bpm: track.bpm,
          beat: track.beat,
        });
      }
      // Si la canción no tenía BPM guardado, apuntamos el que acaba de calcular el plato.
      if (track.bpm === null && deck.bpm !== null) {
        track.bpm = deck.bpm;
        libraryView.refresh();
      }
    },
  });
});

const getLibrary = () => libraryView.library;
// Sampler: 8 sonidos compartidos por los dos platos, directos al master.
const sampler = new Sampler(ctx, (node) => mixer.connectToMaster(node));
const viewA: DeckView = createDeckView(document.getElementById('deck-a')!, 'A', deckA, deckB, getLibrary, sampler);
const viewB: DeckView = createDeckView(document.getElementById('deck-b')!, 'B', deckB, deckA, getLibrary, sampler);
createMixerView(document.getElementById('mixer')!, mixer, deckA, deckB);

// Solo mientras desarrollamos (npm run dev): deja los platos a mano en la
// consola del navegador (window.__dj) para poder hacer pruebas y medir.
// simulateMidi([0x90, 0x0B, 0x7F]) hace como si la controladora pulsara PLAY del plato A.
if (import.meta.env.DEV) Object.assign(window, { __dj: { ctx, deckA, deckB, mixer, outputs, external, simulateMidi } });

// Para el programa: ¿suena algo? (así, cerrar o recargar sin querer pregunta antes).
// (Si rekordbox sale directo por la mesa, cerrar Stemzo no lo corta: no cuenta.)
Object.assign(window, { __stemzoSonando: () => deckA.isPlaying || deckB.isPlaying || (external.waiting && !external.listenOnly) });

// Botón de asistencia de golpe (afecta a los dos platos).
const assistBtn = document.getElementById('assist') as HTMLButtonElement;
assistBtn.addEventListener('click', () => {
  deckSettings.assist = !deckSettings.assist;
  assistBtn.setAttribute('aria-pressed', String(deckSettings.assist));
  assistBtn.textContent = `Asistencia de golpe: ${deckSettings.assist ? 'ON' : 'OFF'}`;
});

// Vigilante del audio: si deja de sonar, intenta arreglarlo solo y lo apunta
// en el registro (indicador "AUDIO" de arriba).
deckA.name = 'A';
deckB.name = 'B';
const masterMeter = ctx.createAnalyser();
mixer.tap(masterMeter);
const reactivateAudio = () => {
  void ctx.resume();
  void outputs.reconnect('Reactivar audio'); // por si la tarjeta de sonido se había desconectado
  deckA.resetAudio();
  deckB.resetAudio();
};
watchAudio({
  ctx,
  analyser: masterMeter,
  // Mientras manda rekordbox, los platos no salen al master: ese silencio no es un fallo.
  anyPlaying: () => external.side === 'stemzo' && (deckA.isPlaying || deckB.isPlaying),
  rebuild: reactivateAudio,
  reconnect: (why) => void outputs.reconnect(why),
});
createAudioView(document.getElementById('audio-status') as HTMLButtonElement, document.getElementById('audio-panel')!, reactivateAudio);
// Botón "🔊 Salidas": por dónde sale la mesa (altavoces) y por dónde los auriculares.
createOutputsView(document.getElementById('outputs-btn') as HTMLButtonElement, document.getElementById('outputs-panel')!, outputs);

const jumpView = createJumpView(
  document.getElementById('jump-btn') as HTMLButtonElement,
  document.getElementById('jump-panel')!,
  external,
  { a: deckA, b: deckB },
  { get: () => jumpDeck, set: (deck) => (jumpDeck = deck) },
  !!stemzoProgram, // escuchar el PC sin cable solo se puede en el programa
);
// PLAY DA EL SALTO: mientras manda rekordbox, los platos no se oyen; así que PLAY
// (botón, teclas Q y P) entra en Stemzo con ese plato, ya cuadrado.
deckSettings.playJumps = (deck) => {
  if (!external.waiting || (deck.isPlaying && !deck.isPreviewing)) return false;
  jumpDeck = deck;
  jumpView.jump();
  return true;
};
// F9 salta aunque la ventana que tengas delante sea la de rekordbox (solo en el programa).
stemzoProgram?.alSaltar?.(() => jumpView.jump());
stemzoProgram?.saltoActivo?.(false); // por si la página se ha recargado
external.addEventListener('connection', () => stemzoProgram?.saltoActivo?.(external.connected));

// La X de arriba a la derecha (solo en el programa): cierra Stemzo.
document.getElementById('close-app')?.addEventListener('click', () => stemzoProgram?.cerrar());

// Controladora MIDI (botón "MIDI" de arriba + monitor).
createMidiView(document.getElementById('midi') as HTMLButtonElement, document.getElementById('midi-panel')!);

// Ondas grandes que avanzan con la canción (arriba del todo).
const laneA = new ScrollingWave(document.getElementById('lane-a') as HTMLCanvasElement, deckA);
const laneB = new ScrollingWave(document.getElementById('lane-b') as HTMLCanvasElement, deckB);
// Al soltar la onda tras arrastrarla, si sonaba, PLAY otra vez (con asistencia de golpe).
// (Con rekordbox mandando sigue en marcha sin oírse: mover la onda no debe dar el salto.)
laneA.onResume = () => void (external.waiting ? deckA.play() : viewA.toggle());
laneB.onResume = () => void (external.waiting ? deckB.play() : viewB.toggle());

// --- Teclado ------------------------------------------------------------------
//   Plato A: Q = play/pausa, W = CUE (mantener)
//   Plato B: P = play/pausa, O = CUE (mantener)
const typing = (e: KeyboardEvent) => e.target instanceof HTMLInputElement && e.target.type !== 'range';

// SHIFT del teclado: la tecla Mayúsculas (mientras la mantienes).
window.addEventListener('keydown', (e) => {
  if (e.key === 'Shift') setShift('teclado', true);
});
window.addEventListener('keyup', (e) => {
  if (e.key === 'Shift') setShift('teclado', false);
});
// Si cambias de ventana con Mayúsculas (o W / O) pulsada, el "soltar" no llega:
// lo soltamos nosotros (si no, el CUE se quedaría sonando o SHIFT enganchado).
window.addEventListener('blur', () => {
  setShift('teclado', false);
  viewA.cueUp();
  viewB.cueUp();
});

window.addEventListener('keydown', (e) => {
  if (e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
  // Si estás escribiendo (p. ej. en el buscador), las teclas no controlan los platos.
  if (typing(e)) return;
  if (e.code === 'KeyQ') viewA.toggle();
  if (e.code === 'KeyP') viewB.toggle();
  if (e.code === 'KeyW') viewA.cueDown();
  if (e.code === 'KeyO') viewB.cueDown();
  if (e.code === 'KeyJ' && external.connected) jumpView.jump();
});

window.addEventListener('keyup', (e) => {
  if (e.code === 'KeyW') viewA.cueUp();
  if (e.code === 'KeyO') viewB.cueUp();
});

// --- Bucle de pantalla: unas 60 veces por segundo actualiza los platos --------
// ⚠ Si algo fallara al dibujar UNA vez, antes se paraba el bucle entero y la
// pantalla se quedaba CONGELADA (aunque la música siguiera). Ahora cada parte va
// protegida y el bucle sigue siempre; el fallo se apunta una sola vez.
const drawErrors = new Set<string>();
function safeDraw(name: string, draw: () => void): void {
  try {
    draw();
  } catch (err) {
    if (!drawErrors.has(name)) {
      drawErrors.add(name);
      audioHealth.log(`Error al dibujar ${name}: ${err}`);
    }
  }
}
function frame(): void {
  requestAnimationFrame(frame); // lo primero: pase lo que pase, el siguiente fotograma llega
  safeDraw('plato A', () => viewA.render());
  safeDraw('plato B', () => viewB.render());
  safeDraw('onda A', () => laneA.draw());
  safeDraw('onda B', () => laneB.draw());
  safeDraw('salto', () => jumpView.render());
  safeDraw('faders', updateFaderFills); // relleno de color de los faders, hasta su tapa
}
requestAnimationFrame(frame);
