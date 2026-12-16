// The suite registry (public/suites.js) and how public/envelope.js uses it: labels, key handling, compatibility
// with data made before suites, and refusing suites this code doesn't read.
import assert from 'node:assert/strict';
import * as suites from '../../public/suites.js';
import * as env from '../../public/envelope.js';

const { unlabel, label, suiteOfKey, keyId, sameKey, cleanKey, checkKey, handle, READ, WRITE } = suites;
const subtle = crypto.subtle;
const te = new TextEncoder();

// ---------- labels ----------
assert.deepEqual(unlabel('AAAAAAAAAAAAAAAA.ct'), { suite: 1, rest: 'AAAAAAAAAAAAAAAA.ct' }, 'an unlabeled iv.ct is suite 1');
assert.deepEqual(unlabel(`${'A'.repeat(87)}.ct`), { suite: 1, rest: `${'A'.repeat(87)}.ct` }, 'an unlabeled enc.ct is suite 1');
assert.deepEqual(unlabel('2.iv.ct'), { suite: 2, rest: 'iv.ct' });
assert.deepEqual(unlabel('123.a.b'), { suite: 123, rest: 'a.b' });
assert.equal(unlabel('0.a.b').suite, 1, 'no suite 0: the 0 is part of an unlabeled string');
assert.equal(unlabel('1234.a.b').suite, 1, 'labels are at most 3 digits');
assert.equal(unlabel('1111111111111111.ct').suite, 1, 'a 16-digit IV is not a label');
assert.equal(label(1, 'iv.ct'), 'iv.ct', 'suite 1 is never labeled');
assert.equal(label(2, 'iv.ct'), '2.iv.ct');
for (const s of [1, 2, 37]) assert.deepEqual(unlabel(label(s, 'x.y')), { suite: s, rest: 'x.y' });

// ---------- public keys ----------
const chatA = await suites.newChatKey(), signA = await suites.newSignKey();
const chatB = await suites.newChatKey(), signB = await suites.newSignKey();
assert.equal(WRITE, 1);
assert.deepEqual(Object.keys(chatA.pub).sort(), ['crv', 'kty', 'x', 'y'], 'suite 1 public keys are JWKs');
assert.equal(suiteOfKey(chatA.pub), 1);
assert.equal(suiteOfKey({ x: 'a', y: 'b' }), 1, 'a bare { x, y } is suite 1, as vaults saved them');
assert.equal(suiteOfKey({ s: 2, pk: 'abc' }), 2);
for (const bad of [null, undefined, 'x', {}, { s: 0, pk: 'a' }, { s: 1.5 }, { s: '2', pk: 'a' }, { x: 1, y: 2 }])
  assert.equal(suiteOfKey(bad), null, `not a key: ${JSON.stringify(bad)}`);
assert.equal(keyId(chatA.pub), `${chatA.pub.x}.${chatA.pub.y}`, 'suite 1 keyId is "x.y", as avatars and vaults used');
assert.equal(keyId({ s: 2, pk: 'abc' }), '2.abc');
assert.equal(keyId(null), null);
assert.ok(sameKey(chatA.pub, { x: chatA.pub.x, y: chatA.pub.y, extra: 1 }));
assert.ok(!sameKey(chatA.pub, chatB.pub));
assert.ok(!sameKey(null, null), 'nothing is the same as nothing');
assert.deepEqual(cleanKey({ ...chatA.pub, d: 'secret', ext: true }), chatA.pub, 'cleanKey keeps only the public parts');
assert.equal(cleanKey({ s: 2, pk: 'abc' }), null, "suite 2 isn't read yet");

// checkKey: what the server takes as an account's public key.
assert.deepEqual(await checkKey(signA.pub), signA.pub);
assert.equal(await checkKey({ ...chatA.pub, d: chatA.pub.x }), null, 'never a private key');
assert.equal(await checkKey({ ...chatA.pub, y: chatA.pub.x }), null, 'not a point on the curve');
assert.equal(await checkKey({ s: 2, pk: 'abc' }), null, 'a suite READ does not have');
assert.equal(await checkKey('nope'), null);

