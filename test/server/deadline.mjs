// The migration's deadline (docs/crypto-migration.md, release C), against a server with its own database: accounts and
// mail as they'd be at the end of the 30 days, the deadline moved into the past, and the server started again.
// Everything in suite 1 goes; accounts that never moved start again with new keys.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { rmSync } from 'node:fs';
import { TMP } from '../lib.mjs';
import { startServer } from '../spawn.mjs';
import { newChatKey, newSignKey, sameKey } from '../../public/suites.js';

const DB_PATH = join(TMP, 'deadline.sqlite');
rmSync(DB_PATH, { force: true });
const env = { DEMO: '', AUTH_MODE: '6j0', ID_ORIGIN: 'http://127.0.0.1:9', DB_PATH, FEEDBACK_PATH: join(TMP, 'deadline.jsonl') };

// First start: the schema, and the migration with its deadline 30 days out.
let srv = await startServer(env);
srv.proc.kill(); await new Promise(r => srv.proc.once('exit', r));
const db = new DatabaseSync(DB_PATH);
const setting = JSON.parse(db.prepare("SELECT value FROM app_settings WHERE key = 'crypto_migration'").get().value);
assert.equal(setting.to, 2);

// moved: suite 2 keys, the suite 1 ones it moved from, and its transition. stuck: never moved, still suite 1.
const blob = () => `${randomBytes(12).toString('base64url')}.${randomBytes(40).toString('base64url')}`;
const j = (k) => JSON.stringify(k);
const c1 = await newChatKey(1), s1 = await newSignKey(1), c2 = await newChatKey(2), s2 = await newSignKey(2);
const user = db.prepare(`INSERT INTO users (guid, chat_pubkey, chat_privkey, sign_pubkey, sign_privkey, inbox_id, vault,
  old_chat_pubkey, old_chat_privkey, old_sign_pubkey, old_sign_privkey, key_transition) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const moved = Number(user.run('guid-moved', j(c2.pub), blob(), j(s2.pub), blob(), 'inbox-moved', blob(), j(c1.pub), blob(), j(s1.pub), blob(), '{"t":1}').lastInsertRowid);
const stuck = Number(user.run('guid-stuck', j(c1.pub), blob(), j(s1.pub), blob(), 'inbox-stuck', blob(), null, null, null, null, null).lastInsertRowid);
const mail = db.prepare('INSERT INTO mail (inbox, body, suite) VALUES (?, ?, ?)');
mail.run('inbox-moved', 'aaaa.bbbb', 1); mail.run('inbox-moved', '2.cccc.dddd', 2); mail.run('some-channel', 'eeee.ffff', 1);
const post = db.prepare('INSERT INTO public_posts (pid, host_id, v, body, live, seq, first_seq, suite) VALUES (?, ?, 1, ?, 1, ?, ?, ?)');
post.run('pid-old', stuck, '{}', 1, 1, 1); post.run('pid-new', moved, '{}', 2, 2, 2);
const sid = randomBytes(24).toString('hex');
db.prepare("INSERT INTO sessions (token, user_id, seen_at) VALUES (?, ?, datetime('now'))").run(sid, stuck);
// The deadline, a minute ago.
db.prepare("UPDATE app_settings SET value = ? WHERE key = 'crypto_migration'").run(j({ ...setting, deadline: new Date(Date.now() - 60_000).toISOString() }));
db.close();

// Second start: past the deadline.
srv = await startServer(env);
const api = async (path, { method = 'GET', body } = {}) => {
  const res = await fetch(srv.base + path, { method, headers: { 'Content-Type': 'application/json', Cookie: `sid=${sid}` }, body: body && JSON.stringify(body) });
  return { status: res.status, data: await res.json().catch(() => ({})) };
};
try {
  assert.match(srv.log(), /Past the suite 2 deadline: deleted 2 mail and 1 public posts, cleared old keys of 1 accounts and the keys of 1 that never moved/);
  const look = new DatabaseSync(DB_PATH, { readOnly: true });
  assert.deepEqual(look.prepare('SELECT body FROM mail ORDER BY id').all().map(r => r.body), ['2.cccc.dddd'], 'only suite 2 mail is left');
  assert.deepEqual(look.prepare('SELECT pid FROM public_posts').all().map(r => r.pid), ['pid-new'], 'and suite 2 posts');
  const m = look.prepare('SELECT * FROM users WHERE id = ?').get(moved), s = look.prepare('SELECT * FROM users WHERE id = ?').get(stuck);
  assert.ok(m.chat_pubkey && m.sign_privkey, 'the moved account keeps its keys');
  assert.equal(m.old_chat_pubkey ?? m.old_chat_privkey ?? m.old_sign_pubkey ?? m.old_sign_privkey, null, 'but not the old ones');
  assert.equal(m.key_transition, '{"t":1}', 'its transition statement stays');
  assert.equal(s.chat_pubkey ?? s.chat_privkey ?? s.sign_pubkey ?? s.sign_privkey, null, "the stuck account's keys are cleared");
  assert.equal(s.inbox_id, 'inbox-stuck', 'its inbox and vault stay');
  look.close();

  // The stuck account signs in: no keys, so its browser makes new ones (reset), once.
  let r = await api('/api/me/keys');
  assert.equal(r.data.chatPubkey, null); assert.equal(r.data.old, null);
  assert.ok(r.data.migration.deadline < new Date().toISOString());
  const c = await newChatKey(), k = await newSignKey(), iv = blob();
  const reset = (extra = {}) => api('/api/me/keys', { method: 'PUT', body: { reset: { chatPubkey: c.pub, chatPrivkey: iv, signPubkey: k.pub, signPrivkey: iv, ...extra } } });
  assert.equal((await reset({ chatPubkey: c1.pub })).status, 400, 'not with suite 1 keys');
  assert.equal((await reset()).status, 200);
  assert.equal((await reset()).status, 409, 'only once');
  r = await api('/api/me/keys');
  assert.ok(sameKey(r.data.chatPubkey, c.pub) && sameKey(r.data.signPubkey, k.pub));
  const keys = (await api('/api/keys', { method: 'POST', body: { guids: ['guid-stuck', 'guid-moved'] } })).data;
  assert.equal(keys['guid-stuck'].transition, undefined, 'no transition: contacts see the keys as changed');
  assert.deepEqual(keys['guid-moved'].transition, { t: 1 });

  // Suite 1 mail isn't taken any more; suite 2 is.
  const send = (body) => api('/api/mail', { method: 'POST', body: { inbox: 'x'.repeat(43), body } });
  assert.equal((await send('aaaa.bbbb')).status, 400, 'suite 1 mail is refused');
  assert.equal((await send('2.aaaa.bbbb')).status, 200);
  console.log('deadline: ok');
} finally { srv.proc.kill(); }
