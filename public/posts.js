// Posts, requests, matches, and chat as messages, and derive(), which replays them into what the app shows.
//
// The server only stores mail (see "mail" in public/secure.js), so the rules it used to enforce live here, and every
// browser applies them the same way to the same messages. Anything the rules don't allow is ignored, which is also
// the spam filter. This file is pure: no crypto, no network. The mail loader opens and checks everything first
// (signatures, senders, and the identities in `hello`) and hands derive() plain objects.
//
// Posts are signed by their host: { pid, v, kind: 'public' | 'private', status, title, details, tags, location,
// location_name, online, when_text, end_text (optional), max_attendees, max_guests, cost_amount, cost_currency,
// reply: { chat, inbox } }.
// - max_attendees: how many people can come, guests included (null: no limit). max_guests: how many guests each
//   person who asks can bring (0 or missing: none).
// - pid is random; v goes up with every change (the newest wins).
// - status: open | full (every spot is taken) | past (it happened) | cancelled (the host removed it).
// - reply is where requests to join go: the host's chat public key and main inbox.
// A private post reaches the people it's shared with as a `share`, and leaves with an `unshare` ({ pid, v }).
//
// Series: a repeating post (a when_text with a repeat rule, public/when.js) is one date at a time. Once its date is
// over, the host's browser posts the next date as a new post (new pid, nobody in yet) with prev: the pid it follows,
// then the post it follows becomes past, and everyone still in it is marked as there (`happened`). So only the
// newest post in a series is live. Removing (cancelling) the live one ends the series; so does editing it to not
// repeat. A post with a successor is never rolled on again, which also makes this safe to retry. Only a live post
// rolls on, and a live repeating post doesn't become past on its own when everyone's been marked as there (it waits
// for its next date to be posted), so marking people as done never stops a series.
//
// Requests to join: someone asking to join opens a channel (secure.js channelOf) with a sealed `join`, and every
// message after that about the request goes over the channel. Two sides, `host` and `attendee`; each message is
// { type, role, n, seen, id, at, ... }:
// - role: who sent it. Messages with the wrong role for their type are ignored.
// - n: the sender's own counter, 1, 2, 3, … (the join is the attendee's 1). A missing n stops that side's messages
//   there (a gap), since later ones may depend on it; the same n twice keeps one, the one with the smaller id.
// - seen: how many of the other side's messages the sender had seen. This gives both sides the same order for
//   the two streams: a message comes after everything it saw, and when neither side saw the other's message
//   (they crossed), the host's goes first.
// - id: random, for telling copies of the same message apart. at: the sender's clock, in ms, for display only.
//
// Message types (sender: what it needs → what it does):
//   join       attendee: first message, { pid, note, interest, guests } → pending (interest: 0 to 5 stars, or none;
//              guests: who they're bringing, a name or '' for each, see cleanGuests)
//   guests     attendee: pending, waitlisted, or accepted, { guests }   → who they're bringing now
//   unjoin     attendee: pending or waitlisted                         → cancelled (take back the request)
//   answer     host: { status: accepted | waitlisted | declined }
//              from pending: any of the three; from waitlisted: accepted (a spot opened) or declined
//   undo       host: declined, waitlisted, or accepted                 → pending
//   hello      either: accepted or attended, once per side, { guid, chat, sign, inbox } (checked by the loader)
//   update     host: { v }, the post changed                           → accepted people must re-confirm
//   reconfirm  attendee: accepted and asked to, { yes }                → still in, or withdrawn
//   leave      attendee: accepted                                      → withdrawn
//   happened   host: accepted                                          → attended
//   cancel     host: pending, waitlisted, or accepted                  → called-off (the host cancelled the plan)
//   group      host: accepted or attended, { secret, members }: the plan's group chat (below), and who's in it
//
// Group chats: everyone in a plan (the host, and everyone accepted or there) chats in one group. The host's browser
// makes the group's secret and sends it to each of them in a `group` message on their channel, with members:
// [{ guid, inbox, fp }] for everyone in it it knows, from their hellos (checked against their keys). fp is a
// fingerprint of their chat and signing keys (keysFingerprint in public/suites.js): the keys themselves are too big to
// list for a large plan, so the host posts them once to the group's inbox, in `roster` messages, and members take a
// roster's keys for someone only if they match the fingerprint here. Members check each other's messages with those
// keys (a contact's saved keys come first), so nobody has to ask the server for them, which would tell it who's in a
// plan together. (Older `group` messages listed the keys themselves.) It sends it again when someone new joins (the same secret, new
// members), and when anyone who had it isn't in the plan any more, it makes a new secret and sends that only to the
// people still in it, so they can't read what's said after (planGroup). A channel's newest `group` is the one to write
// to; earlier secrets still open what was said with them. The group's messages are in its own inbox, signed by
// their sender (public/envelope.js), and the mail loader checks the signatures before replayGroup sees them:
//   roster     { guid, id, at, members: [{ guid, chat, sign, inbox }] }: members' keys, from the host (the mail loader
//              keeps the ones that match a fingerprint, and replayGroup skips it)
//   chat       { guid, id, at, text }
//   edit       { guid, id, at, of, text }: of is the id of one of the sender's own chat messages, whose text it replaces
//   delete     { guid, id, at, of }: deletes one of the sender's own chat messages for everyone (the line stays, with
//              no text); a deleted message can't be edited

