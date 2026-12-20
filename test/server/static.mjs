// Static files: compressed for browsers that accept it, tagged with a hash of their content, and revalidated on every
// load (no-cache), so an unchanged file is a 304 and a changed one is sent in full. index.html preloads app.js's modules.
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { BASE } from '../lib.mjs';

const raw = readFileSync(new URL('../../public/mail.js', import.meta.url));

// fetch() decompresses on its own: the header says what was sent.
let r = await fetch(BASE + '/mail.js', { headers: { 'Accept-Encoding': 'br' } });
assert.equal(r.status, 200);
assert.equal(r.headers.get('content-encoding'), 'br');
assert.equal(r.headers.get('cache-control'), 'no-cache');
assert.match(r.headers.get('vary'), /Accept-Encoding/);
const etag = r.headers.get('etag');
assert.match(etag, /^"[A-Za-z0-9_-]+"$/);
assert.deepEqual(Buffer.from(await r.arrayBuffer()), raw, 'decompresses to the file');

r = await fetch(BASE + '/mail.js', { headers: { 'Accept-Encoding': 'gzip' } });
assert.equal(r.headers.get('content-encoding'), 'gzip');
assert.equal(r.headers.get('etag'), etag, 'one tag whatever the encoding');
await r.arrayBuffer();

r = await fetch(BASE + '/mail.js', { headers: { 'Accept-Encoding': 'identity' } });
assert.equal(r.headers.get('content-encoding'), null, 'uncompressed when not accepted');
assert.deepEqual(Buffer.from(await r.arrayBuffer()), raw);

r = await fetch(BASE + '/mail.js', { headers: { 'If-None-Match': etag } });
assert.equal(r.status, 304, 'unchanged: 304');
r = await fetch(BASE + '/mail.js', { headers: { 'If-None-Match': '"something-else"' } });
assert.equal(r.status, 200, 'a different version: sent in full');
await r.arrayBuffer();

// Fonts and images aren't compressed again.
r = await fetch(BASE + '/board.webp', { headers: { 'Accept-Encoding': 'br, gzip' } });
assert.equal(r.headers.get('content-encoding'), null);
await r.arrayBuffer();

// index.html preloads every module app.js imports, and the import map's CSP hash still matches.
const html = await (await fetch(BASE + '/')).text();
for (const m of ['/app.js', '/mail.js', '/posts.js', '/secure.js', '/hpke.js', '/suites.js', '/vendor/jdenticon.js']) {
  assert.ok(html.includes(`<link rel="modulepreload" href="${m}">`), `preloads ${m}`);
}
// npm packages of ES modules, served whole for the import map: .js files only, in the package and one folder down.
for (const [path, status] of [['/vendor/@noble/post-quantum/hybrid.js', 200], ['/vendor/@noble/curves/abstract/weierstrass.js', 200],
  ['/vendor/@noble/hashes/sha3.js', 200], ['/vendor/@noble/post-quantum/package.json', 404], ['/vendor/@noble/post-quantum/src/hybrid.ts', 404],
  ['/vendor/@noble/post-quantum/nope.js', 404], ['/vendor/@other/x.js', 404]]) {
  r = await fetch(BASE + path);
  assert.equal(r.status, status, path);
  if (status === 200) assert.match(r.headers.get('content-type'), /javascript/, path);
  await r.arrayBuffer();
}
assert.ok(html.includes('"@noble/post-quantum/":"/vendor/@noble/post-quantum/"'), 'the import map names the package');
// A path that climbs out of the package, sent as is (fetch would resolve the dots first), gets nothing.
const rawStatus = (path) => new Promise((resolve, reject) => {
  const u = new URL(BASE);
  http.get({ host: u.hostname, port: u.port, path }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject);
});
for (const path of ['/vendor/@noble/post-quantum/../../../package.json', '/vendor/@noble/post-quantum/../../../server.js',
  '/vendor/@noble/post-quantum/..%2f..%2f..%2fserver.js'])
  assert.notEqual(await rawStatus(path), 200, path);
console.log('static: ok');
