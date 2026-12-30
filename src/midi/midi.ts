/**
 * Conexión con la controladora por MIDI (Web MIDI, viene con Chrome y Edge).
 *
 *  1. Pide permiso al navegador para usar dispositivos MIDI.
 *  2. Busca una controladora que conozcamos (por su nombre) y la escucha.
 *  3. Cada mensaje que llega lo busca en el MAPA de esa controladora y mueve
 *     el control de la app que corresponde (src/midi/controls.ts).
 *  4. Al revés: cuando la app enciende una luz (p. ej. PLAY sonando), manda
 *     el mensaje para encenderla en la controladora.
 *
 * Si se desenchufa y se vuelve a enchufar, se reconecta sola.
 */
import { currentLights, onLight, pressControl, setControlValue, turnControl } from './controls';
import { DDJ_FLX4, type ControllerMap, type MidiBinding } from './ddj-flx4';
import { INPULSE_500 } from './inpulse-500';

/**
 * Todas las controladoras que conocemos. Al enchufar una, se elige su mapa
 * por el nombre que da Windows (si no la conocemos, se usa el de la FLX4).
 */
const CONTROLLER_MAPS: ControllerMap[] = [DDJ_FLX4, INPULSE_500];

/** Un mensaje recibido, para enseñarlo en el monitor MIDI. */
export interface MonitorEntry {
  /** Los 3 números en hexadecimal, p. ej. "90 0B 7F". */
  hex: string;
  /** El control de la app al que ha ido (null = este botón no está en el mapa). */
  control: string | null;
}

export interface MidiStatus {
  /** Nombre de la controladora conectada (null = ninguna). */
  device: string | null;
  /** Mensaje para la pantalla (errores, avisos). */
  message: string;
}

type Listener<T> = (value: T) => void;
const statusListeners = new Set<Listener<MidiStatus>>();
const monitorListeners = new Set<Listener<MonitorEntry>>();

let access: MIDIAccess | null = null;
let input: MIDIInput | null = null;
let output: MIDIOutput | null = null;
let map: ControllerMap = DDJ_FLX4;
let status: MidiStatus = { device: null, message: 'Sin controladora' };

/** Mensaje → binding. Clave "estado:número", p. ej. "176:19" (0xB0 0x13). */
let lookup = new Map<string, { binding: MidiBinding; fine: boolean }>();
/** Últimos valores gruesos (MSB) y finos (LSB) de cada fader de alta precisión. */
const msb = new Map<string, number>();
const lsb = new Map<string, number>();

export function onMidiStatus(listener: Listener<MidiStatus>): void {
  statusListeners.add(listener);
  listener(status);
}

export function onMidiMessage(listener: Listener<MonitorEntry>): void {
  monitorListeners.add(listener);
}

function setStatus(next: MidiStatus): void {
  status = next;
  for (const l of statusListeners) l(status);
}

export function midiSupported(): boolean {
  return 'requestMIDIAccess' in navigator;
}

// --- LA MESA LA USA REKORDBOX -------------------------------------------------------
//
// Con rekordbox y Stemzo abiertos a la vez, los dos harían caso a los mismos
// botones. Con esta opción Stemzo suelta la mesa del todo (ni botones ni luces) y
// se maneja con ratón y teclado. Se recuerda entre una vez y otra.

const RELEASED_KEY = 'dj-app:mesa-la-usa-rekordbox';
let released = loadReleased();

function loadReleased(): boolean {
  try {
    return localStorage.getItem(RELEASED_KEY) === 'si';
  } catch {
    return false;
  }
}

/** ¿Hemos dejado la mesa para rekordbox? */
export function midiReleased(): boolean {
  return released;
}