import { parseWhen, occurrenceOver, nextOccurrence } from './when.js';
import { sameKey, cleanKey, keyId, keysFingerprint, unlabel } from './suites.js';

export const POST_STATUSES = ['open', 'full', 'past', 'cancelled'];
export const LIVE = ['open', 'full'];
const MAX_NOTE = 500, MAX_CHAT = 4000;
export const MAX_GUESTS_LIMIT = 10, MAX_GUEST_NAME = 60;

// Who someone is bringing: a list with a name, or '' for someone unnamed, for each guest. The post's max_guests caps
// how many count (guestsFor), so a host who lowers it doesn't have to ask anyone to change theirs.
export const cleanGuests = (g) => Array.isArray(g)
  ? g.slice(0, MAX_GUESTS_LIMIT).map(x => (typeof x === 'string' ? x : '').trim().slice(0, MAX_GUEST_NAME)) : [];
export const guestsFor = (st, post) => (st?.guests || []).slice(0, Math.max(0, Number(post?.max_guests) || 0));

const SENDER = {
  join: 'attendee', guests: 'attendee', unjoin: 'attendee', reconfirm: 'attendee', leave: 'attendee',
  answer: 'host', undo: 'host', update: 'host', happened: 'host', cancel: 'host', group: 'host',
  hello: 'both',
  // Chat used to be on channels, before group chats. Old chat messages still count toward each side's n, so nothing
  // after them looks like it follows a gap, but they change nothing (apply ignores them).
  chat: 'both', edit: 'both', delete: 'both',
};
const SECRET_RE = /^(?:[1-9][0-9]{0,2}\.)?[A-Za-z0-9_-]{43}$/; // a channel or group secret, maybe labeled with its suite

const isPost = (p) => p && typeof p.pid === 'string' && p.pid && Number.isInteger(p.v) && p.v > 0 && POST_STATUSES.includes(p.status);

// ---------- one channel ----------

// The two sides' messages, checked and in the order both sides agree on.
export function orderChannel(messages) {
  const sides = { host: new Map(), attendee: new Map() };
  for (const m of messages) {
    if (!m || !(m.role in sides) || !Number.isInteger(m.n) || m.n < 1 || !Number.isInteger(m.seen) || m.seen < 0) continue;
    if (!SENDER[m.type] || (SENDER[m.type] !== 'both' && SENDER[m.type] !== m.role)) continue;
    const prev = sides[m.role].get(m.n);
    if (!prev || String(m.id) < String(prev.id)) sides[m.role].set(m.n, m);
  }
  // Each side's messages up to the first missing n.
  const run = (map) => { const out = []; for (let n = 1; map.has(n); n++) out.push(map.get(n)); return out; };
  const H = run(sides.host), A = run(sides.attendee);
  const gap = { host: sides.host.size > H.length, attendee: sides.attendee.size > A.length };
  const out = [];
  let h = 0, a = 0;
  while (h < H.length || a < A.length) {
    if (a >= A.length) out.push(H[h++]);
    else if (h >= H.length) out.push(A[a++]);
    else if (H[h].seen >= A[a].n) out.push(A[a++]);      // the host's message saw this one
    else if (A[a].seen >= H[h].n) out.push(H[h++]);      // the attendee's message saw this one
    else out.push(H[h++]);                                // crossed: host first
  }
  return { ordered: out, gap, counts: { host: H.length, attendee: A.length } };
}

