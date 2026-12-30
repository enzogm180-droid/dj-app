/**
 * Que los altavoces del PC no se queden MUDOS.
 *
 * Mientras Stemzo escucha rekordbox por los altavoces de Windows, los tiene
 * silenciados. Al desconectar vuelven solos. Pero si Stemzo se cierra de golpe
 * (un cuelgue, un apagón…), Windows los deja silenciados.
 *
 * Por eso apuntamos una marca al silenciarlos. Si al abrir Stemzo la marca sigue
 * ahí, es que no acabó bien: les devolvemos el sonido.
 */
const { app } = require('electron');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const marca = () => path.join(app.getPath('userData'), 'altavoces-silenciados');

function apuntarSilencio() {
  fs.writeFileSync(marca(), 'Stemzo ha silenciado los altavoces del PC para escuchar rekordbox');
}

function olvidarSilencio() {
  fs.rmSync(marca(), { force: true });
}

// Pide a Windows que quite el silencio de su salida de sonido por defecto.
const QUITAR_SILENCIO = `
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
[Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IVol { int a(); int b(); int c(); int d(); int e(); int f(); int g(); int h(); int i(); int j(); int k();
  int SetMute([MarshalAs(UnmanagedType.Bool)] bool m, IntPtr c); }
[Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IDev { int Activate(ref Guid id, int ctx, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o); }
[Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IEnum { int a(); int GetDefaultAudioEndpoint(int f, int r, out IDev d); }
[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class E {}
public static class Altavoces { public static void Sonar() {
  IDev d; Marshal.ThrowExceptionForHR(((IEnum)new E()).GetDefaultAudioEndpoint(0, 1, out d));
  var g = typeof(IVol).GUID; object o; Marshal.ThrowExceptionForHR(d.Activate(ref g, 23, IntPtr.Zero, out o));
  Marshal.ThrowExceptionForHR(((IVol)o).SetMute(false, IntPtr.Zero)); } }
'@
[Altavoces]::Sonar()
`;

/** Al arrancar: si la última vez acabó mal, devuelve el sonido a los altavoces. */
function recuperarAltavoces(apuntar, alAcabar) {
  if (!fs.existsSync(marca())) {
    alAcabar();
    return;
  }
  const orden = Buffer.from(`$ErrorActionPreference='Stop'\n${QUITAR_SILENCIO}`, 'utf16le').toString('base64');
  execFile(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', orden],
    { windowsHide: true, timeout: 30000 },
    (err) => {
      alAcabar();
      if (err) {
        apuntar('No pude devolver el sonido a los altavoces del PC: quita el silencio en Windows');
        return;
      }
      olvidarSilencio();
      apuntar('Los altavoces del PC se habían quedado silenciados: ya suenan');
    },
  );
}

module.exports = { apuntarSilencio, olvidarSilencio, recuperarAltavoces };