export async function setMidiReleased(next: boolean): Promise<void> {
  released = next;
  try {
    localStorage.setItem(RELEASED_KEY, next ? 'si' : 'no');
  } catch {
    // sin almacenamiento: vale hasta cerrar
  }
  if (!next) return connectMidi();
  const [oldInput, oldOutput] = [input, output];
  input = output = null; // primero: así nada más entra ni sale
  pending.clear();
  releaseHeld();
  cancelLearn();
  showReleased();
  if (oldInput) oldInput.onmidimessage = null;
  // Cerrarlas de verdad: en algunos Windows solo un programa puede tener la mesa.
  await Promise.allSettled([oldInput?.close(), oldOutput?.close()]);
}

function showReleased(): void {
  setStatus({ device: null, message: 'La mesa la usa rekordbox: Stemzo no le hace caso (se cambia en "⇄ rekordbox").' });
}

/** Pide permiso y empieza a escuchar. Se llama al pulsar el botón "MIDI". */
export async function connectMidi(): Promise<void> {
  if (released) {
    showReleased();
    return;
  }
  if (!midiSupported()) {
    setStatus({ device: null, message: 'Este navegador no tiene MIDI. Usa Chrome o Edge.' });
    return;
  }
  if (!access) {
    try {
      access = await navigator.requestMIDIAccess();
    } catch {
      setStatus({ device: null, message: 'Permiso MIDI denegado (mira el candado de la barra de direcciones).' });
      return;
    }
    access.addEventListener('statechange', pickDevice); // enchufar / desenchufar
    onLight(sendLight);
    // Por si Windows no avisa al volver a enchufar la mesa (pasa a veces): cada
    // 2 s, si no hay mesa conectada, volvemos a mirar.
    setInterval(() => {
      if (!input || input.state !== 'connected') pickDevice();
    }, 2000);
  }
  pickDevice();
}

// --- BOTONES QUE SE QUEDAN "PULSADOS" ------------------------------------------------
//
// Si la mesa se desconecta MIENTRAS mantienes un botón (SHIFT, CUE, tocando el
// plato…), el "soltar" no llega nunca y la app lo creería pulsado para siempre
// (SHIFT enganchado, el plato frenado…). Apuntamos lo que está pulsado y, si la
// mesa se va, lo soltamos nosotros.
const held = new Set<string>();

function releaseHeld(): void {
  for (const control of held) safely(() => pressControl(control, false));
  held.clear();
}

/** Ejecuta un control sin que un fallo en él tumbe la lectura de la mesa. */
function safely(action: () => void): void {
  try {
    action();
  } catch (err) {
    console.error('Error en un control de la mesa', err);
  }
}

/** Elige la controladora: primero una que conozcamos; si no, la primera que haya. */
function pickDevice(): void {
  if (!access || released) return;
  const inputs = [...access.inputs.values()].filter((i) => i.state === 'connected');
  const known = inputs.find((i) => CONTROLLER_MAPS.some((m) => m.match.test(i.name ?? '')));
  const next = known ?? inputs[0] ?? null;
  if (!next && !input) {
    const waiting = 'No hay ninguna controladora conectada: enchúfala y se conecta sola';
    if (status.message !== waiting) setStatus({ device: null, message: waiting });
    return;
  }
  if (next === input) {
    // Misma controladora. Pero al volver a enchufarla, Windows a veces avisa
    // primero de la ENTRADA (botones) y un momento después de la SALIDA (luces):
    // si la salida acaba de aparecer, la cogemos y le ponemos las luces al día.
    const out = input ? ([...access.outputs.values()].find((o) => o.name === input!.name && o.state === 'connected') ?? null) : null;
    if (out !== output) {
      output = out;
      for (const [id, on] of currentLights()) sendLight(id, on);
    }
    return;
  }

  if (input) input.onmidimessage = null;
  releaseHeld(); // la mesa de antes se ha ido: nada se queda pulsado
  input = next;
  pending.clear(); // lo que iba para la mesa anterior ya no vale
  if (!input) {
    output = null;
    setStatus({ device: null, message: 'No hay ninguna controladora conectada' });
    return;
  }
  map = CONTROLLER_MAPS.find((m) => m.match.test(input!.name ?? '')) ?? DDJ_FLX4;
  buildLookup();
  input.onmidimessage = (e) => handle(e.data);
  // Abrimos la mesa a propósito para enterarnos si NO se puede: en Windows solo
  // UN programa a la vez puede usarla (rekordbox, Serato, otra ventana con Stemzo…).
  const opening = input;
  opening.open().catch(() => {
    if (input !== opening) return;
    setStatus({
      device: null,
      message: `No puedo usar ${opening.name}: la está usando otro programa (rekordbox, Serato, Chrome con Stemzo…). Ciérralo y vuelve a enchufar la mesa.`,
    });
  });
  // La salida (para las luces) suele llamarse igual que la entrada.
  output = [...access.outputs.values()].find((o) => o.name === input!.name && o.state === 'connected') ?? null;
  setStatus({
    device: input.name ?? 'Controladora',
    message: known ? `Conectada: ${input.name}` : `Conectada: ${input.name} (no la conozco: uso el mapa de la ${map.name})`,
  });
  // Ponemos sus luces como están en la app.
  for (const [id, on] of currentLights()) sendLight(id, on);
}

