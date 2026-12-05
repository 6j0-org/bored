import assert from 'node:assert/strict';
import { derive, replayChannel, orderChannel, nextMessage, MAX_GUESTS_LIMIT, MAX_GUEST_NAME } from '../../public/posts.js';

const HOST = { x: 'hx', y: 'hy' }, GUEST = { x: 'gx', y: 'gy' }, OTHER = { x: 'ox', y: 'oy' };
const post = (pid, v, extra = {}) => ({ pid, v, kind: 'public', status: 'open', title: pid, max_attendees: null, ...extra });
let clock = 1;
// A channel both sides append to, through nextMessage (as the app will).
function channel(pid, note = '', joinExtra = {}) {
  const msgs = [];
  const send = (role, fields) => { const m = { ...nextMessage(msgs, role, fields), at: clock++ }; msgs.push(m); return m; };
  send('attendee', { type: 'join', pid, note, ...joinExtra });
  return { msgs, send, state: () => replayChannel(msgs) };
}
const ID = (id) => ({ guid: id, chat: { x: id }, sign: { x: id }, inbox: id + '-inbox' });

// 1. join → accept → hello both ways → chat → happened.
{
  const c = channel('p1', 'hi');
  assert.equal(c.state().status, 'pending');
  c.send('host', { type: 'answer', status: 'accepted' });
  c.send('host', { type: 'hello', ...ID('host-guid') });
  c.send('attendee', { type: 'hello', ...ID('guest-guid') });
  c.send('attendee', { type: 'chat', text: 'see you' });
  c.send('host', { type: 'happened' });
  const s = c.state();
  assert.equal(s.status, 'attended');
  assert.equal(s.hello.host.guid, 'host-guid');
  assert.equal(s.hello.attendee.guid, 'guest-guid');
  assert.deepEqual(s.timeline.map(t => t.event), ['chat', 'happened']);
  assert.equal(s.note, 'hi');
  assert.equal(s.interest, null, 'no rating given');
}

// 1b. How interested the attendee is: 0 to 5 stars from the join, anything else ignored.
for (const [interest, want] of [[0, 0], [4, 4], [5, 5], [6, null], [-1, null], [2.5, null], ['3', null]]) {
  const msgs = [{ ...nextMessage([], 'attendee', { type: 'join', pid: 'p1', note: '', interest }), at: 1 }];
  assert.equal(replayChannel(msgs).interest, want, `interest ${JSON.stringify(interest)}`);
}

// 2. Messages that the rules don't allow are ignored.
{
  const c = channel('p1');
  c.send('attendee', { type: 'chat', text: 'not matched yet' });   // chat before accepted
  c.send('attendee', { type: 'answer', status: 'accepted' });       // wrong role (dropped before ordering)
  c.send('host', { type: 'hello', ...ID('h') });                    // hello before accepted
  c.send('host', { type: 'happened' });                             // happened before accepted
  assert.equal(c.state().status, 'pending');
  assert.equal(c.state().timeline.length, 0);
  // Ignored messages still count for n, so they leave no gap, and later messages apply.
  c.send('host', { type: 'answer', status: 'accepted' });
  c.send('attendee', { type: 'chat', text: 'after' });
  let s = c.state();
  assert.equal(s.status, 'accepted');
  assert.deepEqual(s.gap, { host: false, attendee: false });
  assert.deepEqual(s.timeline.map(t => t.text), ['after']);
  // A lost message is a gap: that side's later messages wait until it turns up.
  const lost = c.send('attendee', { type: 'chat', text: 'lost' });
  c.send('attendee', { type: 'chat', text: 'later' });
  c.msgs.splice(c.msgs.indexOf(lost), 1);
  s = c.state();
  assert.equal(s.gap.attendee, true);
  assert.deepEqual(s.timeline.map(t => t.text), ['after']);
  c.msgs.push(lost);
  assert.deepEqual(c.state().timeline.map(t => t.text), ['after', 'lost', 'later']);
}

