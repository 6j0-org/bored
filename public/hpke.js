// HPKE, Hybrid Public Key Encryption (RFC 9180), base mode, for any KEM, KDF, and AEAD passed in.
//
// createHpke({ kem, kdf, aead }) gives { setupS, setupR, sealBase, openBase } for one cipher suite. The suites Bored
// uses are put together in public/suites.js. This file has the one KEM Bored has used so far, DHKEM(P-256,
// HKDF-SHA256), the HKDFs, and the AES-GCM AEADs; a new KEM only needs encap, decap, and importPublic (see DHKEM_P256).
//
// This is a straight transcription of the RFC on top of WebCrypto, checked against the RFC's test vectors
// (test/unit/hpke-vectors.mjs). It's here because the app has no bundler and the npm HPKE packages come as many
// module files. It runs unchanged in browsers and in Node 24 (globalThis.crypto), so the server, demo.js, and the
// tests use this same file.

const subtle = globalThis.crypto.subtle;
const te = new TextEncoder();

export const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0; for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
};
const bytes = (b) => b instanceof Uint8Array ? b : typeof b === 'string' ? te.encode(b) : new Uint8Array(b);
// I2OSP: n as a big-endian byte string of length len.
const i2osp = (n, len) => {
  const out = new Uint8Array(len);
  for (let i = len - 1; i >= 0 && n > 0; i--) { out[i] = n % 256; n = Math.floor(n / 256); }
  return out;
};
const V1 = te.encode('HPKE-v1');

// ---------- KDFs: HKDF (RFC 5869), as separate Extract and Expand steps ----------
function hkdf(id, hash, nH) {
  async function hmac(key, data) {
    // An empty salt means nH zero bytes (RFC 5869 2.2); WebCrypto won't import an empty HMAC key.
    const k = await subtle.importKey('raw', key.length ? key : new Uint8Array(nH), { name: 'HMAC', hash }, false, ['sign']);
    return new Uint8Array(await subtle.sign('HMAC', k, data));
  }
  async function expand(prk, info, length) {
    const out = new Uint8Array(length);
    let t = new Uint8Array(0);
    for (let i = 1, done = 0; done < length; i++) {
      t = await hmac(prk, concat(t, info, Uint8Array.of(i)));
      out.set(t.subarray(0, Math.min(t.length, length - done)), done);
      done += t.length;
    }
    return out;
  }
  return {
    id, nH,
    labeledExtract: (suite, salt, label, ikm) => hmac(salt, concat(V1, suite, te.encode(label), ikm)),
    labeledExpand: (suite, prk, label, info, length) =>
      expand(prk, concat(i2osp(length, 2), V1, suite, te.encode(label), info), length),
  };
}
export const HKDF_SHA256 = hkdf(0x0001, 'SHA-256', 32);
export const HKDF_SHA384 = hkdf(0x0002, 'SHA-384', 48);

// ---------- AEADs ----------
export const AES_128_GCM = { id: 0x0001, nK: 16, nN: 12 };
export const AES_256_GCM = { id: 0x0002, nK: 32, nN: 12 };

// ---------- DHKEM(P-256, HKDF-SHA256) ----------
// Private keys can be non-extractable CryptoKeys: the only thing done with them is ECDH deriveBits. Public keys are
// ECDH P-256 CryptoKeys; enc (the sender's one-time public key) is 65 bytes, uncompressed.
function dhkem({ id, curve, nSecret, nDh, kdf }) {
  const ECDH = { name: 'ECDH', namedCurve: curve };
  const suite = concat(te.encode('KEM'), i2osp(id, 2));
  const serialize = async (publicKey) => new Uint8Array(await subtle.exportKey('raw', publicKey));
  const dh = async (privateKey, publicKey) => new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: publicKey }, privateKey, nDh * 8));
  async function extractAndExpand(dhSecret, kemContext) {
    const prk = await kdf.labeledExtract(suite, new Uint8Array(0), 'eae_prk', dhSecret);
    return kdf.labeledExpand(suite, prk, 'shared_secret', kemContext, nSecret);
  }
  return {
    id, nSecret,
    // ephemeral is for tests only (fixed keys from the RFC); normally a fresh key pair is made for every message.
    async encap(pkR, ephemeral) {
      const e = ephemeral || await subtle.generateKey(ECDH, false, ['deriveBits']);
      const enc = await serialize(e.publicKey);
      const shared = await extractAndExpand(await dh(e.privateKey, pkR), concat(enc, await serialize(pkR)));
      return { shared, enc };
    },
    async decap(enc, keyPairR) {
      const pkE = await subtle.importKey('raw', enc, ECDH, false, []);
      return extractAndExpand(await dh(keyPairR.privateKey, pkE), concat(enc, await serialize(keyPairR.publicKey)));
    },
    // An uncompressed public key, or a public JWK ({ x, y }), as an ECDH CryptoKey.
    importPublic: (key) => typeof key === 'object' && !(key instanceof Uint8Array) && key.x
      ? subtle.importKey('jwk', { kty: 'EC', crv: curve, x: key.x, y: key.y, ext: true }, ECDH, true, [])
      : subtle.importKey('raw', bytes(key), ECDH, true, []),
  };
}
export const DHKEM_P256 = dhkem({ id: 0x0010, curve: 'P-256', nSecret: 32, nDh: 32, kdf: HKDF_SHA256 });

