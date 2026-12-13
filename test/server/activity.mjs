// The activity chart's numbers (GET /api/activity): every signed-in request marks its account active today, at most
// once a day, and only totals come back.
import assert from 'node:assert/strict';
import { person, BASE } from '../lib.mjs';

const today = new Date().toISOString().slice(0, 10);
const get = async () => (await fetch(BASE + '/api/activity')).json();
const countToday = (d) => new Map(d.days).get(today) || 0;

const before = await get();
assert.equal(before.today, today);
const gina = await person('gina-a'), hank = await person('hank-a');
const after = await get();
assert.ok(countToday(after) >= countToday(before) + 2, 'two new people active today');
assert.ok(after.week >= countToday(after), 'the week includes today');
assert.deepEqual(Object.keys(after).sort(), ['days', 'today', 'week'], 'totals only');

// More requests the same day don't count anyone twice.
const n = countToday(after);
await gina.api('/api/me'); await hank.api('/api/me');
assert.equal(countToday(await get()), n, 'once a day');
assert.equal((await fetch(BASE + '/api/activity?contacts=1')).status, 200, 'no contacts view any more');

// The page is served.
const page = await fetch(BASE + '/activity');
assert.equal(page.status, 200);
assert.match(await page.text(), /<script type="module" src="\/activity.js">/);
console.log('activity: ok');
