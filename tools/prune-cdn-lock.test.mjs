#!/usr/bin/env node
/**
 * prune-cdn-lock.test.mjs - `prune-cdn.mjs --apply` bere `.publish.lock` jako publish-cdn.
 *
 * Bezi nad KOPII prune-cdn.mjs v docasne slozce (ROOT = ta slozka), takze nesaha na
 * skutecny zamek ep365-cdn a nemuze zdrzet zivou publikaci. Politika schvalne chybi:
 * beh po ziskani zamku hned skonci na brane politiky - testuje se jen zamek.
 *
 *   node tools/prune-cdn-lock.test.mjs      # 0 = OK
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const TOOLS = path.dirname(fileURLToPath(import.meta.url));
// Kopie v <tmp>/ep365-cdn; vedle kopie `ep365-shared/.../publish-lock.js` (#639: zamek MRTVEHO procesu se prevezme).
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-lock-'));
const tmp = path.join(base, 'ep365-cdn');
fs.mkdirSync(path.join(tmp, 'tools'), { recursive: true });
fs.copyFileSync(path.join(TOOLS, 'prune-cdn.mjs'), path.join(tmp, 'tools', 'prune-cdn.mjs'));
const kitSrc = path.join(TOOLS, '..', '..', 'ep365-shared', 'packages', 'provisioning', 'scripts', 'build', 'publish-lock.js');
const kitDir = path.join(base, 'ep365-shared', 'packages', 'provisioning', 'scripts', 'build');
// Nahrady protiprikladu nastroju: jen vypisou, jestli uz je zamek zalozeny (smi az po nich).
['check-pin-guard.mjs', 'check-chunk-pool.mjs'].forEach(t => fs.writeFileSync(path.join(tmp, 'tools', t),
  "import fs from 'node:fs'; import path from 'node:path'; import { fileURLToPath } from 'node:url';\n"
  + "const l = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.publish.lock');\n"
  + "console.log('PROTIPRIKLAD " + t + " zamek=' + fs.existsSync(l)); process.exit(Number(process.env.TEST_PROTIPRIKLAD || 0));\n"));
const haveKit = fs.existsSync(kitSrc);
if (haveKit) { fs.mkdirSync(kitDir, { recursive: true }); fs.copyFileSync(kitSrc, path.join(kitDir, 'publish-lock.js')); }
const LOCK = path.join(tmp, '.publish.lock');
const policy = path.join(tmp, 'neni-politika.json');

let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.error('FAIL: ' + m); } else console.log('ok: ' + m); };
function run(args, env) {
  const r = spawnSync(process.execPath, [path.join(tmp, 'tools', 'prune-cdn.mjs')].concat(args, ['--policy', policy]),
    { encoding: 'utf8', env: Object.assign({}, process.env, { EP365_PUBLISH_LOCK_HELD: '', PRUNE_LOCK_WAIT_MIN: '0', TEMP: base, TMP: base, TMPDIR: base }, env || {}) });
  return { status: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

try {
  // 1. cizi zamek (bezici publikace) -> --apply skonci, zamek necha byt
  // (drzitel = tento test, tedy ZIVY proces – mrtvy by se prevzal, viz 5.)
  fs.writeFileSync(LOCK, 'publish-cdn documents 1.18.0.99 pid=' + process.pid + ' 2026-11-17T08:00:00Z\n');
  let r = run(['--apply']);
  ok(r.status === 1 && /zamek \.publish\.lock drzi publish-cdn documents/.test(r.out), 'cizi zamek zastavi --apply');
  ok(!/politika/.test(r.out), '--apply s cizim zamkem nezacne nic delat (ani cist politiku)');
  ok(fs.existsSync(LOCK) && /^publish-cdn documents/.test(fs.readFileSync(LOCK, 'utf8')), 'cizi zamek zustal netknuty');

  // 2. PLAN zamek nebere - projde az na branu politiky
  r = run([]);
  ok(r.status === 1 && /politika prorezu nenalezena/.test(r.out), 'PLAN cizi zamek ignoruje');

  // 3. obal drzi zamek (EP365_PUBLISH_LOCK_HELD) -> --apply pokracuje a zamek nesmaze
  r = run(['--apply'], { EP365_PUBLISH_LOCK_HELD: '1' });
  ok(r.status === 1 && /drzi volajici/.test(r.out) && /politika prorezu nenalezena/.test(r.out), 'EP365_PUBLISH_LOCK_HELD pusti --apply dal');
  ok(fs.existsSync(LOCK), 'zamek volajiciho zustal');

  // 4. bez zamku -> --apply ho zalozi a pri skonceni (i chybou) uklidi
  fs.unlinkSync(LOCK);
  r = run(['--apply']);
  ok(/Zamek \.publish\.lock ziskan \(prune-cdn pid=/.test(r.out), '--apply zamek zalozi');
  ok(!fs.existsSync(LOCK), '--apply svuj zamek po skonceni smaze');
  // Protipriklady bezi pred zamkem (26. 12. 2026: s nimi pod zamkem stala publikace desitky minut).
  const RAZITKO = path.join(base, 'ep365-prune-protipriklady.json');
  fs.rmSync(RAZITKO, { force: true });
  r = run(['--apply']);
  ok((r.out.match(/PROTIPRIKLAD \S+ zamek=false/g) || []).length === 2 && !/zamek=true/.test(r.out), 'oba protipriklady bezi bez zamku');
  ok(r.out.indexOf('PROTIPRIKLAD check-chunk-pool') < r.out.indexOf('Zamek .publish.lock ziskan'), 'zamek se bere az po nich');
  // Tytez nastroje: podruhe se neopakuji. Zmeneny nastroj nebo stare razitko = znovu.
  r = run(['--apply']);
  ok(/neopakuji/.test(r.out) && !/PROTIPRIKLAD/.test(r.out) && /ziskan/.test(r.out), 'stejne nastroje: protipriklady se neopakuji');
  fs.writeFileSync(path.join(tmp, 'tools', 'prune-versions.mjs'), '// zmena');
  r = run(['--apply']);
  ok((r.out.match(/PROTIPRIKLAD/g) || []).length === 2, 'zmeneny nastroj: protipriklady bezi znovu');
  const z = JSON.parse(fs.readFileSync(RAZITKO, 'utf8')); z.at -= 7 * 3600000; fs.writeFileSync(RAZITKO, JSON.stringify(z));
  r = run(['--jen-protipriklady']);
  ok(r.status === 0 && (r.out.match(/PROTIPRIKLAD/g) || []).length === 2 && !/ziskan|politika/.test(r.out), 'razitko starsi 6 h neplati; --jen-protipriklady na CDN nesaha');
  fs.rmSync(RAZITKO, { force: true });
  r = run(['--apply'], { TEST_PROTIPRIKLAD: '1' });
  ok(!fs.existsSync(RAZITKO), 'spadly protipriklad razitko nezapise');
  ok(r.status === 1 && /skoncil kodem 1/.test(r.out) && !/ziskan/.test(r.out) && !/politika/.test(r.out), 'spadly protipriklad = prorez skonci, zamek se ani nevezme');

  // 5. #639: zamek MRTVEHO procesu (skonceny podproces) -> --apply ho prevezme a pokracuje
  if (haveKit) {
    const dead = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
    fs.writeFileSync(LOCK, 'publish-cdn crm 1.18.0.1 pid=' + dead + ' 2026-12-06T22:23:00Z\n');
    r = run(['--apply']);
    ok(/po mrtvem procesu PREVZAT/.test(r.out) && /Zamek \.publish\.lock ziskan/.test(r.out) && /politika prorezu nenalezena/.test(r.out), 'mrtvy drzitel: zamek prevzat, --apply pokracuje');
    ok(!fs.existsSync(LOCK), 'mrtvy drzitel: po skonceni zadny zamek');
  } else console.log('preskoceno: mrtvy drzitel (ep365-shared vedle neni)');
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}

if (fails) { console.error('\nprune-cdn-lock: ' + fails + ' selhani'); process.exit(1); }
console.log('\nprune-cdn-lock: OK');