// 3. Duplicates and replays: the same message twice counts once; reflected messages change nothing.
{
  const c = channel('p1');
  const a = c.send('host', { type: 'answer', status: 'accepted' });
  const chat = c.send('attendee', { type: 'chat', text: 'once' });
  c.msgs.push({ ...chat }, { ...a }); // replayed copies
  assert.deepEqual(c.state().timeline.map(t => t.text), ['once']);
  // Two different messages with the same n: the smaller id wins, the same on every device.
  const forged = { ...chat, id: '0', text: 'other' };
  assert.equal(replayChannel([...c.msgs, forged]).timeline[0].text, 'other');
  assert.equal(replayChannel([forged, ...c.msgs]).timeline[0].text, 'other');
}

// 4. Crossed messages: unjoin and accept sent at the same time. Host first, so the unjoin no longer applies,
//    and both sides get the same result whatever order the mail arrived in.
{
  const join = { type: 'join', role: 'attendee', n: 1, seen: 0, id: 'j', pid: 'p1', at: 1 };
  const accept = { type: 'answer', role: 'host', n: 1, seen: 1, id: 'a', status: 'accepted', at: 2 };
  const unjoin = { type: 'unjoin', role: 'attendee', n: 2, seen: 0, id: 'u', at: 2 };
  assert.equal(replayChannel([join, accept, unjoin]).status, 'accepted');
  assert.equal(replayChannel([unjoin, join, accept]).status, 'accepted');
  // If the unjoin had been seen by the host, the host's later accept would come after it, and not apply.
  const accept2 = { ...accept, seen: 2 };
  assert.equal(replayChannel([join, accept2, unjoin]).status, 'cancelled');
  assert.deepEqual(orderChannel([accept2, unjoin, join]).ordered.map(m => m.id), ['j', 'u', 'a']);
}

// 5. undo: allowed until there's a chat.
{
  const c = channel('p1');
  c.send('host', { type: 'answer', status: 'declined' });
  c.send('host', { type: 'undo' });
  assert.equal(c.state().status, 'pending');
  c.send('host', { type: 'answer', status: 'accepted' });
  c.send('attendee', { type: 'chat', text: 'yay' });
  c.send('host', { type: 'undo' });
  assert.equal(c.state().status, 'accepted', 'no undo after chatting');
}

// 6. Edit → re-confirm: yes keeps them in, no withdraws them; re-confirm without being asked is ignored.
{
  const c = channel('p1');
  c.send('host', { type: 'answer', status: 'accepted' });
  c.send('attendee', { type: 'reconfirm', yes: true });
  assert.equal(c.state().timeline.length, 0);
  c.send('host', { type: 'update', v: 2, changes: ['when_text'] });
  assert.equal(c.state().reconfirm, true);
  c.send('attendee', { type: 'reconfirm', yes: true });
  assert.equal(c.state().reconfirm, false);
  c.send('host', { type: 'update', v: 3, changes: ['location'] });
  c.send('attendee', { type: 'reconfirm', yes: false });
  assert.equal(c.state().status, 'withdrawn');
  assert.deepEqual(c.state().timeline.map(t => t.event), ['updated', 'reconfirmed', 'updated', 'reconfirm-no']);
}

