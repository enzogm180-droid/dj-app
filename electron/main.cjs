/**
 * STEMZO como PROGRAMA DE WINDOWS (Electron).
 *
 * Electron es un Chrome metido dentro de un programa. Este archivo es el
 * "programa principal": abre la ventana y carga dentro nuestra app, la misma
 * que vemos en Chrome con `npm run dev`. La app no sabe que está en Electron.
 *
 * Dos formas de arrancarlo:
 *  - `npm run app`       → compila la app y la abre como programa (como el instalado).
 *  - `npm run app:dev`   → abre la ventana pero cargando el servidor de desarrollo
 *                          (http://localhost:5173): hay que tener `npm run dev` abierto.
 *                          Sirve para ver los cambios al momento mientras programamos.
 *
 * (Es un archivo .cjs: JavaScript "de toda la vida", sin compilar, porque
 * Electron lo lee directamente.)
 */
const { app, BrowserWindow, protocol, net, session, Menu, ipcMain, dialog, globalShortcut } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const DEV = process.argv.includes('--dev');
const DEV_URL = 'http://localhost:5173';

// --- Dirección propia de la app: "app://stemzo/" ----------------------------------
// En vez de abrir los archivos con "file://", los servimos con una dirección
// propia. Así el navegador de dentro la trata como una web SEGURA (igual que
// localhost): sin eso no funcionarían el MIDI, elegir la carpeta de música, ni
// se guardarían los hot cues y ajustes entre una vez y otra.
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

// El sonido puede empezar sin tener que hacer clic antes (en Chrome hace falta).
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');

// Preparar el portátil para pinchar (sin suspensión, sin apagar el USB…):
// ver electron/preparar-portatil.cjs.
const { ajustesDeArranque, prepararPortatil, arreglarUsb } = require('./preparar-portatil.cjs');
ajustesDeArranque();
const { apuntarSilencio, olvidarSilencio, recuperarAltavoces } = require('./altavoces.cjs');

// --- REGISTRO DE PROBLEMAS -----------------------------------------------------------
// Si Stemzo no abre en un ordenador, aquí queda apuntado qué ha pasado:
//   %APPDATA%\Stemzo\registro.txt   (se puede abrir con el Bloc de notas)
const fsSync = require('node:fs');

function apuntar(texto) {
  try {
    const archivo = path.join(app.getPath('userData'), 'registro.txt');
    fsSync.mkdirSync(path.dirname(archivo), { recursive: true });
    fsSync.appendFileSync(archivo, `[${new Date().toLocaleString('es-ES')}] ${texto}\n`);
  } catch {
    // si ni esto se puede, no hay más que hacer
  }
}

process.on('uncaughtException', (err) => apuntar(`ERROR: ${err && err.stack ? err.stack : err}`));

// --- TARJETA GRÁFICA QUE FALLA ---------------------------------------------------------
// En algunos portátiles la parte gráfica de Electron se cuelga al arrancar y la
// ventana nunca llega a salir. Si pasa una vez, apuntamos una marca y, desde
// la siguiente, Stemzo dibuja sin la tarjeta gráfica (un poco más lento, pero abre).
const MARCA_SIN_GPU = path.join(app.getPath('userData'), 'sin-tarjeta-grafica');
if (fsSync.existsSync(MARCA_SIN_GPU)) {
  app.disableHardwareAcceleration();
  apuntar('Arranco SIN tarjeta gráfica (falló otra vez)');
}

// --- MODO SEGURO (si la página se cae nada más abrir) ---------------------------------
// En algún portátil (p. ej. con Windows de pruebas, o con programas que se "meten"
// dentro de los demás: antivirus, potenciadores de sonido…) la página de Stemzo
// se caía al instante y la ventana se quedaba en NEGRO. Chromium la cierra porque
// no se fía de lo que se le ha metido dentro, o porque su "caja" de seguridad
// (sandbox) no funciona en ese Windows.
//
// Si pasa, Stemzo apunta una marca y SE REINICIA SOLO en modo seguro:
//   - sin la comprobación de "solo programas de confianza dentro de la página",
//   - sin la caja de seguridad (sandbox),
//   - y sin la tarjeta gráfica.
// En un ordenador normal nunca entra en este modo. (Stemzo solo carga sus propios
// archivos, nunca webs de fuera, así que quitar esas protecciones no es peligroso.)
//
// Para volver al modo normal: borrar el archivo "modo-seguro" de %APPDATA%\Stemzo.
const MARCA_MODO_SEGURO = path.join(app.getPath('userData'), 'modo-seguro');
const MODO_SEGURO = fsSync.existsSync(MARCA_MODO_SEGURO);
if (MODO_SEGURO) {
  app.commandLine.appendSwitch('disable-features', 'RendererCodeIntegrity');
  app.commandLine.appendSwitch('no-sandbox');
  app.disableHardwareAcceleration();
  apuntar('Arranco en MODO SEGURO');
}

