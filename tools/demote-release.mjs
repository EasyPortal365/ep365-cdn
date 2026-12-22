#!/usr/bin/env node
/**
 * demote-release.mjs - navrat OSTRE verze appky na nektere z predchozich (opak publish:cdn:public).
 *
 * PROC EXISTUJE
 *   Vadna ostra verze se zakaznikum na "vzdy nejnovejsi" neda vzit pinem - pin je jen u nas.
 *   Rucne to znamenalo vratit versions.json, releases.json, changelog.json i stabilni soubory
 *   v koreni appky a znovu podepsat trust.json; nikdy to nebylo vyzkousene.
 *
 * CO DELA
 *   Stav appky v dobe, kdy byla <verze-zpet> ostra, bere z gitu: posledni commit, ve kterem ji
 *   <app>/releases.json uvadel jako nejnovejsi. Z nej vrati:
 *     - releases.json    vyradi verze vydane po ni (cisla se neprepisuji, slozky verzi zustavaji),
 *     - versions.json    klic appky zpet na <verze-zpet>,
 *     - changelog.json   jen to, co karta obsahovala pred povysenim,
 *     - stabilni soubory <app>/*.js, ktere ostre vydani prepsalo (zavadec .sppkg 10.0, rozsireni);
 *       soubory s otiskem ve jmene se nemeni ani nemazou (miri na ne nainstalovane .sppkg),
 *     - trust.json       znovu podepise sign-trust.mjs (vyssi seq, latest = <verze-zpet>).
 *   Pak commit + push a ceka, az CDN servi presne tyhle bajty. Do CHANGELOG.json v repu appky
 *   vrati stazene zmeny do `pending` (jen kdyz soubor nema cizi rozpracovane zmeny; necommituje).
 *
 * CO NEDELA
 *   Nesnizi verzi tam, kde ji nekdo pinnul (karta Sprava verzi), a nevrati data ani schema webu.
 *   Prohlizec si naposledy spustenou verzi pamatuje az 1 hodinu. Kdyz vadna verze nesmi bezet
 *   ani tu hodinu a ani pinnuta, pridej --revoke: podepsany index ji zakaze (zavadec 10.1+).
 *
 * POUZITI (z korene ep365-cdn)
 *   node tools/demote-release.mjs <app> <verze-zpet>             # PLAN - nic nezapise
 *   node tools/demote-release.mjs <app> <verze-zpet> --dry-run   # totez, vyslovne
 *   node tools/demote-release.mjs <app> <verze-zpet> --apply [--revoke] [--key <pem>]
 *   Dalsi: --no-live (bez dotazu na CDN; s --apply nejde), --live-base <url> a --timeout-s <n> (testy).
 *
 * Exit: 0 OK - 1 zastaveno (nic nevydano) - 2 vydano, ale CDN to zatim neservi. Vystup je ASCII.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CDN_URL, POOL_DIR, VER_RE, HASH_RE, isAppFolder, hashOf, manifestRefs, reachable, poolUrl } from './pool-lib.mjs';

const TOOLS = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(TOOLS, '..');
const APPS_ROOT = path.resolve(ROOT, '..');
const KIT = path.join(APPS_ROOT, 'ep365-shared', 'packages', 'provisioning', 'scripts', 'build');
const LOCK = path.join(ROOT, '.publish.lock');

class Stop extends Error {}
const stop = (m) => { throw new Stop(m); };
const log = (m) => console.log(m);
const ascii = (s) => String(s).replace(/[\u201e\u201c\u201d]/g, '"').replace(/\u203a/g, '>').normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[\u2013\u2014]/g, '-').replace(/[^\x20-\x7e]/g, '?');
const sri = (buf) => 'sha384-' + createHash('sha384').update(buf).digest('base64');
const sha = (buf) => createHash('sha256').update(buf).digest('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cmpV = (a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d; } return 0; };

function parseArgs(argv) {
  const o = { pos: [], live: true, liveBase: CDN_URL, timeoutS: 900 };
  const value = (i, name) => { const v = argv[i + 1]; if (v === undefined || v.indexOf('--') === 0) stop(name + ' chce hodnotu'); return v; };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') o.dryRun = true;
    else if (a === '--apply') o.apply = true;
    else if (a === '--revoke') o.revoke = true;
    else if (a === '--no-live') o.live = false;
    else if (a === '--key') { o.key = value(i, a); i++; }
    else if (a === '--live-base') { o.liveBase = value(i, a).replace(/\/*$/, '/'); i++; }
    else if (a === '--timeout-s') { o.timeoutS = Number(value(i, a)); i++; if (!(o.timeoutS > 0)) stop('--timeout-s chce kladne cislo'); }
    else if (a.indexOf('--') === 0) stop('neznamy prepinac ' + a);   // preklep v --dry-run nesmi zapsat naostro
    else o.pos.push(a);
  }
  if (o.pos.length !== 2) stop('pouziti: node tools/demote-release.mjs <app> <verze-zpet> [--dry-run | --apply] [--revoke]');
  if (o.apply && o.dryRun) stop('--apply a --dry-run nejdou dohromady');
  if (o.apply && !o.live) stop('--apply bez kontroly ziveho CDN nejde (--no-live je jen pro plan)');
  o.app = o.pos[0].indexOf('ep365-') === 0 ? o.pos[0].slice(6) : o.pos[0];
  o.target = o.pos[1];
  if (!isAppFolder(o.app)) stop('neplatna slozka appky ' + ascii(o.app));
  if (!VER_RE.test(o.target)) stop('<verze-zpet> musi byt cele cislo verze (napr. 1.4.0.49)');
  return o;
}

// ------------------------------------------------------------------ git ---
const gitRaw = (args, input) => spawnSync('git', ['-C', ROOT].concat(args), { maxBuffer: 512 * 1024 * 1024, windowsHide: true, input });
function gitText(args) {
  const r = gitRaw(args);
  if (r.status !== 0) stop('git ' + args.slice(0, 2).join(' ') + ' selhal: ' + ascii(String(r.stderr)).slice(0, 200));
  return r.stdout.toString('utf8');
}
// Spusteni gitu stoji na Windows az 0,3 s - obsahy se proto ctou po davkach (`cat-file --batch`)
// a strom appky jednou za revizi. Klic je vzdy konkretni commit, nikdy `HEAD` (ten se commitem zmeni).
const blobs = new Map();
function loadSpecs(specs) {   // specs = `revize:cesta`; co v revizi neni, je null
  const need = Array.from(new Set(specs)).filter((x) => !blobs.has(x));
  if (!need.length) return;
  const r = gitRaw(['cat-file', '--batch'], need.join('\n') + '\n');
  if (r.status !== 0) stop('git cat-file selhal: ' + ascii(String(r.stderr)).slice(0, 200));
  let at = 0;
  need.forEach((spec) => {
    const nl = r.stdout.indexOf(10, at);
    if (nl === -1) stop('git cat-file vratil mene obsahu, nez se cekalo');
    const head = r.stdout.toString('utf8', at, nl);
    at = nl + 1;
    const m = / blob (\d+)$/.exec(head);
    if (!m) { if (!/ missing$/.test(head)) stop('git cat-file: necekana odpoved ' + ascii(head).slice(0, 120)); blobs.set(spec, null); return; }
    blobs.set(spec, Buffer.from(r.stdout.subarray(at, at + Number(m[1]))));
    at += Number(m[1]) + 1;
  });
}
const load = (rev, rels) => loadSpecs(rels.map((rel) => rev + ':' + rel));
const blob = (rev, rel) => { load(rev, [rel]); return blobs.get(rev + ':' + rel); };
const trees = new Map();
/** Soubory pod `dir/` v revizi: Map cesta -> oid. */
function tree(rev, dir, recursive) {
  const key = rev + ':' + APP;
  if (!trees.has(key)) {
    const all = new Map();
    gitText(['ls-tree', '-z', '-r', rev, '--', APP + '/']).split('\0').filter(Boolean).forEach((rec) => {
      const [meta, p] = rec.split('\t');
      const [, type, oid] = meta.split(' ');
      if (type === 'blob') all.set(p, oid);
    });
    trees.set(key, all);
  }
  const out = new Map();
  trees.get(key).forEach((oid, p) => { if (p.indexOf(dir + '/') === 0 && (recursive || p.indexOf('/', dir.length + 1) === -1)) out.set(p, oid); });
  return out;
}
let APP = '';
const headSha = () => gitText(['rev-parse', 'HEAD']).trim();
const json = (buf, what) => { try { return JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, '')); } catch (e) { return stop(what + ' neni platny JSON'); } };
function releaseList(buf, what) {
  if (!buf) return [];
  const parsed = json(buf, what);
  return (Array.isArray(parsed) ? parsed : [parsed]).filter((x) => x && VER_RE.test(String(x.version)));
}
const newestOf = (list) => list.map((x) => String(x.version)).sort(cmpV).pop() || null;

