// The mail loop: read my inboxes, open and check what's there, and replay it with derive() (public/posts.js) into
// what the app shows. Also everything the app sends: private posts, requests to join, and messages on a request.
//
// Where things are (see "mail" in public/secure.js):
// - My main inbox: private posts shared with me (`share`, `unshare`, signed by the host), requests to join my posts
//   (`join`, anonymous), and `poke`s, which only wake up my devices (the server pushes "New activity" for main inbox
//   mail).
// - Channels: one per request to join. Both sides read both of a channel's inboxes, so either side's devices see
//   the whole conversation. The person who asked keeps the channel secret in their vault (requests); the host gets
//   it again from the join in their main inbox.
// - Group chats: one per plan (see "Group chats" in public/posts.js), each in its own inbox. The host keeps the
//   secrets it made for each post in its vault (posts[pid].groups); everyone else gets them on their channel.
// - My own posts are in my vault (posts), with who each is shared with.
// - Public posts are signed records the server keeps (/api/public). Everyone reads them, guests too, and checks
//   each signature here. Requests to join them go to the host's main inbox like any other.
//
// Vault entries (public/secure.js has the rest):
//   posts:    { [pid]: { record, audience: { groups, contacts }, sharedWith: [guid], sharedKeys: { guid: keyId },
//             groups: [{ secret, members, weak? }] } } posts I host (sharedKeys: the chat key each share was sealed
//             to; groups: the secrets of its group chat, oldest first; members as cleanMembers lists them)
//   requests: { [channel secret]: { pid, join, reply: { chat, inbox }, at } }            my requests to join
//   passed:   [pid]                                                                     posts I swiped no on
//   passedAt: { [pid]: ms }                                    when, for the discard pile's order (older ones lack it)
//   deleted:  [pid]                                   passes I deleted from the discard pile (a subset of passed)
//   invitesSeen: [token]                         invitations to connect sent to me that I've answered (newest last)
//   invitesDeclined: { [token]: { token, key, name, at } }       the ones I said no to, for Confirm's discard pile
//   contacts[guid].keys: { chat, sign, inbox }  a contact's keys, saved the first time they're used (so the server
//                                               can't swap them later), and replaced only by a transition statement
//                                               signed with them (see "Moving to a new suite" below)
//   contacts[guid].keysChanged: true     their keys changed without one: they have to be invited again
//   requests[ch].movedFrom / .movedTo    a request moved to a new channel, and the one it moved from (until erased)
//   migration: { inboxErased }                   whether this account's move to a new suite erased its old mail
//   keptInvites, keptShares: { [token or pid]: ... }   main inbox mail from before the move, kept past erasing it
import {
  vault, hasKeys, myPublicKeys, signRecord, openRecord, sealTo, openSealed, channelOf, sealChannel, openChannel, inboxIdOf,
  sign, verify, b64u, helloText, groupOf, sealGroup, openGroup, newGroupSecret,
  migrationState, markMigrated, secretSuite, secretHash, moveProof, checkMoveProof, checkTransition,
} from './secure.js';
import { sameKey, keyId, keysFingerprint, suiteOfKey } from './suites.js';
import { derive, nextMessage, orderChannel, replayChannel, cleanMembers, fullMembers, LIVE, cleanGuests, guestsFor, MAX_GUEST_NAME } from './posts.js';
import { changedFields } from './postfields.js';
import { wallNow } from './when.js';

let api = null;
export const initMail = (apiFn) => { api = apiFn; };

const randomId = () => b64u.enc(crypto.getRandomValues(new Uint8Array(16)));
const MAIL_BATCH = 100, MAX_PASSED = 1000;

// What's been read so far, in memory. Cleared on sign-out (resetMail).
let box;
export function resetMail() {
  box = {
    cursors: new Map(),      // inbox token → last mail ID read
    posts: [],               // derive() posts entries from my main inbox
    channels: new Map(),     // channel secret → { id, role, opened, messages: Map(id → message) }
    helloChecked: new Map(), // message id → verified hello fields, or null if it didn't check out
    publicSeq: 0,            // where the last public post read stopped
    publicPosts: [],         // derive() posts entries for public posts
    publicAsked: new Set(),  // pids of public posts asked for by ID (ones I've asked to join)
    publicChecked: new Map(),// record signature → the post, or null if it didn't check out
    invites: new Map(),      // invitations to connect mailed to me: token → { token, key, name }
    groupMail: new Map(),    // group secret → Map(id → message), signatures checked
    groupUnchecked: [],      // [{ secret, msg, check }] group messages from someone not (yet) in the group's members
    roster: new Map(),       // group secret → Map(guid → [{ guid, chat, sign, inbox }]) keys from roster messages
    keysRefreshed: new Map(),// GUID → when their saved keys from an older suite were last checked with the server
    prevKeys: new Map(),     // GUID → { chat, sign } the keys someone moved from (checked), for their older hellos
    keysTried: new Set(),    // "GUID signing-key-ID" a sender showed up with, that made me check their keys again
  };
  view = null;
  pastRead = null;
}
let view = null, pastRead = null;
resetMail();
export const mailView = () => view;

// ---------- reading ----------

