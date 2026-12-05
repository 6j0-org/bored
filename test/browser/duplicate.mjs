// The "⋯" menu on cards, and Duplicate: the host duplicates their own past-dated post (its date is over, so it's
// already done; the copy's start moves ahead by whole weeks to the next one to come) and posts the copy; someone else
// duplicates the copy from Discover.
import assert from 'node:assert/strict';
import { browser, finish, wait } from '../lib.mjs';

const A = await browser('dup-host'), B = await browser('dup-other');
const TITLE = `Duplicated picnic ${Date.now() % 100000}`;
const START = '2026-01-05T18:30'; // a Monday, long gone
const cardOf = (title) => `[...document.querySelectorAll('#view .post-card')].find(x => x.querySelector('h2')?.textContent === ${JSON.stringify(title)})`;

// The host posts something public, starting in the past: over already, so their browser makes it past.
await A.tab('post');
await A.ev(`(() => { const f = document.getElementById('newEvent'); f.title.value = ${JSON.stringify(TITLE)}; f.details.value = 'Bring a blanket';
  f.when_text.value = '${START}'; f.when_text.dispatchEvent(new Event('input', { bubbles: true }));
  f.querySelector('input[name=visibility][value=public]').click(); })()`);
await A.ev(`window.confirm = () => true; document.getElementById('newEvent').requestSubmit()`);
await A.until(`${cardOf(TITLE)}`);

// Its card's actions are in the menu, not on the card.
assert.equal(await A.ev(`!${cardOf(TITLE)}.querySelector('.card-actions')`), true, 'no buttons under the card');
await A.until(`${cardOf(TITLE)}.querySelector('.label')?.textContent === 'Done'`, 20000);
assert.deepEqual(await A.ev(`[...${cardOf(TITLE)}.querySelectorAll('.card-menu button')].map(b => b.textContent)`),
  ['Duplicate', 'Delete'], 'the menu of a done post');
await A.ev(`${cardOf(TITLE)}.querySelector('.meatball').click()`);
assert.equal(await A.ev(`${cardOf(TITLE)}.querySelector('.card-menu').matches(':popover-open')`), true, 'the menu opens');
await A.ev(`${cardOf(TITLE)}.querySelector('[data-duplicate]').click()`);
await A.until(`document.querySelector('#sheetForm')`);
assert.equal(await A.ev(`${cardOf(TITLE)}.querySelector('.card-menu').matches(':popover-open')`), false, 'picking closes the menu');

// The sheet is a new post, filled in, with the start moved to the next Monday at 6:30 PM still to come.
const sheet = await A.ev(`(() => { const f = document.getElementById('sheetForm');
  return { heading: f.querySelector('h2').textContent, title: f.title.value, details: f.details.value, start: f.when_text.value,
    publicPicked: f.querySelector('input[name=visibility][value=public]').checked }; })()`);
assert.equal(sheet.heading, 'Duplicate post');
assert.equal(sheet.title, TITLE);
assert.equal(sheet.details, 'Bring a blanket');
assert.equal(sheet.publicPicked, true, 'stays public');
const start = new Date(`${sheet.start}:00`);
assert.ok(start > new Date(), `the start is still to come (${sheet.start})`);
assert.equal(start.getDay(), 1, 'still a Monday');
assert.equal(sheet.start.slice(11), '18:30', 'at the same time');
assert.ok(start - new Date() <= 7 * 86400000, 'within the week');

// Posting the copy leaves two.
await A.ev(`window.confirm = () => true; document.getElementById('sheetForm').requestSubmit()`);
await A.until(`[...document.querySelectorAll('#view .post-card h2')].filter(h => h.textContent === ${JSON.stringify(TITLE)}).length === 2`);

// Someone else sees only the copy in Discover (the first one is over), with Share, Duplicate, and Report or block in its menu.
await B.tab('discover');
await B.until(`[...document.querySelectorAll('.card.top h2, .card.second h2')].some(h => h.textContent === ${JSON.stringify(TITLE)})`, 20000);
for (let i = 0; i < 20 && await B.ev(`document.querySelector('.card.top h2')?.textContent`) !== TITLE; i++) {
  await B.ev(`document.querySelector('.round.no').click()`); await wait(700);
}
assert.deepEqual(await B.ev(`[...document.querySelectorAll('.card.top .card-menu button')].map(b => b.textContent)`),
  ['Share', 'Duplicate', 'Report or block']);
await B.ev(`document.querySelector('.card.top .meatball').click()`);
await B.ev(`document.querySelector('.card.top [data-duplicate]').click()`);
await B.until(`document.querySelector('#sheetForm')`);
assert.equal(await B.ev(`document.getElementById('sheetForm').title.value`), TITLE, "someone else's post duplicates too");
// The deck's arrow keys don't swipe while a sheet (or a menu) is open.
assert.equal(await B.ev(`document.querySelector('.card.top h2').textContent`), TITLE);

A.close(); B.close();
finish('duplicate');