// Replay one channel. Returns its state, or null if it doesn't start with a proper join.
export function replayChannel(messages) {
  const { ordered, gap, counts } = orderChannel(messages);
  const join = ordered[0];
  if (!join || join.type !== 'join' || join.role !== 'attendee' || join.n !== 1 || typeof join.pid !== 'string') return null;
  const st = {
    pid: join.pid, note: String(join.note || '').slice(0, MAX_NOTE), status: 'pending', reconfirm: false,
    interest: Number.isInteger(join.interest) && join.interest >= 0 && join.interest <= 5 ? join.interest : null,
    guests: cleanGuests(join.guests),
    hello: { host: null, attendee: null }, timeline: [], group: null, groups: [], gap, counts,
    joinedAt: Number(join.at) || 0, updatedAt: Number(join.at) || 0,
  };
  for (const m of ordered.slice(1)) {
    if (apply(st, m)) st.updatedAt = Math.max(st.updatedAt, Number(m.at) || 0);
  }
  return st;
}

// Apply one message to a channel's state; false (and no change) if the rules don't allow it.
function apply(st, m) {
  const s = st.status, line = (event, extra = {}) => st.timeline.push({ event, role: m.role, at: Number(m.at) || 0, ...extra });
  switch (m.type) {
    case 'join': return false; // only as the first message
    case 'guests': {
      if (!['pending', 'waitlisted', 'accepted'].includes(s) || !Array.isArray(m.guests)) return false;
      st.guests = cleanGuests(m.guests);
      if (s === 'accepted') line('guests', { count: st.guests.length });
      return true;
    }
    case 'unjoin':
      if (s !== 'pending' && s !== 'waitlisted') return false;
      st.status = 'cancelled'; return true;
    case 'answer':
      if (!(s === 'pending' && ['accepted', 'waitlisted', 'declined'].includes(m.status)) &&
          !(s === 'waitlisted' && ['accepted', 'declined'].includes(m.status))) return false;
      if (s === 'waitlisted' && m.status === 'accepted') line('promoted');
      st.status = m.status; st.reconfirm = false; return true;
    case 'undo':
      if (!['declined', 'waitlisted', 'accepted'].includes(s)) return false;
      st.status = 'pending'; st.reconfirm = false; return true;
    case 'hello': {
      if (s !== 'accepted' && s !== 'attended') return false;
      if (st.hello[m.role] || typeof m.guid !== 'string' || !m.chat || !m.sign) return false;
      st.hello[m.role] = { guid: m.guid, chat: m.chat, sign: m.sign, inbox: m.inbox || null, at: Number(m.at) || 0 };
      return true;
    }
    case 'update':
      if (s !== 'accepted' || !Number.isInteger(m.v)) return false;
      st.reconfirm = true; line('updated', { v: m.v, changes: Array.isArray(m.changes) ? m.changes.map(String) : [] });
      return true;
    case 'reconfirm':
      if (s !== 'accepted' || !st.reconfirm) return false;
      st.reconfirm = false;
      if (m.yes) line('reconfirmed'); else { st.status = 'withdrawn'; line('reconfirm-no'); }
      return true;
    case 'leave':
      if (s !== 'accepted') return false;
      st.status = 'withdrawn'; st.reconfirm = false; line('left'); return true;
    case 'happened':
      if (s !== 'accepted') return false;
      st.status = 'attended'; st.reconfirm = false; line('happened'); return true;
    case 'cancel':
      if (!['pending', 'waitlisted', 'accepted'].includes(s)) return false;
      st.status = 'called-off'; st.reconfirm = false; line('cancelled'); return true;
    case 'group': {
      if ((s !== 'accepted' && s !== 'attended') || typeof m.secret !== 'string' || !SECRET_RE.test(m.secret)) return false;
      st.group = { secret: m.secret, members: cleanMembers(m.members) };
      st.groups = [...st.groups.filter(g => g.secret !== m.secret), st.group];
      return true;
    }
  }
  return false;
}

