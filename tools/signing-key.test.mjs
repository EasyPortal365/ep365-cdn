// Zamceny podpisovy klic: node tools/signing-key.test.mjs
// Skutecne uloziste hesel Windows se tu nikdy necte (readCredential je vzdy nahrazene).
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { openSigningKey } from './signing-key.mjs';

// Bez node:test: zamek otisku (cdn-tools-lock) pousti jen vestavene moduly, ktere zna.
const test = (name, fn) => { fn(); console.log('  ok    ' + name); };
const OPT = { cred: 'EP365:test', passEnv: 'EP365_TEST_PASS' };
const kp = generateKeyPairSync('ec', { namedCurve: 'P-256' });
const plain = kp.privateKey.export({ type: 'pkcs8', format: 'pem' });
const locked = kp.privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'heslo-testu' });
const signs = (key) => {
  const data = Buffer.from('zkouska');
  const sig = sign('sha256', data, { key, dsaEncoding: 'ieee-p1363' });
  return verify('sha256', data, { key: createPublicKey(plain), dsaEncoding: 'ieee-p1363' }, sig);
};

test('nezamceny klic se nacte a uloziste se necte', () => {
  let reads = 0;
  assert.ok(signs(openSigningKey(plain, { ...OPT, env: {}, readCredential: () => { reads++; return 'x'; } })));
  assert.equal(reads, 0);
});

test('zamceny klic: heslo z uloziste, podpis overi puvodni verejny klic', () => {
  const asked = [];
  assert.ok(signs(openSigningKey(locked, { ...OPT, env: {}, readCredential: (t) => { asked.push(t); return 'heslo-testu'; } })));
  assert.deepEqual(asked, ['EP365:test']);
});

test('zamceny klic: heslo z prostredi ma prednost, uloziste se necte', () => {
  let reads = 0;
  assert.ok(signs(openSigningKey(locked, { ...OPT, env: { EP365_TEST_PASS: 'heslo-testu' }, readCredential: () => { reads++; return ''; } })));
  assert.equal(reads, 0);
});

test('chybejici a spatne heslo: hlaska jmenuje polozku, nikdy heslo ani obsah klice', () => {
  assert.throws(() => openSigningKey(locked, { ...OPT, env: {}, readCredential: () => '' }), /chybi.*EP365:test/);
  assert.throws(() => openSigningKey(locked, { ...OPT, env: {}, readCredential: () => 'tajne-spatne' }), (e) => {
    assert.match(e.message, /nesedi/);
    assert.equal(e.message.includes('tajne-spatne') || e.message.includes('BEGIN'), false);
    return true;
  });
  assert.throws(() => openSigningKey('nesmysl', { ...OPT, env: {}, readCredential: () => '' }), /neni soukromy klic/);
});
