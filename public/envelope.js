// The mail formats: signatures, signed records, sealed envelopes, and channels. Pure functions over keys passed in,
// so the browser (public/secure.js binds them to the signed-in account) and the demo bot (demo.js, one identity per
// demo account) use the same code. Runs unchanged in browsers and in Node 24.
//
// An identity is { guid, chat, sign, inbox, chatKey, signKey }: public keys, the main inbox ID, and the private keys
// as handles. Which algorithms a key uses depends on its suite (public/suites.js); everything here asks the suite.
//
// - Signature: by the signing key's suite, over "<tag> <kind>\n<text>" (the tag is the suite's, "bored-v1" for
//   suite 1), so a signature for one kind of thing can't be passed off as another, or for another suite. In base64url.
//   Suite 1: ECDSA P-256 with SHA-256, the 64-byte r || s form WebCrypto uses.
// - Signed record (public posts, and private posts inside shares): { body: JSON text, sig, signer }.
// - Sealed envelope: HPKE (RFC 9180, public/hpke.js) to the recipient's chat key, the way Nostr's gift wrap works:
//   HPKE's one-time key hides the sender, and a sender who wants to be known signs the message inside, together with
//   the recipient's key so it can't be sent on to someone else. The recipient's inbox ID is the associated data.
// - Channel: every sealed envelope also gives sender and recipient a shared secret (HPKE's secret export). A request
//   to join opens one; everything after it about that request goes over it, to two inboxes worked out from it.

import { SUITES, READ, WRITE, suiteFor, cleanKey, keyId, sameKey, handle, unlabel, label, sign as signBytes, verify as verifyBytes } from './suites.js';
export { cleanKey, keyId, sameKey } from './suites.js';

const subtle = globalThis.crypto.subtle;
const te = new TextEncoder(), td = new TextDecoder();

export const b64u = {
  enc: (buf) => {
    const bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    let s = ''; for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  },
  dec: (str) => {
    const s = atob(str.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((str.length + 3) % 4));
    return Uint8Array.from(s, c => c.charCodeAt(0));
  },
};

// ---------- AES-GCM: "iv.ciphertext" in base64url ----------
// Symmetric encryption is the same in every suite so far, so what this writes has no label (suite 1). What it reads
// may have one, from a suite READ has.
export async function seal(key, bytesOrString) {
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const data = typeof bytesOrString === 'string' ? te.encode(bytesOrString) : bytesOrString;
  return `${b64u.enc(iv)}.${b64u.enc(await subtle.encrypt({ name: 'AES-GCM', iv }, key, data))}`;
}
export async function openBytes(key, sealedStr) {
  const { suite, rest } = unlabel(sealedStr);
  if (!READ.has(suite)) throw new Error('Encrypted with a version of Bored this page can no longer read');
  const [iv, ct] = rest.split('.');
  return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: b64u.dec(iv) }, key, b64u.dec(ct)));
}
export const openText = async (key, s) => td.decode(await openBytes(key, s));

// ---------- signatures and signed records ----------
const signedBytes = (suite, kind, text) => te.encode(`${suite.tag} ${kind}\n${text}`);
export async function sign(signKey, kind, text) {
  const key = handle(signKey);
  return b64u.enc(await signBytes(key, signedBytes(SUITES[key.s], kind, text)));
}
// Whether sig is signer's signature over text, for this kind. False for a key from a suite this code doesn't read.
export async function verify(signer, kind, text, sig) {
  const suite = suiteFor(signer);
  if (!suite || typeof sig !== 'string') return false;
  try { return await verifyBytes(signer, signedBytes(suite, kind, text), b64u.dec(sig)); } catch { return false; }
}
export async function signRecord(id, kind, obj) {
  const body = JSON.stringify(obj);
  return { body, sig: await sign(id.signKey, kind, body), signer: cleanKey(id.sign) };
}
// The record's object if the signature is good (and, given expectedSigner, made by that key), otherwise null.
export async function openRecord(kind, record, expectedSigner) {
  if (!record || typeof record.body !== 'string') return null;
  if (expectedSigner && !sameKey(expectedSigner, record.signer)) return null;
  if (!(await verify(record.signer, kind, record.body, record.sig))) return null;
  try { return JSON.parse(record.body); } catch { return null; }
}