// ----------------------------------------------------------------- plan ---
/** Posledni commit, ve kterem byla `target` nejnovejsi ostrou verzi appky. */
function commitWhenPublic(app, target, head) {
  const hashes = gitText(['log', '--format=%H', head, '--', app + '/releases.json']).split('\n').filter(Boolean);
  loadSpecs(hashes.map((h) => h + ':' + app + '/releases.json'));
  for (const h of hashes) {
    const buf = blob(h, app + '/releases.json');
    if (buf && newestOf(releaseList(buf, app + '/releases.json v ' + h.slice(0, 8))) === target) return h;
  }
  return stop('v historii ' + app + '/releases.json neni stav, kdy byla ' + target + ' nejnovejsi ostra');
}

/** Vsechny soubory, ktere cilova verze potrebuje (manifest, bundly, dosazitelne chunky). */
function filesOfVersion(rev, app, ver) {
  const own = tree(rev, app + '/' + ver, true);
  const manifestRel = app + '/' + ver + '/manifest.json';
  if (!own.has(manifestRel)) stop('manifest ' + manifestRel + ' v gitu neni (prorez?) - na tuhle verzi se vratit neda');
  const refs = manifestRefs(blob(rev, manifestRel).toString('utf8'));
  const files = new Map(own);
  if (refs.baseUrls[0].replace(/\/*$/, '/') === poolUrl(app)) {
    const pool = tree(rev, app + '/' + POOL_DIR, false);
    const byHash = new Map();
    pool.forEach((oid, p) => { const n = p.slice(p.lastIndexOf('/') + 1); const h = hashOf(n); if (h) byHash.set(h, n); });
    const relOf = (n) => app + '/' + POOL_DIR + '/' + n;
    const read = (n) => {
      const b = blob(rev, relOf(n)); if (!b) return null;
      const text = b.toString('utf8');
      // dalsi vrstva jednim volanim gitu; `reachable` si je pak bere z pameti
      load(rev, Array.from(new Set(text.match(HASH_RE) || [])).filter((h) => byHash.has(h)).map((h) => relOf(byHash.get(h))));
      return text;
    };
    reachable(refs.paths, byHash, read).forEach((n) => {
      const p = app + '/' + POOL_DIR + '/' + n;
      if (!pool.has(p)) stop('verze ' + ver + ' odkazuje na ' + p + ', ktery v gitu neni');
      files.set(p, pool.get(p));
    });
  }
  return files;
}

/** Stabilni soubory v koreni appky, ktere se od doby `rev` zmenily (= prepsalo je ostre vydani). */
function stableToRestore(rev, app, head) {
  const then = tree(rev, app, false); const now = tree(head, app, false);
  const out = [];
  then.forEach((oid, p) => {
    if (!/\.js$/.test(p) || !now.has(p) || now.get(p) === oid) return;
    if (hashOf(p.slice(p.lastIndexOf('/') + 1))) stop(p + ' ma v historii jiny obsah pod stejnym otiskem - proverit rucne');
    out.push(p);
  });
  const gone = Array.from(then.keys()).filter((p) => /\.js$/.test(p) && !now.has(p) && !hashOf(p.slice(p.lastIndexOf('/') + 1)));
  if (gone.length) stop('stabilni soubory, ktere verze potrebuje, uz na CDN nejsou: ' + gone.join(', '));
  // vraceny soubor nesmi mirit na bundle, ktery mezitim smazal prorez
  const all = new Set(); tree(head, app, true).forEach((oid, p) => { const h = /_([0-9a-f]{20})\.js$/.exec(p); if (h) all.add(h[1]); });
  const old = new Set(); tree(rev, app, true).forEach((oid, p) => { const h = /_([0-9a-f]{20})\.js$/.exec(p); if (h) old.add(h[1]); });
  load(rev, out);
  out.forEach((p) => {
    const miss = (blob(rev, p).toString('utf8').match(HASH_RE) || []).filter((h) => old.has(h) && !all.has(h));
    if (miss.length) stop(p + ' ve verzi pro navrat odkazuje na soubory, ktere uz na CDN nejsou (otisky ' + Array.from(new Set(miss)).join(', ') + ')');
  });
  return out;
}

/** Zmeny v kartach, ktere navratem z verejneho changelogu zmizi: [{ version, change }]. */
function lostChanges(now, then) {
  const before = new Map((then.entries || []).map((e) => [e.version, new Set(e.changes.map((c) => c.cs))]));
  const out = [];
  (now.entries || []).forEach((e) => { const s = before.get(e.version); e.changes.forEach((c) => { if (!s || !s.has(c.cs)) out.push({ version: e.version, change: c }); }); });
  return out;
}

function makePlan(o) {
  const { app, target } = o;
  const head = headSha();
  const at = (v, n) => app + '/' + v + '/' + n;
  load(head, ['versions.json', app + '/releases.json', app + '/trust.json', app + '/changelog.json', at(target, 'manifest.json'), at(target, 'provisioning-manifest.json')]);
  const headRel = blob(head, app + '/releases.json');
  if (!headRel) stop(app + '/releases.json v gitu neni - appka nema ostre vydani');
  const list = releaseList(headRel, app + '/releases.json');
  const current = newestOf(list);
  if (target === current) stop(target + ' uz je nejnovejsi ostra verze');
  if (cmpV(target, current) > 0) stop(target + ' je novejsi nez ostra ' + current + ' - tohle neni navrat (ostre vydani dela publish:cdn:public)');
  if (!list.some((x) => String(x.version) === target)) stop(target + ' neni v ' + app + '/releases.json (' + list.map((x) => x.version).join(', ') + ') - nebyla ostra, nebo ji uklidil prorez');
  const keep = list.filter((x) => cmpV(String(x.version), target) <= 0);
  const removed = list.filter((x) => cmpV(String(x.version), target) > 0).map((x) => String(x.version));

  const trustBuf = blob(head, app + '/trust.json');
  if (!trustBuf) stop(app + '/trust.json v gitu neni - bez podepsaneho indexu navrat nejde');
  const trust = json(Buffer.from(json(trustBuf, app + '/trust.json').doc || '', 'utf8'), 'podepsany dokument trust.json');
  if (trust.latest !== current) stop('podepsany index uvadi ostrou ' + trust.latest + ', releases.json ' + current + ' - nejdriv vyresit tenhle rozpor');
  if (!trust.versions[target]) stop(target + ' neni v podepsanem indexu - zavadec by ji nespustil');
  if ((trust.revoked || []).indexOf(target) !== -1) stop(target + ' je na seznamu zakazanych verzi');
  if (trust.minSafe && cmpV(target, trust.minSafe) < 0) stop(target + ' je pod bezpecnostni podlahou ' + trust.minSafe);

  const rev = commitWhenPublic(app, target, head);
  const files = filesOfVersion(rev, app, target);
  const headFiles = tree(head, app, true);
  const broken = Array.from(files.keys()).filter((p) => headFiles.get(p) !== files.get(p));
  if (broken.length) stop('soubory verze ' + target + ' v repu chybi nebo se zmenily: ' + broken.slice(0, 5).join(', ') + (broken.length > 5 ? ' (+' + (broken.length - 5) + ')' : ''));
  if (sri(blob(head, app + '/' + target + '/manifest.json')) !== trust.versions[target].manifest) stop('manifest ' + target + ' nesedi s podepsanym otiskem');

  const key = 'ep365-' + app;
  const versionsBuf = blob(head, 'versions.json');
  const versions = json(versionsBuf, 'versions.json');
  const hasKey = Object.prototype.hasOwnProperty.call(versions, key);
  if (hasKey && versions[key] !== current) stop('versions.json uvadi ' + key + ' ' + versions[key] + ', releases.json ' + current + ' - nejdriv vyresit tenhle rozpor');

  const clNow = blob(head, app + '/changelog.json'); const clThen = blob(rev, app + '/changelog.json');
  const lost = clNow && clThen ? lostChanges(json(clNow, 'changelog.json'), json(clThen, 'changelog.json z ' + rev.slice(0, 8))) : [];
  const schema = (v) => { const b = blob(head, app + '/' + v + '/provisioning-manifest.json'); return b ? json(b, 'provisioning-manifest ' + v).version : null; };
  return {
    app, target, current, head, rev, keep, removed, files, lost, trustSeq: trust.seq,
    key: hasKey ? key : null, versionsBuf,
    changelog: !!(clNow && clThen && !clNow.equals(clThen)), clThen,
    stable: stableToRestore(rev, app, head),
    schemaNow: schema(current), schemaTarget: schema(target)
  };
}

function printPlan(p, o) {
  log((o.apply ? 'NAVRAT ' : 'PLAN NAVRATU (nic se nezapisuje) ') + p.app + ': ostra ' + p.current + ' -> ' + p.target);
  log('  stav pro navrat: commit ' + p.rev.slice(0, 8) + ' (posledni s ' + p.target + ' jako nejnovejsi ostrou)');
  log('  releases.json: vyradit ' + p.removed.join(', ') + '; zustava ' + p.keep.map((x) => x.version).join(', '));
  log('  versions.json: ' + (p.key ? p.key + ' ' + p.current + ' -> ' + p.target : 'appka v nem neni - beze zmeny'));
  log('  changelog.json: ' + (p.changelog ? 'vratit (z karty zmizi zmen: ' + p.lost.length + ')' : 'beze zmeny'));
  p.lost.forEach((x) => log('    - Verze ' + x.version + ': ' + ascii(x.change.cs).slice(0, 90)));
  log('  stabilni soubory: ' + (p.stable.length ? p.stable.join(', ') : 'beze zmeny'));
  log('  trust.json: novy podpis, seq ' + p.trustSeq + ' -> ' + (p.trustSeq + 1) + ', latest ' + p.target + (o.revoke ? ', zakazat ' + p.removed.join(', ') : ''));
  log('  verze ' + p.target + ': ' + p.files.size + ' souboru v repu beze zmeny');
  if (p.schemaNow !== null && p.schemaTarget !== null && p.schemaNow !== p.schemaTarget) {
    log('  POZOR: schema webu je u ' + p.current + ' v' + p.schemaNow + ', u ' + p.target + ' v' + p.schemaTarget
      + '. Weby zustanou na novejsim schematu - over, ze ' + p.target + ' s nim umi pracovat.');
  }
  if (!o.revoke) log('  Prohlizece s ' + p.current + ' v pameti ji pouziji az 1 h, pinnute weby dal; --revoke ji zakaze hned.');
}

// ------------------------------------------------------------- zive CDN ---
async function fetchBytes(url) {
  const r = await fetch(url + (url.indexOf('?') === -1 ? '?t=' : '&t=') + Date.now(), { cache: 'no-store', signal: AbortSignal.timeout(20000) });
  return { status: r.status, body: Buffer.from(await r.arrayBuffer()) };
}
/** Soubory (cesta -> ocekavane bajty), ktere CDN neservi presne. Soubezne, ale nejvys 8 najednou. */
async function liveMismatch(base, wanted) {
  const bad = []; const queue = Array.from(wanted.entries());
  await Promise.all(Array.from({ length: 8 }, async () => {
    while (queue.length) {
      const [rel, want] = queue.shift();
      try {
        const r = await fetchBytes(base + rel);
        if (r.status !== 200) bad.push(rel + ' HTTP ' + r.status);
        else if (sha(r.body) !== sha(want)) bad.push(rel + ' jiny obsah');
      } catch (e) { bad.push(rel + ' ' + ascii(e.message).slice(0, 60)); }
    }
  }));
  return bad.sort();
}

// ---------------------------------------------------------------- zapis ---
function loadKit(name) {
  const p = path.join(KIT, name);
  if (!fs.existsSync(p)) stop('chybi ' + p + ' (zamek publikace a otisky nastroju)');
  return createRequire(import.meta.url)(p);
}
const lockId = 'demote-release pid=' + process.pid;
async function takeLock() {
  const pubLock = loadKit('publish-lock.js');
  for (let i = 0; ; i++) {
    try {
      const fd = fs.openSync(LOCK, 'wx');
      fs.writeSync(fd, lockId + ' ' + new Date().toISOString() + '\n'); fs.closeSync(fd);
      return;
    } catch (e) {
      if (e.code !== 'EEXIST') stop('zamek .publish.lock nejde zalozit: ' + ascii(e.message));
      if (pubLock.takeOverDead(LOCK)) continue;
      if (i >= 120) stop('zamek .publish.lock drzi jina publikace (' + ascii(fs.readFileSync(LOCK, 'utf8').trim()) + ')');
      if (i % 12 === 0) log('Zamek .publish.lock drzi jina publikace - cekam');
      await sleep(5000);
    }
  }
}
function dropLock() { try { if (fs.readFileSync(LOCK, 'utf8').indexOf(lockId + ' ') === 0) fs.unlinkSync(LOCK); } catch (e) { /* neni nas */ } }

/** Nastroje se spousti az po git pull z verejneho repa - musi sedet s otisky v ep365-shared. */
function checkToolLock() {
  const L = loadKit('cdn-tools-lock.js');
  ['sign-trust.mjs', 'demote-release.mjs'].forEach((n) => {
    const r = L.verifyScript(TOOLS, path.join(TOOLS, n));
    if (!r.ok) stop('nastroj ' + n + ' neodpovida zamku otisku (' + r.problems.join('; ') + ')');
  });
}

/** Stazene zmeny zpet do `pending` v repu appky, at je pristi ostre vydani znovu nabidne. */
function returnToPending(p) {
  if (!p.lost.length) return;
  const repo = path.join(APPS_ROOT, 'ep365-' + p.app); const file = path.join(repo, 'CHANGELOG.json');
  const manual = (why) => log('!! ' + why + ' - stazene zmeny (' + p.lost.length + ', vypis vyse) vrat do pending rucne.');
  if (p.app.indexOf('/') !== -1 || !fs.existsSync(file)) return manual('CHANGELOG.json appky nenalezen');
  const st = spawnSync('git', ['-C', repo, 'status', '--porcelain', '--', 'CHANGELOG.json'], { encoding: 'utf8', windowsHide: true });
  if (st.status !== 0 || st.stdout.trim()) return manual('CHANGELOG.json appky ma rozpracovane zmeny');
  const raw = fs.readFileSync(file, 'utf8');
  const data = JSON.parse(raw);
  const thenByVer = new Map(json(p.clThen, 'changelog').entries.map((e) => [e.version, e]));
  const back = [];
  p.lost.forEach((x) => {
    const e = (data.entries || []).find((y) => y.version === x.version); if (!e) return;
    const i = e.changes.findIndex((c) => c.cs === x.change.cs); if (i === -1) return;
    back.push(Object.assign({}, e.changes.splice(i, 1)[0], { since: p.current }));
  });
  if (!back.length) return manual('v CHANGELOG.json appky se stazene zmeny nenasly');
  data.entries = data.entries.filter((e) => e.changes.length);
  data.entries.forEach((e) => { const t = thenByVer.get(e.version); if (t) e.date = t.date; });
  data.pending = back.concat(data.pending || []);
  const out = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(file, raw.indexOf('\r\n') !== -1 ? out.replace(/\n/g, '\r\n') : out, 'utf8');
  log('CHANGELOG.json appky: ' + back.length + ' zmen zpet v pending - zkontroluj a commitni v ep365-' + p.app + '.');
}

async function apply(p, o) {
  const own = ['versions.json', 'releases.json', 'changelog.json', 'trust.json'].map((n) => (n === 'versions.json' ? n : p.app + '/' + n))
    .filter((rel) => blob(p.head, rel)).concat(p.stable);
  const dirty = gitText(['status', '--porcelain', '--'].concat(own)).trim();
  if (dirty) stop('soubory, ktere se maji menit, maji rozpracovane zmeny:\n' + ascii(dirty));
  let committed = false;
  try {
    fs.writeFileSync(path.join(ROOT, p.app, 'releases.json'), JSON.stringify(p.keep, null, 4) + '\n', 'utf8');
    if (p.key) {
      const src = p.versionsBuf.toString('utf8');
      const re = new RegExp('("' + p.key.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + '"\\s*:\\s*")' + p.current.replace(/\./g, '\\.') + '"');
      if (!re.test(src)) stop('versions.json: radek ' + p.key + ' nejde prepsat');
      fs.writeFileSync(path.join(ROOT, 'versions.json'), src.replace(re, (m, a) => a + p.target + '"'), 'utf8');
    }
    const fromRev = p.stable.concat(p.changelog ? [p.app + '/changelog.json'] : []);
    if (fromRev.length) gitText(['checkout', p.rev, '--'].concat(fromRev));
    gitText(['add', '--'].concat(own));
    const signArgs = [path.join(TOOLS, 'sign-trust.mjs'), '--app', p.app].concat(o.key ? ['--key', o.key] : [], o.revoke ? ['--revoke', p.removed.join(',')] : []);
    const s = spawnSync(process.execPath, signArgs, { cwd: ROOT, encoding: 'utf8', windowsHide: true });
    process.stdout.write(s.stdout || ''); process.stderr.write(s.stderr || '');
    if (s.status !== 0) stop('podpis indexu vydani selhal');
    gitText(['add', '--', p.app + '/trust.json']);
    const c = gitRaw(['commit', '-q', '-m', 'cdn: ' + p.app + ' navrat ostre verze ' + p.current + ' -> ' + p.target, '--'].concat(own));
    if (c.status !== 0) stop('git commit selhal: ' + ascii(String(c.stderr)).slice(0, 300));
    committed = true;
  } finally {
    if (!committed) {   // jen vlastni cesty, ktere byly pred zacatkem ciste
      gitRaw(['reset', '-q', 'HEAD', '--'].concat(own)); gitRaw(['checkout', '-q', 'HEAD', '--'].concat(own));
      log('Rozpracovane soubory vraceny do stavu pred navratem.');
    }
  }
  for (let i = 1; ; i++) {
    const r = gitRaw(['push']);
    if (r.status === 0) break;
    if (i >= 4) stop('git push selhal, commit je jen lokalne: ' + ascii(String(r.stderr)).slice(0, 300));
    await sleep(3000);
  }
  log('Pushnuto: ' + p.app + ' ' + p.current + ' -> ' + p.target);
  return own;
}

async function waitLive(own, o) {
  const head = headSha(); load(head, own);
  const wanted = new Map(own.map((rel) => [rel, blob(head, rel)]));
  const t0 = Date.now(); let bad = [];
  do {
    bad = await liveMismatch(o.liveBase, wanted);
    if (!bad.length) { log('CDN servi vraceny stav: ' + own.join(', ') + ' (~' + Math.round((Date.now() - t0) / 1000) + ' s)'); return true; }
    await sleep(Math.min(10000, o.timeoutS * 100));
  } while (Date.now() - t0 < o.timeoutS * 1000);
  log('!! CDN po ' + o.timeoutS + ' s jeste neservi vraceny stav: ' + bad.join('; '));
  return false;
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  APP = o.app;
  if (o.apply) {
    await takeLock();
    process.on('exit', dropLock);
    process.on('SIGINT', () => process.exit(130));
    gitText(['pull', '--quiet', '--ff-only']);
    checkToolLock();
  }
  const p = makePlan(o);
  printPlan(p, o);
  if (o.live) {
    const rels = Array.from(p.files.keys()); load(p.head, rels);
    const bad = await liveMismatch(o.liveBase, new Map(rels.map((rel) => [rel, blob(p.head, rel)])));
    if (bad.length) stop('verze ' + p.target + ' neni na CDN cela: ' + bad.slice(0, 5).join('; ') + (bad.length > 5 ? ' (+' + (bad.length - 5) + ')' : ''));
    log('  zive CDN: vsech ' + p.files.size + ' souboru verze ' + p.target + ' sedi na bajt');
  } else log('  zive CDN: NEOVERENO (--no-live)');
  if (!o.apply) { log('\nNic se nezapsalo. Provedeni: --apply (jen na pokyn, meni verzi vsem zakaznikum na "vzdy nejnovejsi").'); return 0; }
  const own = await apply(p, o);
  dropLock();
  returnToPending(p);
  return (await waitLive(own, o)) ? 0 : 2;
}

// Zadny process.exit(): hned po `fetch` na Windows shodi Node (async.c, UV_HANDLE_CLOSING) a volajici
// dostane spatny navratovy kod. Kod se jen nastavi a proces dobehne sam.
main().then((c) => { process.exitCode = c; }, (e) => { console.error('DEMOTE: ' + (e instanceof Stop ? e.message : ascii(e && e.stack || e))); process.exitCode = 1; });
