#!/usr/bin/env node
/**
 * demote-release.test.mjs - navrat ostre verze nad vymyslenou appkou v TEMPu (TECH-DEBT #663).
 *
 * Postavi mini-CDN (git repo + holy origin), testovaci podpisovy klic a HTTP server, ktery servi
 * stav ORIGINU (= co by po pushi servila CDN). Skutecneho repa, klice ani CDN se nedotkne.
 * Kazdy scenar ma vlastni kopii a vlastni proces (synchronni git by jinak blokoval testovaci server)
 * a scenare bezi soubezne.
 *
 *   node tools/demote-release.test.mjs      # 0 = OK
 */
import fs from 'node:fs';
import os from 'node:os';
import http from 'node:http';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const TOOLS = path.dirname(fileURLToPath(import.meta.url));
const KIT = path.resolve(TOOLS, '..', '..', 'ep365-shared', 'packages', 'provisioning', 'scripts', 'build');
if (!fs.existsSync(KIT)) { console.error('demote-release.test: chybi ep365-shared vedle ep365-cdn - NEZMERENO'); process.exit(1); }
const L = createRequire(import.meta.url)(path.join(KIT, 'cdn-tools-lock.js'));
const CHILD = process.argv[2] === '--scenar' ? process.argv[3] : '';   // interni: jeden scenar nad hotovou predlohou
const base = CHILD ? process.argv[4] : fs.mkdtempSync(path.join(os.tmpdir(), 'ep365-demote-'));
let fails = 0; let count = 0;
const ok = (c, m, extra) => { count++; if (!c) { fails++; console.error('  FAIL  ' + m + (extra ? '\n' + extra : '')); } };
const git = (cwd, ...a) => {
  const r = spawnSync('git', ['-C', cwd, '-c', 'core.hooksPath=/neni', ...a], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error('git ' + a.join(' ') + ': ' + r.stderr);
  return r.stdout.trim();
};
const write = (root, rel, text) => { const p = path.join(root, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const readJson = (root, rel) => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
const H = (c) => c.repeat(20);

// ------------------------------------------------------------ predloha ---
const seed = path.join(base, 'seed');
const keyFile = path.join(base, 'k.pem');
if (!CHILD) fs.writeFileSync(keyFile, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
const publicKey = createPublicKey(fs.readFileSync(keyFile));
const kid = 'ep365cdn-' + createHash('sha256').update(publicKey.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16);
const wrongKey = path.join(base, 'cizi.pem');

function buildSeed() {
  fs.writeFileSync(wrongKey, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }));
  const cdn = path.join(seed, 'ep365-cdn');
  fs.mkdirSync(path.join(cdn, 'tools'), { recursive: true });
  ['demote-release.mjs', 'sign-trust.mjs', 'pool-lib.mjs', 'signing-key.mjs'].forEach((n) => fs.copyFileSync(path.join(TOOLS, n), path.join(cdn, 'tools', n)));
  write(cdn, 'tools/trust-keys.json', JSON.stringify({ keys: [{ kid, jwk: publicKey.export({ format: 'jwk' }) }] }));
  const kit = path.join(seed, 'ep365-shared', 'packages', 'provisioning', 'scripts', 'build');
  fs.mkdirSync(kit, { recursive: true });
  ['publish-lock.js', 'cdn-tools-lock.js'].forEach((n) => fs.copyFileSync(path.join(KIT, n), path.join(kit, n)));
  fs.writeFileSync(path.join(kit, 'cdn-tools.lock.json'), JSON.stringify(L.buildLock(path.join(cdn, 'tools'))));

  git(cdn, 'init', '-q', '-b', 'main');
  ['user.name=t', 'user.email=t@example.com', 'core.autocrlf=true', 'commit.gpgsign=false'].forEach((x) => git(cdn, 'config', ...x.split('=')));
  const sign = (...a) => {
    const r = spawnSync(process.execPath, [path.join(cdn, 'tools', 'sign-trust.mjs'), '--app', 'demo', '--key', keyFile, ...a], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error('sign: ' + r.stdout + r.stderr);
  };
  const manifest = (h) => JSON.stringify({ loaderConfig: { entryModuleId: 'e', internalModuleBaseUrls: ['https://cdn.easyportal365.cz/demo/chunks/'], scriptResources: { e: { type: 'path', path: 'app_' + h + '.js' } } } }, null, 1) + '\n';
  const release = (ver, h, chunk, pub, msg) => {
    write(cdn, 'demo/' + ver + '/manifest.json', manifest(h));
    write(cdn, 'demo/chunks/app_' + h + '.js', 'bundle ' + ver + ' chunk ' + chunk + '\n');
    write(cdn, 'demo/chunks/lazy_' + chunk + '.js', 'lazy ' + ver + '\n');
    write(cdn, 'demo/loader_' + h + '.js', 'zavadec s otiskem ' + ver + '\n');
    if (pub) {
      write(cdn, 'demo/releases.json', JSON.stringify(pub.releases));
      write(cdn, 'demo/changelog.json', JSON.stringify(pub.changelog, null, 2) + '\n');
      write(cdn, 'demo/loader.js', 'zavadec ' + ver + '\n');
      write(cdn, 'versions.json', '{\n  "ep365-demo": "' + ver + '",\n  "ep365-demo-two": "1.0.0.3"\n}\n');
    }
    git(cdn, 'add', '-A');
    sign(...(ver === '1.0.0.1' ? ['--bootstrap'] : []));
    git(cdn, 'add', '-A'); git(cdn, 'commit', '-q', '-m', msg);
  };
  const A = { type: 'new', cs: 'A – první' }; const B = { type: 'fixed', cs: 'B – oprava' }; const C = { type: 'new', cs: 'C – nová řada' };
  const cl = (entries) => ({ schema: 2, name: 'Demo', entries });
  release('1.0.0.1', H('a'), H('1'), { releases: [{ version: '1.0.0.1', date: '2026-12-01' }], changelog: cl([{ version: '1.0', date: '2026-12-01', changes: [A] }]) }, 'ostra 1');
  release('1.0.0.2', H('b'), H('2'), null, 'ticha 2');
  const after = cl([{ version: '1.1', date: '2026-12-10', changes: [C] }, { version: '1.0', date: '2026-12-10', changes: [B, A] }]);
  release('1.0.0.3', H('c'), H('3'), { releases: [{ version: '1.0.0.3', date: '2026-12-10' }, { version: '1.0.0.1', date: '2026-12-01' }], changelog: after }, 'ostra 3');
  write(cdn, 'other/releases.json', '[]'); git(cdn, 'add', '-A'); git(cdn, 'commit', '-q', '-m', 'jina appka');

  const app = path.join(seed, 'ep365-demo'); fs.mkdirSync(app);
  git(app, 'init', '-q', '-b', 'main'); git(app, 'config', 'user.name', 't'); git(app, 'config', 'user.email', 't@example.com');
  write(app, 'CHANGELOG.json', JSON.stringify(Object.assign({}, after, { pending: [{ type: 'new', cs: 'D – tichá', since: '1.0.0.4' }] }), null, 2) + '\n');
  git(app, 'add', '-A'); git(app, 'commit', '-q', '-m', 'x');
}

/** Vlastni kopie predlohy s holym originem a serverem nad originem. */
async function world(name) {
  const root = path.join(base, name); fs.cpSync(seed, root, { recursive: true });
  const cdn = path.join(root, 'ep365-cdn'); const origin = path.join(root, 'origin.git');
  git(root, 'clone', '-q', '--bare', cdn, origin);
  git(cdn, 'remote', 'add', 'origin', origin); git(cdn, 'fetch', '-q'); git(cdn, 'branch', '-q', '-u', 'origin/main');
  const w = { root, cdn, origin, app: path.join(root, 'ep365-demo'), missing: new Set(), key: keyFile, head: git(cdn, 'rev-parse', 'HEAD') };
  w.server = http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0].slice(1));
    if (w.missing.has(rel)) { res.statusCode = 404; return res.end(); }
    execFile('git', ['-C', origin, 'cat-file', 'blob', 'main:' + rel], { encoding: 'buffer' }, (e, out) => { res.statusCode = e ? 404 : 200; res.end(e ? '' : out); });
  });
  await new Promise((r) => w.server.listen(0, '127.0.0.1', r));
  const live = 'http://127.0.0.1:' + w.server.address().port + '/';
  w.run = (...a) => new Promise((resolve) => execFile(process.execPath, [path.join(cdn, 'tools', 'demote-release.mjs'), ...a, '--live-base', live, '--key', w.key, '--timeout-s', '20'],
    { encoding: 'utf8' }, (e, so, se) => resolve({ status: e ? e.code : 0, out: so + se })));
  w.untouched = () => git(cdn, 'rev-parse', 'HEAD') === w.head && git(origin, 'rev-parse', 'main') === w.head
    && git(cdn, 'status', '--porcelain') === '' && !fs.existsSync(path.join(cdn, '.publish.lock'));
  return w;
}

