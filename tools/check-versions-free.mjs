#!/usr/bin/env node
/**
 * check-versions-free — VERZE, DO KTERÉ SE CHYSTÁM PUBLIKOVAT, NESMÍ NA CDN UŽ BÝT.
 *
 * PROČ EXISTUJE (2026-09-07, lekce §40.12). Při dávkovém vydávání osmnácti appek
 * dostalo bump jen šestnáct — skript bumpoval podle SEZNAMU appek a dvě v něm chyběly.
 * Publikace u nich proběhla „úspěšně", jenže do složky verze, která už byla vydaná:
 *
 *   quick-actions/1.0.0.35/…app_57ccf6ba….js   (vydáno v 01:25)
 *   quick-actions/1.0.0.35/…app_11677d94….js   (přepsáno v 19:43)
 *
 * Číslo verze tím přestalo znamenat konkrétní build — kdo je na ni PŘIPNUTÝ, dostane
 * pod týmž číslem jiný kód, což je přesně to, co runtime verze (DS 10.69, §40.1)
 * slibují, že se nestane. U ai-chatu by šlo o VEŘEJNOU verzi 1.53.0.0.
 *
 * Publikační skript to nezachytí a ani nemůže: dělá, co má, a poll na existující soubor
 * vrátí 200 — u přepsané verze dokonce ZA 10 SEKUND. Rychlá odpověď pollu je tady
 * varovný signál, ne dobrá zpráva.
 *
 * POUŽITÍ:
 *   node tools/check-versions-free.mjs                 … celá flotila
 *   node tools/check-versions-free.mjs ep365-crm …     … jen vyjmenované
 *
 * Exit 1 = aspoň jedna appka by publikovala do existující verze.
 */
import os from 'node:os';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { isAppFolder } from './pool-lib.mjs';

const CDN = path.dirname(fileURLToPath(import.meta.url)).replace(/[\\/]tools$/, '');
const APPS_ROOT = path.resolve(CDN, '..');
const VERSION_FILE = ['config', 'app-version.json'];

/** Složka na CDN se u některých appek jmenuje jinak než repo. */
const SLOZKA = { 'ep365-site-manager': 'site-manager', 'ep365-quick-actions': 'quick-actions' };
/**
 * Modul CRM bez vlastního balíčku leží na CDN vnořeně (`crm/modules/<id>`) – ze jména repa se
 * složka neodvodí. Rozhoduje `cdnBasePath` v config/write-manifests.json (zdroj pravdy .sppkg);
 * jednoúrovňové appky jdou dál podle jména repa beze změny.
 */
