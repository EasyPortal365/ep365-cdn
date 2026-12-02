#!/usr/bin/env node
/**
 * Prořez buildů panelu doplňku Office (`ai-office/app/<verze>/`).
 *
 * ⚠ Proč zvlášť: doplněk není SPFx – verze neleží v `<app>/<verze>/`, ale o úroveň níž
 *    v `ai-office/app/<verze>/`, takže je `prune-versions.mjs` vůbec nevidí. Každý tichý
 *    build přidá ~2 MB a do 2. 12. 2026 se jich nahromadilo 48 (96 MB, desetina CDN).
 *
 * Pravidlo (bezpečné by construction):
 *   • VŽDY zůstane ostrá i tichá verze, na kterou míří `ai-office/taskpane.html`
 *     (meta `ep365-version` a `ep365-early`) – tu teď načítají všichni uživatelé.
 *   • VŽDY zůstane každá verze z `ai-office/releases.json` (ostrá vydání; publikace
 *     jich drží jen pár) – stránka panelu v cache Office může chtít předchozí ostrou.
 *   • VŽDY zůstane N číselně nejnovějších (`--keep`, z politiky `keepVersions`).
 *   • Nečitelná stránka panelu, chybějící meta nebo verze z ní, která na disku není
 *     = TVRDÁ CHYBA, nic se nemaže (guard, který nemá podle čeho měřit, nesmí hlásit bezpečí).
 *
 * Bez `--apply` jen plán. S `--apply` provede `git rm -r` – commit a push dělá `prune-cdn.mjs`
 * (jen naše cesty, uvnitř zámku `.publish.lock`).
 *
 *   node tools/prune-ai-office.mjs --keep 5            # plán
 *   node tools/prune-ai-office.mjs --keep 5 --apply    # git rm
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const VERSION = /^\d+\.\d+\.\d+\.\d+$/;
export const verCmp = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return x[i] - y[i]; return 0; };

/** Verze ze stránky panelu: { stable, early } nebo výjimka. */
export function taskpaneMeta(html) {
  const meta = (n) => { const m = new RegExp('<meta\\s+name="' + n + '"\\s+content="([^"]*)"').exec(html || ''); return m ? m[1].trim() : ''; };
  const stable = meta('ep365-version');
  const early = meta('ep365-early') || stable;
  if (!VERSION.test(stable)) throw new Error('taskpane.html: chybí platná meta ep365-version');
  if (!VERSION.test(early)) throw new Error('taskpane.html: neplatná meta ep365-early');
  return { stable, early };
}

/** Plán: které verze zůstanou a které pryč. Čistá funkce kvůli testu. */
export function planAiOffice({ versions, stable, early, releases, keep }) {
  if (!(keep >= 1)) throw new Error('--keep musí být číslo >= 1');
  const onDisk = versions.filter((v) => VERSION.test(v)).sort(verCmp);
  for (const v of [stable, early]) if (!onDisk.includes(v)) throw new Error('verze ' + v + ' ze stránky panelu na CDN není – nic se nemaže');
  const keepSet = new Set(onDisk.slice(-keep).concat([stable, early], (releases || []).filter((v) => onDisk.includes(v))));
  return { keep: onDisk.filter((v) => keepSet.has(v)), remove: onDisk.filter((v) => !keepSet.has(v)) };
}

function main() {
  const args = process.argv.slice(2);
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const i = args.indexOf('--keep');
  const keep = i !== -1 ? Number(args[i + 1]) : NaN;
  const APPLY = args.includes('--apply');
  const appDir = path.join(ROOT, 'ai-office', 'app');
  if (!fs.existsSync(appDir)) { console.log('ai-office/app na CDN není – nic k prořezu.'); return; }
  const { stable, early } = taskpaneMeta(fs.readFileSync(path.join(ROOT, 'ai-office', 'taskpane.html'), 'utf8'));
  let releases = [];
  const relFile = path.join(ROOT, 'ai-office', 'releases.json');
  if (fs.existsSync(relFile)) {
    const r = JSON.parse(fs.readFileSync(relFile, 'utf8').replace(/^\uFEFF/, ''));
    releases = (Array.isArray(r) ? r : [r]).map((x) => x && String(x.version)).filter((v) => VERSION.test(v || ''));
  }
  const versions = fs.readdirSync(appDir).filter((d) => fs.statSync(path.join(appDir, d)).isDirectory());
  const plan = planAiOffice({ versions, stable, early, releases, keep });
  const size = (v) => { let s = 0; for (const f of fs.readdirSync(path.join(appDir, v), { recursive: true })) { const p = path.join(appDir, v, f); if (fs.statSync(p).isFile()) s += fs.statSync(p).size; } return s; };
  const mb = plan.remove.reduce((s, v) => s + size(v), 0) / 1048576;
  console.log('ai-office: ostra ' + stable + ', ticha ' + early + ', ostra vydani ' + (releases.join(' ') || '(zadna)') + ', --keep ' + keep);
  console.log('  zustava ' + plan.keep.length + ': ' + plan.keep.join(' '));
  console.log('  pryc ' + plan.remove.length + ' (' + mb.toFixed(1) + ' MB)' + (plan.remove.length ? ': ' + plan.remove.join(' ') : ''));
  if (!APPLY || !plan.remove.length) return;
  execFileSync('git', ['-C', ROOT, 'rm', '-r', '-q', '--'].concat(plan.remove.map((v) => 'ai-office/app/' + v)), { stdio: 'inherit' });
  console.log('  git rm hotovo (commit udela prune-cdn.mjs)');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (e) { console.error('PROREZ ai-office ZASTAVEN: ' + e.message); process.exit(1); }
}
