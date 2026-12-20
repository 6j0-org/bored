// The server and suite labels (public/suites.js): it takes unlabeled (suite 1) mail, encrypted values, keys, and
// public posts as before, and refuses anything labeled with a suite it doesn't read, or keys from another suite.
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { BASE, person } from '../lib.mjs';

const a = await person('suites-a');
const idOf = (t) => createHash('sha256').update(t).digest('base64url');
const token = randomBytes(32).toString('base64url'), inbox = idOf(token);
const read = async () => (await (await fetch(BASE + '/api/mail/read', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ inboxes: [{ token, after: 0 }] }),
})).json()).mail[0].map(m => m.body);
const bad = (status) => (e) => e.status === status;

// Mail (to an inbox that belongs to no account): unlabeled, suite 1, and suite 2 are taken; suites the server doesn't read are refused, whole batches at once.
await a.api('/api/mail', { method: 'POST', body: { inbox, body: 'aaaa.bbbb' } });
await a.api('/api/mail', { method: 'POST', body: { inbox, body: '1.aaaa.bbbb' } });
await a.api('/api/mail', { method: 'POST', body: { inbox, body: '2.aaaa.bbbb' } });
await assert.rejects(a.api('/api/mail', { method: 'POST', body: { inbox, body: '9.aaaa.bbbb' } }), bad(400), 'suite 9');
await assert.rejects(a.api('/api/mail', { method: 'POST', body: { inbox, body: '999.aaaa.bbbb' } }), bad(400), 'suite 999');
await assert.rejects(a.api('/api/mail', { method: 'POST', body: { batch: [{ inbox, body: 'cccc.dddd' }, { inbox, body: '7.eeee.ffff' }] } }), bad(400));
assert.deepEqual(await read(), ['aaaa.bbbb', '1.aaaa.bbbb', '2.aaaa.bbbb'], 'nothing from a refused batch was stored');

// Encrypted values (the vault here): the same rules.
const vault = await a.api('/api/vault');
const iv = 'A'.repeat(16);
await assert.rejects(a.api('/api/vault', { method: 'PUT', body: { data: `9.${iv}.xyz`, version: vault.version } }), bad(400), 'vault in suite 9');
await assert.rejects(a.api('/api/vault', { method: 'PUT', body: { data: `${iv}x.xyz`, version: vault.version } }), bad(400), 'bad IV');

// Keys: an account's new keys must be valid, and from the suite new keys are made with. The key is checked before
// anything else, so these are 400s, not the 409 an account that already has a signing key gets.
const register = (chatPubkey) => a.api('/api/demo/register', { method: 'POST', body: { chatPubkey, chatPrivkey: `${iv}.xyz`, vault: `${iv}.xyz` } });
await assert.rejects(register({ s: 2, pk: 'abc' }), bad(400), 'a chat key from suite 2');
const mine = await a.api('/api/me/keys');
assert.equal(mine.signPubkey?.s, 2, 'new accounts get suite 2 keys');
await assert.rejects(register({ kty: 'EC', crv: 'P-256', x: 'AAAA', y: 'AAAA' }), bad(400), 'not a point on the curve');
await assert.rejects(register({ s: 9, pk: 'abc' }), bad(400), 'a suite the server does not read');
const putSign = (signPubkey) => a.api('/api/me/keys', { method: 'PUT', body: { signPubkey, signPrivkey: `${iv}.xyz` } });
await assert.rejects(putSign({ s: 2, pk: 'abc' }), bad(400), 'a broken suite 2 signing key');
await assert.rejects(putSign(mine.signPubkey), bad(409), 'a good key, but the account has one');

// Public posts: still signed and checked as before (the server now verifies with public/envelope.js).
const fields = { title: 'Suites test', details: 'From test/server/suites.mjs', tags: ['help'], cost_amount: 0, cost_currency: 'USD',
  location: '32.7157,-117.1611', location_name: 'My street', online: 0, when_text: '2030-03-01T09:00', max_attendees: null };
const { post } = await a.mail.savePost({ kind: 'public', fields });
const pub = await (await fetch(BASE + '/api/public/read', {
  method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ after: 0, pids: [post.pid] }),
})).json();
const record = pub.posts.find(r => JSON.parse(r.body).pid === post.pid);
assert.equal(record?.signer.s, 2, 'a suite 2 post');
// Re-publishing it with a forged signature is refused.
const forged = { ...record, body: record.body.replace('Suites test', 'Forged test') };
await assert.rejects(a.api('/api/public', { method: 'PUT', body: { record: { ...forged, body: forged.body.replace(/"v":\d+/, '"v":99') } } }), bad(400));

console.log('Server suites: labels, keys, and signatures ok');
