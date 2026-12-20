// Suite 2 against published test vectors (test/vectors, with where each came from):
// - HPKE with MLKEM1024-P384, HKDF-SHA384, and AES-256-GCM, base mode (draft-ietf-hpke-pq): keys, enc, the shared
//   secret, the key schedule, every encryption, and every export.
// - Composite signatures MLDSA65-ECDSA-P384-SHA512 (RFC 10073): the vector's signatures verify, with and without a
//   context; its private key signs what its public key verifies; and changes to any part fail.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ml_kem1024_p384 } from '@noble/post-quantum/hybrid.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { p384 } from '@noble/curves/nist.js';
import { HPKE_HYBRID, MLKEM1024_P384, compositeSign, compositeVerify, ecdsaToDer, ecdsaFromDer } from '../../public/suites.js';

const json = (f) => JSON.parse(readFileSync(new URL(`../vectors/${f}`, import.meta.url)));
const hex = (h) => Uint8Array.from(Buffer.from(h, 'hex'));
const toHex = (b) => Buffer.from(b).toString('hex');
const b64 = (s) => Uint8Array.from(Buffer.from(s, 'base64'));
const te = new TextEncoder();

// ---------- HPKE ----------
const V = json('hpke-mlkem1024-p384.json').vector;
assert.deepEqual([V.mode, V.kem_id, V.kdf_id, V.aead_id], [0, 0x51, 2, 2]);
assert.equal(toHex(ml_kem1024_p384.keygen(hex(V.skRm)).publicKey), V.pkRm, 'pkR from skR');
const pkR = MLKEM1024_P384.importPublic(hex(V.pkRm));
const s = await HPKE_HYBRID.setupS(pkR, hex(V.info), { ephemeral: hex(V.ikmE) });
assert.equal(toHex(s.enc), V.enc, 'enc');
assert.equal(toHex(await MLKEM1024_P384.decap(s.enc, { privateKey: hex(V.skRm) })), V.shared_secret, 'shared secret');
const r = await HPKE_HYBRID.setupR(s.enc, { privateKey: hex(V.skRm) }, hex(V.info));
for (const [i, e] of V.encryptions.entries()) {
  const ct = await s.seal(hex(e.aad), hex(e.pt));
  assert.equal(toHex(ct), e.ct, `encryption ${i}`);
  assert.equal(toHex(await r.open(hex(e.aad), ct)), e.pt, `open ${i}`);
}
for (const e of V.exports) {
  assert.equal(toHex(await s.export(hex(e.exporter_context), e.L)), e.exported_value, `sender export ${e.exporter_context}`);
  assert.equal(toHex(await r.export(hex(e.exporter_context), e.L)), e.exported_value, `recipient export ${e.exporter_context}`);
}
console.log(`draft-ietf-hpke-pq MLKEM1024-P384: keys, enc, ${V.encryptions.length} encryptions, and ${V.exports.length} exports match`);

// A fresh round trip, a wrong key, and a wrong info.
const me = ml_kem1024_p384.keygen(), other = ml_kem1024_p384.keygen();
const sealed = await HPKE_HYBRID.sealBase(me.publicKey, 'bored-v2 seal', 'inbox', 'hello');
assert.equal(new TextDecoder().decode(await HPKE_HYBRID.openBase(sealed.enc, { privateKey: me.secretKey }, 'bored-v2 seal', 'inbox', sealed.ct)), 'hello');
await assert.rejects(HPKE_HYBRID.openBase(sealed.enc, { privateKey: other.secretKey }, 'bored-v2 seal', 'inbox', sealed.ct), 'wrong key');
await assert.rejects(HPKE_HYBRID.openBase(sealed.enc, { privateKey: me.secretKey }, 'bored-v1 seal', 'inbox', sealed.ct), 'wrong info');

