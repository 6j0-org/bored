import { DatabaseSync } from 'node:sqlite';

// DEMO=1 runs a throwaway demo site (see demo.js): an in-memory database, ignoring DB_PATH, so demo accounts and
// demo content never land in a real database. Everything is gone when the server stops.
export const DEMO = /^(1|true|yes|on)$/i.test(process.env.DEMO || '');
export const db = new DatabaseSync(DEMO ? ':memory:' : process.env.DB_PATH || new URL('./data.sqlite', import.meta.url).pathname);

// A database from before the schema was reset (it still has the old events table) can't be upgraded.
if (db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'events'").get())
  throw new Error('This database is from an older, incompatible version of Bored (before the schema was reset). Delete it (data.sqlite and its -wal and -shm files) to start fresh.');

db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

-- Accounts have no name, email, or password: just a random GUID, authenticated by passkeys.
-- Everything private is encrypted in the browser; the server only ever stores ciphertext ("iv.ciphertext", base64url).
CREATE TABLE IF NOT EXISTS users (
  id              INTEGER PRIMARY KEY,
  guid            TEXT NOT NULL UNIQUE,
  chat_pubkey     TEXT,                              -- ECDH P-256 public key (JWK JSON): mail is sealed to it
  chat_privkey    TEXT,                              -- matching private key, encrypted with the vault key
  sign_pubkey     TEXT,                              -- ECDSA P-256 public key (JWK JSON): signs posts and identities
  sign_privkey    TEXT,                              -- matching private key, encrypted with the vault key
  inbox_id        TEXT UNIQUE,                       -- main inbox: SHA-256 of a read token only the vault holds, base64url
  vault           TEXT,                              -- encrypted contacts, posts, and requests, see public/secure.js
  vault_version   INTEGER NOT NULL DEFAULT 0,        -- optimistic concurrency for vault writes
  created_at      TEXT NOT NULL DEFAULT (datetime('now'))
);

-- One row per passkey. wrapped_key is the vault key encrypted with a key derived from this passkey's PRF output.
CREATE TABLE IF NOT EXISTS passkeys (
  id            INTEGER PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  credential_id TEXT NOT NULL UNIQUE,                -- base64url
  public_key    TEXT NOT NULL,                       -- SPKI DER, base64url
  alg           INTEGER NOT NULL,                    -- COSE: -7 ES256, -257 RS256
  sign_count    INTEGER NOT NULL DEFAULT 0,
  wrapped_key   TEXT NOT NULL,
  created_at    TEXT NOT NULL DEFAULT (datetime('now')),
  last_used_at  TEXT
);

-- AUTH_MODE=6j0 only: links an account to a 6j0 ID instead of to local passkeys. sub is the 6j0 ID's GUID from
-- the ID server; it stays on this server and is never shown to other users (they see users.guid).
-- wrapped_key is the vault key encrypted with a key derived from the app key the ID server hands the browser.
CREATE TABLE IF NOT EXISTS id_accounts (
  user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  sub         TEXT NOT NULL UNIQUE,
  wrapped_key TEXT NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Mail (see public/envelope.js): sealed envelopes and channel messages, filed by inbox. No sender.
CREATE TABLE IF NOT EXISTS mail (
  id         INTEGER PRIMARY KEY,
  inbox      TEXT NOT NULL,  -- inbox ID (SHA-256 of the read token), base64url
  body       TEXT NOT NULL,  -- ciphertext
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_mail_inbox ON mail(inbox, id);

-- Hosts' signed public posts: readable by anyone, but only the host can make or change them.
CREATE TABLE IF NOT EXISTS public_posts (
  pid        TEXT PRIMARY KEY,  -- random ID the host's browser picks
  host_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  v          INTEGER NOT NULL,  -- version: each update must be higher
  body       TEXT NOT NULL,     -- the signed record, JSON: { body, sig, signer }
  live       INTEGER NOT NULL DEFAULT 1,  -- 0 once it's past or cancelled
  seq        INTEGER NOT NULL DEFAULT 0,  -- change counter: each publish or update gets one more than the highest
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_public_posts_seq ON public_posts(seq);

-- Invitations to connect. An invite is a link its owner shares however they like, usable until they delete it.
-- Only a hash of the link's token is stored. Connecting takes both people: whoever opens the link asks to connect
-- (a connection_request), and the owner confirms or declines it in their Confirm tab. A connection (a < b) makes two
-- people contacts.
CREATE TABLE IF NOT EXISTS invites (
  id         INTEGER PRIMARY KEY,
  owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  uses       INTEGER NOT NULL DEFAULT 0,  -- how many people connected through it (confirmed)
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_invites_owner ON invites(owner_id);
CREATE TABLE IF NOT EXISTS connections (
  a          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  b          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (a, b),
  CHECK (a < b)
);
CREATE INDEX IF NOT EXISTS idx_connections_b ON connections(b);
-- status: pending (waiting for the invite's owner) | accepted (connected) | declined
CREATE TABLE IF NOT EXISTS connection_requests (
  id           INTEGER PRIMARY KEY,
  owner_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  requester_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  invite_id    INTEGER REFERENCES invites(id) ON DELETE SET NULL,
  status       TEXT NOT NULL DEFAULT 'pending',
  note         TEXT NOT NULL DEFAULT '', -- the nickname the requester suggests, encrypted with the invite link's key
  created_at   TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (owner_id, requester_id)
);

-- Web push: a device's push subscription (from the browser's PushManager), and a small key-value table for server
-- settings such as this server's VAPID key pair (see push.js).
CREATE TABLE IF NOT EXISTS push_subscriptions (
  id         INTEGER PRIMARY KEY,
  user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint   TEXT NOT NULL UNIQUE,  -- the push service URL for this device
  p256dh     TEXT NOT NULL,         -- the device's public key, base64url
  auth       TEXT NOT NULL,         -- the device's auth secret, base64url
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_push_user ON push_subscriptions(user_id);
CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`);

// ---------- migrations ----------
// The CREATE TABLEs above are the schema as of the first real users. Once anyone depends on a database, they never
// change: every change is a migration below. Append one, never edit or reorder old ones. The database's PRAGMA
// user_version counts how many have run; on startup the rest run in order, each in its own transaction with the
// version bump, so a failure leaves the database on the last good version.
const MIGRATIONS = [
  // 1. Reports on public posts, so people can hide posts enough people reported (see public/moderation.js). `who` is a
  // keyed hash of the account and the post (server.js reporterOf), so a copy of the table alone doesn't say who
  // reported what. No timestamps.
  `CREATE TABLE post_reports (
     pid    TEXT NOT NULL REFERENCES public_posts(pid) ON DELETE CASCADE,
     who    TEXT NOT NULL,
     reason TEXT NOT NULL,
     PRIMARY KEY (pid, who, reason)
   ) WITHOUT ROWID;`,
  // 2. When each session was last used, so the sign-in cookie can be renewed while someone keeps using Bored, and a
  // session unused for SESSION_DAYS (server.js) stops working. Existing sessions count from when they were made.
  `ALTER TABLE sessions ADD COLUMN seen_at TEXT;
   UPDATE sessions SET seen_at = created_at;`,
  // 3. Notifications through ntfy (server.js, "ntfy"), for phones without Google Play services: at most one topic per
  // account, on one of the servers in NTFY_SERVERS. click is the app's origin, for the link a tapped notification opens.
  `CREATE TABLE ntfy_topics (
     user_id    INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
     server     TEXT NOT NULL,
     topic      TEXT NOT NULL UNIQUE,
     click      TEXT NOT NULL,
     created_at TEXT NOT NULL DEFAULT (datetime('now'))
   );`,
  // 4. "New posts in Discover" notifications (server.js, "Discover news"): whether each account wants them (on unless
  // turned off), and the seq each public post first got, so an update doesn't count as a new post.
  `ALTER TABLE users ADD COLUMN discover_news INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE public_posts ADD COLUMN first_seq INTEGER NOT NULL DEFAULT 0;
   UPDATE public_posts SET first_seq = seq;`,
  // 5. AUTH_MODE=6j0: whether the 6j0 ID's account key is saved, from the sign-in token's saved claim (0: a
  // temporary ID, so it lives in one browser and Bored warns), and when that was last checked, so Bored re-runs
  // sign-in now and then to notice a save (and keep the ID in use, so it isn't deleted as unused). NULL saved
  // means the ID server didn't say, which counts as saved.
  `ALTER TABLE id_accounts ADD COLUMN id_saved INTEGER;
   ALTER TABLE id_accounts ADD COLUMN checked_at TEXT;`,
  // 6. Bored's own passkeys (AUTH_MODE=local) are gone: everyone signs in with a 6j0 ID (id_accounts). An
  // account that had only passkeys can't be signed in to any more.
  `DROP TABLE passkeys;`,
  // 7. The public activity chart (server.js, "activity"). active_days: which days (UTC) each account used Bored, kept
  // only for the past week, so "active users this week" counts each person once; erased with the account.
  // activity_totals: how many accounts were active each day, with no accounts, kept for a year. Both are filled in
  // from what the database already knew: sign-up days, session starts, and the day each session was last used.
  `CREATE TABLE active_days (
     user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
     day     TEXT NOT NULL,
     PRIMARY KEY (user_id, day)
   ) WITHOUT ROWID;
   CREATE INDEX idx_active_days_day ON active_days(day);
   CREATE TABLE activity_totals (day TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID;
   INSERT OR IGNORE INTO active_days SELECT id, date(created_at) FROM users;
   INSERT OR IGNORE INTO active_days SELECT user_id, date(created_at) FROM sessions;
   INSERT OR IGNORE INTO active_days SELECT user_id, date(seen_at) FROM sessions WHERE seen_at IS NOT NULL;
   INSERT OR IGNORE INTO active_days SELECT user_id, date(checked_at) FROM id_accounts WHERE checked_at IS NOT NULL;
   INSERT INTO activity_totals SELECT day, COUNT(*) FROM active_days GROUP BY day;`,
  // 8. Which cryptographic suite made each piece of mail and each public post (public/suites.js), so a suite can be
  // retired by deleting what it made (docs/crypto-migration.md). Everything so far is suite 1 (P-256).
  `ALTER TABLE mail ADD COLUMN suite INTEGER NOT NULL DEFAULT 1;
   ALTER TABLE public_posts ADD COLUMN suite INTEGER NOT NULL DEFAULT 1;
   CREATE INDEX idx_mail_suite ON mail(suite);`,
  // 9. Moving an account to a new suite (docs/crypto-migration.md): the chat_ and sign_ columns hold its newest keys,
  // and old_ the ones it moved from, until the migration's deadline, so its other devices can still open old mail.
  // key_transition is the signed statement its contacts check before saving the new keys (public/envelope.js).
  // migrated_at is when its browser finished what it could do alone.
  `ALTER TABLE users ADD COLUMN old_chat_pubkey TEXT;
   ALTER TABLE users ADD COLUMN old_chat_privkey TEXT;
   ALTER TABLE users ADD COLUMN old_sign_pubkey TEXT;
   ALTER TABLE users ADD COLUMN old_sign_privkey TEXT;
   ALTER TABLE users ADD COLUMN key_transition TEXT;
   ALTER TABLE users ADD COLUMN migrated_at TEXT;`,
];

function migrate() {
  const from = db.prepare('PRAGMA user_version').get().user_version;
  if (from > MIGRATIONS.length) throw new Error(`Database is at version ${from}, newer than this code (${MIGRATIONS.length})`);
  for (let v = from; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
      console.log(`Database migrated to version ${v + 1}`);
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
}
migrate();