// ---------- key transitions ----------
// When an account moves to a new suite (docs/crypto-migration.md), it publishes a transition statement: its new public
// keys, signed by its old signing key and by its new one, over the same text. Contacts who saved its old keys accept the
// new ones only if both signatures check out, so the server can't swap keys during a move.
// A statement is { old: { chat, sign }, new: { chat, sign }, oldSig, newSig }; old.sign is null for an account that
// never had a signing key (and then there's no oldSig).
export const transitionText = (guid, oldKeys, newKeys) => JSON.stringify({
  guid, old: { chat: keyId(oldKeys.chat), sign: keyId(oldKeys.sign) }, new: { chat: keyId(newKeys.chat), sign: keyId(newKeys.sign) },
});
export async function signTransition(guid, oldKeys, oldSignKey, newKeys, newSignKey) {
  const text = transitionText(guid, oldKeys, newKeys);
  return {
    old: { chat: cleanKey(oldKeys.chat), sign: oldKeys.sign ? cleanKey(oldKeys.sign) : null },
    new: { chat: cleanKey(newKeys.chat), sign: cleanKey(newKeys.sign) },
    oldSig: oldSignKey ? await sign(oldSignKey, 'transition', text) : null,
    newSig: await sign(newSignKey, 'transition', text),
  };
}
// Whether t moves guid's keys from `from` (the keys I have for them) to t.new, signed by both. requireOld: the old
// signing key must have signed it (false only for an account that never had one).
export async function checkTransition(guid, t, from, { requireOld = true } = {}) {
  if (!t || typeof t !== 'object' || !t.old || !t.new || !cleanKey(t.new.chat) || !cleanKey(t.new.sign)) return false;
  if (!sameKey(t.old.chat, from.chat) || (from.sign ? !sameKey(t.old.sign, from.sign) : t.old.sign)) return false;
  const text = transitionText(guid, t.old, t.new);
  if (!(await verify(t.new.sign, 'transition', text, t.newSig))) return false;
  if (!t.old.sign) return !requireOld;
  return verify(t.old.sign, 'transition', text, t.oldSig);
}

// ---------- inboxes ----------
// An inbox is a random token only its reader knows; the server files mail under SHA-256(token) and hands it out to
// whoever shows the token. Everyone's main inbox ID is public (to their contacts); channel inboxes are known only to
// the two people on the channel.
export const newInboxToken = () => b64u.enc(globalThis.crypto.getRandomValues(new Uint8Array(32)));
export const inboxIdOf = async (token) => b64u.enc(await subtle.digest('SHA-256', te.encode(token)));

// ---------- sealed envelopes ----------
// The mail body is "<enc>.<ciphertext>", labeled with the recipient's chat key's suite (see public/suites.js). HPKE's
// info and the channel export name the suite's tag, so a body can't be passed off as another suite's.
const sealInfo = (suite) => `${suite.tag} seal`, channelExport = (suite) => te.encode(`${suite.tag} channel`);
const senderText = (msgText, to) => `${keyId(to)}\n${msgText}`;

// Seal msg (an object) to the person with chat public key `to` (JWK), for their inbox `inboxId`.
// from: an identity to say who it's from (GUID and public keys, with a signature); null keeps the sender unknown.
// Returns { body: "enc.ciphertext" for the mail, channel: the secret this opens, for channelOf() }.
export async function sealTo(to, inboxId, msg, from = null) {
  const suite = suiteFor(to);
  if (!suite?.cleanKey(to)) throw new Error("This person's keys are from a version of Bored this page can't write to");
  const text = JSON.stringify(msg);
  const inner = { msg: text };
  if (from) {
    inner.sender = { guid: from.guid, chat: cleanKey(from.chat), sign: cleanKey(from.sign), inbox: from.inbox,
      sig: await sign(from.signKey, 'sender', senderText(text, to)) };
  }
  const s = await suite.sealTo(to, sealInfo(suite));
  const ct = await s.seal(te.encode(inboxId), te.encode(JSON.stringify(inner)));
  return { body: label(suite.id, `${b64u.enc(s.enc)}.${b64u.enc(ct)}`), channel: label(suite.id, b64u.enc(await s.export(channelExport(suite), 32))) };
}

