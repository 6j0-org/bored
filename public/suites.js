// Cryptographic suites: which algorithms made each key, signature, and encrypted object, and which ones this code
// reads and writes. Used by the browser, the server, and the demo bot. See docs/crypto-migration.md.
//
// A suite is one whole generation of algorithms, with a number:
// - Suite 1, P-256: ECDH and ECDSA P-256, HPKE with DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, and AES-128-GCM, and
//   AES-256-GCM for everything symmetric.
// - Suite 2, hybrid post-quantum: HPKE with MLKEM1024-P384 (draft-ietf-hpke-pq), HKDF-SHA384, and AES-256-GCM;
//   signatures MLDSA65-ECDSA-P384-SHA512 (RFC 10073: ML-DSA-65 and ECDSA P-384, both must check out); AES-256-GCM for
//   everything symmetric. Breaking either needs breaking both its post-quantum and its P-384 half.
//
// Labels say which suite made something, and the server can read them:
// - Public keys: a key with `s` (an integer) is from suite s: { s, pk }. A key with no `s` is a suite 1 JWK
//   ({ kty: 'EC', crv: 'P-256', x, y }).
// - Signatures: from the signer's key's suite. The signed bytes start with the suite's tag ("bored-v1 <kind>\n").
// - Encrypted strings (mail bodies, the vault, sealed private keys): "<suite>.<rest>". Suite 1 is never labeled:
//   anything without a label is suite 1. A label is 1 to 3 digits, and the first part of an unlabeled string never
//   is (it's a 16-character IV or an 87-character HPKE enc), so the two can't be confused.
//
// Every label is also part of what it labels (HPKE's info, the signed bytes), so changing one makes decryption or
// verification fail. And code never trusts a label to say what's acceptable: READ decides which suites are read,
// WRITE which one new keys and mail are made with.
//
// Private keys are handles: { s, key }, where key is whatever the suite uses: a CryptoKey for suite 1, which can be
// non-extractable; for suite 2, the chat key's 32-byte seed, and for the signing key the ML-DSA secret key bytes with a
// non-extractable ECDSA P-384 CryptoKey. Handles go into IndexedDB as they are. A sealed private key (the account's
// chat and signing keys, encrypted with the vault key) is a JSON string: a suite 1 private JWK, or { s, ... } for
// later suites.
//
// Suite 2's post-quantum halves come from @noble/post-quantum (package.json; the browser loads it through the import
// map in index.html). Its keys are bytes in JavaScript, so unlike suite 1 they can't be non-extractable.

import { createHpke, HPKE_P256, HKDF_SHA384, AES_256_GCM, concat } from './hpke.js';
import { ml_kem1024_p384 } from '@noble/post-quantum/hybrid.js';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { sha256 } from '@noble/hashes/sha2.js';

const subtle = globalThis.crypto.subtle;
const ECDH_P256 = { name: 'ECDH', namedCurve: 'P-256' }, ECDSA_P256 = { name: 'ECDSA', namedCurve: 'P-256' };
const B64U_RE = /^[A-Za-z0-9_-]+$/;
const te = new TextEncoder();
const b64u = {
  enc: (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); },
  dec: (str) => Uint8Array.from(atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4)), c => c.charCodeAt(0)),
};
const random = (n) => globalThis.crypto.getRandomValues(new Uint8Array(n));

// ---------- suite 1: P-256 ----------
const p256Pub = (k) => ({ kty: 'EC', crv: 'P-256', x: k.x, y: k.y });
const P256 = {
  id: 1,
  tag: 'bored-v1',
  cleanKey: (k) => (typeof k.x === 'string' && typeof k.y === 'string' && B64U_RE.test(k.x) && B64U_RE.test(k.y) ? p256Pub(k) : null),
  keyId: (k) => `${k.x}.${k.y}`,
  // Throws if the key isn't a point on the curve.
  checkKey: (k) => subtle.importKey('jwk', p256Pub(k), ECDH_P256, true, []),

  async newChatKey() {
    const pair = await subtle.generateKey(ECDH_P256, true, ['deriveBits']);
    const jwk = await subtle.exportKey('jwk', pair.privateKey);
    return { secret: JSON.stringify(jwk), ...(await P256.loadChatKey(jwk)) };
  },
  loadChatKey: async (jwk) => ({
    key: { s: 1, key: await subtle.importKey('jwk', jwk, ECDH_P256, false, ['deriveBits']) },
    pub: p256Pub(jwk),
  }),
  // HPKE to a chat public key, and back with the private key.
  sealTo: async (pub, info) => HPKE_P256.setupS(await HPKE_P256.kem.importPublic(pub), info),
  openWith: async (enc, key, pub, info) =>
    HPKE_P256.setupR(enc, { privateKey: key.key, publicKey: await HPKE_P256.kem.importPublic(pub) }, info),

  async newSignKey() {
    const pair = await subtle.generateKey(ECDSA_P256, true, ['sign', 'verify']);
    const jwk = await subtle.exportKey('jwk', pair.privateKey);
    return { secret: JSON.stringify(jwk), ...(await P256.loadSignKey(jwk)) };
  },
  loadSignKey: async (jwk) => ({
    key: { s: 1, key: await subtle.importKey('jwk', jwk, ECDSA_P256, false, ['sign']) },
    pub: p256Pub(jwk),
  }),
  // ECDSA P-256 with SHA-256, the 64-byte r || s form.
  sign: async (key, data) => new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.key, data)),
  async verify(pub, data, sig) {
    const key = await subtle.importKey('jwk', p256Pub(pub), ECDSA_P256, false, ['verify']);
    return subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, data);
  },
};