// ------------------------------------------------------------- scenare ---
async function sPlan() {
  const w = await world('plan');
  for (const extra of [[], ['--dry-run']]) {
    const r = await w.run('demo', '1.0.0.1', ...extra);
    ok(r.status === 0 && /PLAN NAVRATU/.test(r.out) && /Nic se nezapsalo/.test(r.out), 'plan ' + extra.join(' ') + ' projde', r.out);
    ok(/z karty zmizi zmen: 2/.test(r.out) && /demo\/loader\.js/.test(r.out) && !/loader_/.test(r.out), 'plan vyjmenuje zmeny karty a stabilni soubor, ne soubory s otiskem', r.out);
    ok(w.untouched(), 'plan nic nezmeni');
  }
  const refuse = async (args, re, what) => { const r = await w.run(...args); ok(r.status === 1 && re.test(r.out), what, r.out); };
  await Promise.all([
    refuse(['demo', '1.0.0.3'], /uz je nejnovejsi/, 'na tutez verzi ne'),
    refuse(['demo', '1.0.0.9'], /novejsi nez ostra/, 'dopredu ne'),
    refuse(['demo', '1.0.0.2'], /neni v demo\/releases\.json/, 'na tichou verzi ne'),
    refuse(['demo', '1.0.0.1', '--dryrun'], /neznamy prepinac/, 'preklep v prepinaci zastavi'),
    refuse(['demo', '1.0.0.1', '--apply', '--no-live'], /bez kontroly ziveho CDN/, '--apply bez zive kontroly ne'),
    refuse(['demo', '1.0.0.1', '--apply', '--dry-run'], /nejdou dohromady/, '--apply s --dry-run ne')
  ]);
  ok(w.untouched(), 'odmitnute behy nic nezmeni');
  w.server.close();
}