// Open a sealed envelope from inbox `inboxId` with identity `me` (chat and chatKey are used): { msg, sender (null
// if anonymous), channel }, or null if it isn't for me, was changed, or names a sender whose signature doesn't
// check out.
export async function openSealed(body, inboxId, me) {
  try {
    const suite = suiteFor(me.chat), { suite: id, rest } = unlabel(body);
    if (!suite || suite.id !== id) return null;
    const [enc, ct] = rest.split('.');
    const r = await suite.openWith(b64u.dec(enc), handle(me.chatKey), me.chat, sealInfo(suite));
    const inner = JSON.parse(td.decode(await r.open(te.encode(inboxId), b64u.dec(ct))));
    const msg = JSON.parse(inner.msg);
    let sender = null;
    if (inner.sender) {
      const { guid, chat, sign: signer, sig } = inner.sender;
      if (typeof guid !== 'string' || !(await verify(signer, 'sender', senderText(inner.msg, me.chat), sig))) return null;
      sender = { guid, chat: cleanKey(chat), sign: cleanKey(signer) };
      if (!sender.chat || !sender.sign) return null;
    }
    return { msg, sender, channel: label(suite.id, b64u.enc(await r.export(channelExport(suite), 32))) };
  } catch { return null; }
}

// ---------- shared secrets: channels and group chats ----------
// A channel's secret comes from the envelope that opened it, and a group chat's from the host's browser. Each is
// labeled like a key: "<suite>.<32 bytes in base64url>", unlabeled for suite 1. A channel is in the suite of the
// envelope that opened it, a group in the suite its host's browser writes. What's sealed with one is labeled the same,
// so the server can tell suite 1 mail from the rest (and erase it when that suite is retired). The keys come from the
// secret with HKDF, under the suite's tag, so the same bytes in two suites would give unrelated keys.
const SECRET_BYTES_RE = /^[A-Za-z0-9_-]{43}$/;
export function secretSuite(secret) {
  const { suite, rest } = unlabel(String(secret));
  return SUITES[suite] && SECRET_BYTES_RE.test(rest) ? suite : null;
}
async function secretKeys(secret, names) {
  const { suite, rest } = unlabel(secret);
  if (!SUITES[suite] || !SECRET_BYTES_RE.test(rest)) throw new Error('Not a shared secret');
  const tag = SUITES[suite].tag;
  const base = await subtle.importKey('raw', b64u.dec(rest), 'HKDF', false, ['deriveKey', 'deriveBits']);
  const info = (name) => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: te.encode(`${tag} ${name}`) });
  const out = { suite };
  for (const [field, name] of Object.entries(names)) {
    out[field] = field === 'key'
      ? await subtle.deriveKey(info(name), base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      : b64u.enc(await subtle.deriveBits(info(name), base, 256));
  }
  return out;
}
// What a secret seals is labeled with its suite; what it opens must carry the same label.
const sealWith = async (k, text) => label(k.suite, await seal(k.key, text));
async function openWith(k, body) {
  if (unlabel(body).suite !== k.suite) throw new Error('Not sealed with this secret');
  return openText(k.key, body);
}

// ---------- channels ----------
// A channel's AES key and its two inbox tokens: the one who sealed the envelope that opened it (the opener, e.g.
// the person asking to join) reads `openerInbox`, the recipient (e.g. the host) reads `recipientInbox`.
// All three come from the channel secret with HKDF, so neither side has to send or store anything else.
const channelCache = new Map();
export const clearChannelCache = () => { channelCache.clear(); groupCache.clear(); };
export async function channelOf(secret) {
  if (channelCache.has(secret)) return channelCache.get(secret);
  const ch = await secretKeys(secret, { key: 'channel key', openerInbox: 'channel opener inbox', recipientInbox: 'channel recipient inbox' });
  if (channelCache.size > 5000) channelCache.clear();
  channelCache.set(secret, ch);
  return ch;
}
export const sealChannel = async (secret, msg) => sealWith(await channelOf(secret), JSON.stringify(msg));
export async function openChannel(secret, body) {
  try { return JSON.parse(await openWith(await channelOf(secret), body)); } catch { return null; }
}