// POST /api/mail/read without cookies, so reads can't be tied to my session.
async function readInboxes(tokens) {
  const res = await fetch('/api/mail/read', {
    method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ inboxes: tokens.map(token => ({ token, after: box.cursors.get(token) || 0 })) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Couldn't check for new messages");
  tokens.forEach((t, i) => { const rows = data.mail[i]; if (rows.length) box.cursors.set(t, rows[rows.length - 1].id); });
  return { mail: data.mail, more: data.more };
}

function addChannel(id, role, opened, first) {
  if (!box.channels.has(id)) box.channels.set(id, { id, role, opened, messages: new Map() });
  const c = box.channels.get(id);
  if (first) c.messages.set(first.id, first);
  return c;
}

// A contact's keys: saved ones first, otherwise asked from the server and saved (first use wins). The app calls it
// as contactKeys when someone becomes a contact, so their posts are recognized as theirs (hostContact) right away.
// During a migration, saved keys from an older suite are checked with the server (at most once a minute): new keys replace
// them only with a transition statement their old signing key signed (6.2 in docs/crypto-migration.md); otherwise the
// contact is marked keysChanged and left out, since mail sealed to their old keys would be refused.
const staleKeys = (k) => { const m = migrationState(); return Boolean(m && k && suiteOfKey(k.chat) < m.to); };
const REFRESH_MS = 60_000;
const refreshedLately = (g) => Date.now() - (box.keysRefreshed.get(g) || 0) < REFRESH_MS;
// Whether sender's keys are the ones saved for guid, after checking with the server if they could have moved since
// (once for each signing key someone shows up with).
async function senderMatches(guid, sender) {
  if (knownKeysMatch(guid, sender)) return true;
  const tried = `${guid} ${keyId(sender.sign)}`;
  if (!staleKeys(vault.data.contacts[guid]?.keys) || box.keysTried.has(tried)) return false;
  box.keysTried.add(tried);
  await keysFor([guid], { force: true });
  return knownKeysMatch(guid, sender);
}
// force: check saved keys from an older suite even if they were checked lately.
export async function keysFor(guids, { force = false } = {}) {
  const out = {}, missing = [];
  for (const g of new Set(guids)) {
    const k = vault.data.contacts[g]?.keys;
    if (k && !(staleKeys(k) && (force || !refreshedLately(g)))) { if (!vault.data.contacts[g].keysChanged) out[g] = k; }
    else missing.push(g);
  }
  const got = {};
  for (let i = 0; i < missing.length; i += 200) Object.assign(got, await api('/api/keys', { method: 'POST', body: { guids: missing.slice(i, i + 200) } }));
  const save = {}, changed = [];
  for (const [g, { transition, ...cur }] of Object.entries(got)) {
    box.keysRefreshed.set(g, Date.now());
    const saved = vault.data.contacts[g]?.keys;
    if (saved && sameKey(saved.chat, cur.chat) && sameKey(saved.sign, cur.sign)) { if (!vault.data.contacts[g].keysChanged) out[g] = saved; continue; }
    if (saved && !(await checkTransition(g, transition, saved))) { changed.push(g); continue; }
    if (saved) box.prevKeys.set(g, { chat: saved.chat, sign: saved.sign });
    else if (transition && await checkTransition(g, transition, transition.old)) box.prevKeys.set(g, transition.old);
    out[g] = cur;
    if (vault.data.contacts[g]) save[g] = cur;
  }
  if (Object.keys(save).length || changed.length) await vault.update(api, (d) => {
    for (const [g, k] of Object.entries(save)) {
      const c = d.contacts[g];
      if (c && (!c.keys || staleKeys(c.keys))) { c.keys = k; delete c.keysChanged; }
    }
    for (const g of changed) if (d.contacts[g]) d.contacts[g].keysChanged = true;
  });
  return out;
}
// A sender is who they say if their keys match the ones saved for them (or there are none saved yet).
const knownKeysMatch = (guid, sender) => {
  const k = vault.data.contacts[guid]?.keys;
  return !k || (sameKey(k.sign, sender.sign) && sameKey(k.chat, sender.chat));
};

async function readMainInbox(rows) {
  const me = myPublicKeys();
  for (const row of rows) {
    const opened = await openSealed(row.body, me.inbox);
    if (!opened) continue;
    const { msg, sender, channel } = opened;
    if ((msg.type === 'share' || msg.type === 'unshare') && sender && await senderMatches(sender.guid, sender)) {
      if (msg.type === 'unshare') { box.posts.push({ unshare: { pid: String(msg.pid), v: Number(msg.v) }, signer: sender.sign }); continue; }
      const post = await openRecord('post', msg.record, sender.sign);
      if (post?.kind === 'private') box.posts.push({ post, signer: sender.sign, shared: true, host: sender.guid, record: msg.record });
    } else if (msg.type === 'invite' && [msg.token, msg.key].every(x => typeof x === 'string' && /^[A-Za-z0-9_-]{20,64}$/.test(x))) {
      // An invitation to connect, sent straight to me instead of shared as a link (see sendInvite). Anonymous: who it's
      // from shows only as their icon, from the server, and the name they suggest for themselves.
      box.invites.set(msg.token, { token: msg.token, key: msg.key, name: String(msg.name || '').slice(0, 60), at: Number(msg.at) || 0 });
    } else if (msg.type === 'join' && vault.data.posts?.[msg.pid]) {
      // A join says who it's from only when the person asking has me as a contact (see requestJoin). I show who it
      // is only if they're in my contacts too, with the keys I saved for them; otherwise it's anonymous like any other.
      const from = sender && vault.data.contacts[sender.guid] && await senderMatches(sender.guid, sender) ? sender.guid : null;
      if (msg.moved) { await addMovedJoin(row, msg, channel, from); continue; }
      const c = addChannel(channel, 'host', row.id, msg);
      c.from = from;
    }
  }
}


// A request moved to a new channel (6.4 in docs/crypto-migration.md): it counts only if it proves it's from whoever is
// on one of my channels for the same post, and it keeps that request's place in line.
async function addMovedJoin(row, msg, channel, from) {
  if (box.channels.has(channel)) return;
  for (const c of box.channels.values()) {
    if (c.role !== 'host' || c.movedTo || [...c.messages.values()][0]?.pid !== msg.pid) continue;
    c.hash ||= await secretHash(c.id);
    if (c.hash !== msg.moved.of || !(await checkMoveProof(c.id, myPublicKeys().chat, msg.id, msg.moved))) continue;
    const n = addChannel(channel, 'host', c.opened, msg);
    n.from = from || c.from || null; n.movedFrom = c.id; c.movedTo = channel;
    return;
  }
}

// Hellos say who someone is: check the signature with the keys saved for (or the server has for) that GUID, and
// hand derive() those keys. A hello that doesn't check out is dropped. One signed with keys they've since moved from
// (checked with their transition statement) still counts, as them with their new keys.
async function checkHellos() {
  for (const c of box.channels.values()) {
    for (const [id, m] of c.messages) {
      if (m.type !== 'hello') continue;
      if (!box.helloChecked.has(id)) {
        let ok = null;
        try {
          const text = await helloText(c.id, m.guid);
          const check = async (keys, prev = box.prevKeys.get(m.guid)) =>
            Boolean(keys && (await verify(keys.sign, 'hello', text, m.sig) || (prev && await verify(prev.sign, 'hello', text, m.sig))));
          let keys = (await keysFor([String(m.guid)]))[m.guid];
          // Saved keys from an older suite may be out of date: someone who moved since signs with their new key.
          if (!(await check(keys)) && staleKeys(vault.data.contacts[m.guid]?.keys)) keys = (await keysFor([String(m.guid)], { force: true }))[m.guid];
          if (await check(keys)) ok = { guid: m.guid, chat: keys.chat, sign: keys.sign, inbox: keys.inbox };
        } catch {}
        box.helloChecked.set(id, ok);
      }
      const ok = box.helloChecked.get(id);
      if (ok) Object.assign(m, ok); else c.messages.delete(id);
    }
  }
}

// Keys seen for a group's members (roster messages, older `group` messages that listed keys, and hellos), to match
// against the fingerprints in its member list.
function addRoster(secret, people) {
  if (!box.roster.has(secret)) box.roster.set(secret, new Map());
  const r = box.roster.get(secret);
  for (const p of fullMembers(people)) {
    const seen = r.get(p.guid) || [];
    if (seen.length < 4 && !seen.some(x => sameKey(x.chat, p.chat) && sameKey(x.sign, p.sign))) r.set(p.guid, [...seen, p]);
  }
}
// A member's keys: the ones that match their fingerprint, from my contacts' saved keys, the group's roster, or hellos
// on my channels. null if none do yet.
function memberKeys(secret, m) {
  const saved = vault.data.contacts?.[m.guid]?.keys;
  const hellos = [...box.channels.values()].flatMap(c => [...c.messages.values()].filter(x => x.type === 'hello' && x.guid === m.guid && x.sign));
  const found = [saved, ...(box.roster.get(secret)?.get(m.guid) || []), ...hellos]
    .find(k => k && keysFingerprint(k.chat, k.sign) === m.fp);
  return found ? { guid: m.guid, chat: found.chat, sign: found.sign, inbox: m.inbox || found.inbox || null } : null;
}
// Every group chat secret I know, with its newest members: the ones I made for my posts, and the ones hosts sent me
// on my channels. Map secret → Map(GUID → { guid, chat, sign, inbox }), for the members whose keys I have.
function knownGroups() {
  const out = new Map();
  const add = (secret, members) => {
    addRoster(secret, members); // older group messages listed keys
    const m = new Map();
    for (const p of cleanMembers(members)) { const k = memberKeys(secret, p); if (k) m.set(p.guid, k); }
    out.set(secret, m);
  };
  for (const p of Object.values(vault.data.posts || {})) for (const g of p.groups || []) add(g.secret, g.members);
  for (const c of box.channels.values()) {
    if (c.role !== 'attendee') continue;
    for (const m of orderChannel([...c.messages.values()]).ordered) if (m.type === 'group' && typeof m.secret === 'string') add(m.secret, m.members);
  }
  return out;
}
// Group messages are kept once their signature checks out with their sender's keys: a contact's saved ones, else the
// ones in the group's members. One from someone who isn't in the members yet (the host hasn't sent the newest list)
// waits for a later read; one that doesn't check out is dropped.
async function checkGroupMail(fresh) {
  const groups = knownGroups(), todo = [...box.groupUnchecked, ...fresh];
  box.groupUnchecked = [];
  for (const x of todo) {
    const k = vault.data.contacts[x.msg.guid]?.keys || groups.get(x.secret)?.get(x.msg.guid);
    if (!k) { if (box.groupUnchecked.length < 500) box.groupUnchecked.push(x); continue; }
    if (!await x.check(k.sign)) continue;
    if (!box.groupMail.has(x.secret)) box.groupMail.set(x.secret, new Map());
    box.groupMail.get(x.secret).set(x.msg.id, x.msg);
  }
}

// Read everything new and replay it. One at a time: a call while one is running waits for it and gets its result.
let loading = null;
export function loadMail({ act = true } = {}) {
  loading ||= (async () => {
    try { await read(); view = replay(); if (act && hasKeys() && await act_()) view = replay(); }
    finally { loading = null; }
    return view;
  })();
  return loading;
}

// A public post's signed record, checked once (by its signature) and added to what derive() sees.
async function addPublic(record) {
  if (box.publicChecked.has(record.sig)) return;
  const post = await openRecord('post', record);
  box.publicChecked.set(record.sig, post?.kind === 'public' ? post : null);
  if (post?.kind === 'public') box.publicPosts.push({ post, signer: record.signer });
}

// Recently ended public posts, for Discover's "Past events" filter: the first read only has live ones. Read once per
// sign-in (later reads bring posts that end after that); the view's past list has them after, along with the
// private posts shared with me that have ended.
export function loadPast() {
  pastRead ||= (async () => {
    const res = await fetch('/api/public/past', { method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Couldn't load past events");
    for (const record of data.posts || []) await addPublic(record);
    view = replay();
  })().catch((e) => { pastRead = null; throw e; });
  return pastRead;
}

// Public posts that changed since the last read, plus the ones I've asked to join (which may have ended).
async function readPublic() {
  const pids = hasKeys() ? Object.values(vault.data.requests || {}).map(r => r.pid).filter(p => !box.publicAsked.has(p)) : [];
  for (let page = 0; page < 20; page++) {
    const res = await fetch('/api/public/read', {
      method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ after: box.publicSeq, pids: page ? [] : pids }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || "Couldn't load public posts");
    pids.forEach(p => box.publicAsked.add(p));
    for (const record of data.posts || []) await addPublic(record);
    box.publicSeq = Math.max(box.publicSeq, Number(data.seq) || 0);
    if (!data.more) break;
  }
}

async function read() {
  await readPublic();
  if (!hasKeys()) return;
  const me = myPublicKeys();
  if (!me.inbox || !vault.data.inbox) return;
  for (const [ch, r] of Object.entries(vault.data.requests || {})) {
    const c = addChannel(ch, 'attendee', r.at || 0, r.join);
    if (r.movedFrom) c.movedFrom = r.movedFrom;
    if (r.movedTo) c.movedTo = r.movedTo;
  }
  // Contacts' keys from an older suite, checked with the server before their mail is (see keysFor).
  const stale = Object.keys(vault.data.contacts).filter(g => staleKeys(vault.data.contacts[g].keys) && !refreshedLately(g));
  if (stale.length) await keysFor(stale);
  await readKept();
  // Main inbox first (it can bring new channels), then every channel's two inboxes (which can bring group chats),
  // then every group chat's inbox, until nothing new.
  const fresh = [];
  for (let round = 0; round < 10; round++) {
    const chans = [...box.channels.values()], secrets = [...knownGroups().keys()];
    const tokens = [vault.data.inbox];
    for (const c of chans) { const x = await channelOf(c.id); tokens.push(x.openerInbox, x.recipientInbox); }
    for (const sec of secrets) tokens.push((await groupOf(sec)).inbox);
    const before = box.channels.size;
    const { mail, more } = await readInboxes(tokens);
    await readMainInbox(mail[0]);
    for (let i = 0; i < chans.length; i++) {
      for (const row of [...mail[1 + 2 * i], ...mail[2 + 2 * i]]) {
        const m = await openChannel(chans[i].id, row.body);
        if (m && typeof m.id === 'string' && !chans[i].messages.has(m.id)) chans[i].messages.set(m.id, m);
      }
    }
    for (let i = 0; i < secrets.length; i++) {
      for (const row of mail[1 + 2 * chans.length + i]) {
        const opened = await openGroup(secrets[i], row.body);
        // A roster's keys count only where they match a member's fingerprint, so it needs no signature check.
        if (opened?.msg.type === 'roster') addRoster(secrets[i], opened.msg.members);
        else if (opened && !box.groupMail.get(secrets[i])?.has(opened.msg.id)) fresh.push({ secret: secrets[i], ...opened });
      }
    }
    if (!more && box.channels.size === before && knownGroups().size === secrets.length) break;
  }
  await checkHellos();
  await checkGroupMail(fresh);
}

function myPostEntries() {
  if (!hasKeys()) return [];
  const me = myPublicKeys();
  return Object.values(vault.data.posts || {}).map(p => {
    try { return { post: JSON.parse(p.record.body), signer: me.sign }; } catch { return null; }
  }).filter(Boolean);
}

// Of a request and the channel it moved to, the one that's caught up: the new one once it's past pending (the host
// carried the answer over) or the old one is pending too; until then the old one.
const statusOf = (c) => replayChannel([...c.messages.values()])?.status ?? null;
const caughtUp = (n, old) => statusOf(n) !== 'pending' || statusOf(old) === 'pending';
function visibleChannels() {
  const hide = new Set();
  for (const c of box.channels.values()) {
    const old = c.movedFrom && box.channels.get(c.movedFrom);
    if (old) hide.add(caughtUp(c, old) ? old.id : c.id);
  }
  return [...box.channels.values()].filter(c => !hide.has(c.id));
}

// Mine first, then shares, then public posts: the first signer seen for a pid owns it, so a public post can't take
// over the ID of a post someone shared with me. This is also the deck's order: shares, then public posts, the most
// recently published or changed first.
function replay() {
  return derive({
    me: hasKeys() ? myPublicKeys() : null,
    posts: [...myPostEntries(), ...box.posts, ...box.publicPosts.toReversed()],
    channels: visibleChannels().map(c => ({ ...c, messages: [...c.messages.values()] })),
    passed: hasKeys() ? vault.data.passed || [] : [],
    passedAt: hasKeys() ? vault.data.passedAt || {} : {},
    deleted: hasKeys() ? vault.data.deleted || [] : [],
    hostGuests: hasKeys() ? Object.fromEntries(Object.entries(vault.data.posts || {}).map(([pid, p]) => [pid, (p.guests || []).length])) : {},
    groups: hasKeys() ? Object.fromEntries(Object.entries(vault.data.posts || {}).map(([pid, p]) => [pid, p.groups || []])) : {},
    groupMail: Object.fromEntries([...box.groupMail].map(([sec, m]) => [sec, [...m.values()]])),
    now: wallNow(),
  });
}

// What happens on its own after reading: say hello after a match, add the other person to contacts, and (as host)
// move people off the waitlist, keep each post's status right, and post each series' next date. True if anything was
// sent.
async function act_() {
  let sent = false;
  try { sent = await migrateStep(); } catch (e) { console.warn('migration', e); }
  if (sent) view = replay();
  // Matching doesn't make people contacts: both have to say yes to an invitation to connect (see inviteToConnect in
  // app.js). The hellos only tell each side who the other is, for the chat.
  const hellos = [];
  const each = (r, role) => {
    if ((r.status === 'accepted' || r.status === 'attended') && !r.hello[role]) hellos.push(r.id);
  };
  view.requests.forEach(r => each(r, 'attendee'));
  view.hosting.forEach(h => h.requests.forEach(r => each(r, 'host')));
  const me = myPublicKeys();
  for (const ch of hellos) {
    try { await sendOn(ch, { type: 'hello', guid: me.guid, sig: await sign('hello', await helloText(ch, me.guid)) }, { poke: false }); sent = true; }
    catch (e) { console.warn('hello', e); }
  }
  for (const t of view.todo) {
    try {
      if (t.type === 'promote') await sendOn(t.ch, { type: 'answer', status: 'accepted' });
      else if (t.type === 'status') await setPostStatus(t.pid, t.status);
      else if (t.type === 'happened') await sendOn(t.ch, { type: 'happened' });
      else if (t.type === 'next') await postNext(t);
      else if (t.type === 'group') await sendGroupSecret(t);
      sent = true;
    } catch (e) { console.warn('todo', e); }
  }
  return sent;
}

// ---------- moving to a new suite ----------
// docs/crypto-migration.md, section 6. secure.js has already moved this account's keys (6.1) when there's a migration;
// this does the rest, a step at a time after each read, so a tab closed partway picks up on the next visit:
// - 6.3: my live posts, signed again with my new key; private ones shared again with people who've moved too.
// - 6.4: my requests on live posts move to a new channel once their host has moved; as host, I carry the answer over
//   to the new channel, and once it's caught up the person who asked erases the old one.
// - 6.5: invitations and shares in my main inbox from before the move are kept in the vault; once no request to my
//   live posts is waiting to move, the old main inbox mail is erased. Then the server is told I've finished.
const MOVABLE = ['pending', 'waitlisted', 'accepted'];

// Mail from before the move that's kept in the vault: unanswered invitations, and shares from contacts who haven't moved
// yet (once they have, they share their posts again, and the kept copy no longer matches their keys).
async function readKept() {
  for (const i of Object.values(vault.data.keptInvites || {})) if (!box.invites.has(i.token)) box.invites.set(i.token, i);
  for (const k of Object.values(vault.data.keptShares || {})) {
    const keys = vault.data.contacts[k.host]?.keys;
    if (!keys || box.posts.some(e => e.record?.sig === k.record.sig)) continue;
    const post = await openRecord('post', k.record, keys.sign);
    if (post?.kind === 'private') box.posts.push({ post, signer: keys.sign, shared: true, host: k.host, record: k.record });
  }
}

async function migrateStep() {
  const m = migrationState();
  if (!m || !hasKeys()) return false;
  const me = myPublicKeys();
  if (suiteOfKey(me.chat) < m.to) return false; // the keys haven't moved (secure.js does that first)
  if (m.past) await forgetRetired(m);
  let sent = false;
  // 6.3: my live posts.
  for (const [pid, p] of Object.entries(vault.data.posts || {})) {
    let post; try { post = JSON.parse(p.record.body); } catch { continue; }
    if (!LIVE.includes(post.status)) continue;
    if (!sameKey(p.record.signer, me.sign)) { await savePost({ pid, fields: {}, audience: p.audience, guids: p.sharedWith || [] }); sent = true; }
    else if (post.kind === 'private' && await shareAgain(pid)) sent = true;
  }
  // 6.4: my requests, and requests to my posts.
  for (const [ch, r] of Object.entries(vault.data.requests || {})) {
    if (r.movedTo || r.movedFrom || secretSuite(ch) >= m.to) continue;
    const post = view.posts.get(r.pid), req = view.requests.find(x => x.id === ch);
    if (!post || !LIVE.includes(post.status) || suiteOfKey(post.reply?.chat) < m.to || !MOVABLE.includes(req?.status)) continue;
    await moveRequest(ch, r, post, req); sent = true;
  }
  for (const [ch, r] of Object.entries(vault.data.requests || {})) {
    const n = r.movedTo && box.channels.get(r.movedTo), old = box.channels.get(ch);
    if (n && old && caughtUp(n, old)) { await eraseMovedChannel(ch, r.movedTo); sent = true; }
  }
  for (const c of [...box.channels.values()]) {
    const old = c.role === 'host' && c.movedFrom && box.channels.get(c.movedFrom);
    const was = old && statusOf(old);
    if (old && statusOf(c) === 'pending' && (was === 'accepted' || was === 'waitlisted')) { await sendOn(c.id, { type: 'answer', status: was }, { poke: false }); sent = true; }
  }
  // 6.5: my main inbox.
  if (!m.migratedAt) {
    await vault.update(api, (d) => {
      const seen = new Set(d.invitesSeen || []);
      d.keptInvites ||= {};
      for (const i of box.invites.values()) if (!seen.has(i.token)) d.keptInvites[i.token] = i;
      d.keptShares ||= {};
      for (const e of box.posts) {
        if (e.record && e.host && LIVE.includes(e.post.status) && staleKeys(d.contacts[e.host]?.keys) && sameKey(d.contacts[e.host].keys.sign, e.signer))
          d.keptShares[e.post.pid] = { record: e.record, host: e.host };
      }
    });
    await markMigrated(api);
  }
  if (!vault.data.migration?.inboxErased) {
    const waiting = [...box.channels.values()].some(c => c.role === 'host' && !c.movedTo && secretSuite(c.id) < m.to &&
      MOVABLE.includes(statusOf(c)) && LIVE.includes(view.posts.get([...c.messages.values()][0]?.pid)?.status));
    if (!waiting) {
      await api('/api/mail/erase-old', { method: 'POST', body: { tokens: [vault.data.inbox] } });
      await vault.update(api, (d) => { d.migration = { ...d.migration, inboxErased: true }; });
    }
  }
  return sent;
}

// Share a private post of mine again, as it is, with the people it's shared with who've moved to the new suite since
// it was last shared with them (their chat key isn't the one in sharedKeys). True if any were.
async function shareAgain(pid) {
  const p = vault.data.posts[pid], guids = p.sharedWith || [], keys = await keysFor(guids), m = migrationState();
  const moved = guids.filter(g => keys[g] && suiteOfKey(keys[g].chat) >= m.to && p.sharedKeys?.[g] !== keyId(keys[g].chat));
  if (!moved.length) return false;
  const items = [];
  for (const g of moved) items.push({ inbox: keys[g].inbox, body: (await sealTo(keys[g].chat, keys[g].inbox, { type: 'share', record: p.record }, { identify: true })).body });
  await postMail(items);
  await vault.update(api, (d) => {
    const q = d.posts[pid];
    if (q) q.sharedKeys = { ...q.sharedKeys, ...Object.fromEntries(moved.map(g => [g, keyId(keys[g].chat)])) };
  });
  return true;
}

// After the deadline (release C in docs/crypto-migration.md) the server has deleted everything in older suites: forget
// requests whose channel was in one (nothing is left on it, and the host no longer has them), and kept shares (their
// hosts never moved). Kept invitations stay: they're only tokens.
async function forgetRetired(m) {
  const gone = Object.keys(vault.data.requests || {}).filter(ch => secretSuite(ch) < m.to);
  if (!gone.length && !vault.data.keptShares) return;
  await vault.update(api, (d) => {
    for (const ch of gone) delete d.requests[ch];
    for (const r of Object.values(d.requests || {})) if (gone.includes(r.movedFrom)) delete r.movedFrom;
    delete d.keptShares;
  });
  for (const ch of gone) box.channels.delete(ch);
  for (const c of box.channels.values()) if (gone.includes(c.movedFrom)) delete c.movedFrom;
}

// Move one of my requests to a new channel to its host's new keys: a join like the first, as it stands now, with
// proof I'm on the old channel. The new channel goes into my vault first, next to the old one.
async function moveRequest(ch, r, post, req) {
  const join = nextMessage([], 'attendee', { type: 'join', pid: r.pid, note: req.note || '',
    ...(Number.isInteger(req.interest) ? { interest: req.interest } : {}), ...(req.guests?.length ? { guests: req.guests } : {}) });
  join.moved = await moveProof(ch, post.reply.chat, join.id);
  const { body, channel } = await sealTo(post.reply.chat, post.reply.inbox, join, { identify: Boolean(hostContact(post)) });
  await vault.update(api, (d) => {
    d.requests[channel] = { pid: r.pid, join, reply: post.reply, at: r.at, movedFrom: ch };
    if (d.requests[ch]) d.requests[ch].movedTo = channel;
  });
  try { await postMail([{ inbox: post.reply.inbox, body }]); }
  catch (e) {
    await vault.update(api, (d) => { delete d.requests[channel]; if (d.requests[ch]) delete d.requests[ch].movedTo; }).catch(() => {});
    throw e;
  }
  const c = addChannel(channel, 'attendee', r.at, join);
  c.movedFrom = ch;
  box.channels.get(ch).movedTo = channel;
}

// A request's old channel, once the new one has caught up: erase what's in its two inboxes, and forget it.
async function eraseMovedChannel(ch, to) {
  const x = await channelOf(ch);
  await api('/api/mail/erase-old', { method: 'POST', body: { tokens: [x.openerInbox, x.recipientInbox] } });
  await vault.update(api, (d) => { delete d.requests[ch]; if (d.requests[to]) delete d.requests[to].movedFrom; });
  box.channels.delete(ch);
  const n = box.channels.get(to);
  if (n) delete n.movedFrom;
}

// ---------- sending ----------

async function postMail(items) {
  for (let i = 0; i < items.length; i += MAIL_BATCH) await api('/api/mail', { method: 'POST', body: { batch: items.slice(i, i + MAIL_BATCH) } });
}

// Wake up other people's devices: [{ chat, inbox }]. Best effort, after what they're woken up for has gone out: the
// server refuses a poke sealed to keys its reader has moved on from, and that mustn't stop the message itself.
async function sendPokes(peers) {
  const items = [];
  for (const p of peers) { try { items.push({ inbox: p.inbox, body: (await sealTo(p.chat, p.inbox, { type: 'poke' })).body }); } catch {} }
  if (!items.length) return;
  try { await postMail(items); }
  catch (e) { if (e.status !== 409) throw e; for (const it of items) await postMail([it]).catch(() => {}); }
}

// The other side of a channel, for pokes: the host (from the post I asked to join) or, once they've said hello, the
// attendee.
function peerOf(ch) {
  const c = box.channels.get(ch);
  if (c?.role === 'attendee') return vault.data.requests?.[ch]?.reply || null;
  const hello = [...(c?.messages.values() || [])].find(m => m.type === 'hello' && m.role === 'attendee' && m.inbox);
  return hello ? { chat: hello.chat, inbox: hello.inbox } : null;
}

// The inboxes I write to, as read tokens: my main inbox and my side of every channel I'm on (the attendee writes to
// the recipient inbox, the host to the opener inbox, as in sendOn). Only for deleting my account, which erases them.
export async function myInboxTokens() {
  const out = vault.data.inbox ? [vault.data.inbox] : [];
  for (const c of box.channels.values()) {
    const x = await channelOf(c.id);
    out.push(c.role === 'attendee' ? x.recipientInbox : x.openerInbox);
  }
  return out;
}

// Send a message on a channel, as whichever side I am on it. poke: also wake up the other side's devices.
export async function sendOn(ch, fields, { poke = true } = {}) {
  const c = box.channels.get(ch);
  if (!c) throw new Error('That request is gone. Try reloading.');
  const msg = nextMessage([...c.messages.values()], c.role, fields);
  const x = await channelOf(ch);
  await postMail([{ inbox: await inboxIdOf(c.role === 'attendee' ? x.recipientInbox : x.openerInbox), body: await sealChannel(ch, msg) }]);
  const peer = poke && peerOf(ch);
  if (peer) await sendPokes([peer]);
  // My own hello is already checked: give it my keys, like checkHellos does for the ones read back.
  if (msg.type === 'hello') { const me = myPublicKeys(); box.helloChecked.set(msg.id, { guid: me.guid, chat: me.chat, sign: me.sign, inbox: me.inbox }); }
  c.messages.set(msg.id, { ...msg, ...(box.helloChecked.get(msg.id) || {}) });
  view = replay();
  return msg;
}

// A post's group chat, as its host (see planGroup in public/posts.js): a new secret, or new members for the current
// one. The keys of anyone new go to the group's roster first, then the secret into my vault, then it's sent to the
// channels that need it. (A roster posted twice, after a failure, does no harm.)
const ROSTER_CHUNK = 6; // suite 2 keys are about 5 KB a person: a roster message stays under the server's mail limit
async function postRoster(secret, people) {
  const me = myPublicKeys(), items = [];
  const inbox = await inboxIdOf((await groupOf(secret)).inbox);
  for (let i = 0; i < people.length; i += ROSTER_CHUNK) {
    const msg = { type: 'roster', guid: me.guid, id: randomId(), at: Date.now(), members: people.slice(i, i + ROSTER_CHUNK) };
    items.push({ inbox, body: await sealGroup(secret, msg) });
  }
  if (items.length) await postMail(items);
  addRoster(secret, people);
}
// A secret sent over a channel in an older suite than its own is weak: planGroup replaces it once nobody needs that.
async function sendGroupSecret({ pid, rekey, members, roster = [], chs }) {
  const p = vault.data.posts?.[pid];
  if (!p) return;
  const cur = p.groups?.[p.groups.length - 1];
  const secret = rekey || !cur ? newGroupSecret() : cur.secret;
  const had = new Set(secret === cur?.secret ? cleanMembers(cur.members).map(m => `${m.guid} ${m.fp}`) : []);
  const fresh = roster.filter(x => !had.has(`${x.guid} ${keysFingerprint(x.chat, x.sign)}`));
  await postRoster(secret, fresh);
  const weak = chs.some(ch => secretSuite(ch) < secretSuite(secret));
  let saved = false;
  await vault.update(api, (d) => {
    const q = d.posts?.[pid];
    if (!q) return;
    q.groups ||= [];
    const last = q.groups[q.groups.length - 1];
    if (last?.secret === secret) { last.members = members; if (weak) last.weak = true; }
    else if (secret !== cur?.secret && last?.secret === cur?.secret) q.groups.push({ secret, members, ...(weak ? { weak } : {}) });
    else return; // another of my devices changed it meanwhile: the next replay plans again
    saved = true;
  });
  if (!saved) return;
  for (const ch of chs) await sendOn(ch, { type: 'group', secret, members }, { poke: false });
}

// Send a message to a plan's group chat (see "Group chats" in public/posts.js): { type: 'chat', text },
// { type: 'edit', of, text }, or { type: 'delete', of }. group is the plan's newest { secret, members }. Everyone
// else in it gets a poke.
export async function sendGroup(group, fields) {
  if (!group?.secret) throw new Error("The chat isn't ready yet. Try again in a moment.");
  const me = myPublicKeys();
  const msg = { ...fields, guid: me.guid, id: randomId(), at: Date.now() };
  await postMail([{ inbox: await inboxIdOf((await groupOf(group.secret)).inbox), body: await sealGroup(group.secret, msg) }]);
  const peers = [];
  for (const p of cleanMembers(group.members)) {
    const k = p.guid !== me.guid && p.inbox && memberKeys(group.secret, p);
    if (k) peers.push({ chat: k.chat, inbox: p.inbox });
  }
  await sendPokes(peers);
  if (!box.groupMail.has(group.secret)) box.groupMail.set(group.secret, new Map());
  box.groupMail.get(group.secret).set(msg.id, msg);
  view = replay();
  return msg;
}

// Where to reach someone in one of my plans' group chats: { chat, inbox } from the keys matched to its member lists
// (never asked of the server, which would tell it who's in a plan together), or null.
export function groupReach(guid) {
  for (const members of knownGroups().values()) { const k = members.get(guid); if (k?.chat && k.inbox) return { chat: k.chat, inbox: k.inbox }; }
  return null;
}

// The host of a post, if they're one of my contacts: who shared it with me, or the contact whose signing key signed
// it (for a public post). Otherwise null.
export function hostContact(post) {
  const contacts = hasKeys() ? vault.data.contacts : {};
  if (post?.host && contacts[post.host]) return post.host;
  const k = post?.signer;
  return (k && Object.keys(contacts).find(g => sameKey(contacts[g].keys?.sign, k))) || null;
}

// Ask to join a post. The channel secret goes into my vault before anything is sent, so it can't be lost.
// To a contact, the request says who it's from (signed), so they see my name; to anyone else it's anonymous.
// interest: how interested I am, 0 to 5 stars, or null for no answer. guests: who I'm bringing, a name or '' each
// (up to the post's max_guests). Like the note, only the host sees them.
export async function requestJoin(post, note = '', interest = null, guests = []) {
  if (!post.reply?.chat || !post.reply?.inbox) throw new Error("This post can't take requests.");
  guests = guestsFor({ guests: cleanGuests(guests) }, post);
  const join = nextMessage([], 'attendee', { type: 'join', pid: post.pid, note: String(note).slice(0, 280),
    ...(Number.isInteger(interest) && interest >= 0 && interest <= 5 ? { interest } : {}), ...(guests.length ? { guests } : {}) });
  const { body, channel } = await sealTo(post.reply.chat, post.reply.inbox, join, { identify: Boolean(hostContact(post)) });
  await vault.update(api, (d) => { d.requests ||= {}; d.requests[channel] = { pid: post.pid, join, reply: post.reply, at: join.at }; });
  try { await postMail([{ inbox: post.reply.inbox, body }]); }
  catch (e) { await vault.update(api, (d) => { delete d.requests?.[channel]; }).catch(() => {}); throw e; }
  addChannel(channel, 'attendee', join.at, join);
  view = replay();
  return channel;
}

// Change who I'm bringing to a post I've asked to join (pending, waitlisted, or in).
export const setGuests = (ch, guests) => sendOn(ch, { type: 'guests', guests: cleanGuests(guests) });

// People I've added to one of my posts myself, who aren't on Bored: [{ id, name }], kept only in my vault, so only I
// see them. They take spots like anyone else (derive's hostGuests), so the post fills up and shows as full.
export async function setHostGuests(pid, guests) {
  await vault.update(api, (d) => {
    if (!d.posts?.[pid]) throw new Error("That post isn't yours");
    d.posts[pid].guests = guests.map(g => ({ id: String(g.id), name: String(g.name || '').trim().slice(0, MAX_GUEST_NAME) }));
  });
  view = replay();
}
export const hostGuestsOf = (pid) => (hasKeys() && vault.data.posts?.[pid]?.guests) || [];

// Invitations to connect mailed to me that I haven't answered yet, and marking one answered.
export const invitesForMe = () => {
  const seen = new Set(hasKeys() ? vault.data.invitesSeen || [] : []);
  return [...box.invites.values()].filter(i => !seen.has(i.token));
};
// declined: the invitation, kept so I can change my mind from the discard pile.
export const answerInvite = (token, { declined = null } = {}) => vault.update(api, (d) => {
  d.invitesSeen = [...(d.invitesSeen || []).filter(t => t !== token), token].slice(-500);
  d.invitesDeclined ||= {};
  if (declined) d.invitesDeclined[token] = { token, key: declined.key, name: declined.name, at: Date.now() };
  else delete d.invitesDeclined[token];
  const keep = Object.values(d.invitesDeclined).sort((a, b) => b.at - a.at).slice(0, 100);
  d.invitesDeclined = Object.fromEntries(keep.map(i => [i.token, i]));
});
export const declinedInvites = () => Object.values((hasKeys() && vault.data.invitesDeclined) || {}).sort((a, b) => b.at - a.at);
// Send an invitation to connect straight to someone's main inbox, sealed with no sender, like a request to join.
// to: { chat, inbox }, e.g. a post's reply address (its host) or what someone said in their hello (in a plan's chat).
// invite: { token, key, name } (the vault entry).
export async function sendInvite(to, invite) {
  if (!to?.chat || !to?.inbox) throw new Error("They can't be reached.");
  const { body } = await sealTo(to.chat, to.inbox, { type: 'invite', token: invite.token, key: invite.key, name: invite.name, at: Date.now() });
  await postMail([{ inbox: to.inbox, body }]);
}

// Swiping no, and undoing it.
export const pass = (pid) => vault.update(api, (d) => {
  d.passed = [...(d.passed || []).filter(p => p !== pid), pid].slice(-MAX_PASSED);
  const keep = new Set(d.passed);
  d.passedAt = Object.fromEntries(Object.entries(d.passedAt || {}).filter(([p]) => keep.has(p)));
  d.passedAt[pid] = Date.now();
  d.deleted = (d.deleted || []).filter(p => keep.has(p));
}).then(() => { view = replay(); });
export const unpass = (pid) => vault.update(api, (d) => {
  d.passed = (d.passed || []).filter(p => p !== pid);
  if (d.passedAt) delete d.passedAt[pid];
  d.deleted = (d.deleted || []).filter(p => p !== pid);
}).then(() => { view = replay(); });
// Delete a pass from the discard pile: it stays passed (out of the deck), and leaves the pile for good.
export const deletePassed = (pid) => vault.update(api, (d) => {
  d.passed = [...(d.passed || []).filter(p => p !== pid), pid].slice(-MAX_PASSED);
  const keep = new Set(d.passed);
  d.deleted = [...(d.deleted || []).filter(p => p !== pid && keep.has(p)), pid];
}).then(() => { view = replay(); });

// Create or change a post I host. Each save is a new, signed version.
// - kind 'public': published to /api/public for everyone.
// - kind 'private': shared with `guids` (my contacts in its audience); people taken out of it get an unshare.
// A post keeps its kind: an edit can't turn a private post public or the other way round.
// When fields people care about changed, everyone already matched is asked to re-confirm. Returns { post, shared,
// missing, notified }: missing counts people who couldn't be reached (their account hasn't been opened since
// encryption arrived).
export async function savePost({ pid, kind, fields, audience, guids = [], status }) {
  const prev = pid && vault.data.posts?.[pid];
  const before = prev ? JSON.parse(prev.record.body) : null;
  kind = before?.kind || kind;
  if (kind !== 'public' && kind !== 'private') throw new Error('Pick who can see it');
  if (kind === 'public') guids = [];
  const me = myPublicKeys();
  const post = {
    ...(before || {}), ...fields, pid: pid || randomId(), v: (before?.v || 0) + 1, kind,
    created: before ? before.created : Date.now(), // ms; posts from before this was added have none
    status: status || before?.status || 'open', reply: { chat: me.chat, inbox: me.inbox },
  };
  const record = await signRecord('post', post);
  // Publishing goes first for a public post: the server checks it, and nothing is saved if it says no.
  if (kind === 'public') await api('/api/public', { method: 'PUT', body: { record } });
  const keys = await keysFor(guids);
  const reach = guids.filter(g => keys[g]);
  const removed = (prev?.sharedWith || []).filter(g => !reach.includes(g));
  await vault.update(api, (d) => {
    d.posts ||= {};
    d.posts[post.pid] = { ...d.posts[post.pid], record, audience: kind === 'public' ? null : audience || d.posts[post.pid]?.audience || { groups: [], contacts: [] }, sharedWith: reach,
      sharedKeys: Object.fromEntries(reach.map(g => [g, keyId(keys[g].chat)])) };
  });
  const items = [];
  for (const g of reach) items.push({ inbox: keys[g].inbox, body: (await sealTo(keys[g].chat, keys[g].inbox, { type: 'share', record }, { identify: true })).body });
  const gone = await keysFor(removed);
  for (const g of removed) if (gone[g]) items.push({ inbox: gone[g].inbox, body: (await sealTo(gone[g].chat, gone[g].inbox, { type: 'unshare', pid: post.pid, v: post.v }, { identify: true })).body });
  if (items.length) await postMail(items);

  let notified = 0;
  const changes = before ? changedFields(before, post) : [];
  if (changes.length) {
    view = replay();
    const h = view.hosting.find(x => x.post.pid === post.pid);
    for (const r of h?.requests.filter(x => x.status === 'accepted') || []) {
      try { await sendOn(r.id, { type: 'update', v: post.v, changes }); notified++; } catch (e) { console.warn('update', e); }
    }
  }
  view = replay();
  return { post, shared: reach.length, missing: guids.length - reach.length, notified };
}

// A series' next date (see "Series" in public/posts.js): the same post as a new one, with its new start and end, to the
// same audience, and nobody in it yet (the host's own added guests aren't carried over either). Then the date it
// follows is over: whoever was still in it was there, and it's past. If that part fails, the next replay asks again
// (derive's todo for a followed post), and the new date is never posted twice, since it says which post it follows.
async function postNext({ pid, when_text, end_text }) {
  // Read the vault again first: another of my devices may have just posted it.
  vault._sealed = null; await vault.load(api);
  const followed = Object.values(vault.data.posts || {}).some(x => { try { return JSON.parse(x.record.body).prev === pid; } catch { return false; } });
  const p = vault.data.posts?.[pid];
  if (!p || followed) return;
  const { pid: _pid, v: _v, created: _c, status: _s, reply: _r, kind, ...fields } = JSON.parse(p.record.body);
  await savePost({ kind, fields: { ...fields, when_text, end_text, prev: pid }, audience: p.audience, guids: p.sharedWith });
  const h = view.hosting.find(x => x.post.pid === pid);
  for (const r of h?.requests.filter(x => x.status === 'accepted') || []) {
    try { await sendOn(r.id, { type: 'happened' }); } catch (e) { console.warn('happened', e); }
  }
  await setPostStatus(pid, 'past');
}

// A new status for a post I host (full, open, past, or cancelled to remove it), to the same audience.
export async function setPostStatus(pid, status) {
  const p = vault.data.posts?.[pid];
  if (!p) return;
  return savePost({ pid, fields: {}, audience: p.audience, guids: p.sharedWith, status });
}

// Re-share a post after its audience changed (e.g. contacts were added to a group it's shared with).
export async function reshare(pid, guids) {
  const p = vault.data.posts?.[pid];
  const post = p && JSON.parse(p.record.body);
  if (!post || post.kind !== 'private' || !LIVE.includes(post.status)) return;
  const keys = await keysFor(guids), reach = guids.filter(g => keys[g]);
  const same = reach.length === p.sharedWith.length && reach.every(g => p.sharedWith.includes(g));
  if (!same) await savePost({ pid, fields: {}, audience: p.audience, guids });
}