async function sApply() {
  const w = await world('apply');
  write(w.cdn, 'cizi.txt', 'x'); git(w.cdn, 'add', 'cizi.txt');   // jina session ma neco ve stage
  const r = await w.run('demo', '1.0.0.1', '--apply', '--revoke');
  ok(r.status === 0 && /CDN servi vraceny stav/.test(r.out), 'navrat projde a pocka na CDN', r.out);
  ok(git(w.origin, 'rev-parse', 'main') === git(w.cdn, 'rev-parse', 'HEAD') && git(w.cdn, 'rev-parse', 'HEAD~1') === w.head, 'jeden commit, pushnuty');
  const files = git(w.cdn, 'show', '--name-only', '--format=', 'HEAD').split('\n').sort().join(' ');
  ok(files === 'demo/changelog.json demo/loader.js demo/releases.json demo/trust.json versions.json', 'commit nese jen vlastni soubory', files);
  ok(readJson(w.cdn, 'demo/releases.json').map((x) => x.version).join() === '1.0.0.1', 'releases.json bez vadne verze');
  const v = readJson(w.cdn, 'versions.json');
  ok(v['ep365-demo'] === '1.0.0.1' && v['ep365-demo-two'] === '1.0.0.3', 'versions.json: jen tahle appka', JSON.stringify(v));
  ok(git(w.cdn, 'rev-parse', 'HEAD:demo/loader.js') === git(w.cdn, 'rev-parse', 'HEAD~4:demo/loader.js') && git(w.cdn, 'rev-parse', 'HEAD:demo/changelog.json') === git(w.cdn, 'rev-parse', 'HEAD~4:demo/changelog.json'), 'stabilni zavadec a changelog = bajty z doby 1.0.0.1');
  ok(['a', 'b', 'c'].every((x) => fs.existsSync(path.join(w.cdn, 'demo', 'loader_' + H(x) + '.js'))) && fs.existsSync(path.join(w.cdn, 'demo', '1.0.0.3', 'manifest.json')), 'soubory s otiskem a slozky verzi zustavaji');
  const s = readJson(w.cdn, 'demo/trust.json'); const d = JSON.parse(s.doc);
  ok(verify('sha256', Buffer.from(s.doc), { key: publicKey, dsaEncoding: 'ieee-p1363' }, Buffer.from(s.sig, 'base64')), 'podpis sedi');
  ok(d.seq === 4 && d.latest === '1.0.0.1' && d.revoked.join() === '1.0.0.3' && !!d.versions['1.0.0.2'], 'trust.json: vyssi seq, latest, zakaz, ticha verze zustava', s.doc);
  const c = readJson(w.app, 'CHANGELOG.json');
  ok(c.pending.map((x) => x.cs[0] + x.since).join() === 'C1.0.0.3,B1.0.0.3,D1.0.0.4', 'stazene zmeny zpet v pending', JSON.stringify(c.pending));
  ok(c.entries.length === 1 && c.entries[0].date === '2026-12-01' && c.entries[0].changes.length === 1, 'karta appky jako pred povysenim');
  ok(git(w.cdn, 'status', '--porcelain') === 'A  cizi.txt' && !fs.existsSync(path.join(w.cdn, '.publish.lock')), 'cizi stage zustal, zamek uklizen');
  w.server.close();
}