// ---------- group chats ----------

// A group's members as a `group` message lists them: [{ guid, inbox, fp }], one per GUID, in GUID order. Takes either
// that or people with their keys ({ guid, chat, sign, inbox }, as hellos and older `group` messages have them).
const FP_RE = /^[A-Za-z0-9_-]{43}$/;
const memberFp = (p) => (cleanKey(p.chat) && cleanKey(p.sign) ? keysFingerprint(p.chat, p.sign) : (typeof p.fp === 'string' && FP_RE.test(p.fp) ? p.fp : null));
export const cleanMembers = (list) => [...new Map((Array.isArray(list) ? list : [])
  .filter(p => p && typeof p.guid === 'string' && memberFp(p))
  .map(p => [p.guid, { guid: p.guid, inbox: typeof p.inbox === 'string' ? p.inbox : null, fp: memberFp(p) }]))
  .values()].sort((a, b) => a.guid.localeCompare(b.guid));
// People with their keys: [{ guid, chat, sign, inbox }], one per GUID, in GUID order (for a group's roster).
export const fullMembers = (list) => [...new Map((Array.isArray(list) ? list : [])
  .filter(p => p && typeof p.guid === 'string' && cleanKey(p.chat) && cleanKey(p.sign))
  .map(p => [p.guid, { guid: p.guid, chat: cleanKey(p.chat), sign: cleanKey(p.sign), inbox: typeof p.inbox === 'string' ? p.inbox : null }]))
  .values()].sort((a, b) => a.guid.localeCompare(b.guid));
const sameMembers = (a = [], b = []) => JSON.stringify(a) === JSON.stringify(b);

// A plan's group chat: the messages sent with any of its secrets (groupMail: { secret: [message] }, signatures already
// checked), oldest first, with edits and deletions applied. Each line: { id, guid, at, text, edited?, deleted? }.
export function replayGroup(secrets, groupMail = {}) {
  const all = [...new Map(secrets.flatMap(s => groupMail[s] || []).map(m => [m.id, m])).values()]
    .filter(m => m && typeof m.guid === 'string' && typeof m.id === 'string')
    .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0) || a.id.localeCompare(b.id));
  const lines = [], byId = new Map();
  for (const m of all) {
    if (m.type !== 'chat' || typeof m.text !== 'string' || !m.text.trim()) continue;
    const line = { id: m.id, guid: m.guid, at: Number(m.at) || 0, text: m.text.slice(0, MAX_CHAT) };
    lines.push(line); byId.set(m.id, line);
  }
  // Edits and deletions after, so one that arrives with a clock behind the message's still applies.
  for (const m of all) {
    const t = (m.type === 'edit' || m.type === 'delete') && byId.get(m.of);
    if (!t || t.guid !== m.guid || t.deleted) continue;
    if (m.type === 'edit' && typeof m.text === 'string' && m.text.trim()) { t.text = m.text.slice(0, MAX_CHAT); t.edited = Number(m.at) || 0; }
    else if (m.type === 'delete') { t.text = ''; delete t.edited; t.deleted = Number(m.at) || 1; }
  }
  return lines;
}

// What the host's browser should send for one post's group chat, if anything: null, or { rekey, members, roster, chs }.
// roster: everyone in members with their keys, for the group's roster messages.
// In it: the host and everyone accepted or there. members: their keys, as far as known (host: mine, { guid, chat,
// sign, inbox }; everyone else's from their hello). rekey: make a new secret,
// since someone who had the current one isn't in it any more (or there's none yet). chs: the channels to send the
// group to: all of them for a new secret, otherwise the ones whose newest group isn't the current one with these
// members. current: the host's newest { secret, members, weak? }, from the vault.
// A secret is also replaced once everyone in it is on a channel in its suite or newer, if it's in an older suite than
// theirs or was ever sent over a channel in an older one (weak), as during a move to a new suite
// (docs/crypto-migration.md, 6.4): what's said after is then sealed with a secret only the newer suite carried.
const suiteOf = (secret) => unlabel(String(secret)).suite;
export function planGroup(reqs, host, current) {
  const inIt = reqs.filter(r => r.status === 'accepted' || r.status === 'attended');
  if (!inIt.length) return null;
  const roster = fullMembers([host, ...inIt.map(r => r.hello.attendee)]), members = cleanMembers(roster);
  const leaked = current && reqs.some(r => !inIt.includes(r) && r.groups.some(g => g.secret === current.secret));
  const newest = Math.min(...inIt.map(r => suiteOf(r.id)));
  const outgrown = current && (current.weak ? newest >= suiteOf(current.secret) : newest > suiteOf(current.secret));
  if (!current || leaked || outgrown) return { rekey: true, members, roster, chs: inIt.map(r => r.id) };
  const chs = inIt.filter(r => r.group?.secret !== current.secret || !sameMembers(r.group.members, members)).map(r => r.id);
  return chs.length || !sameMembers(cleanMembers(current.members), members) ? { rekey: false, members, roster, chs } : null;
}

