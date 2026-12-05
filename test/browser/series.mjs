// Repeating posts are one date at a time: the host posts a weekly post whose first date is already over, and their
// browser posts the next date on its own, as a new post with nobody in it, and makes the old one past. Someone else
// sees only the new one.
import assert from 'node:assert/strict';
import { browser, finish } from '../lib.mjs';

const A = await browser('series-host'), B = await browser('series-other');
const TITLE = `Weekly trivia ${Date.now() % 100000}`;
const cards = (P) => P.ev(`[...document.querySelectorAll('#view .post-card')].filter(c => c.querySelector('h2')?.textContent === ${JSON.stringify(TITLE)})
  .map(c => ({ label: c.querySelector('.label').textContent, when: c.querySelector('[data-ics]')?.textContent || '' }))`);

// Eight days ago at 7 PM, repeating weekly: that date and the one after it (yesterday) are over.
await A.tab('post');
const start = await A.ev(`(() => {
  const d = new Date(Date.now() - 8 * 86400000), pad = (n) => String(n).padStart(2, '0');
  const start = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T19:00';
  const f = document.getElementById('newEvent');
  f.title.value = ${JSON.stringify(TITLE)};
  f.when_text.value = start; f.when_text.dispatchEvent(new Event('input', { bubbles: true }));
  const sel = f.when_repeat; sel.value = [...sel.options].find(o => o.dataset.kind === 'weekly').value;
  f.querySelector('input[name=visibility][value=public]').click();
  return start;
})()`);
await A.ev(`window.confirm = () => true; document.getElementById('newEvent').requestSubmit()`);

// The host's Posts: the first date is done, and the next live one is a week after yesterday's (missed) date.
await A.until(`[...document.querySelectorAll('#view .post-card h2')].filter(h => h.textContent === ${JSON.stringify(TITLE)}).length === 2`, 20000)
  .catch(() => {});
const mine = await cards(A);
assert.equal(mine.length, 2, `two posts in the series: ${JSON.stringify(mine)}`);
assert.deepEqual(mine.map(c => c.label).sort(), ['Done', 'Looking']);
const live = mine.find(c => c.label === 'Looking');
const expected = await A.ev(`(() => { const d = new Date(${JSON.stringify(start)}); d.setDate(d.getDate() + 14);
  return d.toLocaleString(undefined, { weekday: 'short', month: 'short', day: 'numeric' }); })()`);
assert.ok(live.when.startsWith(expected), `the next date is two weeks on (${live.when}, expected ${expected})`);
assert.match(live.when, /· Every /, 'and says how it repeats');

// Searching for it leaves just the live one, on top, with nothing behind it.
await B.tab('discover');
await B.ev(`(() => { const i = document.querySelector('.tab-search input'); i.value = ${JSON.stringify(TITLE)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
// (The search waits for typing to pause, so this waits for the deck to settle.)
await B.until(`document.querySelector('.card.top h2')?.textContent === ${JSON.stringify(TITLE)} && !document.querySelector('.deck .card.second')`, 20000);
assert.equal(await B.ev(`document.querySelector('.card.top [data-ics]').textContent`), live.when);

A.close(); B.close();
finish('series');