// ---------- private keys and data from before suites ----------
// Keys sealed in the vault before suites are suite 1 private JWKs; loading them gives handles.
const oldPair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const oldJwk = await subtle.exportKey('jwk', oldPair.privateKey);
const loaded = await suites.loadSignKey(JSON.stringify(oldJwk));
assert.equal(loaded.key.s, 1);
assert.equal(loaded.key.key.extractable, false, 'loaded private keys are non-extractable');
assert.deepEqual(loaded.pub, { kty: 'EC', crv: 'P-256', x: oldJwk.x, y: oldJwk.y });
await assert.rejects(suites.loadSignKey(JSON.stringify({ s: 9 })), /can no longer read/, 'a sealed key from an unknown suite');
await assert.rejects(suites.loadChatKey(JSON.stringify({ s: 9 })), /can no longer read/);
// Sessions in IndexedDB from before suites hold bare CryptoKeys.
assert.deepEqual(handle(oldPair.privateKey), { s: 1, key: oldPair.privateKey });
assert.equal(handle(loaded.key), loaded.key, 'a handle stays as it is');

// ---------- signatures ----------
const sig = await env.sign(signA.key, 'post', 'hello');
assert.ok(await env.verify(signA.pub, 'post', 'hello', sig));
assert.ok(await env.verify(signA.pub, 'post', 'hello', await env.sign(oldPair.privateKey, 'post', 'hello')) === false, 'other key');
assert.ok(await env.verify(loaded.pub, 'post', 'hello', await env.sign(oldPair.privateKey, 'post', 'hello')), 'a bare CryptoKey still signs');
assert.equal(await env.verify(signA.pub, 'share', 'hello', sig), false, 'wrong kind');
assert.equal(await env.verify(signA.pub, 'post', 'hello!', sig), false, 'changed text');
assert.equal(await env.verify({ s: 2, pk: 'abc' }, 'post', 'hello', sig), false, 'unknown suite');
assert.equal(await env.verify(signA.pub, 'post', 'hello', 42), false, 'not a signature');
// Suite 1 signatures are what they always were: ECDSA P-256 SHA-256 over "bored-v1 <kind>\n<text>".
const raw = await subtle.importKey('jwk', signA.pub, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
assert.ok(await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, raw, env.b64u.dec(sig), te.encode('bored-v1 post\nhello')));

// ---------- sealed envelopes ----------
const inbox = env.newInboxToken();
const me = { guid: 'g-a', chat: chatA.pub, sign: signA.pub, inbox, chatKey: chatA.key, signKey: signA.key };
const you = { guid: 'g-b', chat: chatB.pub, sign: signB.pub, inbox: 'b', chatKey: chatB.key, signKey: signB.key };
const sealed = await env.sealTo(me.chat, inbox, { type: 'join', pid: 'p' }, you);
assert.equal(unlabel(sealed.body).suite, 1);
assert.equal(unlabel(sealed.body).rest, sealed.body, 'suite 1 mail has no label, as before suites');
const opened = await env.openSealed(sealed.body, inbox, me);
assert.deepEqual(opened.msg, { type: 'join', pid: 'p' });
assert.equal(opened.channel, sealed.channel);
assert.ok(sameKey(opened.sender.sign, signB.pub) && sameKey(opened.sender.chat, chatB.pub));
// A bare CryptoKey from an old session opens it too.
const bare = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const barePub = cleanKey(await subtle.exportKey('jwk', bare.publicKey));
const toBare = await env.sealTo(barePub, inbox, { hi: 1 });
assert.deepEqual((await env.openSealed(toBare.body, inbox, { chat: barePub, chatKey: bare.privateKey })).msg, { hi: 1 });
// Labels can't be swapped: a suite 2 label on suite 1 mail doesn't open, and an explicit 1 is the same as none.
assert.equal(await env.openSealed(`2.${sealed.body}`, inbox, me), null, 'relabeled to suite 2');
assert.deepEqual((await env.openSealed(`1.${sealed.body}`, inbox, me)).msg, { type: 'join', pid: 'p' });
assert.equal(await env.openSealed(sealed.body, 'other inbox', me), null, 'another inbox');
await assert.rejects(env.sealTo({ s: 2, pk: 'abc' }, inbox, {}), /can't write/, 'sealing to an unknown suite');

// ---------- symmetric encryption ----------
const k = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
const blob = await env.seal(k, 'vault');
assert.equal(unlabel(blob).rest, blob, 'symmetric blobs are written unlabeled');
assert.equal(await env.openText(k, blob), 'vault');
assert.equal(await env.openText(k, `1.${blob}`), 'vault');
await assert.rejects(env.openText(k, `9.${blob}`), /can no longer read/, 'a suite READ does not have');

assert.deepEqual([...READ], [1]);
console.log('Suites: labels, keys, old data, signatures, envelopes, and refusing unknown suites ok');
