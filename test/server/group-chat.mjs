// A plan's group chat with three people in it: the host and two attendees who aren't each other's contacts, so each
// checks the other's messages with the keys in the group's members (from their hellos, via the host), never asking
// the server. Then the host takes one of them out (undo), and the group gets a new secret without them.
import assert from 'node:assert/strict';
import { person } from '../lib.mjs';
const befriend = async (a, b) => {
  await a.sec.vault.update(a.api, d => { d.contacts[b.guid] = { nickname: b.name, tags: [], added: '' }; });
  await b.sec.vault.update(b.api, d => { d.contacts[a.guid] = { nickname: a.name, tags: [], added: '' }; });
};
const host = await person('gc-host'), bob = await person('gc-bob'), carol = await person('gc-carol');
await befriend(host, bob); await befriend(host, carol);
const fields = { title: 'Group picnic', details: '', tags: [], cost_amount: 0, cost_currency: 'USD', location: '', location_name: '',
  online: 1, when_text: '2030-02-01T12:00', max_attendees: 5 };
const { post } = await host.mail.savePost({ kind: 'private', fields, audience: { groups: [], contacts: [bob.guid, carol.guid] }, guids: [bob.guid, carol.guid] });

for (const p of [bob, carol]) {
  const v = await p.mail.loadMail();
  await p.mail.requestJoin(v.posts.get(post.pid), '');
}
let hv = await host.mail.loadMail();
for (const r of hv.hosting[0].requests) await host.mail.sendOn(r.id, { type: 'answer', status: 'accepted' });
// A few rounds: the host opens the group, everyone says hello, the host sends everyone the members.
const settle = async () => { for (let i = 0; i < 3; i++) for (const p of [host, bob, carol]) await p.mail.loadMail(); };
await settle();
hv = await host.mail.loadMail();
const bv = await bob.mail.loadMail(), cv = await carol.mail.loadMail();
const everyone = [host.guid, bob.guid, carol.guid].sort();
assert.deepEqual(hv.hosting[0].group.members.map(p => p.guid), everyone, "the host's members");
assert.deepEqual(bv.requests[0].group.members.map(p => p.guid), everyone, "Bob's");
assert.deepEqual(cv.requests[0].group.members.map(p => p.guid), everyone, "Carol's");
assert.equal(bv.requests[0].group.secret, hv.hosting[0].group.secret);
assert.ok(!bob.sec.vault.data.contacts[carol.guid], "Bob and Carol aren't contacts");

// Everyone says something; everyone reads all of it, in the same order.
await bob.mail.sendGroup(bv.requests[0].group, { type: 'chat', text: 'from Bob' });
await carol.mail.sendGroup(cv.requests[0].group, { type: 'chat', text: 'from Carol' });
await host.mail.sendGroup(hv.hosting[0].group, { type: 'chat', text: 'from the host' });
const said = (p) => p.chat.map(t => t.text);
const want = ['from Bob', 'from Carol', 'from the host'];
assert.deepEqual(said((await host.mail.loadMail()).hosting[0]), want);
assert.deepEqual(said((await bob.mail.loadMail()).requests[0]), want);
assert.deepEqual(said((await carol.mail.loadMail()).requests[0]), want);

// The host takes Carol out (undo, back to pending): a new secret, for Bob only. Carol can't read what's said next.
hv = await host.mail.loadMail();
const carolReq = hv.hosting[0].requests.find(r => r.hello.attendee?.guid === carol.guid);
const oldSecret = hv.hosting[0].group.secret;
await host.mail.sendOn(carolReq.id, { type: 'undo' });
await settle();
hv = await host.mail.loadMail();
assert.notEqual(hv.hosting[0].group.secret, oldSecret, 'a new secret');
assert.deepEqual(hv.hosting[0].group.members.map(p => p.guid), [host.guid, bob.guid].sort());
await host.mail.sendGroup(hv.hosting[0].group, { type: 'chat', text: 'just us now' });
assert.deepEqual(said((await bob.mail.loadMail()).requests[0]), [...want, 'just us now']);
assert.deepEqual(said((await carol.mail.loadMail()).requests[0]), want, "Carol doesn't get the new secret");
console.log('group chat: ok');