/** Cuándo se abrió Stemzo (los fallos en los primeros segundos son "de arranque"). */
const ARRANQUE = Date.now();

/** La página se ha caído al arrancar: pasamos a modo seguro y reiniciamos (solo una vez). */
let reiniciando = false;
function pasarAModoSeguro() {
  if (reiniciando) return; // la página puede avisar dos veces: reiniciamos solo una
  if (MODO_SEGURO) {
    apuntar('Se ha caído también en modo seguro: no reinicio otra vez');
    return;
  }
  try {
    fsSync.writeFileSync(MARCA_MODO_SEGURO, 'La página se caía al abrir: arrancar en modo seguro');
  } catch {
    return;
  }
  apuntar('La página se cae al abrir → reinicio Stemzo en MODO SEGURO');
  reiniciando = true;
  app.relaunch();
  app.exit(0);
}

// Solo UN Stemzo abierto a la vez: si lo abres otra vez, se enseña el que ya hay.
if (!app.requestSingleInstanceLock()) {
  apuntar('Ya había un Stemzo abierto: le pido que se enseñe y yo me cierro');
  app.quit();
}

/** Los permisos que la app necesita. Como es NUESTRA app, los damos sin preguntar. */
const PERMISOS = new Set([
  'midi', // la controladora (FLX4, Inpulse 500…)
  'midiSysex',
  'media', // ver los nombres de las salidas de sonido (altavoces / cascos)
  'speaker-selection', // elegir por dónde suena cada cosa
  'display-capture', // escuchar el sonido del PC (rekordbox, sin cable virtual)
  'fileSystem', // leer tu carpeta de música y guardar los hot cues dentro
  'clipboard-sanitized-write',
]);

function darPermisos() {
  session.defaultSession.setPermissionRequestHandler((_web, permiso, responder) => responder(PERMISOS.has(permiso)));
  session.defaultSession.setPermissionCheckHandler((_web, permiso) => PERMISOS.has(permiso));
  // Escuchar rekordbox SIN cable virtual: le damos a Stemzo lo que suena por los
  // altavoces de Windows y los silenciamos mientras tanto (vuelven al desconectar).
  // El "vídeo" es la propia ventana de Stemzo: es obligatorio darlo, pero no se usa.
  session.defaultSession.setDisplayMediaRequestHandler((peticion, responder) => {
    apuntarSilencio();
    responder({ video: peticion.frame, audio: 'loopbackWithMute' });
  });
}

/** Sirve los archivos de la app compilada (carpeta "dist") en app://stemzo/… */
function servirApp() {
  const carpeta = path.join(__dirname, '..', 'dist');
  protocol.handle('app', (request) => {
    let ruta = decodeURIComponent(new URL(request.url).pathname);
    if (ruta === '/' || ruta === '') ruta = '/index.html';
    const archivo = path.normalize(path.join(carpeta, ruta));
    // Seguridad: nunca servimos nada de fuera de la carpeta de la app.
    if (!archivo.startsWith(carpeta)) return new Response('No encontrado', { status: 404 });
    return net.fetch(pathToFileURL(archivo).toString());
  });
}

let ventana = null;

/**
 * ¿Está sonando algún plato? Se lo pregunta a la página. Si la página no
 * contesta en 1 s (colgada), decimos que no, para que siempre se pueda cerrar.
 */
function haySonando() {
  if (!ventana || ventana.isDestroyed()) return Promise.resolve(false);
  const pregunta = ventana.webContents
    .executeJavaScript('Boolean(window.__stemzoSonando && window.__stemzoSonando())', true)
    .catch(() => false);
  const plazo = new Promise((resolve) => setTimeout(() => resolve(false), 1000));
  return Promise.race([pregunta, plazo]);
}

/** Recargas recientes (para no entrar en un bucle si algo falla siempre). */
const recargas = [];

