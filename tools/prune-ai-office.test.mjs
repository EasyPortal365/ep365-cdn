#!/usr/bin/env node
/**
 * prune-ai-office.test.mjs – plán prořezu panelu doplňku Office drží ostrou, tichou,
 * ostrá vydání a okno --keep, a bez platné stránky panelu nesmaže nic.
 *
 *   node tools/prune-ai-office.test.mjs      # 0 = OK
 */
import { planAiOffice, taskpaneMeta } from './prune-ai-office.mjs';

let fails = 0;
const ok = (c, m) => { if (!c) { fails++; console.error('FAIL: ' + m); } else console.log('ok: ' + m); };
const throws = (fn) => { try { fn(); return false; } catch (e) { return true; } };

const versions = ['0.1.0.72', '1.0.0.1', '1.0.0.2', '1.0.0.9', '1.0.0.10', '1.0.0.11', '1.0.0.12', '1.0.0.13'];
const p = planAiOffice({ versions, stable: '1.0.0.1', early: '1.0.0.13', releases: ['1.0.0.1'], keep: 3 });
ok(p.keep.join(' ') === '1.0.0.1 1.0.0.11 1.0.0.12 1.0.0.13', 'zustava ostra + 3 nejnovejsi (ciselne razeni, ne abecedni): ' + p.keep.join(' '));
ok(p.remove.join(' ') === '0.1.0.72 1.0.0.2 1.0.0.9 1.0.0.10', 'pryc jen stare tiche: ' + p.remove.join(' '));
ok(p.remove.indexOf('1.0.0.9') < p.remove.indexOf('1.0.0.10'), 'poradi ciselne: 1.0.0.9 pred 1.0.0.10');

const old = planAiOffice({ versions, stable: '1.0.0.2', early: '1.0.0.9', releases: ['1.0.0.2', '0.1.0.72'], keep: 1 });
ok(['1.0.0.2', '1.0.0.9', '0.1.0.72', '1.0.0.13'].every((v) => old.keep.includes(v)), 'ostra, ticha a vsechna ostra vydani zustavaji i mimo okno');

ok(throws(() => planAiOffice({ versions, stable: '1.0.0.99', early: '1.0.0.13', releases: [], keep: 3 })), 'ostra ze stranky, ktera na CDN neni = chyba, nic se nemaze');
ok(throws(() => planAiOffice({ versions, stable: '1.0.0.1', early: '1.0.0.13', releases: [], keep: NaN })), 'chybejici --keep = chyba');
ok(throws(() => taskpaneMeta('<html></html>')), 'stranka bez meta ep365-version = chyba');
const m = taskpaneMeta('<meta name="ep365-version" content="1.0.0.34">\n<meta name="ep365-early" content="1.0.0.35">');
ok(m.stable === '1.0.0.34' && m.early === '1.0.0.35', 'meta ze stranky panelu');
ok(taskpaneMeta('<meta name="ep365-version" content="1.0.0.34">').early === '1.0.0.34', 'bez ep365-early = ticha je ostra');

if (fails) { console.error(fails + ' selhani'); process.exit(1); }
console.log('prune-ai-office: vse OK');
