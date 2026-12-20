# Moving Bored's encryption off P-256

Status: decided December 16, 2026. Release A (labels and the registry, suite 1 only) is built. Release B (suite 2 and
the migration) is built and was deployed December 20, 2026, which set the deadline to January 19, 2027, 21:45 UTC.
Release C (the deadline) is built: see [Release C as built](#release-c-as-built). D is not.

### Release C as built

- **When:** the server checks at startup and every hour, and acts once the deadline in `crypto_migration` has passed.
  So release C can be deployed any time before the deadline. It does nothing until then, and acts within an hour of
  it.
- **What goes:**
  - All mail and public posts in suites older than the migration's (`suite < to`).
  - Every account's old keys (the `old_*` columns).
  - The keys of accounts that never moved. Transition statements stay: they're public, and they let a contact who
    comes back later check a move.
- **What's refused from then on:** mail in an older suite (400), and key moves (409).
- **Accounts that never moved:** they have no keys. At their next sign-in, the browser makes new suite 2 keys
  (`PUT /api/me/keys` `reset`, taken only when the account has none). There's no transition statement, so their
  contacts see the keys as changed. Their inbox, vault, contacts, and posts stay. Live posts are signed again and
  shared again, like in 6.3.
- **Vaults:** after the deadline, the browser forgets requests on suite 1 channels (nothing is left on them, and the
  host no longer has them) and kept shares. Kept invitations stay.
- **Tests:** `test/server/deadline.mjs` seeds a database as it would be at the deadline and starts the server past
  it. The browser's `reset` and vault cleanup aren't covered by a test: the test servers can't be run past a deadline
  with browser-made accounts.

### Release B as built

- **Suites:** `WRITE = 2`. New accounts start in suite 2. Channel and group chat secrets are labeled with their suite
  like keys are, and so is what's sealed with them, so the server can tell suite 1 channel and group mail apart from
  suite 2.
- **Group chats:** suite 2 keys are about 5 KB a person, too big to list everyone's in each `group` message. Member
  lists now carry a SHA-256 fingerprint of each person's keys. The host posts the keys once to the group's inbox in
  `roster` messages, and members accept roster keys only where they match a fingerprint. The host replaces a group
  secret that went over a suite 1 channel once everyone in the plan is on a suite 2 channel.
- **Progress:** kept per step, not as a `done` list. Each step tells from the data whether it's done: the server's
  keys (6.1), each post's signer and `sharedKeys` (6.3), each request's `movedFrom`/`movedTo` (6.4), and the account's
  `migrated_at`, plus the vault's `migration.inboxErased` (6.5).
- **Requests:** a moved request is a new `join` carrying `moved: { of, proof }`, and keeps its place in line. The
  host's browser carries an `accepted` or `waitlisted` answer over to the new channel. Until then, both sides show
  the old channel. Once the new channel has caught up, the attendee erases the old channel's inboxes.
- **Main inbox:** the host erases its suite 1 main inbox mail once no request to a live post is waiting to move.
  Unanswered invitations are kept in the vault first, and so are shares from contacts who haven't moved yet.
- **Contacts:** saved keys from an older suite are checked with the server before the main inbox is read. They're
  checked again when a sender or a hello doesn't match them. A contact whose keys changed without a valid transition
  statement is marked `keysChanged`, and the contact sheet says to delete them and invite them again.
- **Server:** migration 9 (old key columns, `key_transition`, `migrated_at`), the `crypto_migration` setting (the
  deadline, set once at startup), `PUT /api/me/keys` `move`, `POST /api/me/migrated`, and `POST /api/mail/erase-old`.
  Mail to a main inbox sealed to keys older than the account's current ones is refused with a 409.
- **Notice:** one push (and ntfy) message to everyone when the server first sets the deadline, and a banner for
  accounts that moved, until dismissed.
- **Limits:** measured with suite 2: a share is about 34 KB, a 6-person roster message about 47 KB (both under the
  64 KB `MAX_MAIL`), and a public post's body about 6.5 KB (under 16 KB), so those stay. `MAX_SEALED` is 3 MB (vaults
  hold each contact's keys) and the request body limit 4 MB. One known limit: the 60 messages an hour a sender may
  send to one inbox caps a roster at about 360 people an hour, which only a rekey of a very large plan reaches.

This document plans how Bored moves from P-256 to hybrid post-quantum cryptography, and sets up the format so the
next move is a configuration change plus new code, not another redesign. It's for contributors and people running a
server. Read [encryption.md](encryption.md) first: this document only describes what changes.

## Contents

1. [Why](#1-why)
2. [Decisions](#2-decisions)
3. [The new algorithms](#3-the-new-algorithms)
4. [Algorithm labels and the registry](#4-algorithm-labels-and-the-registry)
5. [The migration, step by step](#5-the-migration-step-by-step)
6. [What one browser does when it migrates](#6-what-one-browser-does-when-it-migrates)
7. [Server changes](#7-server-changes)
8. [Releases](#8-releases)
9. [Testing](#9-testing)
10. [Risks and limits](#10-risks-and-limits)
11. [Later phases](#11-later-phases)

---

## 1. Why

In December 2026, Anthropic and OpenAI reported a classical (not quantum) attack on "a weaker form" of elliptic-curve
cryptography, estimated to cost hundreds of millions to billions of dollars per use. The NSA, CISA, and ONCD advisory
of December 2 asks operators to move off elliptic curves other than P-384 and P-521, and off EdDSA and pairing-based
cryptography, and to move to post-quantum cryptography. Nobody has published which curves are affected, but P-256
and Curve25519 are the likely ones, and Chrome will stop trusting P-256 certificate authority keys on March 15, 2027.

Every key Bored's own code uses is P-256: chat keys (ECDH), signing keys (ECDSA), and HPKE's DHKEM(P-256). Mail is
kept until an account is deleted, so anyone who has a copy of the database (or a backup) and can break a chat key
can read that person's mail, and every channel and group chat that grew from it.

## 2. Decisions

| Question | Decision |
|---|---|
| New algorithms | Hybrid: ML-KEM-1024 + P-384 for encryption, ML-DSA-65 + ECDSA P-384 for signatures. See [section 3](#3-the-new-algorithms). |
| Library | `@noble/post-quantum`, pinned to an exact version in `package.json` (not copied into the repo). See [section 3.4](#34-the-library). |
| Future switches | Every key, signature, and encrypted object says which algorithm made it, in a label the server can read. See [section 4](#4-algorithm-labels-and-the-registry). |
| What's kept | Connections (contacts and their saved keys), and posts that aren't done (status `open` or `full`), with the people on them: pending, waitlisted, and accepted requests. |
| What's dropped | Chat history, everything about past and cancelled posts, and old mail once what's in it is kept. |
| Transition window | 30 days from the release that starts the migration. After that, the server deletes everything still on P-256. |
| Forward secrecy (a ratchet) | A later phase with its own design. See [section 11](#11-later-phases). |
| The 6j0 ID sign-in handoff | Stays on P-256 for now; a follow-up across `6j0-org-id`, `bored`, `glaze-journal`, and `shopping-list`. |
| Web Push | Stays on P-256: the Web Push standards (RFC 8291 and RFC 8292) require it. Pushes only say "New activity". |

## 3. The new algorithms

### 3.1 Encryption: HPKE with MLKEM1024-P384

Sealed envelopes keep using HPKE (RFC 9180), base mode, with a different suite:

| Part | Now | New |
|---|---|---|
| KEM | DHKEM(P-256, HKDF-SHA256), `0x0010` | MLKEM1024-P384, `0x0051` |
| KDF | HKDF-SHA256, `0x0001` | HKDF-SHA384, `0x0002` |
| AEAD | AES-128-GCM, `0x0001` | AES-256-GCM, `0x0002` |

MLKEM1024-P384 is defined in draft-ietf-hpke-pq (version 05, July 2026), using the construction in
draft-irtf-cfrg-concrete-hybrid-kems and draft-irtf-cfrg-hybrid-kems. Its code point is registered with IANA. In
short:

- The private key is a 32-byte seed. SHAKE256 expands it to 112 bytes: the first 64 are the ML-KEM-1024 seed, and the
  last 48 are the P-384 private scalar (rejected, not reduced, if it's zero or not below the group order).
- The public key is the 1,568-byte ML-KEM public key, then the 97-byte uncompressed P-384 point: 1,665 bytes.
- `enc` is the 1,568-byte ML-KEM ciphertext, then the 97-byte one-time P-384 point: 1,665 bytes.
- The shared secret is `SHA3-256(ss_PQ || ss_T || ct_T || ek_T || "MLKEM1024-P384")`.

Breaking a message takes breaking **both** ML-KEM-1024 and P-384. This is the suite the draft publishes test vectors
for (its appendix A.6), and we check against them.

P-384 rather than X25519 as the classical half: X25519 is in the group of 256-bit curves the NSA advisory appears to
point at; P-384 is the curve the advisory still approves.

Channels, group chats, the vault, and invitations are AES-256-GCM with keys from HKDF. Symmetric cryptography isn't
affected, so they keep their algorithms. What changes for channels and group chats is where their secrets come from
(see [section 4.3](#43-a-channel-is-as-old-as-the-envelope-that-opened-it)).

### 3.2 Signatures: ML-DSA-65 + ECDSA P-384

Each signing key becomes a pair: an ML-DSA-65 key (FIPS 204) and an ECDSA P-384 key. A signature is both
signatures, and it's valid only if **both** check out. The format follows the IETF composite signatures draft
(draft-ietf-lamps-pq-composite-sigs, `MLDSA65-ECDSA-P384-SHA512`), including its prefix, label, and domain
separation, so each half signs the same message representative and neither half can be stripped and used alone.
Confirm the draft's current version and test vectors when building this.

We don't use the library's own `combineSigners`: it's a homemade composite format with no specification, and it's
one of the two findings still open in the library's outside review.

### 3.3 Sizes

| | Now | New |
|---|---|---|
| Chat public key | 65 bytes | 1,665 bytes |
| Signing public key | 65 bytes | 1,952 + 97 = 2,049 bytes |
| Signature | 64 bytes | 3,309 + 96 = about 3,400 bytes |
| Sealed envelope overhead (`enc`) | 65 bytes | 1,665 bytes |

In base64url that's about a third more. This means raising server limits (see [section 7](#7-server-changes)):

- A public post carries the signer's key, the signature, and the reply chat key: about 10 KB of keys before the
  post itself, against today's 16 KB limit.
- A `group` message lists every member's keys: about 5 KB each.
- The vault saves every contact's keys: about 5 KB per contact, against today's 200 KB limit.

Keys are compared by a fingerprint (SHA-256 of the labeled key) instead of today's `x` and `y`, and avatars that use
`x.y` today use the fingerprint.

### 3.4 The library

`@noble/post-quantum` provides ML-KEM, ML-DSA, and the MLKEM1024-P384 hybrid (`ml_kem1024_p384` in `hybrid.js`).
What we know about it, as of December 2026:

- The README says it "has not been independently audited yet". The author self-audited version 0.6.1.
- QuantaKrypto reviewed 0.7.0 and checked fixes in 0.7.1: 18 findings, "no key recovery, no forgery, and no
  plaintext disclosure", 16 fixed. The two still open: `keygen()` doesn't hand back its seed (we make the seed
  ourselves), and `combineSigners` (we don't use it).
- 0.8.0 (December 8) rewrote the core arithmetic for speed and fixed more minor issues. Nobody has reviewed 0.8.0
  from outside.
- It doesn't claim constant-time execution.
- It's ESM-only with `.js` paths, so the browser can load it through the import map (like `libphonenumber-js`)
  without a bundler.

Plan: pin the newest version exactly (no `^` or `~`), run the IETF test vectors for every suite we use in our own
tests, and let Renovate propose upgrades, which the tests then check. The post-quantum private keys live in
JavaScript, so a script in the page could read them; the P-384 halves stay non-extractable in WebCrypto. When
browsers ship ML-KEM and ML-DSA in WebCrypto, the registry can switch to them without a format change (check with
`SubtleCrypto.supports()`).

## 4. Algorithm labels and the registry

### 4.1 Labels

Every key, signature, and encrypted object starts with a short label naming its **suite**. The server can read it.

| Suite | Label | What |
|---|---|---|
| Today's P-256 | `1` | Implied: anything with no label is suite 1. |
| Hybrid | `2` | HPKE MLKEM1024-P384 / HKDF-SHA384 / AES-256-GCM; signatures ML-DSA-65 + ECDSA P-384; AES-256-GCM for symmetric encryption. |

Where the label goes:

- **Keys:** `{ s: 2, pk: "<base64url>" }`, for chat keys and signing keys alike (a signing key's `pk` is the
  composite public key). Suite 1 keys stay JWKs.
- **Signatures and signed records:** from the signer's key's suite (`signer` carries `s`), with the suite's tag in
  the signed bytes. A record needs no label of its own.
- **Mail bodies:** `2.<enc>.<ciphertext>` for sealed envelopes, `2.<iv>.<ciphertext>` for channel and group messages.
- **Encrypted blobs** (vault, wrapped keys, private keys): `2.<iv>.<ciphertext>`.

A suite number covers a whole generation, not one primitive. The next switch is suite 3, and it can change any part.

### 4.2 Labels are authenticated

A label the server can read is also one it can change, so each label is part of what it labels:

- HPKE: the suite goes into `info` (`"bored-v2 seal"`), and HPKE's own key schedule binds the KEM, KDF, and AEAD IDs.
- AES-GCM: the label is in the associated data, with the inbox ID where there is one.
- Signatures: the signed bytes start with `"bored-v2 <kind>\n"`.

Changing a label makes decryption or verification fail.

**Clients never trust a label to decide what's acceptable.** The registry says which suites may be read, and once an
account has migrated, its browser rejects anything new in suite 1. Otherwise a malicious server could hand out old
keys or old-format messages to force people back onto P-256.

### 4.3 A channel is as old as the envelope that opened it

A channel's secret comes from the HPKE envelope that opened it, so a channel opened by a suite 1 envelope is
suite 1, even though its messages are AES-256-GCM. The same goes for a group secret sent over a suite 1 channel.
Channel and group messages are labeled with the suite of the secret, not of the cipher, so the server can tell what
to delete.

### 4.4 The registry

A new module, `public/suites.js`, used by the browser, the server, and the demo bot:

```js
export const SUITES = {
  1: { kem: hpkeP256, sign: ecdsaP256, aead: aesGcm },          // read-only during the migration
  2: { kem: hpkeMlkem1024P384, sign: mldsa65EcdsaP384, aead: aesGcm },
};
export const WRITE = 2;              // the one suite new things are made with
export const READ = new Set([1, 2]); // after the deadline: new Set([2])
```

`public/hpke.js` takes a KEM from the registry instead of hard-coding DHKEM(P-256). `public/envelope.js` and
`public/secure.js` ask the registry for keys, signatures, and seals, and compare keys by fingerprint. The next
switch adds suite 3, flips `WRITE`, and runs the same migration.

## 5. The migration, step by step

This follows the four steps we agreed on.

1. **Labels.** Release the labels and registry with suite 1 only, so the format is in place before anything moves.
   Unlabeled data stays readable as suite 1.
2. **Hybrid suite, and a notice.** Release suite 2, make it the write suite, and set the deadline (30 days from the
   release, kept in `app_settings`). Every screen shows a notice under the alpha note: "We're upgrading Bored's
   encryption. Open Bored before <date> to keep your connections and upcoming plans." Accounts with push turned on
   get one push saying the same.
3. **Migrate as people sign in.** Each browser migrates its account the first time it opens Bored after the release
   (see [section 6](#6-what-one-browser-does-when-it-migrates)). The server marks the account migrated once the
   browser has stored the new keys and finished what it can do alone. The parts that need the other person (moving
   a request's channel, re-sharing a private post with a contact) keep running until the deadline.
4. **Delete, then remove suite 1.** As each account migrates, its browser deletes its suite 1 mail. At the deadline,
   the server deletes everything still in suite 1: mail, public posts, and the old keys. A release after that drops
   suite 1 from the registry and removes its code from the browser, the server, the demo bot, and the tests.

During the window, a browser that has migrated may still have to **write** suite 1: to seal mail to someone who
hasn't migrated yet. That's allowed only for recipients whose newest key is suite 1, and that mail is deleted by the
recipient's own migration or at the deadline.

## 6. What one browser does when it migrates

Each step is safe to run again: someone can close the tab partway through, and the next visit picks up where it
left off. Progress is kept in the vault (`migration: { to: 2, done: [...] }`), and the account flag on the server.

### 6.1 New keys and a transition statement

- Make a suite 2 chat key (a random 32-byte seed) and signing key (an ML-DSA-65 seed and a non-extractable ECDSA
  P-384 key). Store the private halves encrypted with the vault key, like today.
- Make a **transition statement**: the new public keys and the account's GUID, signed by the **old** signing key, with
  the old public keys signed by the **new** one. The server stores it with the new keys.
- The old P-256 keys stay in the vault until the deadline, so this browser can still open old mail and channels.

### 6.2 Connections

- The contacts list is in the vault, which isn't affected. Nothing to do.
- When this browser next looks up a contact (`POST /api/keys`) and finds a suite 2 key, it checks the transition
  statement against the **old keys it saved for that contact**. If both signatures check out, it saves the new keys
  in place of the old ones. If not, the contact shows as "keys changed: invite them again to reconnect", and their
  saved keys aren't replaced.
- Someone who never migrates by the deadline has no transition statement. Their contacts see "keys changed" when
  they come back, and reconnect by invitation.

### 6.3 My open posts (I'm the host)

- The posts are in the vault, which isn't affected.
- **Public posts:** re-sign each live one with the new key and publish it as a new version.
- **Private posts:** re-share each live one with every member of its audience who has migrated. Members who haven't
  get it on a later visit, once they have.
- **Requests on my posts:** nothing to start. The person who asked moves the channel (below). Until they do, this
  browser keeps reading the old channel with the old key.

### 6.4 My requests on open posts (I asked to join)

For each request in the vault whose post is still open, once the host has migrated:

1. Seal a `move` to the host's new chat key (suite 2), naming the old channel by `SHA-256(old secret)` and proving
   it knows the old secret with `HMAC(old secret, "bored-v2 move" || new channel ID)`. A `move` from someone who's
   already matched with the host is also signed with the new signing key, which the host checks against the keys
   it holds for that GUID.
2. The `move` opens a new suite 2 channel. Save its secret in the vault, next to the old one.
3. The host's browser, on reading the `move`, checks the proof against the old channel it already knows, then sends
   the request's current state on the new channel: its `answer` (accepted or waitlisted), and the `group` secret.
   Both sides say `hello` again, since a `hello` signs its channel. A pending request just carries over as pending.
4. Both sides then use only the new channel. The host makes a new group secret for the plan and sends it over the
   new channels, so group chat starts fresh in suite 2.
5. Either side deletes the old channel's two inboxes (see [section 7](#7-server-changes)).

If the host hasn't migrated yet, the attendee's browser tries again on later visits until the deadline.

### 6.5 My main inbox

- Read every suite 1 message once more with the old key. Keep what still matters in the vault: shares of live
  posts, and invitations to connect I haven't answered. Join requests to my live posts stay where they are until the
  attendee moves the channel.
- Delete the rest of my suite 1 main inbox mail.
- Once everything here and in 6.1 to 6.3 is done, tell the server, which marks the account migrated.

### 6.6 Group chats

Chat history isn't kept. Group secrets for live plans are replaced in 6.4 step 4. Old group inboxes are deleted
at the deadline with the rest of suite 1.

## 7. Server changes

- **Labels:** the checks for mail, encrypted blobs, keys, and public posts accept labels, and know which suites are
  readable and writable (the same registry as the browser).
- **Schema:**
  - `users`: new suite 2 key columns, the transition statement, `keys_suite`, and `migrated_at`. Suite 1 keys stay
    in their columns until the deadline.
  - `mail`: a `suite` column, backfilled to 1 for every existing row, so deletion is a query.
  - `public_posts`: a `suite` column, backfilled to 1.
- **Keys:** `PUT /api/me/keys` accepts one move from suite 1 to suite 2, with a valid transition statement (the
  server checks both signatures). `POST /api/keys` returns the newest keys and, during the window, the transition
  statement.
- **Public posts:** `PUT /api/public` accepts a post signed with the account's suite 2 key, and then refuses suite 1
  for that account.
- **Deleting suite 1 mail:** a new endpoint deletes suite 1 mail from inboxes whose tokens the caller sends (so only
  someone who can read an inbox can empty it). Suite 2 mail can't be deleted through it.
- **Migration status:** `POST /api/me/migrated` sets `migrated_at` after checking the account has suite 2 keys.
- **The deadline:** a job that runs at startup and daily. After the deadline, it deletes every suite 1 row from
  `mail` and `public_posts`, and clears suite 1 keys. Accounts without suite 2 keys get new keys at their next
  sign-in.
- **Limits:** raise `MAX_PUBLIC_POST` (16 KB), `MAX_MAIL` (64 KB), and `MAX_SEALED` (200 KB) to fit the larger keys
  and signatures. Exact values come from measuring the largest real cases: a group of 20, and a vault with 200
  contacts.
- **Backups:** suite 1 data stays in database backups until they expire. Check the deployment's backup retention, and
  shorten it for the window if needed.

## 8. Releases

| Release | What | Can roll back? |
|---|---|---|
| A: labels | Registry with suite 1 only, label parsing, the `suite` columns. No visible change. | Yes, but the database is then at version 8, which older code refuses to start on: restore a backup, or drop `idx_mail_suite` and the two `suite` columns and set `PRAGMA user_version = 7`. |
| B: suite 2 | The hybrid suite, `WRITE = 2`, the migration in the browser, the notice, the deadline. | Only before the first account migrates. |
| C: deadline | 30 days after B: the server deletes suite 1 data. | No |
| D: cleanup | Suite 1 code removed. | Yes: no suite 1 data is left by then. |

The demo mode (`DEMO=1`) skips straight to suite 2: its data is throwaway.

## 9. Testing

- **Test vectors:** HPKE MLKEM1024-P384 / HKDF-SHA384 / AES-256-GCM against draft-ietf-hpke-pq's appendix A.6 (and
  the working group's `test-vectors.json`), in `test/unit/hpke-vectors.mjs` next to today's P-256 vectors. Composite
  signatures against the LAMPS draft's vectors.
- **Labels and downgrade:** changing any label fails decryption or verification. A migrated account rejects new
  suite 1 mail, keys, and posts.
- **Server:** the key move, transition statement checks, suite 1 mail deletion, the deadline job, and the limits.
- **Browser (two and three accounts):** migrate in each order (host first, attendee first). A pending, a waitlisted,
  and an accepted request carry over. Contacts update their saved keys. A private post is re-shared. Group chat
  starts fresh. Closing the tab halfway through and opening it again finishes the migration.
- **Never migrated:** after the deadline, the account gets new keys and its contacts see "keys changed".
- **Size:** the largest group message, public post, and vault fit the new limits.

## 10. Risks and limits

- **Copies already taken stay exposed.** Re-encrypting and deleting protects the server's copy from now on. Anyone
  who already copied the database or a backup still has suite 1 data.
- **Transition statements rest on the old keys.** Someone who could break a specific person's P-256 signing key
  during the window could forge their transition and take over their place in their contacts' lists. At the
  estimated cost, that's a targeted, expensive attack. Re-inviting a contact by link is the fully safe route.
- **A `move` for an anonymous request rests on the old channel secret.** Someone who broke the host's old chat key
  knows those secrets and could move a pending anonymous request themselves. They'd gain a stranger's anonymous place
  in a queue. Matched requests also need the new signing key.
- **Post-quantum private keys live in JavaScript**, where a script in the page can read them, unlike today's
  non-extractable keys. A malicious script could already use today's keys, so this adds exposure only after the
  page is closed, through IndexedDB.
- **The library hasn't had a full outside audit**, and doesn't claim constant-time execution. See
  [section 3.4](#34-the-library).
- **The server learns who has migrated**, from the labels. It already sees who's active.
- **Bigger messages.** Every sealed envelope gains about 2.2 KB in base64url, and signatures about 4.5 KB.

## 11. Later phases

- **Forward secrecy.** Today a leaked chat key or vault exposes all past and future mail. Signal's answer is PQXDH
  to start a conversation and the Triple Ratchet (the Double Ratchet with the Sparse Post-Quantum Ratchet, SPQR) after
  it. Neither fits Bored as-is: PQXDH needs a server handing out one-time prekeys, its sign-in isn't quantum-safe, and
  it reveals the sender's identity key, which breaks anonymous requests to join. Signal's specifications also don't
  cover one account on several devices, which Bored does through the vault. A separate design should cover a ratchet
  for channels and group chats (possibly MLS with a post-quantum cipher suite for groups), and how it works across
  devices and with anonymous requests.
- **The 6j0 ID sign-in handoff.** Move the ephemeral P-256 key in `startIdSignIn` and `finishIdSignIn` to
  MLKEM1024-P384, together with `6j0-org-id`, `glaze-journal`, and `shopping-list`.
- **WebCrypto post-quantum algorithms.** When browsers ship ML-KEM and ML-DSA, switch the registry's implementations
  to them, which keeps private keys non-extractable again.

## Sources

- [NSA advisory, analyzed by Filippo Valsorda](https://words.filippo.io/nsa-advisory/)
- [draft-ietf-hpke-pq-05](https://datatracker.ietf.org/doc/html/draft-ietf-hpke-pq-05),
  [draft-irtf-cfrg-concrete-hybrid-kems](https://datatracker.ietf.org/doc/draft-irtf-cfrg-concrete-hybrid-kems/), and
  [draft-irtf-cfrg-hybrid-kems-12](https://datatracker.ietf.org/doc/html/draft-irtf-cfrg-hybrid-kems-12)
- [noble-post-quantum](https://github.com/paulmillr/noble-post-quantum) and its
  [outside review by QuantaKrypto](https://quantakrypto.com/blog/noble-post-quantum-audit-two-rounds-of-findings)
- Signal: [PQXDH](https://signal.org/docs/specifications/pqxdh/),
  [the Double Ratchet, revision 4](https://signal.org/docs/specifications/doubleratchet/), and
  [ML-KEM Braid](https://signal.org/docs/specifications/mlkembraid/)