// ---------- suite 2: hybrid post-quantum ----------

// HPKE's KEM MLKEM1024-P384 (0x0051, draft-ietf-hpke-pq): public keys and enc are 1,665 bytes (the ML-KEM-1024 part,
// then the uncompressed P-384 point), private keys a 32-byte seed. noble's ml_kem1024_p384 is that construction
// (draft-irtf-cfrg-concrete-hybrid-kems), checked against the HPKE draft's test vector (test/unit/suite2-vectors.mjs).
export const MLKEM1024_P384 = {
  id: 0x0051, nSecret: 32,
  // randomness is for tests only (the vectors' ikmE); normally encapsulation draws its own.
  encap: async (pkR, randomness) => {
    const { cipherText, sharedSecret } = ml_kem1024_p384.encapsulate(pkR, randomness);
    return { shared: sharedSecret, enc: cipherText };
  },
  decap: async (enc, keyPairR) => ml_kem1024_p384.decapsulate(enc, keyPairR.privateKey),
  importPublic: (key) => (key instanceof Uint8Array ? key : b64u.dec(key.pk)),
};
export const HPKE_HYBRID = createHpke({ kem: MLKEM1024_P384, kdf: HKDF_SHA384, aead: AES_256_GCM });

// Composite signatures, RFC 10073: MLDSA65-ECDSA-P384-SHA512. The public key is the ML-DSA-65 public key (1,952 bytes)
// then the uncompressed P-384 point (97 bytes). A signature is the ML-DSA-65 signature (3,309 bytes) then the ECDSA
// signature, DER-encoded. Both halves sign M' = Prefix || Label || len(ctx) || ctx || SHA-512(M); ML-DSA with Label
// as its context, ECDSA with SHA-384. Bored signs with an empty ctx: what's signed already names the suite and kind.
const COMPOSITE_PREFIX = te.encode('CompositeAlgorithmSignatures2025');
const COMPOSITE_LABEL = te.encode('COMPSIG-MLDSA65-ECDSA-P384-SHA512');
const MLDSA_PK = 1952, MLDSA_SIG = 3309, P384_POINT = 97, P384_N = 48;
const ECDSA_P384 = { name: 'ECDSA', namedCurve: 'P-384' }, ECDSA_SHA384 = { name: 'ECDSA', hash: 'SHA-384' };
async function compositeMessage(data, ctx) {
  if (ctx.length > 255) throw new Error('Composite signature context too long');
  const ph = new Uint8Array(await subtle.digest('SHA-512', data));
  return concat(COMPOSITE_PREFIX, COMPOSITE_LABEL, Uint8Array.of(ctx.length), ctx, ph);
}
// ECDSA signatures: WebCrypto's r || s to and from DER (Ecdsa-Sig-Value, RFC 3279), strictly.
function derInt(b) {
  let i = 0; while (i < b.length - 1 && b[i] === 0) i++;
  const v = b.subarray(i);
  return v[0] & 0x80 ? concat(Uint8Array.of(0x02, v.length + 1, 0), v) : concat(Uint8Array.of(0x02, v.length), v);
}
export function ecdsaToDer(raw) {
  const r = derInt(raw.subarray(0, raw.length / 2)), s = derInt(raw.subarray(raw.length / 2));
  const len = r.length + s.length; // at most 2 * 51 for P-384, so the short length form always fits
  return concat(Uint8Array.of(0x30, len), r, s);
}
export function ecdsaFromDer(der, n) {
  const bad = () => { throw new Error('Bad ECDSA signature'); };
  if (der.length < 8 || der[0] !== 0x30 || der[1] !== der.length - 2 || der[1] > 127) bad();
  const out = new Uint8Array(2 * n);
  let i = 2;
  for (const at of [0, n]) {
    if (der[i] !== 0x02) bad();
    const len = der[i + 1], v = der.subarray(i + 2, i + 2 + len);
    if (!len || v.length !== len || v[0] & 0x80 || (len > 1 && v[0] === 0 && !(v[1] & 0x80))) bad(); // positive, minimal
    const x = v[0] === 0 ? v.subarray(1) : v;
    if (x.length > n) bad();
    out.set(x, at + n - x.length);
    i += 2 + len;
  }
  if (i !== der.length) bad();
  return out;
}
const p384Raw = (jwk) => concat(Uint8Array.of(4), b64u.dec(jwk.x), b64u.dec(jwk.y));
const p384Jwk = (raw) => ({ kty: 'EC', crv: 'P-384', x: b64u.enc(raw.subarray(1, 1 + P384_N)), y: b64u.enc(raw.subarray(1 + P384_N)) });
export async function compositeSign({ mldsa, ecdsa }, data, ctx = new Uint8Array(0)) {
  const m = await compositeMessage(data, ctx);
  const pq = ml_dsa65.sign(m, mldsa, { context: COMPOSITE_LABEL });
  const trad = new Uint8Array(await subtle.sign(ECDSA_SHA384, ecdsa, m));
  return concat(pq, ecdsaToDer(trad));
}
export async function compositeVerify(pk, data, sig, ctx = new Uint8Array(0)) {
  if (pk.length !== MLDSA_PK + P384_POINT || pk[MLDSA_PK] !== 4 || sig.length <= MLDSA_SIG) return false;
  const m = await compositeMessage(data, ctx);
  if (!ml_dsa65.verify(sig.subarray(0, MLDSA_SIG), m, pk.subarray(0, MLDSA_PK), { context: COMPOSITE_LABEL })) return false;
  const key = await subtle.importKey('jwk', p384Jwk(pk.subarray(MLDSA_PK)), ECDSA_P384, false, ['verify']);
  return subtle.verify(ECDSA_SHA384, key, ecdsaFromDer(sig.subarray(MLDSA_SIG), P384_N), m);
}

