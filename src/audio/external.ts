/**
 * REKORDBOX DENTRO DE STEMZO, y el SALTO entre los dos.
 *
 *   rekordbox ─→ cable virtual ─→ (aquí) ─→ volumen de rekordbox ─┐
 *                                                                 ├─→ master ─→ altavoces
 *   platos A y B de Stemzo ─────────────→ volumen de Stemzo ──────┘
 *
 * QUIÉN SACA EL SONIDO DE REKORDBOX (`listenOnly`):
 *  - LA MESA (lo normal para pinchar): rekordbox sale siempre por la mesa, igual
 *    que Stemzo. Aquí solo lo ESCUCHAMOS, para reconocer la canción y cuadrar;
 *    nunca lo sacamos. Para oírlo sin quitárselo a la mesa se usa el botón
 *    "PC MASTER OUT" de rekordbox, que manda una copia a los altavoces del PC
 *    (y Stemzo los silencia).
 *  - STEMZO: rekordbox no usa la mesa y su sonido sale a través de Stemzo, como
 *    en el dibujo.
 *
 * Hay dos formas de que llegue el sonido:
 *  - SIN INSTALAR NADA (solo en el programa): rekordbox suena por los altavoces
 *    del PC, Stemzo los silencia y se queda con ese sonido. Stemzo tiene que
 *    salir por OTRO sitio (la mesa): si no, se oiría a sí mismo en bucle.
 *  - Con un cable virtual, como en el dibujo.
 *
 * El "cable virtual" es una salida de sonido falsa de Windows: rekordbox suena
 * "por ella" y Stemzo la escucha como si fuera un micrófono. Así Stemzo es el
 * único que usa los altavoces y el SALTO es una mezcla normal: uno baja
 * mientras el otro sube.
 *
 * Al saltar a Stemzo:
 *  - si la canción cargada es LA MISMA, sigue desde el mismo punto;
 *  - si es otra, entra en su punto de inicio, a la vez que un golpe de rekordbox.
 */
import recorderUrl from './recorder-processor.ts?worker&url';
import type { Deck } from './deck';
import type { Mixer } from './mixer';
import type { AudioOutputs } from './outputs';
import type { Heard, ToListener } from './listen-worker';

/** En la lista de entradas: escuchar los altavoces del PC, sin cable. */
export const PC_SOUND = 'sonido-del-pc';

export type Side = 'stemzo' | 'rekordbox';

/** Más diferencia de tempo que esto no se cuadra (sonaría muy forzado). */
const MAX_TEMPO_CHANGE = 0.12;
/** Margen para prepararlo todo antes de que empiece a sonar. */
const LEAD = 0.1;

interface HeardBeats {
  bpm: number;
  /** Momento (reloj de audio) de uno de los golpes. */
  beatAt: number;
}

interface FoundSong {
  deck: Deck;
  trackId: string | null;
  /** En el momento `at` (reloj de audio), rekordbox iba por el segundo `position`. */
  at: number;
  position: number;
  rate: number;
  /** Otra parte de la canción es casi igual: puede no ser el trozo exacto. */
  doubtful: boolean;
}

export class ExternalInput extends EventTarget {
  side: Side = 'stemzo';
  connected = false;
  /** Ritmo de rekordbox (null = todavía no lo sabemos). */
  beats: HeardBeats | null = null;
  /** Dónde va la canción, si es la misma que tenemos en un plato. */
  found: FoundSong | null = null;
  /** true = rekordbox ya suena por la mesa: solo lo escuchamos, no lo sacamos. */
  listenOnly = true;
  /**
   * AJUSTE FINO (segundos), solo al escuchar: cuánto más tarde nos llega
   * rekordbox a nosotros que a la mesa. Se corrige una vez, de oído.
   */
  fineAdjust = 0;
  /** Hasta cuándo dura la mezcla en marcha (reloj de audio). */
  private busyUntil = 0;