// 7. derive: fullness, the waitlist, leaving, and moving off the waitlist, from the host's side.
{
  const p = post('hike', 1, { max_attendees: 2 });
  const chans = [];
  const join = (opened) => { const c = channel('hike'); chans.push({ id: 'ch' + opened, role: 'host', opened, c }); return c; };
  const a = join(1), b = join(2), c = join(3), d = join(4);
  const run = () => derive({ me: { sign: HOST }, posts: [{ post: p, signer: HOST }], channels: chans.map(x => ({ ...x, messages: x.c.msgs })) });

  let r = run();
  assert.equal(r.badges.confirm, 4);
  a.send('host', { type: 'answer', status: 'accepted' });
  b.send('host', { type: 'answer', status: 'accepted' });
  r = run();
  assert.equal(r.hosting[0].status, 'full');
  assert.deepEqual(r.todo, [{ type: 'status', pid: 'hike', status: 'full' }]);
  // Full: yes means the waitlist. d asked after c but is answered first; first come, first served is by join.
  d.send('host', { type: 'answer', status: 'waitlisted' });
  c.send('host', { type: 'answer', status: 'waitlisted' });
  p.status = 'full';
  assert.deepEqual(run().todo, []);
  // a leaves: c (joined before d) gets the spot.
  a.send('attendee', { type: 'leave' });
  r = run();
  assert.deepEqual(r.todo, [{ type: 'promote', ch: 'ch3', pid: 'hike' }]);
  assert.equal(r.hosting[0].status, 'full', 'still full once c is in');
  c.send('host', { type: 'answer', status: 'accepted' });
  r = run();
  assert.deepEqual(r.todo, []);
  assert.equal(r.badges.plans, 2);
  assert.equal(r.hosting[0].requests.find(x => x.id === 'ch3').timeline[0].event, 'promoted');
  // Everyone who matched went: past.
  b.send('host', { type: 'happened' }); c.send('host', { type: 'happened' });
  r = run();
  assert.deepEqual(r.todo, [{ type: 'status', pid: 'hike', status: 'past' }]);
}

// 8. derive: the deck and my requests, from the attendee's side.
{
  const pub = post('pub', 1), priv = post('priv', 1, { kind: 'private' }), mine = post('mine', 1), gone = post('gone', 1);
  const passed = post('meh', 1), asked = post('asked', 1);
  const c = channel('asked'); c.send('host', { type: 'answer', status: 'accepted' });
  c.send('host', { type: 'hello', ...ID('host-guid') });
  const r = derive({
    me: { sign: GUEST },
    posts: [
      { post: pub, signer: HOST }, { post: priv, signer: HOST, shared: true }, { post: mine, signer: GUEST },
      { post: gone, signer: HOST, shared: true }, { unshare: { pid: 'gone', v: 1 }, signer: HOST },
      { post: passed, signer: HOST }, { post: asked, signer: HOST },
      { post: { ...pub, v: 2, title: 'pub v2' }, signer: HOST },
      { post: { ...pub, v: 9, title: 'impostor' }, signer: OTHER },   // someone else reusing the pid
      { unshare: { pid: 'priv', v: 5 }, signer: OTHER },               // can't unshare someone else's post
      { post: { pid: 'bad', v: 0, status: 'open' }, signer: HOST },    // malformed
    ],
    channels: [{ id: 'c1', role: 'attendee', opened: 1, messages: c.msgs }],
    passed: ['meh'],
  });
  assert.deepEqual(r.deck.map(p => p.pid).sort(), ['priv', 'pub']);
  assert.equal(r.posts.get('pub').title, 'pub v2');
  assert.equal(r.requests.length, 1);
  assert.equal(r.requests[0].status, 'accepted');
  assert.equal(r.requests[0].post.pid, 'asked');
  assert.equal(r.badges.plans, 1);
  assert.equal(r.hosting.length, 1, 'my own post');
  // A re-share with a higher version brings an unshared post back.
  const r2 = derive({ me: { sign: GUEST }, posts: [
    { post: gone, signer: HOST, shared: true }, { unshare: { pid: 'gone', v: 1 }, signer: HOST },
    { post: { ...gone, v: 2 }, signer: HOST, shared: true }] });
  assert.deepEqual(r2.deck.map(p => p.pid), ['gone']);
  // The discard pile: the matched request isn't in it (it can't be re-swiped), the pass is.
  assert.deepEqual(r.swiped.map(p => [p.pid, p.swipe]), [['meh', 'pass']]);
}

