/**
 * PREPARAR EL PORTÁTIL PARA PINCHAR (se hace solo al abrir Stemzo).
 *
 * En un portátil cualquiera (el de un colega, por ejemplo) Windows intenta
 * AHORRAR BATERÍA y eso, pinchando, es un desastre:
 *   - la pantalla se atenúa o se apaga, o el portátil se suspende;
 *   - apaga el USB "para ahorrar" y la mesa se desconecta (luces tenues, no responde);
 *   - duerme el disco externo (Z Slim) donde está la música;
 *   - activa el "ahorro de batería" y frena el procesador;
 *   - baja el volumen de todo si "cree" que hay una llamada.
 *
 * Lo que hace Stemzo:
 *
 *  1. MIENTRAS ESTÁ ABIERTO (sin pedir nada, y al cerrarlo se deja TODO como estaba):
 *     - no deja que se apague/atenúe la pantalla ni que se suspenda el portátil;
 *     - cambia los ajustes de energía de Windows de la lista AJUSTES (USB, disco,
 *       pantalla, ahorro de batería…). Antes apunta cómo estaban, en
 *       %APPDATA%\Stemzo\energia-original.json, y al cerrar los devuelve. Si Stemzo
 *       se cerrara de golpe (un apagón), los devuelve la próxima vez que se abra… y
 *       los vuelve a cambiar para esa sesión;
 *     - que Windows no baje el volumen de Stemzo durante "llamadas";
 *     - prioridad ALTA para los procesos de Stemzo (que nada le quite el procesador).
 *
 *  2. UNA VEZ POR PORTÁTIL (pide permiso de administrador con la ventanita de Windows):
 *     quitar a los puertos USB y a la mesa el "Permitir que el equipo apague este
 *     dispositivo para ahorrar energía". Esto se queda puesto (no molesta para nada).
 *
 * Todo lo que pasa queda apuntado en %APPDATA%\Stemzo\registro.txt.
 */