/** La página se ha caído o colgado a mitad de sesión: la volvemos a cargar. */
function recargar(motivo) {
  if (!ventana || ventana.isDestroyed()) return;
  const ahora = Date.now();
  while (recargas.length && ahora - recargas[0] > 5 * 60000) recargas.shift();
  if (recargas.length >= 3) {
    apuntar(`No recargo otra vez (${motivo}): ya van 3 en 5 minutos`);
    return;
  }
  recargas.push(ahora);
  apuntar(`Recargo la página: ${motivo}`);
  ventana.webContents.reload();
}

function abrirVentana() {
  ventana = new BrowserWindow({
    title: 'Stemzo',
    width: 1400,
    height: 860,
    minWidth: 1000,
    minHeight: 640,
    backgroundColor: '#000000', // negro mientras carga (sin destello blanco)
    show: false, // la enseñamos cuando esté lista
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      // El "puente" que deja a la app cerrar el programa (la X de arriba).
      preload: path.join(__dirname, 'preload.cjs'),
      // Que el audio y la mesa NO se ralenticen si la ventana queda detrás de otra.
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: !MODO_SEGURO, // en modo seguro, sin la "caja" (ver MODO SEGURO arriba)
    },
  });

  // Sin la barra de menús de arriba (Archivo, Editar…): no la necesitamos.
  Menu.setApplicationMenu(null);

  // Atajos de teclado del programa:
  //   F11              → pantalla completa (para pinchar sin distracciones)
  //   Ctrl + Mayús + I → herramientas de desarrollo (para buscar errores)
  //   Ctrl + R / F5    → recargar
  ventana.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const tecla = input.key.toLowerCase();
    if (tecla === 'f11') {
      ventana.setFullScreen(!ventana.isFullScreen());
      event.preventDefault();
    } else if (input.control && input.shift && tecla === 'i') {
      ventana.webContents.toggleDevTools();
      event.preventDefault();
    } else if (tecla === 'f5' || (input.control && tecla === 'r')) {
      // Recargar CORTA la música: si algo suena, no se recarga (un toque sin querer).
      event.preventDefault();
      void haySonando().then((sonando) => {
        if (sonando) apuntar('F5 / Ctrl+R ignorado: hay música sonando');
        else ventana.webContents.reload();
      });
    }
  });

  // ⚠ CERRAR CON MÚSICA SONANDO: la X de arriba (o Alt+F4) cerraba al instante.
  // Ahora, si algo suena, pregunta antes (por defecto: "Seguir pinchando").
  let cerrarYa = false;
  ventana.on('close', (e) => {
    if (cerrarYa) return;
    e.preventDefault();
    void (async () => {
      if (await haySonando()) {
        const { response } = await dialog.showMessageBox(ventana, {
          type: 'warning',
          title: 'Hay música sonando',
          message: '¿Cerrar Stemzo? Hay música sonando y se cortará.',
          buttons: ['Seguir pinchando', 'Cerrar Stemzo'],
          defaultId: 0,
          cancelId: 0,
          noLink: true,
        });
        if (response !== 1) return;
      }
      cerrarYa = true;
      ventana.close();
    })();
  });

  // Los enlaces a otras webs no se abren dentro del programa.
  ventana.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // Al abrirse, directamente a PANTALLA COMPLETA (sin barra de Windows ni
  // barra de tareas). Para salir: la X de arriba a la derecha, o F11 para
  // volver a una ventana normal.
  let usbRevisado = false;
  const ensenar = () => {
    if (!ventana || ventana.isDestroyed() || ventana.isVisible()) return;
    ventana.setFullScreen(true);
    ventana.show();
    // Con la ventana ya a la vista: ¿puede Windows apagar la mesa? (pide permiso si hace falta)
    if (!usbRevisado) {
      usbRevisado = true;
      setTimeout(() => void arreglarUsb(ventana).catch((err) => apuntar(`USB: ${err.message}`)), 3000);
    }
  };
  ventana.once('ready-to-show', ensenar);
  // ⚠ Si por lo que sea "lista" no llega nunca (pasaba en algún portátil), la
  // ventana se quedaba ESCONDIDA para siempre: el programa estaba abierto pero
  // no se veía, y volver a abrirlo no hacía nada. Ahora, a los 4 s, sale sí o sí.
  setTimeout(() => {
    if (ventana && !ventana.isDestroyed() && !ventana.isVisible()) {
      apuntar('La ventana no avisó de que estaba lista en 4 s: la enseño igualmente');
      ensenar();
    }
  }, 4000);

  // Apuntamos cualquier problema (para poder arreglarlo luego).
  ventana.webContents.on('did-fail-load', (_e, codigo, motivo, url) => apuntar(`No cargó ${url}: ${codigo} ${motivo}`));
  ventana.webContents.on('render-process-gone', (_e, info) => {
    apuntar(`La página se cerró: ${info.reason} (código ${info.exitCode})`);
    // Si se cae en los primeros 20 s de abrir Stemzo, es el problema de arranque: modo seguro.
    const alArrancar = Date.now() - ARRANQUE < 20000;
    if (alArrancar && info.reason !== 'clean-exit' && !DEV) pasarAModoSeguro();
    else if (info.reason !== 'clean-exit') recargar('la página se cayó');
  });
  // ⚠ Si la página se queda COLGADA (no responde) más de 15 s seguidos, la
  // recargamos: mejor 3 segundos de recarga que una pantalla muerta toda la noche.
  let colgada = null;
  ventana.on('unresponsive', () => {
    apuntar('La ventana no responde');
    if (!colgada) colgada = setTimeout(() => recargar('la página llevaba 15 s sin responder'), 15000);
  });
  ventana.on('responsive', () => {
    if (colgada) apuntar('La ventana vuelve a responder');
    clearTimeout(colgada);
    colgada = null;
  });

  ventana.loadURL(DEV ? DEV_URL : 'app://stemzo/');
}