// 8b. derive: the discard pile, most recently swiped first; a request counts over a pass for the same post.
{
  const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(pid => post(pid, 1));
  const ca = channel('a'); ca.msgs.forEach(m => { m.at = 200; });
  const cc = channel('c'); cc.send('host', { type: 'answer', status: 'declined' });
  const cd = channel('d'); cd.msgs.forEach(m => { m.at = 50; });
  const r = derive({
    me: { sign: GUEST },
    posts: [a, b, c, d].map(p => ({ post: p, signer: HOST })),
    channels: [{ id: 'ca', role: 'attendee', opened: 1, messages: ca.msgs }, { id: 'cc', role: 'attendee', opened: 2, messages: cc.msgs },
      { id: 'cd', role: 'attendee', opened: 3, messages: cd.msgs }],
    passed: ['b', 'd'], passedAt: { b: 100 },
  });
  assert.deepEqual(r.swiped.map(p => [p.pid, p.swipe, p.request]), [['a', 'in', 'pending'], ['b', 'pass', null], ['d', 'in', 'pending']]);
  // A pass deleted from the pile leaves it, and stays out of the deck.
  const r2 = derive({ me: { sign: GUEST }, posts: [a, b].map(p => ({ post: p, signer: HOST })), passed: ['a', 'b'], deleted: ['b'] });
  assert.deepEqual(r2.swiped.map(p => p.pid), ['a']);
  assert.deepEqual(r2.deck.map(p => p.pid), []);
  assert.equal(r.swiped[0].ch, 'ca');
  assert.equal(r.deck.length, 0);
}