/**
 * Para PROBAR sin controladora: hace como si la mesa hubiera mandado este
 * mensaje, p. ej. simulateMidi([0x90, 0x0B, 0x7F]) = pulsar PLAY del plato A.
 * (Solo se usa desde la consola del navegador en modo desarrollo.)
 */
export function simulateMidi(bytes: number[], controller?: string): void {
  // Opcional: con qué mapa probar, p. ej. simulateMidi([0x91, 0x07, 0x7F], 'Inpulse 500').
  const wanted = controller ? CONTROLLER_MAPS.find((m) => m.match.test(controller)) : undefined;
  if (wanted && wanted !== map) {
    map = wanted;
    buildLookup();
  }
  if (!lookup.size) buildLookup();
  handle(new Uint8Array(bytes));
}

// --- APRENDER ----------------------------------------------------------------------
//
// Para los botones que no sabemos qué número mandan (o para otra controladora):
// eliges una función, pulsas "Aprender" y tocas el botón de la mesa. Se guarda
// en el navegador y manda sobre el mapa de fábrica.

const LEARNED_KEY = 'dj-app:midi-aprendido';

function loadLearned(): MidiBinding[] {
  try {
    const saved = JSON.parse(localStorage.getItem(LEARNED_KEY) ?? '[]');
    return Array.isArray(saved) ? saved : [];
  } catch {
    return [];
  }
}

let learned: MidiBinding[] = loadLearned();
/** Si estamos esperando a que toques un botón para aprenderlo: a qué función irá. */
let learning: { control: string; done: (hex: string) => void } | null = null;

/** Lo siguiente que toques en la mesa (un botón) hará `control`. Devuelve el mensaje aprendido. */
export function learn(control: string): Promise<string> {
  learning?.done(''); // si ya esperábamos otra cosa, la cancelamos
  return new Promise((resolve) => {
    learning = { control, done: resolve };
  });
}

export function cancelLearn(): void {
  learning?.done('');
  learning = null;
}

/** Lo aprendido hasta ahora (para enseñarlo en el monitor). */
export function learnedBindings(): MidiBinding[] {
  return [...learned];
}

export function forgetLearned(): void {
  learned = [];
  try {
    localStorage.removeItem(LEARNED_KEY);
  } catch {
    // nada
  }
  buildLookup();
}

function saveLearned(binding: MidiBinding): void {
  // Un botón solo puede hacer una cosa: quitamos lo que tuviera antes ese botón.
  learned = learned.filter((b) => !(b.status === binding.status && b.data1 === binding.data1));
  learned.push(binding);
  try {
    localStorage.setItem(LEARNED_KEY, JSON.stringify(learned));
  } catch {
    // sin almacenamiento: vale hasta recargar
  }
  buildLookup();
}

