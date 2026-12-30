/**
 * MAPA de la Pioneer DDJ-FLX4: qué mensaje MIDI manda cada botón, fader o
 * rueda, y qué control de la app mueve (los nombres de src/midi/controls.ts).
 *
 * Un mensaje MIDI son 3 números (en hexadecimal, por eso llevan "0x"):
 *
 *     0x90   0x0B   0x7F
 *     ────   ────   ────
 *     tipo   cuál   valor
 *
 *  - TIPO: 0x9_ = botón (nota), 0xB_ = fader/rueda (control). El último
 *    dígito es el CANAL: la FLX4 usa el 0 para el plato izquierdo, el 1 para
 *    el derecho, el 6 para lo del centro (crossfader, filtros, navegador) y
 *    el 7 y el 9 para los pads de cada plato.
 *  - CUÁL: el número de ese botón o fader.
 *  - VALOR: botones 0x7F = pulsado, 0x00 = soltado; faders de 0 a 127.
 *
 * Los faders y ruedas de la FLX4 son de alta precisión ("14 bits"): mandan
 * dos mensajes, el grueso (MSB) y el fino (LSB, el mismo número + 0x20).
 *
 * ⚠ Estos números salen de la documentación pública de MIDI de Pioneer y de
 * otros programas libres. Si alguno no responde, el MONITOR MIDI de la app
 * (botón "MIDI" arriba) enseña qué mensaje llega al tocarlo, y basta con
 * corregir aquí su número.
 */

export type BindingKind =
  | 'button' // botón: pulsar / soltar
  | 'fader' // fader o rueda con tope (0 a 1)
  | 'relative' // rueda sin tope: 0x01 = un clic a la derecha, 0x7F = uno a la izquierda
  | 'jog'; // plato: 0x40 = quieto; más = adelante, menos = atrás

export interface MidiBinding {
  /** Tipo + canal (p. ej. 0x90 = botón del canal 0). */
  status: number;
  /** Qué botón o fader. */
  data1: number;
  kind: BindingKind;
  /** El control de la app (ver controls.ts). */
  control: string;
  /** Fader al revés (arriba = 0). */
  invert?: boolean;
}

/** Una luz de la controladora: el mensaje que la enciende (valor 0x7F) o apaga (0x00). */
export interface MidiLight {
  status: number;
  data1: number;
}

export interface ControllerMap {
  name: string;
  /** Cómo reconocer la controladora por el nombre que da Windows. */
  match: RegExp;
  bindings: MidiBinding[];
  lights: Record<string, MidiLight[]>;
}

const NOTE = 0x90;
const CC = 0xb0;