const HYBRID_PK_LENGTHS = new Set([ml_kem1024_p384.lengths.publicKey, MLDSA_PK + P384_POINT]); // chat, signing
const HYBRID = {
  id: 2,
  tag: 'bored-v2',
  cleanKey: (k) => (typeof k.pk === 'string' && B64U_RE.test(k.pk) && HYBRID_PK_LENGTHS.has(k.pk.length * 3 >> 2) ? { s: 2, pk: k.pk } : null),
  keyId: (k) => `2.${k.pk}`,
  // Throws unless the key is a usable chat key (encapsulating to it works) or signing key (its P-384 point imports).
  async checkKey(k) {
    const pk = b64u.dec(k.pk);
    if (pk.length === ml_kem1024_p384.lengths.publicKey) { ml_kem1024_p384.encapsulate(pk); return; }
    if (pk.length !== MLDSA_PK + P384_POINT || pk[MLDSA_PK] !== 4) throw new Error('Bad key');
    await subtle.importKey('jwk', p384Jwk(pk.subarray(MLDSA_PK)), ECDSA_P384, false, ['verify']);
  },

  // Chat keys: a random 32-byte seed. The sealed secret is { s: 2, seed }.
  newChatKey: async () => HYBRID.loadChatKey({ s: 2, seed: b64u.enc(random(32)) }),
  async loadChatKey(obj) {
    const seed = b64u.dec(obj.seed);
    return { secret: JSON.stringify({ s: 2, seed: obj.seed }), key: { s: 2, key: seed }, pub: { s: 2, pk: b64u.enc(ml_kem1024_p384.keygen(seed).publicKey) } };
  },
  sealTo: async (pub, info) => HPKE_HYBRID.setupS(MLKEM1024_P384.importPublic(pub), info),
  openWith: async (enc, key, pub, info) => HPKE_HYBRID.setupR(enc, { privateKey: key.key }, info),

  // Signing keys: an ML-DSA-65 seed and an ECDSA P-384 key. The sealed secret is { s: 2, mldsa: seed, ecdsa: JWK }.
  async newSignKey() {
    const pair = await subtle.generateKey(ECDSA_P384, true, ['sign', 'verify']);
    return HYBRID.loadSignKey({ s: 2, mldsa: b64u.enc(random(32)), ecdsa: await subtle.exportKey('jwk', pair.privateKey) });
  },
  async loadSignKey(obj) {
    const { secretKey, publicKey } = ml_dsa65.keygen(b64u.dec(obj.mldsa));
    const ecdsa = await subtle.importKey('jwk', obj.ecdsa, ECDSA_P384, false, ['sign']);
    return {
      secret: JSON.stringify({ s: 2, mldsa: obj.mldsa, ecdsa: obj.ecdsa }),
      key: { s: 2, key: { mldsa: secretKey, ecdsa } },
      pub: { s: 2, pk: b64u.enc(concat(publicKey, p384Raw(obj.ecdsa))) },
    };
  },
  sign: (key, data) => compositeSign(key.key, data),
  verify: (pub, data, sig) => compositeVerify(b64u.dec(pub.pk), data, sig),
};