function buildLookup(): void {
  lookup = new Map();
  for (const binding of [...map.bindings, ...learned]) {
    lookup.set(`${binding.status}:${binding.data1}`, { binding, fine: false });
    // Faders de alta precisión: el fino llega con el número + 0x20.
    if (binding.kind === 'fader' && binding.data1 < 0x20) {
      lookup.set(`${binding.status}:${binding.data1 + 0x20}`, { binding, fine: true });
    }
  }
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).toUpperCase().padStart(2, '0')).join(' ');
}

function handle(data: Uint8Array | null): void {
  if (!data || data.length < 3) return;
  let [st, data1, value] = data;
  // "Nota apagada" (0x8_) es lo mismo que soltar un botón: la tratamos como 0x9_ con valor 0.
  if ((st & 0xf0) === 0x80) {
    st = 0x90 | (st & 0x0f);
    value = 0;
  }
  // ¿Estamos aprendiendo? El primer botón que se PULSE (nota con valor) se queda con la función.
  if (learning && (st & 0xf0) === 0x90 && value > 0) {
    const { control, done } = learning;
    learning = null;
    saveLearned({ status: st, data1, kind: 'button', control });
    for (const l of monitorListeners) l({ hex: hex(data), control: `${control} (aprendido)` });
    done(hex(data));
    return;
  }

  const found = lookup.get(`${st}:${data1}`);
  for (const l of monitorListeners) l({ hex: hex(data), control: found?.binding.control ?? null });
  if (!found) return;

  const { binding, fine } = found;
  switch (binding.kind) {
    case 'button':
      if (value > 0) held.add(binding.control);
      else held.delete(binding.control);
      safely(() => pressControl(binding.control, value > 0));
      break;
    case 'relative':
      safely(() => turnControl(binding.control, value < 64 ? value : value - 128));
      break;
    case 'jog':
      safely(() => turnControl(binding.control, value - 64));
      break;
    case 'fader': {
      const key = `${binding.status}:${binding.data1}`;
      if (fine) lsb.set(key, value);
      else msb.set(key, value);
      // 14 bits: grueso × 128 + fino → de 0 a 16383.
      let position = ((msb.get(key) ?? 0) * 128 + (lsb.get(key) ?? 0)) / 16383;
      if (binding.invert) position = 1 - position;
      safely(() => setControlValue(binding.control, position));
      break;
    }
  }
}

function sendLight(id: string, on: boolean): void {
  if (!output) return;
  for (const light of map.lights[id] ?? []) queueSend([light.status, light.data1, on ? 0x7f : 0x00]);
}

// --- COLA DE MENSAJES A LA MESA (para no saturarla) -----------------------------------
//
// ⚠ Las mesas Pioneer de esta familia se pueden COLGAR si les llegan muchos
// mensajes de golpe (luces tenues y no responde hasta desenchufarla). Al cambiar
// de página de pads, por ejemplo, salían decenas de mensajes de luces a la vez.
//
// Ahora los mensajes esperan en una cola y salen poco a poco: como mucho
// LIGHTS_PER_TICK cada TICK_MS (unos 400 por segundo, de sobra para las luces).
// Y si una luz cambia varias veces antes de salir, solo se manda su último estado.

const TICK_MS = 10;
const LIGHTS_PER_TICK = 4;
/** Mensajes pendientes, uno por luz ("tipo:número" → mensaje). */
const pending = new Map<string, number[]>();
let flushTimer: ReturnType<typeof setTimeout> | null = null;

function queueSend(message: number[]): void {
  const key = `${message[0]}:${message[1]}`;
  pending.delete(key); // así pasa al final de la cola con su valor nuevo
  pending.set(key, message);
  if (!flushTimer) flushTimer = setTimeout(flush, 0);
}

function flush(): void {
  flushTimer = null;
  let sent = 0;
  for (const [key, message] of pending) {
    if (sent >= LIGHTS_PER_TICK) break;
    pending.delete(key);
    if (!output) continue;
    try {
      output.send(message);
    } catch {
      // controladora desenchufada justo ahora: no pasa nada
    }
    sent++;
  }
  if (pending.size) flushTimer = setTimeout(flush, TICK_MS);
}