const { app, powerSaveBlocker, dialog } = require('electron');
const { execFile, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

/**
 * Ajustes de energía de Windows (powercfg) que cambiamos mientras Stemzo está
 * abierto. [nombre, grupo, ajuste, valor que ponemos]. Se cambian para "con
 * cargador" y "con batería".
 */
const AJUSTES = [
  ['Suspensión selectiva USB (apaga la mesa)', '2a737441-1930-4402-8d77-b2bebba308a3', '48e6b7a6-50f5-4782-a5d4-53bb8f07e226', 0],
  ['Ahorro de energía PCI Express (puertos USB)', '501a4d13-42af-4429-9fd1-a8218c268e20', 'ee12f906-d277-404b-b6da-e5fa1a576df5', 0],
  ['Apagar el disco duro (Z Slim)', '0012ee47-9041-4b5d-9b77-535fba8b1442', '6738e2c4-e8a5-4a42-b16a-e040e769756e', 0],
  ['Suspender el portátil', '238c9fa8-0aad-41ed-83f4-97be242c8f20', '29f6c1db-86da-48c5-9fdb-f2b67b1f44da', 0],
  ['Hibernar el portátil', '238c9fa8-0aad-41ed-83f4-97be242c8f20', '9d7815a6-7ee4-497e-8888-515a05f02364', 0],
  ['Apagar la pantalla', '7516b95f-f776-4464-8c53-06167f40cc99', '3c0bc021-c8a8-4e07-a973-6b14cbcb2b7e', 0],
  ['Atenuar la pantalla', '7516b95f-f776-4464-8c53-06167f40cc99', '17aaa29b-8b43-4b94-aafe-35f64daaf1ee', 0],
  ['Brillo automático', '7516b95f-f776-4464-8c53-06167f40cc99', 'fbd9aa66-9553-4097-ba44-ed6e9d65eab8', 0],
  ['Ahorro de batería automático', 'de830923-a562-41af-a086-e3a2c6bad2da', 'e69653ca-cf7f-4f05-aa73-cb833fa90ad4', 0],
];

/** "No bajar el volumen cuando Windows detecta una llamada" (3 = no hacer nada). */
const CLAVE_LLAMADAS = 'HKCU\\Software\\Microsoft\\Multimedia\\Audio';
const VALOR_LLAMADAS = 'UserDuckingPreference';

let apuntar = () => {};

function powercfg(args) {
  return execFileSync('powercfg', args, { encoding: 'utf8', windowsHide: true, timeout: 10000 });
}

/** Valor actual de un ajuste: { ac, dc } o null si este Windows no lo tiene / lo esconde. */
function leerAjuste(grupo, ajuste) {
  try {
    const salida = powercfg(['/query', 'SCHEME_CURRENT', grupo, ajuste]);
    // Los dos ÚLTIMOS números "0x…" son el valor con cargador y con batería
    // (antes salen el mínimo, el máximo… según el ajuste). Así no dependemos del idioma.
    const numeros = [...salida.matchAll(/:\s*0x([0-9a-f]+)/gi)].map((m) => parseInt(m[1], 16));
    if (numeros.length < 2) return null;
    return { ac: numeros[numeros.length - 2], dc: numeros[numeros.length - 1] };
  } catch {
    return null;
  }
}

function ponerAjuste(grupo, ajuste, ac, dc) {
  powercfg(['/setacvalueindex', 'SCHEME_CURRENT', grupo, ajuste, String(ac)]);
  powercfg(['/setdcvalueindex', 'SCHEME_CURRENT', grupo, ajuste, String(dc)]);
}

function leerLlamadas() {
  try {
    const salida = execFileSync('reg', ['query', CLAVE_LLAMADAS, '/v', VALOR_LLAMADAS], { encoding: 'utf8', windowsHide: true });
    const m = salida.match(/0x([0-9a-f]+)/i);
    return m ? parseInt(m[1], 16) : null;
  } catch {
    return null; // no existe: Windows usa lo de fábrica (bajar el volumen un 80 %)
  }
}

function ponerLlamadas(valor) {
  if (valor === null) {
    execFileSync('reg', ['delete', CLAVE_LLAMADAS, '/v', VALOR_LLAMADAS, '/f'], { windowsHide: true, stdio: 'ignore' });
  } else {
    execFileSync('reg', ['add', CLAVE_LLAMADAS, '/v', VALOR_LLAMADAS, '/t', 'REG_DWORD', '/d', String(valor), '/f'], {
      windowsHide: true,
      stdio: 'ignore',
    });
  }
}

const archivoOriginal = () => path.join(app.getPath('userData'), 'energia-original.json');

/** Devuelve los ajustes como estaban antes de abrir Stemzo (y borra la copia). */
function restaurar() {
  let original;
  try {
    original = JSON.parse(fs.readFileSync(archivoOriginal(), 'utf8'));
  } catch {
    return; // no había nada que devolver
  }
  let devueltos = 0;
  for (const [nombre, grupo, ajuste] of AJUSTES) {
    const v = original.ajustes?.[`${grupo}/${ajuste}`];
    if (!v) continue;
    try {
      ponerAjuste(grupo, ajuste, v.ac, v.dc);
      devueltos++;
    } catch (err) {
      apuntar(`No pude devolver "${nombre}": ${err.message}`);
    }
  }
  try {
    powercfg(['/setactive', 'SCHEME_CURRENT']);
  } catch {
    // nada
  }
  if ('llamadas' in original) {
    try {
      ponerLlamadas(original.llamadas);
    } catch {
      // nada
    }
  }
  try {
    fs.unlinkSync(archivoOriginal());
  } catch {
    // nada
  }
  apuntar(`Ajustes de energía de Windows devueltos como estaban (${devueltos})`);
}

/** Cambia los ajustes para pinchar, guardando antes cómo estaban. */
function cambiarAjustes() {
  // Si quedó una copia de la vez anterior (Stemzo se cerró de golpe), primero devolvemos.
  if (fs.existsSync(archivoOriginal())) {
    apuntar('La última vez Stemzo no se cerró bien: devuelvo antes los ajustes de energía');
    restaurar();
  }
  const original = { fecha: new Date().toISOString(), ajustes: {}, llamadas: leerLlamadas() };
  for (const [, grupo, ajuste] of AJUSTES) {
    const v = leerAjuste(grupo, ajuste);
    if (v) original.ajustes[`${grupo}/${ajuste}`] = v;
  }
  // Primero guardamos la copia (si no se puede guardar, no tocamos nada).
  try {
    fs.mkdirSync(path.dirname(archivoOriginal()), { recursive: true });
    fs.writeFileSync(archivoOriginal(), JSON.stringify(original, null, 2));
  } catch (err) {
    apuntar(`No pude guardar los ajustes originales: no cambio nada (${err.message})`);
    return;
  }
  const cambiados = [];
  for (const [nombre, grupo, ajuste, valor] of AJUSTES) {
    const v = original.ajustes[`${grupo}/${ajuste}`];
    if (!v) continue; // este Windows no lo tiene: lo dejamos
    if (v.ac === valor && v.dc === valor) continue; // ya estaba bien
    try {
      ponerAjuste(grupo, ajuste, valor, valor);
      cambiados.push(nombre);
    } catch (err) {
      apuntar(`No pude cambiar "${nombre}": ${err.message}`);
    }
  }
  try {
    powercfg(['/setactive', 'SCHEME_CURRENT']);
  } catch {
    // nada
  }
  try {
    if (original.llamadas !== 3) {
      ponerLlamadas(3);
      cambiados.push('No bajar el volumen en llamadas');
    }
  } catch {
    // nada
  }
  apuntar(cambiados.length ? `Portátil preparado para pinchar: ${cambiados.join(' · ')}` : 'Portátil ya estaba preparado para pinchar');
}

/** Sube la prioridad de todos los procesos de Stemzo (los nuevos también). */
function prioridadAlta() {
  const hechos = new Set();
  const subir = () => {
    for (const p of app.getAppMetrics()) {
      if (hechos.has(p.pid)) continue;
      try {
        os.setPriority(p.pid, os.constants.priority.PRIORITY_HIGH);
        hechos.add(p.pid);
      } catch {
        // alguno no se deja (p. ej. el de la tarjeta gráfica en algunos portátiles): da igual
      }
    }
  };
  subir();
  setInterval(subir, 15000).unref(); // por si Electron abre procesos nuevos (el del sonido, p. ej.)
}

// --- Parte que necesita ADMINISTRADOR -------------------------------------------------

/** PowerShell: lista los USB (concentradores y la mesa) que Windows PUEDE apagar. */
const PS_COMPROBAR = `
$x = Get-CimInstance -Namespace root\\wmi -ClassName MSPower_DeviceEnable -ErrorAction Stop |
  Where-Object { $_.Enable -and $_.InstanceName -match 'USB\\\\ROOT_HUB|VID_2B73|VID_06F8|VID_08E4|VID_17CC|VID_15E4' }
@($x).Count`;

/** PowerShell (como administrador): que Windows no pueda apagarlos. */
const PS_ARREGLAR = `
Get-CimInstance -Namespace root\\wmi -ClassName MSPower_DeviceEnable |
  Where-Object { $_.Enable -and $_.InstanceName -match 'USB\\\\ROOT_HUB|VID_2B73|VID_06F8|VID_08E4|VID_17CC|VID_15E4' } |
  ForEach-Object { Set-CimInstance -InputObject $_ -Property @{ Enable = $false } }`;

const codificar = (ps) => Buffer.from(ps, 'utf16le').toString('base64');

function powershell(ps) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', codificar(ps)],
      { windowsHide: true, timeout: 60000 },
      (err, stdout) => (err ? reject(err) : resolve(String(stdout).trim())),
    );
  });
}