// ---------- the registry ----------
export const SUITES = { 1: P256, 2: HYBRID };
export const WRITE = 2;               // the one suite new keys, signatures, and mail are made with
export const READ = new Set([1, 2]);  // the suites this code accepts

// The suite a public key is from: its `s`, or 1 for a JWK with x and y; null if it's neither.
export function suiteOfKey(k) {
  if (!k || typeof k !== 'object') return null;
  if ('s' in k) return Number.isInteger(k.s) && k.s > 0 ? k.s : null;
  return typeof k.x === 'string' && typeof k.y === 'string' ? 1 : null;
}
// The suite for a key, if this code reads that suite; otherwise null.
export const suiteFor = (k) => { const id = suiteOfKey(k); return READ.has(id) ? SUITES[id] : null; };

// A public key in its suite's own form (nothing else carried along), or null if it isn't one of a suite READ has.
export const cleanKey = (k) => suiteFor(k)?.cleanKey(k) ?? null;
// A string that identifies a public key, for comparing keys and for avatars. Suite 1 keeps the "x.y" it always had,
// so avatars and keys saved in vaults (blocked hosts, for one) still match.
export function keyId(k) {
  const id = suiteOfKey(k);
  if (id === 1) return `${k.x}.${k.y}`;
  return id && typeof k.pk === 'string' ? `${id}.${k.pk}` : null;
}
export const sameKey = (a, b) => { const id = keyId(a); return Boolean(id) && id === keyId(b); };
// A short, fixed-size stand-in for someone's chat and signing keys together, for lists of people (a group chat's
// members) that would be too big with suite 2 keys in them: SHA-256 of both key IDs, base64url. null if either key
// isn't one. Synchronous, for public/posts.js.
export function keysFingerprint(chat, sign) {
  const a = keyId(chat), b = keyId(sign);
  if (!a || !b) return null;
  return b64u.enc(sha256(new TextEncoder().encode(`bored keys\n${a}\n${b}`)));
}
// The public key in its suite's form if it's a valid key from a suite READ has, otherwise null.
export async function checkKey(k) {
  if (!k || typeof k !== 'object' || 'd' in k) return null; // never a private key
  const s = suiteFor(k), clean = s?.cleanKey(k);
  if (!clean) return null;
  try { await s.checkKey(clean); return clean; } catch { return null; }
}

// ---------- labels on encrypted strings ----------
const LABEL_RE = /^([1-9][0-9]{0,2})\.(.+)$/s;
// { suite, rest }: the suite a string is labeled with (1 if it has no label), and the string without the label.
export function unlabel(str) {
  const m = LABEL_RE.exec(String(str));
  return m ? { suite: Number(m[1]), rest: m[2] } : { suite: 1, rest: String(str) };
}
export const label = (suite, str) => (suite === 1 ? str : `${suite}.${str}`);

// ---------- private keys ----------
// A private key handle as it is: { s, key }. Sessions saved in IndexedDB before suites hold suite 1 CryptoKeys alone.
export const handle = (k) => (k instanceof CryptoKey ? { s: 1, key: k } : k);
const suiteOfSecret = (obj) => ('s' in obj ? obj.s : 1);
function readSecret(text) {
  const obj = JSON.parse(text), s = SUITES[suiteOfSecret(obj)];
  if (!s || !READ.has(s.id)) throw new Error('This key is from a version of Bored this page can no longer read.');
  return { s, obj };
}

// A new chat key pair: { secret (to seal with the vault key), key (the private key handle), pub }.
export const newChatKey = (id = WRITE) => SUITES[id].newChatKey();
// A sealed chat key's text (after opening it with the vault key) as { key, pub }.
export async function loadChatKey(text) { const { s, obj } = readSecret(text); return s.loadChatKey(obj); }
export const newSignKey = (id = WRITE) => SUITES[id].newSignKey();
export async function loadSignKey(text) { const { s, obj } = readSecret(text); return s.loadSignKey(obj); }

// Sign bytes with a private key handle. The caller puts the suite's tag in the bytes (see public/envelope.js).
export const sign = (key, data) => SUITES[handle(key).s].sign(handle(key), data);
// Whether sig is a good signature over data by the public key pub. False for a key from a suite READ doesn't have.
export async function verify(pub, data, sig) {
  const s = suiteFor(pub);
  if (!s) return false;
  try { return Boolean(await s.verify(pub, data, sig)); } catch { return false; }
}
