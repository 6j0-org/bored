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
// Suite 1 keys, as accounts had before the move to suite 2.
const chatA = await suites.newChatKey(1), signA = await suites.newSignKey(1);
const chatB = await suites.newChatKey(1), signB = await suites.newSignKey(1);
assert.equal(WRITE, 2);
assert.equal(suiteOfKey((await suites.newChatKey()).pub), 2, 'new keys are suite 2');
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
assert.equal(cleanKey({ s: 9, pk: 'abc' }), null, 'a suite READ does not have');
assert.equal(cleanKey({ s: 2, pk: 'abc' }), null, 'a suite 2 key of the wrong length');

// checkKey: what the server takes as an account's public key.
assert.deepEqual(await checkKey(signA.pub), signA.pub);
assert.equal(await checkKey({ ...chatA.pub, d: chatA.pub.x }), null, 'never a private key');
assert.equal(await checkKey({ ...chatA.pub, y: chatA.pub.x }), null, 'not a point on the curve');
assert.equal(await checkKey({ s: 9, pk: 'abc' }), null, 'a suite READ does not have');
assert.equal(await checkKey({ s: 2, pk: 'abc' }), null, 'a suite 2 key of the wrong length');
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
assert.equal(await env.verify({ s: 9, pk: 'abc' }, 'post', 'hello', sig), false, 'unknown suite');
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
await assert.rejects(env.sealTo({ s: 9, pk: 'abc' }, inbox, {}), /can't write/, 'sealing to an unknown suite');
await assert.rejects(env.sealTo({ s: 2, pk: 'abc' }, inbox, {}), /can't write/, 'sealing to a broken suite 2 key');

// ---------- symmetric encryption ----------
const k = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
const blob = await env.seal(k, 'vault');
assert.equal(unlabel(blob).rest, blob, 'symmetric blobs are written unlabeled');
assert.equal(await env.openText(k, blob), 'vault');
assert.equal(await env.openText(k, `1.${blob}`), 'vault');
await assert.rejects(env.openText(k, `9.${blob}`), /can no longer read/, 'a suite READ does not have');

// ---------- suite 2 ----------
const chat2 = await suites.newChatKey(2), sign2 = await suites.newSignKey(2);
const chat2b = await suites.newChatKey(2), sign2b = await suites.newSignKey(2);
assert.equal(suiteOfKey(chat2.pub), 2);
assert.deepEqual(Object.keys(chat2.pub).sort(), ['pk', 's']);
assert.equal(Buffer.from(chat2.pub.pk, 'base64url').length, 1665, 'MLKEM1024-P384 public key');
assert.equal(Buffer.from(sign2.pub.pk, 'base64url').length, 2049, 'MLDSA65-ECDSA-P384 public key');
assert.deepEqual(await checkKey(chat2.pub), chat2.pub);
assert.deepEqual(await checkKey(sign2.pub), sign2.pub);
assert.equal(keyId(chat2.pub), `2.${chat2.pub.pk}`);
assert.ok(!sameKey(chat2.pub, chat2b.pub) && sameKey(chat2.pub, { ...chat2.pub }));
// Sealed private keys load back to the same public keys; the ECDSA half stays non-extractable.
const chat2again = await suites.loadChatKey(chat2.secret), sign2again = await suites.loadSignKey(sign2.secret);
assert.ok(sameKey(chat2again.pub, chat2.pub) && sameKey(sign2again.pub, sign2.pub));
assert.equal(sign2again.key.key.ecdsa.extractable, false);
assert.equal(JSON.parse(chat2.secret).s, 2);
// Signatures: suite 2 signs "bored-v2 <kind>\n<text>", and a suite 1 key can't stand in for it.
const sig2 = await env.sign(sign2.key, 'post', 'hello');
assert.ok(await env.verify(sign2.pub, 'post', 'hello', sig2));
assert.ok(await env.verify(sign2again.pub, 'post', 'hello', await env.sign(sign2again.key, 'post', 'hello')));
assert.equal(await env.verify(sign2.pub, 'share', 'hello', sig2), false, 'wrong kind');
assert.equal(await env.verify(sign2b.pub, 'post', 'hello', sig2), false, 'other key');
assert.equal(await env.verify(signA.pub, 'post', 'hello', sig2), false, 'a suite 1 key');
assert.equal(await env.verify(sign2.pub, 'post', 'hello', sig), false, 'a suite 1 signature');
// Signed records, and openRecord's expected signer across suites.
const rec2 = await env.signRecord({ sign: sign2.pub, signKey: sign2.key }, 'post', { pid: 'p2' });
assert.deepEqual(await env.openRecord('post', rec2, sign2.pub), { pid: 'p2' });
assert.equal(await env.openRecord('post', rec2, signA.pub), null);
// Envelopes: sealed to a suite 2 chat key, labeled "2.", and the sender can be from either suite.
const me2 = { guid: 'g-2', chat: chat2.pub, sign: sign2.pub, inbox, chatKey: chat2.key, signKey: sign2.key };
const from1 = await env.sealTo(me2.chat, inbox, { type: 'share' }, you);
const from2 = await env.sealTo(me2.chat, inbox, { type: 'share' }, { ...me2, guid: 'g-2b', chat: chat2b.pub, sign: sign2b.pub, signKey: sign2b.key });
for (const x of [from1, from2]) {
  assert.equal(unlabel(x.body).suite, 2, 'suite 2 mail is labeled');
  const o = await env.openSealed(x.body, inbox, me2);
  assert.deepEqual(o.msg, { type: 'share' });
  assert.equal(o.channel, x.channel);
}
assert.ok(sameKey((await env.openSealed(from1.body, inbox, me2)).sender.sign, signB.pub), 'a suite 1 sender');
assert.ok(sameKey((await env.openSealed(from2.body, inbox, me2)).sender.sign, sign2b.pub), 'a suite 2 sender');
// Labels can't be swapped: suite 2 mail relabeled as suite 1 doesn't open, and neither does mail for my other key.
assert.equal(await env.openSealed(unlabel(from1.body).rest, inbox, me2), null, 'label removed');
assert.equal(await env.openSealed(from1.body, inbox, me), null, 'suite 2 mail, opened with a suite 1 key');
assert.equal(await env.openSealed(sealed.body, inbox, me2), null, 'suite 1 mail, opened with a suite 2 key');
assert.equal(await env.openSealed(from1.body, inbox, { ...me2, chatKey: chat2b.key }), null, 'the wrong suite 2 key');
assert.equal(Buffer.from(unlabel(from1.body).rest.split('.')[0], 'base64url').length, 1665, 'enc is 1,665 bytes');

assert.deepEqual([...READ], [1, 2]);
console.log('Suites: labels, keys, old data, signatures, envelopes, suite 2, and refusing unknown suites ok');