// Moving a request to a new channel (docs/crypto-migration.md, 6.4): the person who asked sends a new join, sealed to
// the host's new chat key, naming the old channel by a hash of its secret and proving they know the secret with an HMAC
// over the host's new key and the join's id. Only the two people on a channel know its secret, so the host knows the
// new channel is the same person's, and the server can't move anyone's request.
export const secretHash = async (secret) => b64u.enc(await subtle.digest('SHA-256', te.encode(`bored move\n${secret}`)));
async function moveMac(secret, hostChat, joinId) {
  const { rest } = unlabel(secret);
  const key = await subtle.importKey('raw', b64u.dec(rest), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64u.enc(await subtle.sign('HMAC', key, te.encode(`bored-v2 move\n${keyId(hostChat)}\n${joinId}`)));
}
export const moveProof = async (oldSecret, hostChat, joinId) => ({ of: await secretHash(oldSecret), proof: await moveMac(oldSecret, hostChat, joinId) });
// Whether moved ({ of, proof }, from a join with id joinId sealed to my chat key hostChat) is from someone on the
// channel with secret oldSecret.
export async function checkMoveProof(oldSecret, hostChat, joinId, moved) {
  try {
    if (moved?.of !== await secretHash(oldSecret) || typeof moved.proof !== 'string') return false;
    const want = await moveMac(oldSecret, hostChat, joinId);
    return want.length === moved.proof.length && [...want].every((c, i) => c === moved.proof[i]);
  } catch { return false; }
}

// What a hello signs: the GUID it claims and the channel, so it can't be replayed on another channel.
export const helloText = async (secret, guid) => `${guid}\n${b64u.enc(await subtle.digest('SHA-256', te.encode(secret)))}`;

// ---------- group chats ----------
// A plan's group chat (see "Group chats" in public/posts.js) has its own secret, which the host makes and sends to
// everyone in the plan over their channels. From it come the group's AES key and its one inbox, which everyone in the
// group reads and writes. Each message is signed by its sender, since everyone holds the same key: { m, sig }, where
// m is the message JSON as text and sig signs it, with a hash of the group secret so it can't be replayed elsewhere.
const groupCache = new Map();
export async function groupOf(secret) {
  if (groupCache.has(secret)) return groupCache.get(secret);
  const g = await secretKeys(secret, { key: 'group key', inbox: 'group inbox' });
  if (groupCache.size > 1000) groupCache.clear();
  groupCache.set(secret, g);
  return g;
}
export const newGroupSecret = (suite = WRITE) => label(suite, b64u.enc(globalThis.crypto.getRandomValues(new Uint8Array(32))));
const groupText = async (secret, m) => `${b64u.enc(await subtle.digest('SHA-256', te.encode(secret)))}\n${m}`;
// Seal a group message, signed with signKey. msg must carry the sender's guid.
export async function sealGroup(secret, signKey, msg) {
  const m = JSON.stringify(msg);
  return sealWith(await groupOf(secret), JSON.stringify({ m, sig: await sign(signKey, 'group', await groupText(secret, m)) }));
}
// Open a group message: { msg, check(signerJwk) }, or null if it doesn't open. check says whether the signature is
// from that signing key (the caller looks up the keys for msg.guid).
export async function openGroup(secret, body) {
  try {
    const { m, sig } = JSON.parse(await openWith(await groupOf(secret), body));
    const msg = JSON.parse(m);
    if (!msg || typeof msg !== 'object' || typeof msg.guid !== 'string' || typeof msg.id !== 'string') return null;
    return { msg, check: async (signer) => verify(signer, 'group', await groupText(secret, m), sig) };
  } catch { return null; }
}
