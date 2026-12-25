/**
 * signing-key.mjs - nacteni soukromeho podpisoveho klice, i zamceneho heslem.
 *
 * Zamceny klic (PKCS#8 "ENCRYPTED PRIVATE KEY"): heslo z promenne prostredi `passEnv`, jinak
 * ze Spravce povereni Windows (polozka `cred`). Podpis tak bezi bez obsluhy a kopie souboru
 * klice k podpisu nestaci. Nezamceny klic se cte jako driv, uloziste se vubec neotevre.
 *
 * PROC JE POWERSHELL UVNITR: zamek otisku (cdn-tools-lock.js v ep365-shared) hlida jen .mjs
 * a jejich importy. Samostatny .ps1 by v tomhle VEREJNEM repu nehlidalo nic, a bezel by na
 * stroji s klici. Heslo nejde argumentem ani do konzole, jen standardnim vystupem sem.
 *
 * Dvojce: ep365-shared/packages/license/scripts/signing-key.js (CommonJS) - soukrome repo
 * nesmi importovat kod z verejneho, proto dve kopie. Menit obe.
 */
import { spawnSync } from 'node:child_process';
import { createPrivateKey } from 'node:crypto';

const TARGET_RE = /^[A-Za-z0-9:._-]{1,128}$/;

function psRead(target) {
  return `$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
Add-Type -TypeDefinition @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class Ep365CredRead {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct CREDENTIAL { public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten; public int CredentialBlobSize; public IntPtr CredentialBlob;
    public int Persist; public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName; }
  [DllImport("advapi32.dll", EntryPoint="CredReadW", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CredRead(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr credential);
  public static string Read(string target) {
    IntPtr p; if (!CredRead(target, 1, 0, out p)) { return null; }
    try { CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize]; if (b.Length > 0) { Marshal.Copy(c.CredentialBlob, b, 0, b.Length); }
      return Encoding.Unicode.GetString(b); } finally { CredFree(p); }
  }
}
"@
$v = [Ep365CredRead]::Read('${target}')
if ($null -eq $v) { exit 3 }
[Console]::Out.Write($v)`;
}

/** Heslo z polozky Spravce povereni; prazdny retezec = polozka neni, nebo nejsme na Windows. */
export function readWindowsCredential(target) {
  if (process.platform !== 'win32') return '';
  if (!TARGET_RE.test(String(target || ''))) throw new Error('neplatny nazev polozky uloziste hesel');
  const encoded = Buffer.from(psRead(target), 'utf16le').toString('base64');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return r.status === 0 ? String(r.stdout || '') : '';
}

/**
 * Soukromy klic z obsahu PEM. Chybove hlasky nikdy nenesou obsah klice ani heslo.
 * `readCredential` nahrazuji testy - na skutecne uloziste nesahaji.
 */
export function openSigningKey(pem, { cred, passEnv, env = process.env, readCredential = readWindowsCredential }) {
  if (!/-----BEGIN ENCRYPTED PRIVATE KEY-----/.test(pem)) {
    try { return createPrivateKey(pem); } catch { throw new Error('soubor neni soukromy klic v PEM'); }
  }
  const fromEnv = env[passEnv] || '';
  const passphrase = fromEnv || readCredential(cred) || '';
  if (!passphrase) throw new Error('klic je zamceny a heslo chybi v env ' + passEnv + ' i ve Spravci povereni Windows (polozka ' + cred + ')');
  try { return createPrivateKey({ key: pem, format: 'pem', passphrase }); } catch {
    throw new Error('klic je zamceny a heslo ' + (fromEnv ? 'z env ' + passEnv : 'z polozky ' + cred) + ' nesedi');
  }
}