// Si la parte gráfica se cae, lo apuntamos y la próxima vez arrancamos sin ella.
app.on('child-process-gone', (_e, info) => {
  apuntar(`Se cerró un proceso interno (${info.type}): ${info.reason}`);
  if (info.type === 'GPU' && info.reason !== 'clean-exit') {
    try {
      fsSync.writeFileSync(MARCA_SIN_GPU, 'La tarjeta gráfica falló: arrancar sin ella');
    } catch {
      // nada
    }
  }
});

app.on('second-instance', () => {
  if (!ventana) return;
  if (ventana.isMinimized()) ventana.restore();
  if (!ventana.isVisible()) ventana.show(); // si estaba escondida, que salga
  ventana.focus();
});

// La X de la app pide cerrar el programa (ver preload.cjs).
ipcMain.on('stemzo:cerrar', () => app.quit());

// --- TU MÚSICA, SIN TENER QUE ELEGIR LA CARPETA ------------------------------------
//
// Al abrir Stemzo buscamos la carpeta "musica separada" en el MISMO DISCO donde
// está el programa. Así, si llevas Stemzo y la música en el disco Z Slim, la
// encuentra en cualquier portátil aunque Windows le ponga otra letra (D:, E:…).
// Si no está ahí (p. ej. mientras programamos, que Stemzo está en C:), probamos
// D:\musica separada.
//
// La app no puede leer el disco por sí sola (está encerrada por seguridad):
// estas funciones leen y escriben por ella, y SOLO dentro de esa carpeta.

const fs = require('node:fs/promises');

const CARPETA_MUSICA = 'musica separada';

/** La carpeta de música encontrada (la única que dejamos tocar a la app). */
let raizMusica = null;

async function esCarpeta(ruta) {
  try {
    return (await fs.stat(ruta)).isDirectory();
  } catch {
    return false;
  }
}

async function buscarMusica() {
  const discoDelPrograma = path.parse(app.isPackaged ? process.execPath : __dirname).root; // p. ej. "D:\"
  const candidatas = [path.join(discoDelPrograma, CARPETA_MUSICA), path.join('D:\\', CARPETA_MUSICA)];
  for (const ruta of candidatas) {
    if (await esCarpeta(ruta)) {
      raizMusica = ruta;
      return ruta;
    }
  }
  return null;
}

/**
 * Convierte una ruta de la app ("_stems/biblioteca.json") en la ruta real del
 * disco, y comprueba que NO se sale de la carpeta de música.
 */
function rutaSegura(relativa) {
  if (!raizMusica) throw new Error('No hay carpeta de música');
  const ruta = path.resolve(raizMusica, ...String(relativa).split('/').filter(Boolean));
  if (ruta !== raizMusica && !ruta.startsWith(raizMusica + path.sep)) throw new Error('Fuera de la carpeta de música');
  return ruta;
}

// Busca la carpeta: primero en el disco de Stemzo y en D:, y si no, en todos.
ipcMain.handle('stemzo:musica-buscar', () => buscarMusicaEnTodos());

