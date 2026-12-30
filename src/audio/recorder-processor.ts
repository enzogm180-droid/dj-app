/**
 * "Grabadora": va pasando a la app el sonido que llega de rekordbox, en
 * trocitos, y dice en qué momento EXACTO del reloj de audio llegó cada uno.
 * Con eso external.ts sabe dónde caen los golpes. No guarda nada en el disco.
 */
declare const currentFrame: number;
declare function registerProcessor(name: string, processor: unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

const CHUNK = 4096; // unos 90 ms: pocos avisos por segundo

class RecorderProcessor extends AudioWorkletProcessor {
  private chunk = new Float32Array(CHUNK);
  private filled = 0;

  process(inputs: Float32Array[][]): boolean {
    const channels = inputs[0] ?? [];
    for (let i = 0; i < 128; i++) {
      let sum = 0;
      for (const ch of channels) sum += ch[i];
      this.chunk[this.filled + i] = channels.length ? sum / channels.length : 0;
    }
    this.filled += 128;
    if (this.filled === CHUNK) {
      // `end` = el momento en que acaba este trocito (en muestras).
      this.port.postMessage({ samples: this.chunk, end: currentFrame + 128 }, [this.chunk.buffer]);
      this.chunk = new Float32Array(CHUNK);
      this.filled = 0;
    }
    return true;
  }
}

registerProcessor('recorder', RecorderProcessor);
