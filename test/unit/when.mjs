import assert from 'node:assert/strict';
import { parseEnd, composeEnd, shiftEnd, whenLabel, occursBetween, sunsetAt, occurrenceOver, nextOccurrence } from '../../public/when.js';
import { icsFor } from '../../public/ics.js';

const opts = { locale: 'en-US', today: '2026-11-21' };

// composeEnd: optional, after the start, within 14 days; seconds are dropped.
assert.equal(composeEnd('2026-11-27T18:30', ''), '');
assert.equal(composeEnd('2026-11-27T18:30', '2026-11-27T21:00:00'), '2026-11-27T21:00');
assert.throws(() => composeEnd('', '2026-11-27T21:00'), /start time before an end/);
assert.throws(() => composeEnd('2026-11-27T18:30', '2026-11-27T18:30'), /after the start/);
assert.throws(() => composeEnd('2026-11-27T18:30', '2026-12-12T18:30'), /within 14 days/);
assert.throws(() => composeEnd('2026-11-27T18:30', 'tomorrow'), /date and time/);
assert.equal(parseEnd('2026-11-27T18:30', '2026-11-27T12:00'), null, 'an end before the start is ignored');

// shiftEnd: moving the start keeps the length.
assert.equal(shiftEnd('2026-11-27T18:30', '2026-11-28T20:00', '2026-11-27T21:00'), '2026-11-28T22:30');
assert.equal(shiftEnd('', '2026-11-28T20:00', '2026-11-27T21:00'), '2026-11-27T21:00');

// Labels, with and without an end.
assert.equal(whenLabel('2026-11-27T18:30', opts), 'Fri, Nov 27, 6:30 PM');
assert.match(whenLabel('2026-11-27T18:30', { ...opts, end: '2026-11-27T21:00' }), /^Fri, Nov 27, 6:30\s–\s9:00\sPM$/);
// A repeating post is for its own date, then says how it repeats.
assert.match(whenLabel('2026-11-25T18:30;FREQ=WEEKLY;BYDAY=WE', { ...opts, end: '2026-11-25T21:00' }), /^Wed, Nov 25, 6:30\s–\s9:00\sPM · Every Wednesday$/);
assert.match(whenLabel('2026-11-25T22:00;FREQ=WEEKLY;BYDAY=WE', { ...opts, end: '2026-11-26T02:00' }), /^Wed, Nov 25, 10:00\sPM\s–\sThu, Nov 26, 2:00\sAM · Every Wednesday$/);

// occurrenceOver: at the end, or with none, at midnight after the start day (but at least 3 hours after the start).
assert.equal(occurrenceOver('2026-11-25T18:30', '2026-11-25T21:00', '2026-11-25T20:59'), false);
assert.equal(occurrenceOver('2026-11-25T18:30', '2026-11-25T21:00', '2026-11-25T21:00'), true);
assert.equal(occurrenceOver('2026-11-25T18:30', '', '2026-11-25T23:59'), false);
assert.equal(occurrenceOver('2026-11-25T18:30', '', '2026-11-26T00:00'), true);
assert.equal(occurrenceOver('2026-11-25T23:00', '', '2026-11-26T01:59'), false, 'a late start gets 3 hours');
assert.equal(occurrenceOver('', '', '2026-11-26T00:00'), false);

// nextOccurrence: the next date by the same rule, re-made for that date, with the end the same length after it.
assert.equal(nextOccurrence('2026-11-25T18:30', '', '2026-12-01T00:00'), null, "a one-time post doesn't repeat");
assert.deepEqual(nextOccurrence('2026-11-25T22:00;FREQ=WEEKLY;INTERVAL=2;BYDAY=WE', '2026-11-26T02:00'),
  { when_text: '2026-12-09T22:00;FREQ=WEEKLY;INTERVAL=2;BYDAY=WE', end_text: '2026-12-10T02:00' });
assert.equal(nextOccurrence('2026-11-30T09:00;FREQ=DAILY', '').when_text, '2026-12-01T09:00;FREQ=DAILY');
assert.equal(nextOccurrence('2026-10-31T09:00;FREQ=MONTHLY;BYMONTHDAY=31', '').when_text, '2026-12-31T09:00;FREQ=MONTHLY;BYMONTHDAY=31', 'no Nov 31');
assert.equal(nextOccurrence('2026-11-14T10:00;FREQ=MONTHLY;BYDAY=2SA', '').when_text, '2026-12-12T10:00;FREQ=MONTHLY;BYDAY=2SA');
assert.equal(nextOccurrence('2026-11-28T10:00;FREQ=MONTHLY;BYDAY=-1SA', '').when_text, '2026-12-26T10:00;FREQ=MONTHLY;BYDAY=-1SA');
assert.equal(nextOccurrence('2026-11-25T18:30;FREQ=WEEKLY;BYDAY=WE', '', '2026-12-09T19:00').when_text,
  '2026-12-09T18:30;FREQ=WEEKLY;BYDAY=WE', 'skips dates already over, but not one still going');

// Days: an overnight event counts on the day it runs into, but ending at midnight doesn't.
assert.equal(occursBetween('2026-11-27T22:00', '2026-11-28', '2026-11-28'), false);
assert.equal(occursBetween('2026-11-27T22:00', '2026-11-28', '2026-11-28', '2026-11-28T02:00'), true);
assert.equal(occursBetween('2026-11-27T22:00', '2026-11-28', '2026-11-28', '2026-11-28T00:00'), false);
assert.equal(occursBetween('2026-11-25T22:00;FREQ=WEEKLY;BYDAY=WE', '2026-12-03', '2026-12-03', '2026-11-26T02:00'), true, 'Thursday after a Wednesday');
assert.equal(occursBetween('2026-11-25T22:00;FREQ=WEEKLY;BYDAY=WE', '2026-12-04', '2026-12-04', '2026-11-26T02:00'), false);

// Calendar file: DTEND with an end, an hour without.
const ev = { id: 1, title: 'Dinner', when_text: '2026-11-27T18:30' };
assert.match(icsFor(ev, { origin: 'https://example.test' }), /DURATION:PT1H/);
assert.match(icsFor({ ...ev, end_text: '2026-11-27T21:00' }, { origin: 'https://example.test' }), /DTEND:20261127T210000/);
assert.doesNotMatch(icsFor({ ...ev, when_text: '2026-11-25T18:30;FREQ=WEEKLY;BYDAY=WE' }, { origin: 'https://example.test' }), /RRULE/,
  'a repeating post is for its own date');

// sunsetAt: within a couple of minutes of published times, on the place's own date; none near the poles in winter
// or summer.
const near = (ymd, lat, lon, iso) => assert.ok(Math.abs(sunsetAt(ymd, lat, lon) - Date.parse(iso)) <= 3 * 60e3, `${ymd} ${lat},${lon}`);
near('2026-11-22', 32.7157, -117.1611, '2026-11-23T00:43:00Z'); // San Diego, 4:43 PM PST (the next day in UTC)
near('2026-06-21', 51.5074, -0.1278, '2026-06-21T20:21:00Z');   // London, 9:21 PM BST
near('2026-11-22', 35.68, 139.69, '2026-11-22T07:30:00Z');      // Tokyo, 4:30 PM JST
assert.equal(sunsetAt('2026-12-21', 69.65, 18.96), null, 'Tromsø: polar night');
assert.equal(sunsetAt('2026-06-21', 69.65, 18.96), null, 'Tromsø: midnight sun');
assert.equal(sunsetAt('tomorrow', 0, 0), null);

console.log('when.js: end times pass');
