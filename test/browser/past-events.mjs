// Ended events: the host posts a public event whose date is already over, and their browser makes it past. Someone
// else doesn't see it in Discover's deck, but the "Past events" filter lists it (to look at or duplicate, not to join),
// and turning the filter off brings the deck back.
import assert from 'node:assert/strict';
import { browser, finish } from '../lib.mjs';

const A = await browser('past-host'), B = await browser('past-other');
const TITLE = `Ended picnic ${Date.now() % 100000}`;
const cardOf = (title) => `[...document.querySelectorAll('#view .post-card')].find(x => x.querySelector('h2')?.textContent === ${JSON.stringify(title)})`;

await A.tab('post');
await A.ev(`(() => { const f = document.getElementById('newEvent'); f.title.value = ${JSON.stringify(TITLE)};
  f.when_text.value = '2026-01-05T12:00'; f.when_text.dispatchEvent(new Event('input', { bubbles: true }));
  f.querySelector('input[name=visibility][value=public]').click(); })()`);
await A.ev(`window.confirm = () => true; document.getElementById('newEvent').requestSubmit()`);
await A.until(`${cardOf(TITLE)}?.querySelector('.label')?.textContent === 'Done'`, 20000);

// Not in the deck.
await B.tab('discover');
const search = (q) => B.ev(`(() => { const i = document.querySelector('.tab-search input'); i.value = ${JSON.stringify(q)}; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
await search(TITLE);
await B.until(`!!document.querySelector('#deckHost .empty')`, 20000);

// Past events lists it, read from the server, as an ended card with no Share in its menu.
await B.ev(`(() => { const t = document.querySelector('[data-filters-toggle]'); if (t.getAttribute('aria-expanded') !== 'true') t.click(); })()`);
await B.ev(`document.querySelector('[data-past]').click()`);
await B.until(`!!${cardOf(TITLE)}`, 20000);
assert.equal(await B.ev(`document.querySelector('[data-past]').getAttribute('aria-pressed')`), 'true');
assert.equal(await B.ev(`${cardOf(TITLE)}.querySelector('.label').textContent`), 'Ended');
assert.deepEqual(await B.ev(`[...${cardOf(TITLE)}.querySelectorAll('.card-menu button')].map(b => b.textContent)`),
  ['Duplicate', 'Report or block']);
assert.equal(await B.ev(`!!document.querySelector('#deckHost .card.top')`), false, 'a list, not a deck');

// Off again: the deck, without it.
await B.ev(`document.querySelector('[data-past]').click()`);
await B.until(`!${cardOf(TITLE)} && !!document.querySelector('#deckHost .empty')`, 20000);
assert.equal(await B.ev(`document.querySelector('[data-past]').getAttribute('aria-pressed')`), 'false');

A.close(); B.close();
finish('past-events');
