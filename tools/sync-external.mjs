#!/usr/bin/env node
// Synchronizace obsahu spravovaneho MIMO git (`isExternal` v azure-blob-lib.mjs, dnes hlas pruvodcu
// `tour-voice/`, od 4. 12. 2026 i licence `licenses/`) mezi lokalni slozkou tohoto repa a $web (cdn.easyportal365.cz). Adresy na CDN jsou
// stejne jako v dobe, kdy hlas sel z gitu. Rozhodnuti Kamiho 3. 12. 2026: trackovana CDN pod 800 MB.
//
//   node tools/sync-external.mjs <cesta> [--apply | --verify | --pull] [--allow-empty]
//
//   <cesta>        slozka pod externim prefixem: tour-voice, tour-voice/ep365-crm, tour-voice/ep365-crm/cs
//   (bez prepinace) PLAN – vypise, co by se nahralo a smazalo, nic nemeni
//   --apply        nahraje nove a zmenene soubory, pak smaze v $web to, co lokalne pod <cesta> uz neni
//   --verify       nic nemeni; exit 1 pri jakemkoli rozdilu (obsah, hlavicky, navic, chybi)
//   --pull         stahne z $web, co lokalne chybi (novy stroj, obnova); lokalni soubory neprepisuje
//   --allow-empty  --apply smi smazat vse pod <cesta>, i kdyz lokalne nic neni (jinak STOP – ochrana
//                  pred prazdnou slozkou na novem stroji, ktera by z CDN smazala vsechen hlas)
//
// Prihlaseni: AZURE_STORAGE_TOKEN, jinak `az account get-access-token --resource https://storage.azure.com`
// (ucet s roli Storage Blob Data Contributor na ep365cdnweu). Zamek .publish.lock drzi volajici
// (`tour-voice.js` z @ep365/provisioning), tento nastroj ho nebere.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  WEB, isExternal, isPublished, cacheControlFor, contentType, phaseOf, md5b64,
  putBlob, deleteBlob, listBlobs, getBlobBytes, pool,
} from './azure-blob-lib.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const has = (n) => args.includes(n);
const fail = (m) => { console.error('sync-external: ' + m); process.exit(2); };

const target = (args.find((a) => !a.startsWith('--')) || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
if (!target || target.includes('..')) fail('chybi <cesta> (napr. tour-voice/ep365-crm/cs)');
const prefix = target + '/';
if (!isExternal(prefix)) fail(`${target} neni obsah spravovany mimo git (isExternal) – ten nasazuje git (deploy-blob.mjs)`);
const mode = has('--apply') ? 'apply' : has('--verify') ? 'verify' : has('--pull') ? 'pull' : 'plan';

function walk(dir, rel, out) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel + e.name;
    if (e.isDirectory()) walk(path.join(dir, e.name), r + '/', out);
    else if (e.isFile() && isPublished(r)) out.set(r, path.join(dir, e.name));
  }
  return out;
}

function token() {
  if (process.env.AZURE_STORAGE_TOKEN) return process.env.AZURE_STORAGE_TOKEN;
  try {
    const t = execSync('az account get-access-token --resource https://storage.azure.com --query accessToken -o tsv',
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    if (t) return t;
  } catch (e) { /* nize */ }
  return fail('chybi prihlaseni – AZURE_STORAGE_TOKEN, nebo `az login` uctem s roli Storage Blob Data Contributor na ep365cdnweu');
}

async function main() {
  const local = walk(path.join(ROOT, ...target.split('/')), prefix, new Map());
  const tok = token();
  const remote = await listBlobs(tok, WEB, prefix);
  const upload = [], remove = [], pullList = [];
  for (const [p, abs] of local) {
    const b = remote.get(p);
    if (!b) { upload.push(p); continue; }
    const buf = fs.readFileSync(abs);
    if (b.md5 !== md5b64(buf) || b.size !== buf.length || b.type !== contentType(p) || b.cache !== cacheControlFor(p)) upload.push(p);
  }
  for (const name of remote.keys()) if (!local.has(name)) { remove.push(name); pullList.push(name); }
  console.log(`sync-external ${target}: lokalne ${local.size}, v $web ${remote.size}; nahrat ${upload.length}, v $web navic ${remove.length}`);

  if (mode === 'plan' || mode === 'verify') {
    for (const p of upload.slice(0, 20)) console.log('  NAHRAT: ' + p);
    for (const p of remove.slice(0, 20)) console.log('  NAVIC V $web: ' + p);
    if (mode === 'verify') {
      if (upload.length || remove.length) process.exit(1);
      console.log('OK – $web pod ' + prefix + ' odpovida lokalni slozce bajt po bajtu.');
    }
    return;
  }

  if (mode === 'pull') {
    await pool(pullList, 16, async (p) => {
      const abs = path.join(ROOT, ...p.split('/'));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, await getBlobBytes(tok, WEB, p));
    });
    console.log(`Stazeno ${pullList.length} souboru z $web.`);
    return;
  }

  if (local.size === 0 && remove.length && !has('--allow-empty')) {
    fail(`lokalne pod ${target} nic neni, $web ma ${remove.length} souboru – nic nemazu. Novy stroj? Nejdriv --pull; zamer smazat vse = --allow-empty.`);
  }
  // Poradi jako u nasazeni z gitu: obsah (MP3), pak ukazatele (manifest.json), mazani nakonec.
  for (const phase of [1, 2, 3]) {
    const items = upload.filter((p) => phaseOf(p) === phase);
    if (!items.length) continue;
    await pool(items, 16, async (p) => {
      await putBlob(tok, WEB, p, fs.readFileSync(local.get(p)), { cacheControl: cacheControlFor(p) });
    });
  }
  if (remove.length) await pool(remove, 16, (p) => deleteBlob(tok, WEB, p));
  console.log(`Hotovo: nahrano ${upload.length}, smazano ${remove.length}.`);
}

main().catch((e) => { console.error('sync-external: ' + (e.stack || e.message)); process.exit(1); });