/** Cuántos USB puede apagar Windows (null = no se pudo mirar). */
async function usbQuePuedeApagar() {
  try {
    const n = parseInt(await powershell(PS_COMPROBAR), 10);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** Pide permiso de administrador y quita el apagado de los USB. */
async function arreglarUsb(ventana) {
  const n = await usbQuePuedeApagar();
  if (n === null) {
    apuntar('No pude mirar el ahorro de energía de los USB');
    return;
  }
  if (n === 0) {
    apuntar('USB: Windows ya no puede apagar la mesa ni los puertos');
    return;
  }
  const { response } = await dialog.showMessageBox(ventana, {
    type: 'question',
    title: 'Preparar este portátil para pinchar',
    message: 'Que Windows no apague la mesa para ahorrar batería',
    detail:
      `Windows puede apagar ${n} puerto(s) USB "para ahorrar energía". Pinchando, eso hace que la mesa se ` +
      'desconecte de golpe (luces tenues y no responde).\n\n' +
      'Stemzo lo puede quitar ahora. Windows te pedirá permiso de administrador (pulsa "Sí"). ' +
      'Solo hace falta una vez en cada portátil y no afecta a nada más.',
    buttons: ['Quitarlo (recomendado)', 'Ahora no'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  if (response !== 0) {
    apuntar('USB: el usuario ha dicho "ahora no"');
    return;
  }
  try {
    // Abre un PowerShell como administrador (sale la ventanita de permiso de Windows).
    await powershell(
      `$p = Start-Process powershell -Verb RunAs -WindowStyle Hidden -Wait -PassThru -ArgumentList ` +
        `'-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${codificar(PS_ARREGLAR)}'; exit $p.ExitCode`,
    );
  } catch (err) {
    apuntar(`USB: no se dio permiso de administrador o falló (${String(err.message).split('\n')[0]})`);
  }
  const quedan = await usbQuePuedeApagar();
  apuntar(quedan === 0 ? 'USB: listo, Windows ya no puede apagar la mesa ni los puertos' : `USB: siguen ${quedan} que Windows puede apagar`);
  if (quedan) {
    await dialog.showMessageBox(ventana, {
      type: 'warning',
      title: 'No se pudo cambiar',
      message: 'Windows no ha dejado cambiar el apagado de los USB',
      detail: 'Stemzo funciona igual. Para ir sobre seguro: pincha con el CARGADOR puesto y la mesa enchufada directa al portátil.',
      buttons: ['Vale'],
      noLink: true,
    });
  }
}

// --- Lo que se llama desde main.cjs ---------------------------------------------------

/** Antes de abrir la ventana: que Chromium no frene nada si la ventana no está delante. */
function ajustesDeArranque() {
  app.commandLine.appendSwitch('disable-renderer-backgrounding');
  app.commandLine.appendSwitch('disable-background-timer-throttling');
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');
}

/** Con la app lista: preparar el portátil. */
function prepararPortatil(funcionApuntar) {
  apuntar = funcionApuntar;
  if (process.platform !== 'win32') return;
  // Pantalla siempre encendida y sin suspender, mientras Stemzo esté abierto.
  const bloqueo = powerSaveBlocker.start('prevent-display-sleep');
  apuntar(`Pantalla y suspensión bloqueadas mientras Stemzo está abierto (${powerSaveBlocker.isStarted(bloqueo) ? 'ok' : 'FALLÓ'})`);
  try {
    cambiarAjustes();
  } catch (err) {
    apuntar(`Error preparando el portátil: ${err.message}`);
  }
  prioridadAlta();
  // Al cerrar Stemzo, todo como estaba.
  app.on('will-quit', () => {
    try {
      restaurar();
    } catch {
      // nada
    }
  });
}

module.exports = { ajustesDeArranque, prepararPortatil, arreglarUsb };