// 9. Done together: attended matches, from either side.
{
  const c = channel('x'); c.send('host', { type: 'answer', status: 'accepted' });
  c.send('attendee', { type: 'hello', ...ID('guest-guid') }); c.send('host', { type: 'happened' });
  const r = derive({ me: { sign: HOST }, posts: [{ post: post('x', 1, { max_attendees: 1 }), signer: HOST }],
    channels: [{ id: 'k', role: 'host', opened: 1, messages: c.msgs }] });
  assert.deepEqual(r.together, { 'guest-guid': 1 });
}
// Editing chat: only your own messages, only while matched, and later messages still count.
{
  const c = channel('pe');
  c.send('attendee', { type: 'chat', text: 'too early' });            // before accepted: ignored, can't be edited
  c.send('host', { type: 'answer', status: 'accepted' });
  const mine = c.send('attendee', { type: 'chat', text: 'see you at 7' });
  const theirs = c.send('host', { type: 'chat', text: 'great' });
  const e = c.send('attendee', { type: 'edit', of: mine.n, text: 'see you at 8' });
  c.send('attendee', { type: 'edit', of: theirs.n, text: 'hacked' });  // n counts per side: my n of that number isn't a chat
  c.send('host', { type: 'edit', of: mine.n, text: 'hacked' });        // nor is the host's
  c.send('attendee', { type: 'edit', of: 99, text: 'nothing' });
  c.send('attendee', { type: 'edit', of: mine.n, text: '  ' });         // empty: ignored
  c.send('attendee', { type: 'chat', text: 'after' });
  const t = c.state().timeline.filter(x => x.event === 'chat');
  assert.deepEqual(t.map(x => [x.role, x.text, x.edited || 0]), [['attendee', 'see you at 8', e.at], ['host', 'great', 0], ['attendee', 'after', 0]]);
  c.send('host', { type: 'happened' });
  const e2 = c.send('attendee', { type: 'edit', of: mine.n, text: 'see you at 9' });
  assert.equal(c.state().timeline.find(x => x.n === mine.n && x.role === 'attendee').edited, e2.at, 'still editable after it happened');
}
// Deleting chat: only your own messages, only while matched or after; a deleted message keeps its place with no text,
// and can't be edited.
{
  const c = channel('pd');
  c.send('host', { type: 'answer', status: 'accepted' });
  const mine = c.send('attendee', { type: 'chat', text: 'oops, wrong chat' });
  const theirs = c.send('host', { type: 'chat', text: 'great' });
  c.send('host', { type: 'delete', of: 1 });           // the host's n 1 is the answer, not a chat
  c.send('attendee', { type: 'delete', of: 1 });       // my n 1 is the join, not a chat
  c.send('attendee', { type: 'delete', of: 99 });
  c.send('attendee', { type: 'edit', of: mine.n, text: 'edited first' });
  const d = c.send('attendee', { type: 'delete', of: mine.n });
  c.send('attendee', { type: 'edit', of: mine.n, text: 'back again' }); // deleted: can't be edited
  const t = c.state().timeline.filter(x => x.event === 'chat');
  assert.deepEqual(t.map(x => [x.role, x.text, x.deleted || 0, x.edited || 0]), [['attendee', '', d.at, 0], ['host', 'great', 0, 0]]);
  c.send('host', { type: 'happened' });
  const d2 = c.send('host', { type: 'delete', of: theirs.n });
  assert.equal(c.state().timeline.find(x => x.role === 'host' && x.n === theirs.n).deleted, d2.at, 'still deletable after it happened');
}
// The host cancels: from accepted, waitlisted, or pending; the plan is called off, and chat stops.
for (const before of ['accepted', 'waitlisted', 'pending']) {
  const c = channel('pc');
  if (before !== 'pending') c.send('host', { type: 'answer', status: before });
  c.send('attendee', { type: 'cancel' });                              // not the attendee's to send
  assert.equal(c.state().status, before);
  c.send('host', { type: 'cancel' });
  assert.equal(c.state().status, 'called-off', `cancel from ${before}`);
  assert.equal(c.state().timeline.at(-1).event, 'cancelled');
  c.send('attendee', { type: 'chat', text: 'wait, why?' });
  assert.ok(!c.state().timeline.some(t => t.event === 'chat'), 'no chat after it is called off');
}
{
  const c = channel('pd');
  c.send('host', { type: 'answer', status: 'accepted' });
  c.send('host', { type: 'happened' });
  c.send('host', { type: 'cancel' });
  assert.equal(c.state().status, 'attended', "something that happened can't be cancelled");
}
// Guests: who someone brings comes with the join and can change while they're pending, waitlisted, or in. Each guest
// takes a spot, the post's max_guests caps how many count, and the host's own placeholders (hostGuests) take spots too.
{
  // Cleaning: names trimmed and cut short, anything not a string unnamed, and at most MAX_GUESTS_LIMIT.
  const c = channel('g', '', { guests: [' Sam ', 7, 'x'.repeat(100), ...Array(20).fill('')] });
  const g = c.state().guests;
  assert.equal(g.length, MAX_GUESTS_LIMIT);
  assert.deepEqual(g.slice(0, 3), ['Sam', '', 'x'.repeat(MAX_GUEST_NAME)]);
  c.send('attendee', { type: 'guests', guests: ['Alex'] });
  assert.deepEqual(c.state().guests, ['Alex'], 'changed while pending');
  c.send('host', { type: 'answer', status: 'accepted' });
  c.send('attendee', { type: 'guests', guests: [] });
  assert.deepEqual(c.state().guests, []);
  assert.deepEqual(c.state().timeline.map(t => [t.event, t.count]), [['guests', 0]], 'a change once in shows in the chat');
  c.send('host', { type: 'guests', guests: ['nope'] });
  assert.deepEqual(c.state().guests, [], "only the attendee says who they're bringing");
  c.send('host', { type: 'happened' });
  c.send('attendee', { type: 'guests', guests: ['late'] });
  assert.deepEqual(c.state().guests, [], 'not after it happened');
}
{
  const p = post('party', 1, { max_attendees: 5, max_guests: 2 });
  const chans = [];
  const join = (opened, guests) => { const c = channel('party', '', { guests }); chans.push({ id: 'ch' + opened, role: 'host', opened, c }); return c; };
  const a = join(1, ['Sam', '', 'too many']), b = join(2, ['', '']), c = join(3, []);
  let hostGuests = {};
  const run = () => derive({ me: { sign: HOST }, posts: [{ post: p, signer: HOST }], channels: chans.map(x => ({ ...x, messages: x.c.msgs })), hostGuests });
  let r = run();
  assert.deepEqual(r.hosting[0].requests[0].guests, ['Sam', ''], 'capped at max_guests');
  a.send('host', { type: 'answer', status: 'accepted' });
  r = run();
  assert.equal(r.hosting[0].counts.people, 3, 'a and two guests');
  assert.equal(r.hosting[0].status, 'open');
  // The host adds one of their own: 4 of 5. b (3 people) doesn't fit, so b waits; c (1) fills the last spot.
  hostGuests = { party: 1 };
  b.send('host', { type: 'answer', status: 'waitlisted' });
  c.send('host', { type: 'answer', status: 'waitlisted' });
  r = run();
  assert.deepEqual(r.todo, [{ type: 'promote', ch: 'ch3', pid: 'party' }, { type: 'status', pid: 'party', status: 'full' }],
    "a group that doesn't fit lets a smaller one behind it in");
  c.send('host', { type: 'answer', status: 'accepted' });
  p.status = 'full';
  r = run();
  assert.deepEqual(r.hosting[0].counts, { pending: 0, accepted: 2, attended: 0, waitlisted: 1, reconfirm: 0, people: 5, hostGuests: 1 });
  assert.deepEqual(r.todo, []);
  // a stops bringing guests: 2 spots open, still not enough for b's group of 3, so the post is open again.
  a.send('attendee', { type: 'guests', guests: [] });
  r = run();
  assert.deepEqual(r.todo, [{ type: 'status', pid: 'party', status: 'open' }]);
  // b drops a guest while waitlisted: 2 fit, so they're in.
  b.send('attendee', { type: 'guests', guests: ['Kim'] });
  r = run();
  assert.deepEqual(r.todo, [{ type: 'promote', ch: 'ch2', pid: 'party' }]);
  // The host lowers max_guests to 0: b's guests stop counting.
  p.max_guests = 0;
  assert.deepEqual(run().hosting[0].requests.find(x => x.id === 'ch2').guests, []);
}
// Series: a repeating post is one date at a time. Once its date is over, the host's browser posts the next date
// (todo next); once that's posted, the old one is past and whoever was still in it was there.
{
  const WEEKLY = '2026-11-25T18:30;FREQ=WEEKLY;BYDAY=WE';
  const p = post('wed', 1, { when_text: WEEKLY, end_text: '2026-11-25T21:00', max_attendees: 2 });
  const chans = [];
  const join = (opened) => { const c = channel('wed'); chans.push({ id: 'ch' + opened, role: 'host', opened, c }); return c; };
  const a = join(1), b = join(2);
  a.send('host', { type: 'answer', status: 'accepted' });
  const run = (now, posts = [p]) => derive({ me: { sign: HOST }, posts: posts.map(x => ({ post: x, signer: HOST })),
    channels: chans.map(x => ({ ...x, messages: x.c.msgs })), now });

  assert.deepEqual(run(null).todo, [], 'without now, nothing rolls');
  assert.deepEqual(run('2026-11-25T20:00').todo, [], 'not over yet');
  assert.deepEqual(run('2026-11-25T21:00').todo,
    [{ type: 'next', pid: 'wed', when_text: '2026-12-02T18:30;FREQ=WEEKLY;BYDAY=WE', end_text: '2026-12-02T21:00' }], 'over at its end');
  // Dates missed while the host's browser was closed are skipped.
  assert.equal(run('2026-12-10T09:00').todo[0].when_text, '2026-12-16T18:30;FREQ=WEEKLY;BYDAY=WE');
  // Marking everyone as there doesn't make a repeating post past on its own (that would end the series).
  a.send('host', { type: 'happened' });
  b.send('host', { type: 'answer', status: 'accepted' });
  b.send('host', { type: 'happened' });
  assert.equal(run('2026-11-25T20:00').hosting[0].status, 'full');
  // A one-time post that's over doesn't roll: it's past instead (see below).
  const once = post('once', 1, { when_text: '2026-11-25T18:30' });
  assert.deepEqual(run('2026-12-01T00:00', [once]).todo, [{ type: 'status', pid: 'once', status: 'past' }]);
  // Removed (cancelled) or already past: no next date.
  assert.deepEqual(run('2026-11-26T00:00', [{ ...p, status: 'cancelled' }]).todo, []);
  assert.deepEqual(run('2026-11-26T00:00', [{ ...p, status: 'past' }]).todo, []);
}
{
  // Once the next date is posted: the old one becomes past, whoever's still in it was there, and it never rolls again.
  const p = post('sat', 1, { when_text: '2026-11-14T10:00;FREQ=MONTHLY;BYDAY=2SA' });
  const next = post('sat2', 1, { when_text: '2026-12-12T10:00;FREQ=MONTHLY;BYDAY=2SA', prev: 'sat' });
  const c = channel('sat');
  c.send('host', { type: 'answer', status: 'accepted' });
  const r = derive({ me: { sign: HOST }, posts: [p, next].map(x => ({ post: x, signer: HOST })),
    channels: [{ id: 'chA', role: 'host', opened: 1, messages: c.msgs }], now: '2026-11-20T12:00' });
  assert.deepEqual(r.todo, [{ type: 'happened', ch: 'chA', pid: 'sat' }, { type: 'status', pid: 'sat', status: 'past' }]);
  assert.equal(r.hosting.find(h => h.post.pid === 'sat').status, 'past');
  assert.equal(r.hosting.find(h => h.post.pid === 'sat2').requests.length, 0, 'the next date starts with nobody in it');
}
// A one-time post whose date is over: the host's browser marks whoever's still in as there and makes it past (at its
// end, or with no end, at midnight after its day), and it's out of everyone else's deck and discard pile even before then.
{
  const p = post('picnic', 1, { when_text: '2026-11-25T12:00', end_text: '2026-11-25T15:00' });
  const c = channel('picnic');
  c.send('host', { type: 'answer', status: 'accepted' });
  const host = (now, x = p) => derive({ me: { sign: HOST }, posts: [{ post: x, signer: HOST }],
    channels: [{ id: 'chA', role: 'host', opened: 1, messages: c.msgs }], now });
  assert.deepEqual(host('2026-11-25T14:59').todo, [], 'not over yet');
  const r = host('2026-11-25T15:00');
  assert.deepEqual(r.todo, [{ type: 'happened', ch: 'chA', pid: 'picnic' }, { type: 'status', pid: 'picnic', status: 'past' }], 'over at its end');
  assert.equal(r.hosting[0].status, 'past');
  const noEnd = { ...p, end_text: '' };
  assert.deepEqual(host('2026-11-25T23:59', noEnd).todo, [], 'with no end, not over before midnight');
  assert.equal(host('2026-11-26T00:00', noEnd).todo.at(-1).status, 'past', 'over at midnight');
  assert.deepEqual(host('2026-11-26T00:00', { ...p, status: 'cancelled' }).todo, [], 'removed: left alone');

  const other = (now, passed = []) => derive({ me: { sign: OTHER }, posts: [{ post: p, signer: HOST }], passed, now });
  assert.equal(other('2026-11-25T14:00').deck.length, 1);
  assert.equal(other('2026-11-25T15:00').deck.length, 0, 'out of the deck once over');
  assert.equal(other('2026-11-25T14:00', ['picnic']).swiped.length, 1);
  assert.equal(other('2026-11-25T15:00', ['picnic']).swiped.length, 0, 'and the discard pile');
  // Past events: over by this clock (or made past by the host), latest date first; not removed posts, not my own.
  assert.deepEqual(other('2026-11-25T14:00').past, [], 'not over yet');
  const later = post('later', 1, { when_text: '2026-11-26T12:00', status: 'past' });
  const r2 = derive({ me: { sign: OTHER }, now: '2026-11-25T15:00', posts: [p, later, post('gone', 1, { when_text: '2026-11-20T12:00', status: 'cancelled' })]
    .map(x => ({ post: x, signer: HOST })) });
  assert.deepEqual(r2.past.map(x => x.pid), ['later', 'picnic']);
  assert.deepEqual(host('2026-11-25T15:00').past, [], "the host's own are in Post");
}
console.log('posts.js: all scripted sequences pass');