function vnorenaSlozka(repoDir) {
  let text;
  try { text = fs.readFileSync(path.join(repoDir, 'config', 'write-manifests.json'), 'utf8'); } catch (e) { return null; }
  const m = /"cdnBasePath"\s*:\s*"https:\/\/[^/"]+\/([^"]+)\/"/.exec(text);
  return m && m[1].indexOf('/') !== -1 && isAppFolder(m[1]) ? m[1] : null;
}
function cdnDir(repo) { return vnorenaSlozka(path.join(APPS_ROOT, repo)) || SLOZKA[repo] || repo.replace(/^ep365-/, ''); }

const zadane = process.argv.slice(2).filter((a) => a.indexOf('--') !== 0);
const repos = (zadane.length ? zadane : fs.readdirSync(APPS_ROOT))
  .filter((d) => d.indexOf('ep365-') === 0)
  .filter((d) => fs.existsSync(path.join(APPS_ROOT, d, ...VERSION_FILE)));

if (!repos.length) {
  console.error('CHYBA: nenalezena zadna appka s app-version.json — spatna cesta?');
  process.exit(2);
}

let nalezu = 0;
let overeno = 0;
/**
 * PROTIPŘÍKLAD (`--selftest`): rozhodovací pravidlo se pustí nad podvrženým stromem
 * v TEMPu — jednou s obsazenou verzí (musí hlásit nález) a jednou s volnou (nesmí).
 * Bez druhé půlky by tvrzení prošlo i strážci, který hlásí nález vždycky.
 */
function obsazena(dirCdn, app, verze) {
  return fs.existsSync(path.join(dirCdn, app, verze));
}

if (process.argv.indexOf('--selftest') !== -1) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vf-'));
  fs.mkdirSync(path.join(tmp, 'demo', '1.2.3.4'), { recursive: true });
  let chyb = 0;
  if (!obsazena(tmp, 'demo', '1.2.3.4')) { console.error('  x  selftest: obsazenou verzi NENASEL'); chyb++; }
  if (obsazena(tmp, 'demo', '1.2.3.5')) { console.error('  x  selftest: volnou verzi oznacil za obsazenou'); chyb++; }
  if (obsazena(tmp, 'jina', '1.2.3.4')) { console.error('  x  selftest: plete si appky'); chyb++; }
  // Vnorena appka (modul CRM bez balicku): slozka z cdnBasePath, ne ze jmena repa.
  fs.mkdirSync(path.join(tmp, 'crm', 'modules', 'finance', '1.0.0.1'), { recursive: true });
  const repo = (base) => {
    const d = fs.mkdtempSync(path.join(tmp, 'repo-'));
    fs.mkdirSync(path.join(d, 'config'));
    fs.writeFileSync(path.join(d, 'config', 'write-manifests.json'), '{\n  "cdnBasePath": "' + base + '" // komentar\n}\n');
    return d;
  };
  const vn = vnorenaSlozka(repo('https://cdn.easyportal365.cz/crm/modules/finance/'));
  if (vn !== 'crm/modules/finance' || !obsazena(tmp, vn, '1.0.0.1')) { console.error('  x  selftest: vnorenou appku crm/modules/finance nenasel (' + vn + ')'); chyb++; }
  if (vnorenaSlozka(repo('https://cdn.easyportal365.cz/demo/')) !== null) { console.error('  x  selftest: jednourovnova appka nema jit pres cdnBasePath'); chyb++; }
  const spatne = ['crm/finance', 'crm/modules/finance/x', 'a/b', 'crm/modules/Finance', '../x'].filter((f) => vnorenaSlozka(repo('https://cdn.easyportal365.cz/' + f + '/')) !== null);
  if (spatne.length) { console.error('  x  selftest: neplatna vnorena slozka prijata: ' + spatne.join(', ')); chyb++; }
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(chyb ? 'check-versions-free --selftest: SELHAL' : 'check-versions-free --selftest: OK (6 tvrzeni vcetne obou polarit)');
  process.exit(chyb ? 1 : 0);
}

const radky = [];

for (const repo of repos) {
  let verze;
  try {
    verze = JSON.parse(fs.readFileSync(path.join(APPS_ROOT, repo, ...VERSION_FILE), 'utf8')).version;
  } catch (e) {
    radky.push('  ?  ' + repo.padEnd(24) + 'verzi nejde precist — ' + e.message);
    nalezu++;
    continue;
  }
  const dir = path.join(CDN, cdnDir(repo));
  overeno++;
  if (!fs.existsSync(dir)) {
    radky.push('  -  ' + repo.padEnd(24) + verze.padEnd(12) + 'na CDN jeste neni zadna verze (prvni vydani)');
    continue;
  }
  if (obsazena(CDN, cdnDir(repo), verze)) {
    nalezu++;
    radky.push('  X  ' + repo.padEnd(24) + verze.padEnd(12) + 'UZ NA CDN JE — publikace by prepsala vydany build');
  } else {
    radky.push('  ok ' + repo.padEnd(24) + verze.padEnd(12) + 'volna');
  }
}

console.log('check-versions-free: verze, do ktere se publikuje, nesmi na CDN uz byt (§40.12)');
radky.forEach((r) => console.log(r));

// Sebekontrola: kdyby se nic neporovnalo, „0 nalezu" by byla falesna zelena (§26).
if (overeno === 0) {
  console.error('\nCHYBA: neporovnala se ANI JEDNA appka — merilo by se nic. Zkontroluj cesty.');
  process.exit(2);
}

if (nalezu) {
  console.error('\n' + nalezu + ' appek by publikovalo do EXISTUJICI verze. Bumpni 4. rad, prebuilduj');
  console.error('a teprve pak publikuj. Pokud uz se to stalo: obsah slozky jde vratit z gitu');
  console.error('(git checkout <commit> -- <app>/<verze>/ + smazat nove pridany bundle) — ep365-cdn je verzovane.');
  process.exit(1);
}
console.log('\nOK: vsech ' + overeno + ' overenych appek ma volnou verzi.');