/** Lo de cada plato: igual en los dos, cambia el canal (0 = A, 1 = B; pads 7 y 9). */
function deck(letter: 'A' | 'B', ch: number, padCh: number): { bindings: MidiBinding[]; lights: Record<string, MidiLight[]> } {
  const btn = (data1: number, control: string): MidiBinding => ({ status: NOTE + ch, data1, kind: 'button', control: `${letter}.${control}` });
  const fader = (data1: number, control: string, invert = false): MidiBinding => ({
    status: CC + ch,
    data1,
    kind: 'fader',
    control: `${letter}.${control}`,
    invert,
  });

  const bindings: MidiBinding[] = [
    // Transporte
    btn(0x0b, 'play'),
    btn(0x0c, 'cue'),
    btn(0x58, 'sync'),
    // SHIFT (el comodín). Con SHIFT pulsado, la mesa manda OTRO número para
    // algunos botones: SHIFT + SYNC llega como 0x5C → desincronizar.
    { status: NOTE + ch, data1: 0x3f, kind: 'button', control: 'shift' },
    btn(0x5c, 'syncOff'),
    // En la FLX4, SHIFT + BEAT SYNC llega como 0x60 (el de cada plato por su canal:
    // 90 60 = izquierda, 91 60 = derecha) → esa canción vuelve poco a poco a su BPM original.
    btn(0x60, 'syncOff'),
    // SHIFT + CUE llega como 0x48 → volver al principio de la canción.
    // ⚠ Sacado de la documentación (no comprobado con la mesa todavía).
    btn(0x48, 'cueStart'),
    // Botón CUE de AURICULARES de cada canal (pre-escucha en los cascos)
    btn(0x54, 'headCue'),
    // Tempo (fader largo). En Pioneer, ARRIBA = más lento (−) y ABAJO = más rápido (+).
    // ⚠ A comprobar con la mesa: si sale al revés, poner `true` (invertir).
    fader(0x00, 'tempo', false),
    // Loops: IN, OUT, RELOOP/EXIT (quita o vuelve a poner el loop) y CUE/LOOP CALL ◀ ▶ (mitad / doble)
    btn(0x10, 'loopIn'),
    btn(0x11, 'loopOut'),
    btn(0x4d, 'loop'),
    btn(0x51, 'loopHalf'),
    btn(0x53, 'loopDouble'),
    // Los 4 botones de modo de encima de los pads, de izquierda a derecha
    // (en la mesa pone HOT CUE, PAD FX 1, BEAT JUMP y SAMPLER), eligen en la app:
    //   1º → STEMS · 2º → HOT CUES · 3º → BEAT JUMP · 4º → SAMPLER
    // Con SHIFT pulsado mandan otros números (0x69, 0x6B, 0x6D, 0x6F): hacen lo mismo.
    btn(0x1b, 'padPage.stems'),
    btn(0x1e, 'padPage.hotcues'),
    btn(0x20, 'padPage.beatjump'),
    btn(0x22, 'padPage.sampler'),
    btn(0x69, 'padPage.stems'),
    btn(0x6b, 'padPage.hotcues'),
    btn(0x6d, 'padPage.beatjump'),
    btn(0x6f, 'padPage.sampler'),
    // Plato (jog): tocar la parte de arriba, girar tocándola, girar por el borde
    btn(0x36, 'jogTouch'),
    { status: CC + ch, data1: 0x22, kind: 'jog', control: `${letter}.jogTop` },
    { status: CC + ch, data1: 0x21, kind: 'jog', control: `${letter}.jogSide` },
    // Mixer (cada canal va en el canal MIDI de su plato)
    fader(0x04, 'gain'),
    fader(0x07, 'eqHigh'),
    fader(0x0b, 'eqMid'),
    fader(0x0f, 'eqLow'),
    fader(0x13, 'volume'),
    // Filtro (rueda CFX): va por el canal 6, uno por plato
    { status: CC + 6, data1: letter === 'A' ? 0x17 : 0x18, kind: 'fader', control: `${letter}.filter` },
    // Cargar la canción elegida en la lista (botones LOAD, canal 6)
    { status: NOTE + 6, data1: letter === 'A' ? 0x46 : 0x47, kind: 'button', control: `${letter}.load` },
  ];

  // Pads: 8 por plato. Cada modo de la FLX4 usa otra tanda de números
  // (hot cue 0x00-0x07, pad fx 0x10-0x17, beat jump 0x20-0x27…); para nosotros
  // da igual el modo: el pad nº (número % 8) hace lo que diga la página de la app.
  for (let note = 0; note < 0x80; note++) {
    bindings.push({ status: NOTE + padCh, data1: note, kind: 'button', control: `${letter}.pad${(note % 8) + 1}` });
  }

  const light = (data1: number, status = NOTE + ch): MidiLight => ({ status, data1 });
  const lights: Record<string, MidiLight[]> = {
    [`${letter}.play`]: [light(0x0b)],
    [`${letter}.cue`]: [light(0x0c)],
    [`${letter}.sync`]: [light(0x58)],
    [`${letter}.loop`]: [light(0x10), light(0x11)],
    [`${letter}.headCue`]: [light(0x54)],
    // Luz del botón del modo de pads elegido
    [`${letter}.padPage.stems`]: [light(0x1b)],
    [`${letter}.padPage.hotcues`]: [light(0x1e)],
    [`${letter}.padPage.beatjump`]: [light(0x20)],
    [`${letter}.padPage.sampler`]: [light(0x22)],
  };
  // Luz de cada pad. Cada modo de la mesa usa su tanda de números
  // (0x00…, 0x10…, 0x20…, 0x30…): la mandamos a las 4 para que se vea en cualquiera.
  for (let i = 0; i < 8; i++) {
    lights[`${letter}.pad${i + 1}`] = [0x00, 0x10, 0x20, 0x30].map((base) => light(base + i, NOTE + padCh));
  }
  return { bindings, lights };
}

const a = deck('A', 0, 7);
const b = deck('B', 1, 9);

export const DDJ_FLX4: ControllerMap = {
  name: 'Pioneer DDJ-FLX4',
  match: /FLX4/i,
  bindings: [
    ...a.bindings,
    ...b.bindings,
    // Centro de la mesa (canal 6)
    { status: CC + 6, data1: 0x1f, kind: 'fader', control: 'xfader' },
    { status: CC + 6, data1: 0x40, kind: 'relative', control: 'browse' }, // rueda del navegador
    // Botón FX SELECT (cambiar de efecto): siguiente FX; con SHIFT, el anterior.
    // Comprobado con la mesa: llega como 94 63, por el canal 4 como los otros
    // botones del centro. (Antes solo estaba "aprendido" en Chrome, y en el
    // programa instalado se perdía: ahora va en el mapa de fábrica.)
    { status: NOTE + 4, data1: 0x63, kind: 'button', control: 'cfx.next' },
    // Con SHIFT pulsado, FX SELECT llega como 94 64: también cambia de efecto
    // (con SHIFT va al anterior).
    { status: NOTE + 4, data1: 0x64, kind: 'button', control: 'cfx.next' },
    // Ruedas de volumen del centro (comprobadas con la mesa en el monitor MIDI).
    // Son de alta precisión: el número fino (+0x20: 0x28, 0x2C, 0x2D) se apunta solo.
    { status: CC + 6, data1: 0x08, kind: 'fader', control: 'master' }, // MASTER LEVEL
    { status: CC + 6, data1: 0x0c, kind: 'fader', control: 'phones.mix' }, // HEADPHONES MIX (CUE ↔ MASTER)
    { status: CC + 6, data1: 0x0d, kind: 'fader', control: 'phones.volume' }, // HEADPHONES LEVEL
    // Botones que cambian las ruedas del medio de cada canal entre EQ y STEMS
    // (comprobados con la mesa: llegan como 94 4A y 94 4B, canal 4).
    { status: NOTE + 4, data1: 0x4a, kind: 'button', control: 'A.eqStemsToggle' },
    { status: NOTE + 4, data1: 0x4b, kind: 'button', control: 'B.eqStemsToggle' },
  ],
  lights: { ...a.lights, ...b.lights },
};