// ---------- one cipher suite ----------
export function createHpke({ kem, kdf, aead }) {
  const suite = concat(te.encode('HPKE'), i2osp(kem.id, 2), i2osp(kdf.id, 2), i2osp(aead.id, 2));

  // Key schedule and encryption context (mode_base: no PSK).
  async function keySchedule(shared, info) {
    const empty = new Uint8Array(0);
    const context = concat(Uint8Array.of(0x00),
      await kdf.labeledExtract(suite, empty, 'psk_id_hash', empty),
      await kdf.labeledExtract(suite, empty, 'info_hash', info));
    const secret = await kdf.labeledExtract(suite, shared, 'secret', empty);
    const key = await subtle.importKey('raw', await kdf.labeledExpand(suite, secret, 'key', context, aead.nK), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const baseNonce = await kdf.labeledExpand(suite, secret, 'base_nonce', context, aead.nN);
    const exporterSecret = await kdf.labeledExpand(suite, secret, 'exp', context, kdf.nH);

    let seq = 0;
    const nonce = () => {
      if (seq >= Number.MAX_SAFE_INTEGER) throw new Error('HPKE: message limit reached');
      const n = i2osp(seq++, aead.nN);
      for (let i = 0; i < aead.nN; i++) n[i] ^= baseNonce[i];
      return n;
    };
    return {
      seal: async (aad, pt) => new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: nonce(), additionalData: bytes(aad) }, key, bytes(pt))),
      open: async (aad, ct) => {
        // The sequence number only moves on after a successful open (RFC 9180 5.2).
        const iv = nonce();
        try { return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: bytes(aad) }, key, bytes(ct))); }
        catch (e) { seq--; throw e; }
      },
      export: (exporterContext, length) => kdf.labeledExpand(suite, exporterSecret, 'sec', bytes(exporterContext), length),
    };
  }

  // Sender: { enc, seal(aad, pt), export(context, length) }. pkR is the recipient's public key, as kem.importPublic
  // makes it.
  async function setupS(pkR, info, { ephemeral } = {}) {
    const { shared, enc } = await kem.encap(pkR, ephemeral);
    const { seal, export: exp } = await keySchedule(shared, bytes(info));
    return { enc, seal, export: exp };
  }
  // Recipient: { open(aad, ct), export(context, length) }. keyPairR is { privateKey, publicKey }, as the KEM takes
  // them; the private key can be non-extractable.
  async function setupR(enc, keyPairR, info) {
    const { open, export: exp } = await keySchedule(await kem.decap(bytes(enc), keyPairR), bytes(info));
    return { open, export: exp };
  }
  return {
    kem, setupS, setupR,
    // Single-shot encryption: one message per setup.
    async sealBase(pkR, info, aad, pt) {
      const s = await setupS(pkR, info);
      return { enc: s.enc, ct: await s.seal(aad, pt) };
    },
    openBase: async (enc, keyPairR, info, aad, ct) => (await setupR(enc, keyPairR, info)).open(aad, ct),
  };
}

// The suite Bored has used so far: DHKEM(P-256, HKDF-SHA256), HKDF-SHA256, and AES-128-GCM (KEM 0x0010, KDF 0x0001,
// AEAD 0x0001).
export const HPKE_P256 = createHpke({ kem: DHKEM_P256, kdf: HKDF_SHA256, aead: AES_128_GCM });
