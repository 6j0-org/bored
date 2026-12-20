// Bored client-side security: the 6j0 ID sign-in, the encrypted vault, and the account's keys.
//
// Keys
// - The 6j0.org ID server hands the page this app's 32-byte *app key* (see the handoff below). HKDF turns it
//   into a key-encryption key that wraps the account's random 256-bit *vault key*. The server stores the wrapped
//   copy and never sees the app key or the vault key.
// - The vault key encrypts the *vault* (contacts, your posts, and your requests to join; see below) and your *chat
//   private key*. Your chat public key is stored in the clear so people can seal mail to you.
// - After sign-in the vault key and chat key are kept in IndexedDB (non-extractable where the suite allows it), so a
//   page reload doesn't need the ID server again. Signing out deletes them.
// - Each account also has a *signing key*, encrypted with the vault key like the chat key, which signs public posts
//   and tells people who sent a message when that should be known.
// - Which algorithms the chat and signing keys use depends on their suite (public/suites.js): suite 1 is ECDH and
//   ECDSA P-256, suite 2 hybrid post-quantum. When Bored moves to a new suite (docs/crypto-migration.md), the first
//   device to open it makes new keys and signs a transition statement with the old and new signing keys; the old keys
//   stay (keys.old) until the migration's deadline, to open what was sent to them.
//
// Every encrypted value is "iv.ciphertext" in base64url (12-byte IV, AES-GCM).
//
// Mail (see "mail" below): everything people send each other is a sealed envelope or a channel message dropped in an
// inbox on the server, which stores only the inbox and the ciphertext, never the sender.
// - Sealed envelope: HPKE (RFC 9180, public/hpke.js) to the recipient's chat key, the way Nostr's gift wrap works:
//   HPKE's one-time key hides the sender, and a sender who wants to be known signs the message inside.
// - Channel: every sealed envelope also gives sender and recipient a shared secret (HPKE's secret export). A request
//   to join opens one; everything after it about that request goes over it, to two inboxes worked out from it.

import * as env from './envelope.js';
import { b64u, cleanKey, seal, openBytes, openText, newInboxToken, inboxIdOf } from './envelope.js';
import { handle, suiteOfKey, sameKey, newChatKey, loadChatKey, newSignKey, loadSignKey } from './suites.js';
export {
  b64u, newInboxToken, inboxIdOf, channelOf, sealChannel, openChannel, openRecord, verify, helloText, groupOf, openGroup, newGroupSecret,
  secretSuite, secretHash, moveProof, checkMoveProof, checkTransition,
} from './envelope.js';

const subtle = crypto.subtle;
const te = new TextEncoder(), td = new TextDecoder();

// Encoding (b64u) and the AES-GCM helpers (seal, openBytes, openText) are in public/envelope.js.

async function hkdfKey(secret, salt, info, extractable = false) {
  const base = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  return subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: te.encode(salt), info: te.encode(info) },
    base, { name: 'AES-GCM', length: 256 }, extractable, ['encrypt', 'decrypt']);
}