// The next message for my side of a channel: fills in n, seen, id, and at.
export function nextMessage(channelMessages, role, fields) {
  const { counts } = orderChannel(channelMessages);
  const other = role === 'host' ? 'attendee' : 'host';
  return {
    ...fields, role, n: counts[role] + 1, seen: counts[other],
    id: Array.from(globalThis.crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join(''),
    at: Date.now(),
  };
}

// ---------- everything ----------

// input:
//   me:       { sign, guid, chat, inbox } my keys: the signing key tells which posts are mine; all of them, for group chats
//   posts:    [{ post, signer, shared?: true, host?: guid } | { unshare: { pid, v }, signer }], every version
//   hostGuests: { pid: n } for my posts: people I added myself, who aren't on Bored (placeholders, kept in my vault)
//             seen, signatures already checked (public posts, shares and unshares from my inbox, and my own from the
//             vault). host is the host's GUID when known (a share says who it's from).
//   channels: [{ id, role: 'host' | 'attendee', opened, messages }], id is the channel secret, opened sorts
//             requests first come, first served (when the join arrived)
//   passed:   pids I swiped no on
//   deleted:  pids I passed on and then deleted from the discard pile (still passed, so they stay out of the deck)
//   groups:   { pid: [{ secret, members }] } for my posts: the group chat secrets I've made, oldest first (in my vault)
//   groupMail: { secret: [message] }: group chat messages, signatures already checked (see "Group chats" above)
//   now:      this device's wall-clock time ("YYYY-MM-DDTHH:MM", wallNow in public/when.js), to tell which posts'
//             dates are over (see occurrenceOver): the host's browser rolls series on and ends one-time posts, and
//             nobody's deck or discard pile shows them. Without it, nothing counts as over
//
// Returns { posts, deck, past, requests, hosting, todo, badges, together }:
//   posts:    Map pid → newest version, with .signer and .hidden (unshared from me)
//   deck:     posts to swipe on: live, not mine, not hidden, not passed, and not already asked about (a request I
//             took back doesn't count, so the post comes back)
//   past:     other people's posts that are over (past, or live with their date over), not hidden, latest date
//             first: Discover's "Past events", to look at (and duplicate), not to join
//   swiped:   the discard pile: live posts (not mine, not hidden) I passed on or am waiting to hear back about, most
//             recently swiped first: { ...post, swipe: 'in' | 'pass', ch (my request's channel, for 'in'), request
//             status }. Matched, declined, and other answered requests aren't in it: they can't be re-swiped.
//   requests: my requests to join (I'm the attendee), newest first: channel state plus post, channel id, and chat (the
//             plan's group chat, replayGroup; group is the newest secret I was sent, to write with)
//   hosting:  my posts, each with its requests ({ ...channel state, id, from }), counts, the status it should have,
//             and its group chat (group: my newest { secret, members } for it, chat: replayGroup);
//             from is the GUID of a contact who said who they are when they asked (the loader checks it), else null
//   todo:     what the host's browser should send: { type: 'promote', ch }, { type: 'status', pid, status },
//             { type: 'group', pid, rekey, members, roster, chs } (see planGroup),
//             { type: 'next', pid, when_text, end_text } (post a series' next date: see "Series" above), and
//             { type: 'happened', ch } (someone still in a series date that's been followed by the next one, or in
//             a one-time post whose date is over)
//   badges:   { confirm: requests waiting for my answer, plans: accepted matches on either side }
//   together: { guid: times we've done something together } (attended, either side)
//   stats:    { hosted: my posts that happened with someone, attended: posts I went to, helped: different hosts of
//             posts tagged "help" I went to }
export function derive({ me, posts = [], channels = [], passed = [], passedAt = {}, deleted = [], hostGuests = {}, groups = {}, groupMail = {}, now = null }) {
  // Posts: per pid, the first signer seen owns it (mine always wins), and the newest version counts.
  const owner = new Map(), latest = new Map(), unshared = new Map();
  for (const e of posts) {
    const pid = e.post?.pid ?? e.unshare?.pid;
    if (!pid || !e.signer) continue;
    if (!owner.has(pid) || (sameKey(e.signer, me?.sign) && !sameKey(owner.get(pid), me?.sign))) owner.set(pid, e.signer);
  }
  for (const e of posts) {
    const pid = e.post?.pid ?? e.unshare?.pid;
    if (!pid || !sameKey(e.signer, owner.get(pid))) continue;
    if (e.unshare) { if (Number.isInteger(e.unshare.v)) unshared.set(pid, Math.max(unshared.get(pid) || 0, e.unshare.v)); continue; }
    if (!isPost(e.post)) continue;
    const cur = latest.get(pid);
    if (!cur || e.post.v > cur.v) latest.set(pid, { ...e.post, signer: e.signer, shared: Boolean(e.shared), host: e.host ?? cur?.host ?? null });
  }
  for (const [pid, p] of latest) p.hidden = (unshared.get(pid) || 0) >= p.v;

  // A post whose date is over by this device's clock, whether or not its host's browser has marked it past yet.
  const isOver = (p) => Boolean(now) && occurrenceOver(p.when_text, p.end_text, now);
  const replayed = channels.map(c => ({ c, st: replayChannel(c.messages || []) })).filter(x => x.st);
  const mine = (p) => sameKey(p.signer, me?.sign);
  const together = {};
  const count = (guid) => { if (guid) together[guid] = (together[guid] || 0) + 1; };

  // My requests (I'm the attendee).
  const asked = new Set();
  const requests = replayed.filter(x => x.c.role === 'attendee').map(({ c, st }) => {
    if (st.status !== 'cancelled') asked.add(st.pid);
    const post = latest.get(st.pid) || null;
    if (st.status === 'attended') count(st.hello.host?.guid);
    return { ...st, guests: guestsFor(st, post), id: c.id, post, closed: !post || !LIVE.includes(post.status),
      chat: replayGroup(st.groups.map(g => g.secret), groupMail) };
  }).sort((a, b) => b.updatedAt - a.updatedAt);

  // Posts I host, with their requests. followed: my posts that a series' next date has been posted after.
  const todo = [];
  const followed = new Set([...latest.values()].filter(mine).map(p => p.prev).filter(Boolean));
  const hosting = [...latest.values()].filter(mine).map(post => {
    const reqs = replayed.filter(x => x.c.role === 'host' && x.st.pid === post.pid)
      .sort((a, b) => (a.c.opened ?? 0) - (b.c.opened ?? 0) || String(a.c.id).localeCompare(String(b.c.id)))
      .map(({ c, st }) => ({ ...st, guests: guestsFor(st, post), id: c.id, from: c.from || null }));
    for (const r of reqs) if (r.status === 'attended') count(r.hello.attendee?.guid);
    const n = (s) => reqs.filter(r => r.status === s).length;
    // People, not requests, fill spots: each request is the person plus their guests, and the host's own
    // placeholders count too.
    const size = (r) => 1 + r.guests.length, people = (s) => reqs.filter(r => r.status === s).reduce((t, r) => t + size(r), 0);
    const accepted = n('accepted'), attended = n('attended'), added = Math.max(0, Number(hostGuests[post.pid]) || 0);
    const inPeople = people('accepted'), therePeople = people('attended');
    let status = post.status;
    const repeats = Boolean(parseWhen(post.when_text)?.rule), over = isOver(post);
    if ((followed.has(post.pid) && post.status !== 'cancelled') || (!repeats && over && LIVE.includes(post.status))) {
      // A series date the next one has been posted after, or a one-time post whose date is over (at its end, or
      // with no end, at midnight after its day): it's past, and whoever was still in was there.
      status = 'past';
      for (const r of reqs) if (r.status === 'accepted') todo.push({ type: 'happened', ch: r.id, pid: post.pid });
      if (post.status !== 'past') todo.push({ type: 'status', pid: post.pid, status });
    } else if (LIVE.includes(post.status)) {
      // Off the waitlist into open spots in the order people asked, skipping a group that doesn't fit yet (a smaller
      // one behind it may), then open or full (or past, once everyone who matched has been marked as there).
      const max = post.max_attendees ?? null;
      let room = max === null ? Infinity : max - inPeople - therePeople - added, promoted = 0;
      for (const r of reqs) if (r.status === 'waitlisted' && size(r) <= room) { todo.push({ type: 'promote', ch: r.id, pid: post.pid }); room -= size(r); promoted += size(r); }
      const filled = inPeople + therePeople + added + promoted;
      status = max === null || filled < max ? 'open' : inPeople + promoted === 0 && therePeople > 0 && !repeats ? 'past' : 'full';
      if (status !== post.status) todo.push({ type: 'status', pid: post.pid, status });
    }
    // A live repeating post whose date is over: post the next date.
    if (repeats && over && !followed.has(post.pid) && LIVE.includes(post.status)) {
      const next = nextOccurrence(post.when_text, post.end_text, now);
      if (next) todo.push({ type: 'next', pid: post.pid, ...next });
    }
    // The group chat: what to send for it, and what's been said in it with any secret I've made for this post.
    const mineGroups = groups[post.pid] || [], current = mineGroups[mineGroups.length - 1] || null;
    const g = me?.guid ? planGroup(reqs, me, current) : null;
    if (g) todo.push({ type: 'group', pid: post.pid, ...g });
    return {
      post, requests: reqs, status, group: current, chat: replayGroup(mineGroups.map(x => x.secret), groupMail),
      counts: { pending: n('pending'), accepted, attended, waitlisted: n('waitlisted'), reconfirm: reqs.filter(r => r.reconfirm).length,
        // people: everyone in, guests and the host's placeholders included; hostGuests: those placeholders
        people: inPeople + therePeople + added, hostGuests: added },
    };
  });

  const passedSet = new Set(passed), deletedSet = new Set(deleted);
  const deck = [...latest.values()].filter(p =>
    LIVE.includes(p.status) && !isOver(p) && !mine(p) && !p.hidden && !passedSet.has(p.pid) && !asked.has(p.pid));
  const past = [...latest.values()].filter(p => !mine(p) && !p.hidden && (p.status === 'past' || (LIVE.includes(p.status) && isOver(p))))
    .sort((a, b) => String(b.when_text ?? '').localeCompare(String(a.when_text ?? '')));
  const swipeable = (p) => p && LIVE.includes(p.status) && !isOver(p) && !mine(p) && !p.hidden;
  const swiped = [
    ...requests.filter(r => ['pending', 'waitlisted'].includes(r.status) && swipeable(r.post))
      .map(r => ({ ...r.post, swipe: 'in', ch: r.id, request: r.status, at: r.joinedAt })),
    // A request counts over a pass for the same post (asked after passing, from a share link or a second device).
    // A pass I deleted from the pile stays out of it.
    ...passed.map(pid => latest.get(pid)).filter(p => swipeable(p) && !asked.has(p.pid) && !deletedSet.has(p.pid))
      .map(p => ({ ...p, swipe: 'pass', ch: null, request: null, at: Number(passedAt[p.pid]) || 0 })),
  ].sort((a, b) => b.at - a.at);

  const badges = {
    confirm: hosting.filter(h => LIVE.includes(h.post.status)).reduce((n, h) => n + h.counts.pending, 0),
    plans: requests.filter(r => r.status === 'accepted').length + hosting.reduce((n, h) => n + h.counts.accepted, 0),
  };
  const went = requests.filter(r => r.status === 'attended');
  const stats = {
    hosted: hosting.filter(h => h.counts.attended > 0).length,
    attended: went.length,
    helped: new Set(went.filter(r => (r.post?.tags || []).includes('help')).map(r => r.hello.host?.guid || keyId(r.post.signer))).size,
  };
  return { posts: latest, deck, past, swiped, requests, hosting, todo, badges, together, stats };
}