/**
 * ⚠ Si el disco de la música (Z Slim) se desconecta y vuelve, Windows le puede
 * poner OTRA letra (D: → E:). Antes, desde ese momento no cargaba ninguna canción
 * hasta reiniciar Stemzo. Ahora, si falla porque la carpeta ya no está donde
 * estaba, la volvemos a buscar y lo reintentamos una vez.
 */
async function conMusica(accion) {
  try {
    return await accion();
  } catch (err) {
    if (raizMusica && (await esCarpeta(raizMusica))) throw err; // la carpeta sigue ahí: es otro fallo
    const antes = raizMusica;
    const ahora = await buscarMusicaEnTodos();
    apuntar(ahora ? `La carpeta de música ha cambiado de sitio: ${antes} → ${ahora}` : 'La carpeta de música no aparece (¿se ha desconectado el disco?)');
    if (!ahora) throw err;
    return accion();
  }
}

/** Busca "musica separada" en TODOS los discos (C: a Z:), por si ha cambiado de letra. */
async function buscarMusicaEnTodos() {
  if (await buscarMusica()) return raizMusica;
  for (const letra of 'DEFGHIJKLMNOPQRSTUVWXYZC') {
    const ruta = path.join(`${letra}:\\`, CARPETA_MUSICA);
    if (await esCarpeta(ruta)) {
      raizMusica = ruta;
      return ruta;
    }
  }
  return null;
}

// Qué hay dentro de una carpeta: [{ name, kind: 'file' | 'directory' }]
ipcMain.handle('stemzo:musica-listar', (_e, rel) => conMusica(async () => {
  const entradas = await fs.readdir(rutaSegura(rel), { withFileTypes: true });
  return entradas
    .filter((e) => e.isFile() || e.isDirectory())
    .map((e) => ({ name: e.name, kind: e.isDirectory() ? 'directory' : 'file' }));
}));

// ¿Existe? → 'file', 'directory' o null
ipcMain.handle('stemzo:musica-tipo', async (_e, rel) => {
  try {
    return await conMusica(async () => {
      const info = await fs.stat(rutaSegura(rel));
      return info.isDirectory() ? 'directory' : info.isFile() ? 'file' : null;
    });
  } catch {
    return null;
  }
});

// Leer un archivo entero (una canción, un stem, un .json…)
ipcMain.handle('stemzo:musica-leer', (_e, rel) => conMusica(async () => {
  const datos = await fs.readFile(rutaSegura(rel));
  return new Uint8Array(datos.buffer, datos.byteOffset, datos.byteLength);
}));

ipcMain.handle('stemzo:musica-crear-carpeta', async (_e, rel) => {
  await fs.mkdir(rutaSegura(rel), { recursive: true });
});

// Escribir un archivo (tus hot cues en "_stems/mis-datos.json"). Primero en un
// archivo aparte y luego se cambia de golpe: si se desenchufa el disco a medias,
// el archivo viejo sigue bien.
ipcMain.handle('stemzo:musica-escribir', (_e, rel, datos) => conMusica(async () => {
  const destino = rutaSegura(rel);
  const temporal = `${destino}.guardando`;
  await fs.writeFile(temporal, typeof datos === 'string' ? datos : Buffer.from(datos));
  await fs.rename(temporal, destino);
}));

app.whenReady().then(() => {
  apuntar(`Stemzo arranca (versión ${app.getVersion()}, Windows ${process.getSystemVersion()})`);
  darPermisos();
  recuperarAltavoces(apuntar, () => (altavocesRecuperados = true));
  prepararPortatil(apuntar);
  servirApp();
  abrirVentana();
});

// SALTO rekordbox ⇄ Stemzo: F9 vale aunque la ventana de delante sea la de rekordbox.
// Solo mientras está conectado: el resto del tiempo, F9 es de quien la use.
let altavocesRecuperados = false; // al arrancar, la marca de la última vez aún vale
ipcMain.on('stemzo:salto-activo', (_evento, activo) => {
  globalShortcut.unregister('F9');
  if (!activo) {
    if (altavocesRecuperados) olvidarSilencio(); // desconectado: los altavoces ya suenan
    return;
  }
  const libre = globalShortcut.register('F9', () => {
    if (ventana && !ventana.isDestroyed()) ventana.webContents.send('stemzo:saltar');
  });
  if (!libre) apuntar('Otro programa usa F9: para saltar, usa la J dentro de Stemzo');
});

// Cierre normal: Windows ya ha devuelto el sonido a los altavoces.
app.on('quit', () => {
  if (altavocesRecuperados) olvidarSilencio();
});

app.on('window-all-closed', () => app.quit());