// ---------- key storage (IndexedDB, non-extractable keys) ----------
function idb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('bored-keys', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('keys');
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbDo(mode, fn) {
  const db = await idb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('keys', mode), req = fn(tx.objectStore('keys'));
    tx.oncomplete = () => { db.close(); resolve(req?.result); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

// { guid, vaultKey, chatKey, chatPub, signKey, signPub, inboxId, old, migration, migratedAt }: vaultKey is a
// non-extractable CryptoKey, chatKey and signKey private key handles (public/suites.js), chatPub and signPub public
// keys. The rest are filled in by ensureKeys(): old is { chatKey, chatPub, signKey, signPub } for the keys this account
// moved from, until the migration's deadline (else null); migration is the server's { to, deadline } (or null), and
// migratedAt when this account finished moving.
let keys = null;
const saveKeys = async () => { try { await idbDo('readwrite', s => s.put(keys, 'session')); } catch {} };

export async function loadKeys(guid) {
  try {
    const k = await idbDo('readonly', s => s.get('session'));
    keys = k && k.guid === guid ? k : null;
    // Sessions saved before suites hold bare suite 1 CryptoKeys.
    if (keys) {
      keys.chatKey = handle(keys.chatKey); if (keys.signKey) keys.signKey = handle(keys.signKey);
      if (keys.old) { keys.old.chatKey = handle(keys.old.chatKey); if (keys.old.signKey) keys.old.signKey = handle(keys.old.signKey); }
    }
  } catch { keys = null; }
  return Boolean(keys);
}
export async function clearKeys() {
  keys = null; keysChecked = false; env.clearChannelCache();
  try { await idbDo('readwrite', s => s.delete('session')); } catch {}
}

// Unwrap the vault key with a key-encryption key, decrypt the chat private key, keep both non-extractable. An account
// whose keys were cleared at a migration's deadline has no chat key: ensureKeys() makes new ones.
async function installKeys(guid, kek, wrappedKey, chatPrivkey) {
  const raw = await openBytes(kek, wrappedKey);
  const vaultKey = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const chat = chatPrivkey ? await loadChatKey(await openText(vaultKey, chatPrivkey)) : { key: null, pub: null };
  keys = { guid, vaultKey, chatKey: chat.key, chatPub: chat.pub };
  await saveKeys();
}

// ---------- account flows ----------
// Each takes the app's api(path, opts) helper.

// New account: make a vault key and chat key pair, wrap the vault key with kek, POST everything to path. suite is for
// tests, which make accounts as they were before a migration (the demo server takes any suite it reads).
async function registerAccount(api, path, kek, extra, suite = undefined) {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const vaultKey = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
  const chat = await newChatKey(suite);
  const res = await api(path, { method: 'POST', body: {
    ...extra,
    wrappedKey: await seal(kek, raw),
    chatPubkey: chat.pub,
    chatPrivkey: await seal(vaultKey, chat.secret),
    vault: await seal(vaultKey, JSON.stringify(emptyVault())),
  } });
  raw.fill(0);
  keys = { guid: res.user.guid, vaultKey, chatKey: chat.key, chatPub: chat.pub };
  await saveKeys();
  return res;
}

// After any sign-in or reload, once the vault is loaded: make sure this browser has the signing key, its own chat
// public key, and a main inbox. Accounts made before these existed get them here, once: the server keeps the first
// signing key and inbox any device uploads, and the vault keeps the first inbox token.
// Once per page, it also checks the keys with the server: during a migration it moves the account to the new suite
// (moveKeys), and it picks up keys another device moved to. move: false leaves the move out (for tests).
let keysChecked = false;
export async function ensureKeys(api, { move = true } = {}) {
  if (keysChecked && keys.chatPub && keys.signKey && keys.inboxId && vault.data.inbox) return;
  let mine = await api('/api/me/keys');
  const put = async (body) => {
    try { await api('/api/me/keys', { method: 'PUT', body }); }
    catch (e) { if (e.status !== 409) throw e; } // another device was first
    mine = await api('/api/me/keys');
  };
  // No keys: this account never moved, and its keys were cleared at the migration's deadline. Start again with new
  // ones; its contacts see them as changed.
  if (!mine.chatPubkey) {
    const chat = await newChatKey(), sign = await newSignKey();
    await put({ reset: { chatPubkey: chat.pub, chatPrivkey: await seal(keys.vaultKey, chat.secret),
      signPubkey: sign.pub, signPrivkey: await seal(keys.vaultKey, sign.secret) } });
  }
  if (!mine.signPrivkey) {
    const k = await newSignKey(suiteOfKey(mine.chatPubkey)); // the chat key's suite: a migration moves both together
    await put({ signPubkey: k.pub, signPrivkey: await seal(keys.vaultKey, k.secret) });
  }
  if (move && mine.migration && suiteOfKey(mine.chatPubkey) < mine.migration.to) {
    await moveKeys(api, mine);
    mine = await api('/api/me/keys');
  }
  // This browser's chat key is the server's current one, unless another device moved the account since it was saved.
  if (!keys.chatPub || !sameKey(keys.chatPub, mine.chatPubkey)) {
    const chat = await loadChatKey(await openText(keys.vaultKey, mine.chatPrivkey));
    keys.chatKey = chat.key; keys.chatPub = chat.pub;
    env.clearChannelCache();
  }
  const { key, pub } = await loadSignKey(await openText(keys.vaultKey, mine.signPrivkey));
  keys.signKey = key;
  keys.signPub = pub;
  keys.old = null;
  if (mine.old?.chatPrivkey) {
    const chat = await loadChatKey(await openText(keys.vaultKey, mine.old.chatPrivkey));
    const sign = mine.old.signPrivkey ? await loadSignKey(await openText(keys.vaultKey, mine.old.signPrivkey)) : null;
    keys.old = { chatKey: chat.key, chatPub: chat.pub, signKey: sign?.key ?? null, signPub: sign?.pub ?? null };
  }
  keys.migration = mine.migration || null;
  keys.migratedAt = mine.migratedAt || null;

  // The token goes into the vault before its ID goes to the server, so it can't be lost in between.
  if (!vault.data.inbox) await vault.update(api, (d) => { d.inbox ||= newInboxToken(); });
  const inboxId = await inboxIdOf(vault.data.inbox);
  if (mine.inboxId !== inboxId) {
    if (mine.inboxId) throw new Error("This account's inbox doesn't match this device. Please sign out and in again.");
    await put({ inboxId });
  }
  keys.inboxId = inboxId;
  keysChecked = true;
  await saveKeys();
}

// Move this account to the migration's suite (docs/crypto-migration.md, 6.1): new chat and signing keys, their private
// halves sealed with the vault key, and a transition statement signed by the old signing key and the new one, which
// the server checks and hands to contacts. Another device may be first (409): then its keys are the ones to load.
async function moveKeys(api, mine) {
  const to = mine.migration.to;
  const oldSign = await loadSignKey(await openText(keys.vaultKey, mine.signPrivkey));
  const chat = await newChatKey(to), sign = await newSignKey(to);
  const transition = await env.signTransition(keys.guid, { chat: mine.chatPubkey, sign: mine.signPubkey }, oldSign.key,
    { chat: chat.pub, sign: sign.pub }, sign.key);
  try {
    await api('/api/me/keys', { method: 'PUT', body: { move: {
      chatPubkey: chat.pub, chatPrivkey: await seal(keys.vaultKey, chat.secret),
      signPubkey: sign.pub, signPrivkey: await seal(keys.vaultKey, sign.secret), transition,
    } } });
  } catch (e) { if (e.status !== 409) throw e; }
}

// For tests: check the keys with the server again on the next ensureKeys(), as a new page load would.
export const recheckKeys = () => { keysChecked = false; };

// The migration to a new suite, as this browser knows it: { to, deadline, past, migratedAt, old: { chat, sign } | null },
// or null when there's none. past: the deadline has passed, and the server has deleted what's left in older suites.
export const migrationState = () => (keys?.migration ? {
  ...keys.migration, past: Date.now() >= Date.parse(keys.migration.deadline), migratedAt: keys.migratedAt,
  old: keys.old ? { chat: keys.old.chatPub, sign: keys.old.signPub } : null,
} : null);
// Tell the server this account finished moving (docs/crypto-migration.md, 6.5).
export async function markMigrated(api) {
  await api('/api/me/migrated', { method: 'POST' });
  keys.migratedAt = new Date().toISOString();
  await saveKeys();
}

// ---------- 6j0 ID ----------
// 1. startIdSignIn: make an ephemeral ECDH P-256 key pair and a random nonce, keep them in IndexedDB, and go to
//    <idOrigin>/authorize?app=<idApp>&nonce=<nonce>&epk=<x>.<y>.
// 2. The ID server signs the browser in (one account key for all 6j0.org apps), derives this app's key, encrypts it
//    to our public key, and sends the browser back to this app's origin with
//    #id_token=<signed token>&epk=<its public key>&key=<iv.ciphertext>&state=<nonce>.
// 3. finishIdSignIn: check the nonce, decrypt the app key, have the server verify the token, then unlock the vault
//    (or create the account on first visit). The fragment never reaches any server.
// The handoff key is P-256 whatever the account's suite: the ID server and the other 6j0.org apps would have to change
// with it (see "Later phases" in docs/crypto-migration.md).
const kekFromAppKey = (appKey) => hkdfKey(appKey, 'bored', 'vault-kek-6j0-v1');
const PENDING_MAX_AGE_MS = 10 * 60 * 1000;

export const hasIdCallback = () => new URLSearchParams(location.hash.slice(1)).has('id_token');

export async function startIdSignIn(config) {
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const { x, y } = await subtle.exportKey('jwk', pair.publicKey);
  const nonce = b64u.enc(crypto.getRandomValues(new Uint8Array(24)));
  await idbDo('readwrite', s => s.put({ nonce, privateKey: pair.privateKey, app: config.idApp, created: Date.now() }, 'pending'));
  const params = new URLSearchParams({ app: config.idApp, nonce, epk: `${x}.${y}` });
  location.assign(`${config.idOrigin}/authorize?${params}`);
}

export async function finishIdSignIn(api) {
  const frag = new URLSearchParams(location.hash.slice(1));
  history.replaceState(null, '', location.pathname + location.search); // drop the token and key from the address bar
  let pending = null;
  try { pending = await idbDo('readonly', s => s.get('pending')); await idbDo('readwrite', s => s.delete('pending')); } catch {}
  if (!pending || pending.nonce !== frag.get('state') || Date.now() - pending.created > PENDING_MAX_AGE_MS)
    throw new Error('That sign-in link expired or was started somewhere else. Please sign in again.');

  const [x, y] = String(frag.get('epk') || '').split('.');
  const peer = await subtle.importKey('jwk', { kty: 'EC', crv: 'P-256', x, y, ext: true }, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: peer }, pending.privateKey, 256);
  const appKey = await openBytes(await hkdfKey(shared, pending.nonce, `6j0/v1/handoff/${pending.app}`), frag.get('key'));
  const kek = await kekFromAppKey(appKey);
  appKey.fill(0);

  const res = await api('/api/id/login', { method: 'POST', body: { token: frag.get('id_token'), nonce: pending.nonce } });
  if (res.setup) return { ...(await registerAccount(api, '/api/id/register', kek, { setup: res.setup })), created: true };
  await installKeys(res.user.guid, kek, res.wrappedKey, res.chatPrivkey);
  vault.reset(res.vault);
  return res;
}

// ---------- demo mode (server DEMO=1) ----------
// No sign-in: a new account with a random key-encryption key that's thrown away (the server ignores the wrapped key).
// The keys stay in IndexedDB like after any sign-in; once they're gone, the browser starts over with a new account.
export async function createDemoAccount(api, { suite } = {}) {
  const kek = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  const res = await registerAccount(api, '/api/demo/register', kek, {}, suite);
  vault.reset({ data: null, version: 0 });
  return res;
}

// ---------- vault: your private names for yourself and your contacts ----------
// { v: 1, contacts: { [guid]: { nickname, tags: [], added, keys?: { chat, sign, inbox } } },  (keys: saved the first
//     time they're used, so the server can't swap them later)
//   posts, requests, passed: my posts (each with the guests I added myself, who aren't on Bored: guests: [{ id,
//     name }]), my requests to join (with their channel secrets), and posts I passed on (see public/mail.js)
//   prefs: { distanceUnit: 'km' | 'mi', tutorialSeen: true },  (settings from Profile; tutorialSeen once the
//     first-visit tutorial is finished or skipped)
//   moderation: { builtin, lists, reports, blocked, reported },  (my word lists, report thresholds, who I've blocked,
//     and what I reported; see public/moderation.js)
//   invites: { [inviteId]: { token, key, name } },  (my invitation links, so I can share them again; the server has
//     only hashes. name is the nickname I suggested; key decrypts the nicknames people suggest when they ask. One I
//     mailed to someone (inviteToConnect in app.js) also has direct: true, to (who it's for), and their (my nickname
//     for them))
//   deletedPlans: [channelId],  (past plans I deleted from Plans; only hidden from me)
//   deletedPosts: [pid],  (my own past posts I deleted from Posts; only hidden from me)
//   pendingNames: { [iconHash]: nickname },  (nicknames for inviters I've asked to connect with, applied once they confirm)
//   inbox: token }  (my main inbox's read token; its SHA-256 is public, see "mail" below)
const emptyVault = () => ({ v: 1, contacts: {} });

export const vault = {
  data: emptyVault(),
  version: 0,
  loaded: false,
  _sealed: null,
  reset({ data, version }) { this._sealed = data; this.version = version; this.loaded = false; },
  async load(api) {
    if (!this._sealed) { const r = await api('/api/vault'); this._sealed = r.data; this.version = r.version; }
    this.data = this._sealed ? JSON.parse(await openText(keys.vaultKey, this._sealed)) : emptyVault();
    this.data.contacts ||= {};
    this._sealed = null; this.loaded = true;
    return this.data;
  },
  // mutate(data) changes the vault in place; on a conflict with another device, re-read and re-apply.
  async update(api, mutate) {
    for (let attempt = 0; attempt < 3; attempt++) {
      mutate(this.data);
      try {
        const r = await api('/api/vault', { method: 'PUT', body: { data: await seal(keys.vaultKey, JSON.stringify(this.data)), version: this.version } });
        this.version = r.version;
        return this.data;
      } catch (e) {
        if (!/another device/.test(e.message)) throw e;
        this._sealed = null; await this.load(api);
      }
    }
    throw new Error("Couldn't save. Please try again.");
  },
};

export const hasKeys = () => Boolean(keys);

// ---------- invitations ----------
// Each invitation link carries a random AES key in its #fragment, next to the token. The fragment never reaches a
// server, so the person who opens the link can send the inviter their suggested nickname encrypted with it, and
// the server, which only stores and relays the ciphertext, can't read it.
export const newInviteKey = () => b64u.enc(crypto.getRandomValues(new Uint8Array(32)));
const inviteKey = (k) => subtle.importKey('raw', b64u.dec(k), 'AES-GCM', false, ['encrypt', 'decrypt']);
export const sealForInvite = async (k, text) => seal(await inviteKey(k), text);
export async function openForInvite(k, sealedStr) {
  try { return await openText(await inviteKey(k), sealedStr); } catch { return null; }
}
// SHA-1 of a GUID in hex: the server's `icon` for someone (see iconHash in server.js), so a GUID can be matched to an icon.
export const sha1Hex = async (s) => [...new Uint8Array(await subtle.digest('SHA-1', te.encode(s)))].map(b => b.toString(16).padStart(2, '0')).join('');

// ---------- signatures and mail ----------
// The formats are in public/envelope.js; these bind them to the signed-in account.
export const myPublicKeys = () => ({ guid: keys.guid, chat: keys.chatPub, sign: keys.signPub, inbox: keys.inboxId });
const me = () => ({ ...myPublicKeys(), chatKey: keys.chatKey, signKey: keys.signKey });
export const sign = (kind, text) => env.sign(keys.signKey, kind, text);
export const signRecord = (kind, obj) => env.signRecord(me(), kind, obj);
// identify: true says who it's from (with a signature); otherwise the recipient can't tell.
export const sealTo = (to, inboxId, msg, { identify = false } = {}) => env.sealTo(to, inboxId, msg, identify ? me() : null);
// Mail sealed to the keys this account moved from still opens with them, until the migration's deadline.
export async function openSealed(body, inboxId) {
  const opened = await env.openSealed(body, inboxId, me());
  if (opened || !keys.old) return opened;
  return env.openSealed(body, inboxId, { ...myPublicKeys(), chat: keys.old.chatPub, chatKey: keys.old.chatKey });
}
// A group chat message, signed by me (see "group chats" in public/envelope.js).
export const sealGroup = (secret, msg) => env.sealGroup(secret, keys.signKey, msg);
