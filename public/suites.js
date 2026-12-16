// Cryptographic suites: which algorithms made each key, signature, and encrypted object, and which ones this code
// reads and writes. Used by the browser, the server, and the demo bot. See docs/crypto-migration.md.
//
// A suite is one whole generation of algorithms, with a number. Suite 1 is P-256: ECDH and ECDSA P-256, HPKE with
// DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, and AES-128-GCM, and AES-256-GCM for everything symmetric.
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
// Private keys are handles: { s, key }, where key is whatever the suite uses (a CryptoKey for suite 1, which can be
// non-extractable). Handles go into IndexedDB as they are. A sealed private key (the account's chat and signing keys,
// encrypted with the vault key) is a JSON string: a suite 1 private JWK, or { s, ... } for later suites.

import { HPKE_P256 } from './hpke.js';

const subtle = globalThis.crypto.subtle;
const ECDH_P256 = { name: 'ECDH', namedCurve: 'P-256' }, ECDSA_P256 = { name: 'ECDSA', namedCurve: 'P-256' };
const B64U_RE = /^[A-Za-z0-9_-]+$/;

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

// ---------- the registry ----------
export const SUITES = { 1: P256 };
export const WRITE = 1;               // the one suite new keys, signatures, and mail are made with
export const READ = new Set([1]);     // the suites this code accepts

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