  private stream: MediaStream | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private recorder: AudioWorkletNode | null = null;
  private readonly trim: GainNode;
  private readonly fade: GainNode;
  private readonly meter: AnalyserNode;
  /** El hilo que hace las cuentas (ver listen-worker.ts). */
  private listener: Worker | null = null;
  /** BPM que marca rekordbox, si el usuario lo ha escrito (null = lo calculamos). */
  knownBpm: number | null = null;
  /** Número de cada canción que hemos mandado al hilo. */
  private songKeys = new WeakMap<AudioBuffer, number>();
  private sentKey: number | null = null;
  private lastKey = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private analysing = false;
  private session = 0;
  private readonly ctx: AudioContext;
  private readonly mixer: Mixer;
  private readonly outputs: AudioOutputs;
  /** Los altavoces del PC que estamos escuchando (null = por cable). */
  private pcOutput: string | null = null;
  /** El plato con el que se entraría al saltar. */
  private readonly target: () => Deck;

  constructor(ctx: AudioContext, mixer: Mixer, outputs: AudioOutputs, target: () => Deck) {
    super();
    this.ctx = ctx;
    this.mixer = mixer;
    this.target = target;
    this.outputs = outputs;
    // Si Stemzo pasa a sonar por los altavoces que escucha (p. ej. al soltarse la mesa), cortamos el bucle.
    outputs.addEventListener('change', () => {
      if (this.pcOutput && outputs.usesOutput(this.pcOutput)) {
        this.cut('Stemzo ha pasado a sonar por los altavoces del PC. Revisa la mesa y "Salidas".');
      }
    });
    this.trim = ctx.createGain();
    this.fade = ctx.createGain();
    this.fade.gain.value = 0;
    this.meter = ctx.createAnalyser();
    this.trim.connect(this.fade);
    mixer.connectToMaster(this.fade);
  }

  // --- Conectar y desconectar ---------------------------------------------------

  /** Entradas de sonido del ordenador (el cable virtual sale aquí). */
  async listInputs(): Promise<{ id: string; label: string }[]> {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices
      .filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications')
      .map((d, i) => ({ id: d.deviceId, label: d.label || `Entrada ${i + 1}` }));
  }

