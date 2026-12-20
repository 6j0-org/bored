// Moving everyone to suite 2 (docs/crypto-migration.md, section 6), end to end: three suite 1 accounts with a private
// plan (the host and a contact, matched, in its group chat) and a public post (a stranger's request, pending). Then
// each opens Bored again, in turns, and moves: keys, contacts, posts, requests, group chat, and old mail.
import assert from 'node:assert/strict';
import { BASE, copyApp } from '../lib.mjs';
import { suiteOfKey, sameKey, unlabel } from '../../public/suites.js';

// A suite 1 account, as before the move: ensureKeys leaves the move out.
async function oldPerson(name) {
  const p = await copyApp(name);
  await p.sec.createDemoAccount(p.api, { suite: 1 }); await p.sec.vault.load(p.api); await p.sec.ensureKeys(p.api, { move: false });
  p.mail.initMail(p.api);
  return { name, ...p, guid: p.sec.myPublicKeys().guid };
}
// Open Bored again: the keys are checked (and moved), the mail read from the start, and acted on.
async function reopen(p) {
  p.sec.recheckKeys(); await p.sec.ensureKeys(p.api);
  p.mail.resetMail();
  return p.mail.loadMail();
}
const settle = async (...people) => { for (let i = 0; i < 3; i++) for (const p of people) await p.mail.loadMail(); };
const bodies = async (token) => (await (await fetch(BASE + '/api/mail/read', { method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ inboxes: [{ token, after: 0 }] }) })).json()).mail[0].map(m => m.body);

const host = await oldPerson('mv-host'), ann = await oldPerson('mv-ann'), ben = await oldPerson('mv-ben');
await host.sec.vault.update(host.api, d => { d.contacts[ann.guid] = { nickname: 'Ann', tags: [], added: '' }; });
await ann.sec.vault.update(ann.api, d => { d.contacts[host.guid] = { nickname: 'Host', tags: [], added: '' }; });
const fields = (title) => ({ title, details: '', tags: [], cost_amount: 0, cost_currency: 'USD', location: '', location_name: '',
  online: 1, when_text: '2030-02-01T12:00', max_attendees: 5 });
const { post: priv } = await host.mail.savePost({ kind: 'private', fields: fields('Board games'), audience: { groups: [], contacts: [ann.guid] }, guids: [ann.guid] });
const { post: pub } = await host.mail.savePost({ kind: 'public', fields: fields('Kite flying') });

// Before: Ann is in the private plan, in its group chat; Ben asked to join the public one.
await ann.mail.requestJoin((await ann.mail.loadMail()).posts.get(priv.pid), 'count me in');
await ben.mail.requestJoin((await ben.mail.loadMail()).posts.get(pub.pid), 'kites!');
let hv = await host.mail.loadMail();
await host.mail.sendOn(hv.hosting.find(h => h.post.pid === priv.pid).requests[0].id, { type: 'answer', status: 'accepted' });
await settle(host, ann, ben);
let av = await ann.mail.loadMail();
assert.equal(unlabel(av.requests[0].group.secret).suite, 2, 'group secrets are made in the newest suite');
await ann.mail.sendGroup(av.requests[0].group, { type: 'chat', text: 'before' });
const oldAnnCh = av.requests[0].id;
assert.equal(unlabel(oldAnnCh).suite, 1, "Ann's request is on a suite 1 channel");

// The host opens Bored: new keys, posts signed again, Ann's share again (still to her old keys), finished.
hv = await reopen(host);
const hostKeys = host.sec.myPublicKeys();
assert.equal(suiteOfKey(hostKeys.chat), 2); assert.equal(suiteOfKey(hostKeys.sign), 2);
assert.ok(host.sec.migrationState().migratedAt, 'the host finished moving');
assert.ok(sameKey(hv.posts.get(pub.pid).signer, hostKeys.sign), 'the public post is signed with the new key');
assert.ok(sameKey(hv.posts.get(priv.pid).reply.chat, hostKeys.chat), 'and requests go to the new chat key');
assert.equal(hv.hosting.find(h => h.post.pid === priv.pid).requests[0].status, 'accepted', "Ann's request still reads");
assert.equal(hv.hosting.find(h => h.post.pid === pub.pid).requests[0].status, 'pending', "and Ben's");
assert.ok(!host.sec.vault.data.migration?.inboxErased, "the main inbox waits for the requests to move");

