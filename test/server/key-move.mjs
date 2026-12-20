// Moving an account's keys to the newest suite (docs/crypto-migration.md, 6.1), against the demo server: the move and
// its transition statement, what contacts see and check, mail sealed to old keys after a move, finishing the
// migration, and erasing old mail.
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { BASE, copyApp, client } from '../lib.mjs';
import { newChatKey, newSignKey, suiteOfKey, sameKey, WRITE } from '../../public/suites.js';
import { signTransition, checkTransition, transitionText, sealTo } from '../../public/envelope.js';

const bad = (status) => (e) => e.status === status;
const iv = 'A'.repeat(16);

// An account as it was before the move: suite 1 chat and signing keys.
async function oldAccount(name) {
  const p = await copyApp(name);
  await p.sec.createDemoAccount(p.api, { suite: 1 }); await p.sec.vault.load(p.api); await p.sec.ensureKeys(p.api, { move: false });
  return { ...p, pub: p.sec.myPublicKeys() };
}
const a = await oldAccount('move-a');
assert.equal(suiteOfKey(a.pub.chat), 1);
assert.equal(suiteOfKey(a.pub.sign), 1, 'the first signing key is in the chat key\'s suite');
assert.equal(WRITE, 2);
let mine = await a.api('/api/me/keys');
assert.equal(mine.old, null);
assert.equal(mine.migration.to, 2);
assert.ok(Date.parse(mine.migration.deadline) > Date.now() + 29 * 86400_000, 'the deadline is 30 days out');
await assert.rejects(a.api('/api/me/migrated', { method: 'POST' }), bad(400), "can't finish before moving");

// New keys, and the statement. secure.js keeps the old signing key to itself, so the old half is signed through its
// sign(); the new half here, with the new key.
const chat2 = await newChatKey(), sign2 = await newSignKey();
const old = { chat: a.pub.chat, sign: a.pub.sign }, fresh = { chat: chat2.pub, sign: sign2.pub };
const t = await signTransition(a.pub.guid, old, null, fresh, sign2.key);
t.oldSig = await a.sec.sign('transition', transitionText(a.pub.guid, old, fresh));
assert.ok(await checkTransition(a.pub.guid, t, old), 'a good statement');
const move = (m) => a.api('/api/me/keys', { method: 'PUT', body: { move: {
  chatPubkey: chat2.pub, chatPrivkey: `2.${iv}.xyz`, signPubkey: sign2.pub, signPrivkey: `2.${iv}.xyz`, transition: t, ...m } } });

// Refused: no statement, a statement not signed by the old key, keys that don't match it, and old-suite keys.
await assert.rejects(move({ transition: undefined }), bad(400), 'no statement');
await assert.rejects(move({ transition: { ...t, oldSig: t.newSig } }), bad(400), 'not signed by the old key');
const other = await newChatKey();
await assert.rejects(move({ chatPubkey: other.pub }), bad(400), "keys that aren't the statement's");
const old1 = await newChatKey(1);
await assert.rejects(move({ chatPubkey: old1.pub }), bad(400), 'a suite 1 key');
// Accepted once; a second move (another device) is a 409.
await move();
await assert.rejects(move(), bad(409), 'already moved');

mine = await a.api('/api/me/keys');
assert.ok(sameKey(mine.chatPubkey, chat2.pub) && sameKey(mine.signPubkey, sign2.pub), 'the new keys are current');
assert.ok(sameKey(mine.old.chatPubkey, old.chat) && sameKey(mine.old.signPubkey, old.sign), 'the old ones are kept');
assert.ok(mine.old.chatPrivkey && mine.old.signPrivkey, 'with their sealed private keys, for my other devices');

// A contact looks the account up: newest keys and the statement, which checks out against the keys it saved before.
const b = await copyApp('move-b');
await b.sec.createDemoAccount(b.api); await b.sec.vault.load(b.api); await b.sec.ensureKeys(b.api);
const looked = (await b.api('/api/keys', { method: 'POST', body: { guids: [a.pub.guid] } }))[a.pub.guid];
assert.ok(sameKey(looked.chat, chat2.pub) && sameKey(looked.sign, sign2.pub));
assert.ok(await checkTransition(a.pub.guid, looked.transition, old), 'checks out from the old keys');
const stranger = await newSignKey(1);
assert.equal(await checkTransition(a.pub.guid, looked.transition, { ...old, sign: stranger.pub }), false, 'not from keys I never saved');
assert.equal(await checkTransition('someone-else', looked.transition, old), false, "another account's");
assert.equal(await checkTransition(a.pub.guid, { ...looked.transition, new: { ...looked.transition.new, chat: other.pub } }, old), false, 'swapped key');

// Mail to the moved account's main inbox must be sealed to its new keys.
const inbox = a.pub.inbox;
const to1 = await sealTo(old.chat, inbox, { type: 'poke' }), to2 = await sealTo(chat2.pub, inbox, { type: 'poke' });
await assert.rejects(b.api('/api/mail', { method: 'POST', body: { inbox, body: to1.body } }), bad(409), 'sealed to the old key');
await b.api('/api/mail', { method: 'POST', body: { inbox, body: to2.body } });

// Finishing the migration.
await a.api('/api/me/migrated', { method: 'POST' });
mine = await a.api('/api/me/keys');
assert.ok(mine.migratedAt);

// Erasing old mail: only suites older than the newest, only from inboxes whose tokens I send.
const token = () => randomBytes(32).toString('base64url'), idOf = (x) => createHash('sha256').update(x).digest('base64url');
const side = token(), keep = token();
await b.api('/api/mail', { method: 'POST', body: { batch: [
  { inbox: idOf(side), body: 'aaaa.bbbb' }, { inbox: idOf(side), body: '2.cccc.dddd' }, { inbox: idOf(keep), body: 'eeee.ffff' },
] } });
const read = async (x) => (await (await fetch(BASE + '/api/mail/read', { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ inboxes: [{ token: x, after: 0 }] }) })).json()).mail[0].map(m => m.body);
assert.deepEqual(await a.api('/api/mail/erase-old', { method: 'POST', body: { tokens: [side] } }), { erased: 1 });
assert.deepEqual(await read(side), ['2.cccc.dddd']);
assert.deepEqual(await read(keep), ['eeee.ffff'], "an inbox I didn't name");
await assert.rejects(client()('/api/mail/erase-old', { method: 'POST', body: { tokens: [keep] } }), bad(401), 'needs a session');
await assert.rejects(a.api('/api/mail/erase-old', { method: 'POST', body: { tokens: [] } }), bad(400));
console.log('key move: ok');