  async connect(deviceId: string): Promise<void> {
    this.disconnect();
    const session = this.session;
    // Sin los "arreglos" que Windows y Chrome aplican a la voz: estropean la música.
    const music = {
      channelCount: { ideal: 2 },
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    };
    let pcOutput: string | null = null;
    let stream: MediaStream;
    if (deviceId === PC_SOUND) {
      const speakers = await this.outputs.windowsOutput();
      if (!speakers) throw new Error('no sé cuáles son los altavoces de Windows');
      if (this.outputs.usesOutput(speakers.id)) {
        throw new Error(
          `Stemzo y Windows salen por el mismo sitio (${speakers.label}). En "Salidas" elige la mesa para Stemzo, y en Windows deja los altavoces del PC`,
        );
      }
      pcOutput = speakers.id;
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: music });
      stream.getVideoTracks().forEach((t) => t.stop()); // la imagen no la queremos para nada
    } else {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { ...music, deviceId: { exact: deviceId } } });
    }
    if (session !== this.session) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    this.pcOutput = pcOutput;
    await this.connectStream(stream);
  }

  /** Igual, pero con un sonido ya abierto. */
  async connectStream(stream: MediaStream): Promise<void> {
    const session = ++this.session;
    this.stream = stream;
    await this.ctx.audioWorklet.addModule(recorderUrl);
    await this.ctx.resume();
    if (session !== this.session) return;
    this.source = this.ctx.createMediaStreamSource(stream);
    this.source.connect(this.trim);
    this.source.connect(this.meter); // antes del volumen: mide lo que llega
    const recorder = new AudioWorkletNode(this.ctx, 'recorder', { numberOfInputs: 1, numberOfOutputs: 1 });
    const listener = new Worker(new URL('./listen-worker.ts', import.meta.url), { type: 'module' });
    this.listener = listener;
    recorder.port.onmessage = ({ data }: MessageEvent<{ samples: Float32Array; end: number }>) =>
      this.tell({ type: 'sound', samples: data.samples, end: data.end }, [data.samples.buffer]);
    this.source.connect(recorder);
    recorder.connect(this.ctx.destination); // no suena (sale vacío): solo para que el navegador lo mantenga en marcha
    this.recorder = recorder;
    // Si el cable desaparece, volvemos a Stemzo para no quedarnos en silencio.
    stream.getAudioTracks()[0]?.addEventListener('ended', () => {
      if (this.stream === stream) this.cut('Ha dejado de llegar el sonido de rekordbox.');
    });
    this.connected = true;
    // Si Stemzo ya está sonando, sigue Stemzo; si no, manda rekordbox (modo espera).
    this.setSide(this.anyDeckPlaying() ? 'stemzo' : 'rekordbox');
    this.timer = setInterval(() => void this.analyse(), 2500);
    this.dispatchEvent(new Event('connection'));
    this.changed();
  }

  disconnect(): void {
    this.session++;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.source?.disconnect();
    this.recorder?.disconnect();
    if (this.recorder) this.recorder.port.onmessage = null;
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = this.source = this.recorder = null;
    this.pcOutput = null;
    this.listener?.terminate();
    this.listener = null;
    this.sentKey = null;
    this.analysing = false;
    this.beats = this.found = null;
    this.connected = false;
    this.busyUntil = 0;
    this.setSide('stemzo'); // los platos vuelven a sonar como siempre
    this.dispatchEvent(new Event('connection'));
    this.changed();
  }

  /** Desconexión que no ha pedido el usuario: hay que avisarle. */
  private cut(why: string): void {
    this.disconnect();
    this.dispatchEvent(new CustomEvent('cut', { detail: why }));
  }

  /** ¿Hay algún plato sonando? Lo pone main.ts. */
  anyDeckPlaying: () => boolean = () => false;

  /** Volumen de rekordbox (1 = tal como llega). */
  setTrim(value: number): void {
    this.trim.gain.setTargetAtTime(value, this.ctx.currentTime, 0.01);
  }

  /** Nivel de lo que llega de rekordbox ahora (0 a 1). */
  level(): number {
    if (!this.connected) return 0;
    const data = new Float32Array(this.meter.fftSize);
    this.meter.getFloatTimeDomainData(data);
    let peak = 0;
    for (const v of data) peak = Math.max(peak, Math.abs(v));
    return Math.min(1, peak);
  }

  /** ¿Manda rekordbox? (los platos de Stemzo no se oyen hasta saltar) */
  get waiting(): boolean {
    return this.connected && this.side === 'rekordbox';
  }

  get busy(): boolean {
    return this.ctx.currentTime < this.busyUntil;
  }

  // --- Escuchar: ritmo y posición -----------------------------------------------

  private tell(message: ToListener, transfer: Transferable[] = []): void {
    this.listener?.postMessage(message, transfer);
  }

  private async analyse(): Promise<void> {
    if (this.analysing || !this.listener) return;
    if (this.level() < 0.001) {
      // Silencio: lo que supiéramos ya no vale.
      this.tell({ type: 'reset' });
      this.beats = this.found = null;
      this.changed();
      return;
    }
    this.analysing = true;
    const session = this.session;
    const listener = this.listener;
    // ¿Es la misma canción que la del plato con el que vamos a entrar?
    const deck = this.target();
    const trackId = deck.trackId;
    // (Aunque el plato esté en marcha: con rekordbox mandando no se oye, y al saltar lo recolocamos.)
    const compare = this.side === 'rekordbox' && deck.loaded;
    const key = compare ? await this.sendSong(deck) : null;
    if (session !== this.session) return;
    const heard = await new Promise<Heard | null>((resolve) => {
      listener.onmessage = (e: MessageEvent<Heard>) => resolve(e.data);
      listener.onerror = () => resolve(null);
      this.tell({ type: 'analyse', key, sampleRate: this.ctx.sampleRate, knownBpm: this.knownBpm });
    });
    if (session !== this.session) return;
    this.analysing = false;
    const match = heard?.match ?? null;
    this.beats = heard?.beats ?? null;
    // Si una vez no la reconoce (un efecto, un corte…), nos fiamos unos segundos de lo último.
    const last = compare ? this.foundFor(deck) : null;
    const recent = last && this.ctx.currentTime - last.at < 12 ? last : null;
    this.found = match ? { deck, trackId, ...match } : recent;
    // Si es la misma canción, su BPM ya lo sabemos: más fiable que calcularlo de oído.
    if (match && deck.bpm && deck.firstBeat !== null) {
      this.beats = {
        bpm: deck.bpm * match.rate,
        beatAt: match.at + (deck.nearestBeat(match.position) - match.position) / match.rate,
      };
    }
    this.changed();
  }

  /** Manda al hilo la canción de un plato (una sola vez por canción). Devuelve su número. */
  private async sendSong(deck: Deck): Promise<number> {
    const buffers = deck.buffers;
    const known = this.songKeys.get(buffers[0]);
    if (known !== undefined && known === this.sentKey) return known;
    const key = known ?? ++this.lastKey;
    this.songKeys.set(buffers[0], key);
    this.sentKey = key;
    const mono = new Float32Array(Math.min(...buffers.map((b) => b.length)));
    for (const buffer of buffers) {
      for (let c = 0; c < buffer.numberOfChannels; c++) {
        const data = buffer.getChannelData(c);
        for (let i = 0; i < mono.length; i++) mono[i] += data[i] / buffer.numberOfChannels;
      }
      await new Promise((resolve) => setTimeout(resolve, 0)); // dejamos respirar a la pantalla
    }
    this.tell({ type: 'song', key, samples: mono, sampleRate: buffers[0].sampleRate }, [mono.buffer]);
    return key;
  }

  /** Tempo que necesita el plato para ir al BPM `bpm` (contando dobles y mitades: 75 = 150). */
  private tempoFor(deck: Deck, bpm: number): number {
    const own = deck.bpm ?? bpm;
    const options = [bpm / 2, bpm, bpm * 2].map((b) => b / own);
    return options.sort((a, b) => Math.abs(Math.log(a)) - Math.abs(Math.log(b)))[0];
  }

  /** ¿Seguimos sabiendo por dónde va la canción de este plato? */
  foundFor(deck: Deck): FoundSong | null {
    const f = this.found;
    return f && f.deck === deck && f.trackId === deck.trackId ? f : null;
  }

  /**
   * Cuánto hay que ADELANTARSE para coincidir con rekordbox en los altavoces.
   * Si su sonido pasa por Stemzo, nada: los dos salen juntos. Si sale directo por la
   * mesa, contamos lo que tarda Stemzo en salir, más el ajuste fino.
   */
  private lead(deck: Deck): number {
    return this.listenOnly ? deck.outputDelay() + this.fineAdjust : 0;
  }

  // --- EL SALTO -------------------------------------------------------------------

  /** Salta al otro programa mezclando durante `beats` golpes. Devuelve qué ha hecho (o por qué no puede). */
  async jump(beats: number): Promise<string> {
    if (!this.connected) return 'Primero conecta rekordbox.';
    if (this.busy) return 'Espera a que termine el salto.';
    return this.side === 'rekordbox' ? this.jumpToStemzo(beats) : this.jumpToRekordbox(beats);
  }

  private async jumpToStemzo(beats: number): Promise<string> {
    const deck = this.target();
    const channel = deck.name === 'B' ? this.mixer.b : this.mixer.a;
    if (!deck.loaded) return `No salto: el plato ${deck.name} no tiene canción.`;
    if (!channel.audible) return `No salto: el plato ${deck.name} está sin volumen (mira su fader y el crossfader).`;
    const heard = this.beats;
    const found = this.foundFor(deck);
    this.busyUntil = this.ctx.currentTime + 1; // por si se pulsa dos veces seguidas

    // `soundAt` = cuándo se empieza a OÍR el plato (su sonido tarda un poco en salir).
    const delay = deck.soundDelay;
    let soundAt = this.ctx.currentTime + LEAD + delay;
    let same = false;
    let message = 'Suena Stemzo.';
    // Si el plato ya estaba en marcha (sin oírse), lo paramos para que entre cuadrado.
    if (deck.isPlaying) deck.releaseForJump();
    const lead = this.lead(deck);
    if (found) {
      same = true;
      deck.setTempo(found.rate);
      const position = found.position + (soundAt + lead - found.at) * found.rate;
      if (position >= deck.duration - 1) {
        this.busyUntil = 0;
        return 'No salto: esa canción se está acabando.';
      }
      await deck.playFrom(position, soundAt - delay);
      message = 'Suena Stemzo: misma canción, mismo punto.';
    } else {
      const tempo = heard ? this.tempoFor(deck, heard.bpm) : 1;
      if (heard && deck.bpm && Math.abs(tempo - 1) <= MAX_TEMPO_CHANGE) {
        const beat = 60 / heard.bpm;
        const beatAt = heard.beatAt - lead;
        soundAt = beatAt + Math.ceil((soundAt - beatAt) / beat) * beat; // el siguiente golpe
        deck.setTempo(tempo);
        await deck.playFrom(Math.max(0, deck.nearestBeat(deck.position)), soundAt - delay);
        message = 'Suena Stemzo, cuadrado al golpe.';
      } else {
        await deck.play(soundAt - delay);
        message = 'Suena Stemzo, sin cuadrar (no hay ritmo claro o los BPM son muy distintos).';
      }
    }
    if (!deck.isPlaying) {
      this.busyUntil = 0;
      return 'No salto: el plato no ha arrancado.';
    }
    this.crossfade('stemzo', soundAt, beats * this.beatLength(deck), same);
    return this.listenOnly ? `${message} Baja rekordbox en la mesa.` : message;
  }

  private jumpToRekordbox(beats: number): string {
    if (this.level() < 0.003) {
      return `No salto: no llega sonido de rekordbox. Dale al PLAY allí${this.listenOnly ? ' y súbelo en la mesa' : ''} primero.`;
    }
    const start = this.ctx.currentTime + 0.05;
    const seconds = beats * this.beatLength(this.target());
    this.crossfade('rekordbox', start, seconds, false);
    this.dispatchEvent(new CustomEvent('leaving', { detail: (start + seconds - this.ctx.currentTime + 0.1) * 1000 }));
    return 'Suena rekordbox.';
  }

  /** Lo que dura un golpe ahora (si no se sabe, como a 120 BPM). */
  private beatLength(deck: Deck): number {
    return 60 / (this.beats?.bpm ?? deck.currentBpm ?? 120);
  }

  /**
   * Uno baja y otro sube. Con canciones distintas usamos la curva del
   * crossfader (potencia constante). Si es la misma canción, una un poco más baja en
   * el centro: dos sonidos casi iguales se suman más y daría un bulto de volumen.
   */
  private crossfade(to: Side, start: number, seconds: number, same: boolean): void {
    const steps = 64;
    const up = Float32Array.from({ length: steps + 1 }, (_, i) =>
      Math.sin(((i / steps) * Math.PI) / 2) ** (same ? 1.5 : 1),
    );
    const down = up.slice().reverse();
    const [rising, falling] = to === 'stemzo' ? [this.mixer.deckBus, this.fade] : [this.fade, this.mixer.deckBus];
    // Si solo escuchamos, el volumen de rekordbox no pasa por aquí: no lo tocamos.
    if (!this.listenOnly || rising !== this.fade) rising.gain.setValueCurveAtTime(up, start, seconds);
    if (!this.listenOnly || falling !== this.fade) falling.gain.setValueCurveAtTime(down, start, seconds);
    this.side = to;
    this.busyUntil = start + seconds + 0.05;
    this.changed();
  }

  /** Cambia de lado sin mezcla (al conectar o desconectar). */
  private setSide(side: Side): void {
    this.side = side;
    const now = this.ctx.currentTime;
    for (const [node, value] of [
      [this.mixer.deckBus, side === 'stemzo' ? 1 : 0],
      [this.fade, side === 'stemzo' || this.listenOnly ? 0 : 1],
    ] as const) {
      node.gain.cancelScheduledValues(now);
      node.gain.setTargetAtTime(value, now, 0.01);
    }
  }

  private changed(): void {
    this.dispatchEvent(new Event('change'));
  }
}