async function sStops() {
  const w = await world('stops');
  // CDN cilovou verzi neservi celou (chybi lazy chunk, na ktery ukazuje bundle)
  w.missing.add('demo/chunks/lazy_' + H('1') + '.js');
  let r = await w.run('demo', '1.0.0.1', '--apply');
  ok(r.status === 1 && /neni na CDN cela: demo\/chunks\/lazy_1+\.js HTTP 404/.test(r.out) && w.untouched(), 'chybejici chunk na CDN zastavi navrat', r.out);
  w.missing.clear();
  // cizi klic: podpis selze az po zapisu souboru -> vse se vrati
  w.key = wrongKey;
  r = await w.run('demo', '1.0.0.1', '--apply');
  ok(r.status === 1 && /podpis indexu vydani selhal/.test(r.out) && /vraceny do stavu/.test(r.out), 'neplatny klic zastavi navrat', r.out);
  ok(git(w.cdn, 'status', '--porcelain') === '', 'po selhani podpisu je repo ciste');
  w.server.close();
}

async function sGuards() {
  const w = await world('guards');
  // rozpracovany CHANGELOG appky se neprepise
  fs.appendFileSync(path.join(w.app, 'CHANGELOG.json'), ' ');
  const before = fs.readFileSync(path.join(w.app, 'CHANGELOG.json'), 'utf8');
  // upraveny nastroj (podvrh po git pull) -> stop driv, nez se cokoli podepise
  fs.appendFileSync(path.join(w.cdn, 'tools', 'sign-trust.mjs'), '// podvrh\n');
  let r = await w.run('demo', '1.0.0.1', '--apply');
  ok(r.status === 1 && /neodpovida zamku otisku/.test(r.out) && git(w.cdn, 'rev-parse', 'HEAD') === w.head, 'zmeneny podpisovy nastroj zastavi navrat', r.out);
  git(w.cdn, 'checkout', '--', 'tools/sign-trust.mjs');
  // rozpracovana cizi zmena v souboru, ktery se ma vratit
  fs.appendFileSync(path.join(w.cdn, 'demo', 'loader.js'), 'cizi rozdelane\n');
  r = await w.run('demo', '1.0.0.1', '--apply');
  ok(r.status === 1 && /rozpracovane zmeny/.test(r.out) && /cizi rozdelane/.test(fs.readFileSync(path.join(w.cdn, 'demo', 'loader.js'), 'utf8')), 'cizi rozpracovany soubor se neprepise', r.out);
  git(w.cdn, 'checkout', '--', 'demo/loader.js');
  r = await w.run('demo', '1.0.0.1', '--apply');
  ok(r.status === 0 && /vrat do pending rucne/.test(r.out) && fs.readFileSync(path.join(w.app, 'CHANGELOG.json'), 'utf8') === before, 'rozpracovany CHANGELOG appky zustal, zmeny jen vypsane', r.out);
  const d = JSON.parse(readJson(w.cdn, 'demo/trust.json').doc);
  ok(!d.revoked && d.versions['1.0.0.3'], 'bez --revoke se verze nezakazuje');
  w.server.close();
}

const SCENARE = { plan: sPlan, apply: sApply, stops: sStops, guards: sGuards };
if (CHILD) {
  try { await SCENARE[CHILD](); } catch (e) { fails++; console.error(e.stack || e); }
  console.log('kontrol ' + count + ' chyb ' + fails);
  process.exitCode = fails ? 1 : 0;
} else {
  const t0 = Date.now();
  try {
    buildSeed();
    await Promise.all(Object.keys(SCENARE).map((name) => new Promise((done) => {
      execFile(process.execPath, [fileURLToPath(import.meta.url), '--scenar', name, base], { encoding: 'utf8' }, (e, so, se) => {
        const m = /kontrol (\d+) chyb (\d+)/.exec(so);
        if (se.trim()) console.error('[' + name + ']\n' + se.trimEnd());
        // scenar, ktery spadl nebo nic nezkontroloval, je chyba, ne ticho
        if (!m || !Number(m[1]) || (e && !Number(m[2]))) { fails++; console.error('[' + name + '] scenar nedobehl'); }
        if (m) { count += Number(m[1]); fails += Number(m[2]); }
        done();
      });
    })));
  } catch (e) { fails++; console.error(e.stack || e); }
  try { fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }); } catch (e) { /* TEMP */ }
  console.log(fails ? 'demote-release.test: ' + fails + ' CHYB z ' + count : 'demote-release.test: OK (' + count + ' kontrol, ' + Math.round((Date.now() - t0) / 1000) + ' s)');
  process.exitCode = fails ? 1 : 0;
}