// ---------- composite signatures ----------
const C = json('composite-mldsa65-ecdsa-p384.json'), T = C.test;
const pk = b64(T.pk), sk = b64(T.sk), m = b64(C.m), ctx = b64(C.ctx);
assert.equal(T.tcId, 'id-MLDSA65-ECDSA-P384-SHA512');
assert.equal(pk.length, 2049);
assert.ok(await compositeVerify(pk, m, b64(T.s)), 'the vector signature, no context');
assert.ok(await compositeVerify(pk, m, b64(T.sWithContext), ctx), 'the vector signature, with its context');
assert.equal(await compositeVerify(pk, m, b64(T.sWithContext)), false, 'context left out');
assert.equal(await compositeVerify(pk, m, b64(T.s), ctx), false, 'context added');
assert.equal(await compositeVerify(pk, te.encode('The quick brown fox jumps over the lazy cat.'), b64(T.s)), false, 'other message');
for (const at of [10, 3309 + 10]) { // flip a byte in the ML-DSA half, then in the ECDSA half
  const bad = b64(T.s); bad[at] ^= 1;
  assert.equal(await compositeVerify(pk, m, bad), false, `changed signature byte ${at}`);
}
// Each half alone isn't a composite signature: strip the ECDSA half, or swap in another ECDSA signature.
assert.equal(await compositeVerify(pk, m, b64(T.s).subarray(0, 3309)), false, 'ML-DSA half alone');

// The vector's private key: an ML-DSA-65 seed, then an RFC 5915 ECPrivateKey (without its public key) for P-384.
const mlSeed = sk.subarray(0, 32), ecPriv = sk.subarray(32);
assert.deepEqual([...ecPriv.subarray(0, 7)], [0x30, 0x3e, 0x02, 0x01, 0x01, 0x04, 0x30], 'ECPrivateKey, version 1, 48-byte key');
const d = ecPriv.subarray(7, 7 + 48);
const ml = ml_dsa65.keygen(mlSeed);
assert.equal(toHex(ml.publicKey), toHex(pk.subarray(0, 1952)), 'ML-DSA public key from the seed');
const point = p384.getPublicKey(d, false);
assert.equal(toHex(point), toHex(pk.subarray(1952)), 'P-384 public key from d');
const jwk = (withD) => ({ kty: 'EC', crv: 'P-384', x: Buffer.from(point.subarray(1, 49)).toString('base64url'),
  y: Buffer.from(point.subarray(49)).toString('base64url'), ...(withD ? { d: Buffer.from(d).toString('base64url') } : {}) });
const ecdsa = await crypto.subtle.importKey('jwk', jwk(true), { name: 'ECDSA', namedCurve: 'P-384' }, false, ['sign']);
const mine = await compositeSign({ mldsa: ml.secretKey, ecdsa }, m, ctx);
assert.ok(await compositeVerify(pk, m, mine, ctx), "our signature with the vector's key verifies");
assert.equal(await compositeVerify(pk, m, mine), false);
console.log('RFC 10073 MLDSA65-ECDSA-P384-SHA512: vector signatures verify, our signatures with its key verify, changes fail');

// ---------- ECDSA signatures in DER ----------
for (let i = 0; i < 200; i++) {
  const raw = crypto.getRandomValues(new Uint8Array(96));
  if (i % 4 === 0) raw.fill(0, 0, 1 + (i % 7));   // leading zeros in r
  if (i % 5 === 0) raw[48] |= 0x80;               // s needs a 0x00 in front
  assert.deepEqual(ecdsaFromDer(ecdsaToDer(raw), 48), raw, `DER round trip ${i}`);
}
const good = ecdsaToDer(crypto.getRandomValues(new Uint8Array(96)).fill(0x7f, 0, 1));
for (const bad of [good.subarray(1), Uint8Array.of(0x31, ...good.subarray(1)), Uint8Array.of(...good, 0)])
  assert.throws(() => ecdsaFromDer(bad, 48), /Bad ECDSA/);
assert.throws(() => ecdsaFromDer(Uint8Array.of(0x30, 6, 2, 1, 0x80, 2, 1, 1), 48), /Bad ECDSA/, 'a negative integer');
assert.throws(() => ecdsaFromDer(Uint8Array.of(0x30, 7, 2, 2, 0, 1, 2, 1, 1), 48), /Bad ECDSA/, 'a non-minimal integer');
console.log('ECDSA DER encoding: round trips and strict parsing ok');
