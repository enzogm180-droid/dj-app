/**
 * Botón "⇄ rekordbox" de la barra de arriba y su panel: conectar rekordbox
 * (por el cable virtual) y dar el SALTO de un programa al otro.
 *
 *   Rekordbox llega por:  [ CABLE Output ▾ ]  [Conectar]   ▮▮▮▮▯▯
 *   Entrar con:  [Plato A] [Plato B]    Mezcla: [4 golpes ▾]
 *   SUENA REKORDBOX                [ SALTAR A STEMZO  (J) ]
 */
import { PC_SOUND, type ExternalInput } from '../audio/external';
import type { Deck } from '../audio/deck';

const STORAGE_KEY = 'dj-app:salto-rekordbox';
/** Así se llaman los cables virtuales más usados. */
const CABLE = /cable|virtual|voicemeeter|vb-audio|vac\b/i;

interface Saved {
  device: string;
  beats: number;
  volume: number;
}

export interface JumpView {
  jump(): void;
  render(): void;
}

export function createJumpView(
  button: HTMLButtonElement,
  panel: HTMLElement,
  external: ExternalInput,
  decks: { a: Deck; b: Deck },
  choose: { get(): Deck; set(deck: Deck): void },
  canHearPc: boolean,
): JumpView {
  const saved = load();
  panel.classList.add('outputs-panel', 'jump-panel');
  panel.hidden = true;
  panel.innerHTML = `
    <div class="outputs-row">
      <span class="outputs-label">rekordbox llega por</span>
      <select data-el="device" aria-label="Entrada de sonido de rekordbox"></select>
      <button class="small" data-el="connect">Conectar</button>
      <span class="jump-meter" title="Sonido que llega de rekordbox"><i data-el="meter"></i></span>
    </div>
    <p class="outputs-warning" data-el="warning" hidden></p>
    <div class="outputs-row">
      <span class="outputs-label">Volumen de rekordbox</span>
      <input type="range" min="0" max="1.5" step="0.01" data-el="volume" aria-label="Volumen de rekordbox" />
      <label>BPM que marca rekordbox
        <input type="number" min="60" max="200" step="0.01" placeholder="auto" class="jump-bpm" data-el="bpm"
          title="Si lo escribes, los golpes se cuadran mejor. Vacío = lo calcula Stemzo de oído." /></label>
    </div>
    <div class="outputs-row">
      <span class="outputs-label">Entrar en Stemzo con</span>
      <button class="small assist" data-el="deck-a">Plato A</button>
      <button class="small assist" data-el="deck-b">Plato B</button>
      <span>Mezcla de</span>
      <select class="jump-beats" data-el="beats" aria-label="Duración de la mezcla">
        <option value="1">1 golpe (corte)</option>
        <option value="4">4 golpes</option>
        <option value="8">8 golpes</option>
        <option value="16">16 golpes</option>
        <option value="32">32 golpes</option>
      </select>
    </div>
    <div class="outputs-row jump-go">
      <strong data-el="side"></strong>
      <button data-el="jump"></button>
      <span class="muted-text" data-el="info"></span>
    </div>
    <p class="outputs-status" data-el="status" role="status"></p>
  `;
  const el = <T extends HTMLElement>(name: string) => panel.querySelector<T>(`[data-el="${name}"]`)!;
  const device = el<HTMLSelectElement>('device');
  const connect = el<HTMLButtonElement>('connect');
  const meter = el('meter');
  const warning = el('warning');
  const volume = el<HTMLInputElement>('volume');
  const bpm = el<HTMLInputElement>('bpm');
  const beats = el<HTMLSelectElement>('beats');
  const side = el('side');
  const jumpBtn = el<HTMLButtonElement>('jump');
  const info = el('info');
  const status = el('status');
  const deckBtns = [
    [el<HTMLButtonElement>('deck-a'), decks.a],
    [el<HTMLButtonElement>('deck-b'), decks.b],
  ] as const;

  beats.value = String(saved.beats);
  volume.value = String(saved.volume);
  external.setTrim(saved.volume);

  const save = () => {
    saved.beats = Number(beats.value);
    saved.volume = Number(volume.value);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
    } catch {
      // sin almacenamiento: se elige cada vez
    }
  };

  async function scan(askPermission: boolean): Promise<void> {
    if (askPermission) {
      // El navegador solo dice los nombres si le dejamos usar el micrófono (no grabamos nada).
      try {
        (await navigator.mediaDevices.getUserMedia({ audio: true })).getTracks().forEach((t) => t.stop());
      } catch {
        // sin permiso o sin micrófono: seguimos con lo que haya
      }
    }
    const inputs = await external.listInputs().catch((): { id: string; label: string }[] => []);
    if (canHearPc) inputs.unshift({ id: PC_SOUND, label: 'Los altavoces del PC (sin instalar nada)' });
    const wanted = device.value || saved.device;
    device.replaceChildren(
      ...inputs.map((i) => {
        const o = document.createElement('option');
        o.value = i.id;
        o.textContent = i.label;
        return o;
      }),
    );
    const pick = inputs.find((i) => i.id === wanted) ?? inputs.find((i) => CABLE.test(i.label)) ?? inputs.find((i) => i.id === PC_SOUND);
    if (pick) device.value = pick.id;
    checkDevice();
  }

  /** Avisa si lo elegido no parece un cable virtual: un micrófono pitaría por los altavoces. */
  function checkDevice(): void {
    const label = device.selectedOptions[0]?.textContent ?? '';
    const ok = device.value === PC_SOUND || CABLE.test(label);
    warning.hidden = ok;
    connect.disabled = !external.connected && !ok;
    device.title =
      device.value === PC_SOUND
        ? 'En rekordbox elige los altavoces del PC. Stemzo los silencia y saca su sonido por la mesa.'
        : '';
    warning.textContent = ok
      ? ''
      : 'No encuentro el cable virtual. Instálalo y elige aquí su entrada ("CABLE Output"). Un micrófono no vale: se acoplaría con los altavoces.';
  }

  function update(): void {
    const { connected } = external;
    const inStemzo = external.side === 'stemzo';
    button.setAttribute('aria-pressed', String(connected));
    button.textContent = connected ? `⇄ Suena ${inStemzo ? 'Stemzo' : 'rekordbox'}` : '⇄ rekordbox';
    connect.textContent = connected ? 'Desconectar' : 'Conectar';
    device.disabled = connected;
    side.textContent = !connected ? 'rekordbox sin conectar' : `SUENA ${inStemzo ? 'STEMZO' : 'REKORDBOX'}`;
    jumpBtn.textContent = `Saltar a ${inStemzo ? 'rekordbox' : 'Stemzo'} (J)`;
    jumpBtn.disabled = !connected;
    for (const [btn, deck] of deckBtns) btn.setAttribute('aria-pressed', String(choose.get() === deck));

    const parts: string[] = [];
    if (connected) {
      parts.push(external.beats ? `rekordbox va a ${external.beats.bpm.toFixed(1)} BPM${external.knownBpm || external.found ? '' : ' (de oído: si no coincide con lo que marca, escríbelo arriba)'}` : 'Escuchando el ritmo (tarda unos 12 s)…');
      if (!inStemzo) {
        const deck = choose.get();
        if (!deck.loaded) parts.push(`carga una canción en el plato ${deck.name}`);
        else if (external.foundFor(deck)) {
          const doubt = external.foundFor(deck)!.doubtful;
          parts.push(`MISMA canción: seguirá en el mismo punto${doubt ? ' (hay otra parte casi igual: espera un poco más)' : ''}`);
        }
        else if (external.beats) parts.push('entrará al golpe, desde donde está el plato (si es la misma canción, espera a que la reconozca: unos 20 s)');
      }
    }
    info.textContent = parts.join(' · ');
    checkDevice();
  }

  async function jump(): Promise<void> {
    try {
      status.textContent = await external.jump(Number(beats.value));
    } catch (err) {
      status.textContent = `No se pudo saltar: ${err}`;
    }
    // Si algo ha fallado y el panel está cerrado, lo abrimos para que se vea.
    if (/^(No |Primero)/.test(status.textContent)) panel.hidden = false;
  }

  button.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) void scan(true);
  });
  connect.addEventListener('click', () => {
    if (external.connected) {
      external.disconnect();
      status.textContent = 'rekordbox desconectado.';
      return;
    }
    saved.device = device.value;
    save();
    status.textContent = 'Conectando…';
    external.connect(device.value).then(
      () => (status.textContent = 'Conectado.'),
      (err) => {
        external.disconnect();
        status.textContent = `No se pudo conectar: ${err instanceof Error ? err.message : err}.`;
      },
    );
  });
  device.addEventListener('change', checkDevice);
  volume.addEventListener('input', () => {
    external.setTrim(Number(volume.value));
    save();
  });
  bpm.addEventListener('input', () => {
    const value = Number(bpm.value.replace(',', '.'));
    external.knownBpm = value >= 60 && value <= 200 ? value : null;
  });
  beats.addEventListener('change', save);
  jumpBtn.addEventListener('click', () => void jump());
  for (const [btn, deck] of deckBtns) {
    btn.addEventListener('click', () => {
      choose.set(deck);
      update();
    });
  }
  external.addEventListener('change', update);
  external.addEventListener('cut', (e) => {
    status.textContent = `rekordbox se ha desconectado. ${(e as CustomEvent<string>).detail}`;
    panel.hidden = false;
  });
  navigator.mediaDevices?.addEventListener?.('devicechange', () => void scan(false).then(update));
  update();

  return {
    jump: () => void jump(),
    render() {
      if (panel.hidden || !external.connected) return;
      meter.style.width = `${Math.round(external.level() * 100)}%`;
      jumpBtn.disabled = external.busy;
    },
  };
}

function load(): Saved {
  const base: Saved = { device: '', beats: 4, volume: 1 };
  try {
    return { ...base, ...JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '{}') };
  } catch {
    return base;
  }
}