// Ann opens Bored: her keys move, her saved keys for the host move with the transition statement, and her request
// moves to a new channel to the host's new key. Until the host answers there, she still sees the old one.
av = await reopen(ann);
assert.equal(suiteOfKey(ann.sec.myPublicKeys().chat), 2);
assert.ok(sameKey(ann.sec.vault.data.contacts[host.guid].keys.sign, hostKeys.sign), "Ann has the host's new keys");
assert.ok(!ann.sec.vault.data.contacts[host.guid].keysChanged);
const annReq = Object.entries(ann.sec.vault.data.requests).find(([, r]) => r.movedFrom === oldAnnCh);
assert.ok(annReq, 'the request moved');
assert.equal(unlabel(annReq[0]).suite, 2, 'to a suite 2 channel');
assert.equal(av.requests.length, 1);
assert.equal(av.requests[0].id, oldAnnCh, 'still the old channel, until the host carries the answer over');
assert.equal(av.requests[0].status, 'accepted');

// The host reads the move, checks it, and answers on the new channel; Ann then erases the old one; both say hello
// again, and the host makes a new group secret, since the old one went over a suite 1 channel.
await settle(host, ann);
hv = await host.mail.loadMail(); av = await ann.mail.loadMail();
const hostPriv = hv.hosting.find(h => h.post.pid === priv.pid);
assert.equal(hostPriv.requests.length, 1, 'one request, not two');
assert.equal(hostPriv.requests[0].id, annReq[0], 'on the new channel');
assert.equal(hostPriv.requests[0].status, 'accepted');
assert.equal(hostPriv.requests[0].note, 'count me in', 'the note came along');
assert.equal(hostPriv.requests[0].hello.attendee?.guid, ann.guid, 'Ann said hello on it');
assert.equal(av.requests[0].id, annReq[0]);
assert.ok(!ann.sec.vault.data.requests[oldAnnCh], 'Ann forgot the old channel');
const oldCh = await ann.sec.channelOf(oldAnnCh);
assert.deepEqual([...await bodies(oldCh.openerInbox), ...await bodies(oldCh.recipientInbox)], [], 'and erased it');
assert.equal(unlabel(hostPriv.group.secret).suite, 2);
assert.equal(av.requests[0].group.secret, hostPriv.group.secret, 'a new group secret, which Ann has');
assert.deepEqual(hostPriv.group.members.map(m => m.guid), [host.guid, ann.guid].sort());
await host.mail.sendGroup(hostPriv.group, { type: 'chat', text: 'after' });
av = await ann.mail.loadMail();
assert.deepEqual(av.requests[0].chat.map(t => t.text), ['after'], "the new group chat (what was said before isn't kept)");
assert.ok(sameKey(host.sec.vault.data.contacts[ann.guid].keys.chat, ann.sec.myPublicKeys().chat), "the host has Ann's new keys");
assert.equal(host.sec.vault.data.posts[priv.pid].sharedKeys[ann.guid], `2.${ann.sec.myPublicKeys().chat.pk}`, 'and shared the post again to them');

// Ben, a stranger with a pending request on the public post: it moves, pending, and the old channel goes.
const oldBenCh = (await ben.mail.loadMail()).requests[0].id;
let bv = await reopen(ben);
await settle(host, ben);
bv = await ben.mail.loadMail(); hv = await host.mail.loadMail();
assert.equal(bv.requests.length, 1);
assert.notEqual(bv.requests[0].id, oldBenCh);
assert.equal(bv.requests[0].status, 'pending');
const hostPub = hv.hosting.find(h => h.post.pid === pub.pid);
assert.equal(hostPub.requests.length, 1);
assert.equal(hostPub.requests[0].id, bv.requests[0].id, 'the host has it on the new channel');
assert.equal(hostPub.requests[0].note, 'kites!');

// Nothing is waiting to move now, so the host's old main inbox mail is erased, and only suite 2 mail is left.
await host.mail.loadMail();
assert.ok(host.sec.vault.data.migration?.inboxErased, "the host's old mail is erased");
for (const p of [host, ann, ben]) {
  const left = await bodies(p.sec.vault.data.inbox);
  assert.ok(left.every(b => unlabel(b).suite === 2), `${p.name}'s main inbox has only suite 2 mail`);
}
console.log('migration end to end: ok');
