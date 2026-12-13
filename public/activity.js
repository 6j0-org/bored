// The activity page (public/activity.html): a year of days, one square each, shaded by how many people used Bored
// that day (GET /api/activity in server.js). Days are UTC, as the server counts them.
const $ = (id) => document.getElementById(id);
const CELL = 11, STEP = 14, LEFT = 30, TOP = 18, WEEKS = 53;
const DAY_MS = 86400000;
const esc = (s) => String(s).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);
const people = (n) => n === 0 ? 'No one' : n === 1 ? '1 person' : `${n} people`;
const dayKey = (t) => new Date(t).toISOString().slice(0, 10);
const longDay = (t) => new Date(t).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
const month = (t) => new Date(t).toLocaleDateString(undefined, { month: 'short', timeZone: 'UTC' });
// 0 for nobody, then 1–4 in proportion to the busiest day, so any day with someone shows.
const level = (n, max) => n === 0 ? 0 : Math.max(1, Math.ceil(n / max * 4));

function clear(status) {
  $('headline').textContent = '';
  $('status').textContent = status;
  $('chartCard').hidden = true;
  $('tableBox').hidden = true;
}

async function load() {
  $('status').textContent = 'Loading…';
  let data;
  try {
    const res = await fetch('/api/activity');
    if (!res.ok) throw new Error();
    data = await res.json();
  } catch {
    return clear('Couldn’t load the activity. Please try again later.');
  }
  $('headline').textContent = `${data.week} active user${data.week === 1 ? '' : 's'} this week`;
  $('status').textContent = '';
  draw(data);
}

function draw({ today, days }) {
  const counts = new Map(days);
  const end = Date.parse(today + 'T00:00:00Z');
  // 53 columns of Sunday-to-Saturday weeks, the last one holding today.
  const start = end - (52 * 7 + new Date(end).getUTCDay()) * DAY_MS;
  const max = Math.max(1, ...days.map(d => d[1]));
  const width = LEFT + WEEKS * STEP, height = TOP + 7 * STEP;
  let cells = '', labels = '', lastMonth = null, lastLabelCol = -3, active = 0, busiest = null;
  for (let t = start, i = 0; t <= end; t += DAY_MS, i++) {
    const col = Math.floor(i / 7), row = i % 7, key = dayKey(t), n = counts.get(key) || 0;
    if (n) { active++; if (!busiest || n > busiest.n) busiest = { t, n }; }
    if (row === 0) {
      const m = new Date(t).getUTCMonth();
      if (m !== lastMonth && col - lastLabelCol >= 3 && col < WEEKS - 1) { labels += `<text x="${LEFT + col * STEP}" y="${TOP - 6}">${esc(month(t))}</text>`; lastLabelCol = col; }
      lastMonth = m;
    }
    cells += `<rect class="day" data-day="${key}" data-n="${n}" x="${LEFT + col * STEP}" y="${TOP + row * STEP}" width="${CELL}" height="${CELL}" rx="2" style="fill: var(--l${level(n, max)})"></rect>`;
  }
  const weekday = (row, d) => `<text x="0" y="${TOP + row * STEP + CELL - 2}">${esc(new Date(Date.UTC(2023, 0, 1 + d)).toLocaleDateString(undefined, { weekday: 'short', timeZone: 'UTC' }))}</text>`;
  labels += weekday(1, 1) + weekday(3, 3) + weekday(5, 5); // Mon, Wed, Fri (Jan 1, 2023 was a Sunday)
  const summary = active ? `${active} day${active === 1 ? '' : 's'} with activity in the past year; the busiest was ${longDay(busiest.t)}, with ${people(busiest.n).toLowerCase()}.`
    : 'No activity in the past year.';
  $('chart').innerHTML = `<svg width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(summary)}">${labels}${cells}</svg>`;
  $('chartCard').hidden = false;
  // The most recent weeks first, on a narrow screen (after layout, or there's nothing to scroll yet).
  requestAnimationFrame(() => { $('chart').scrollLeft = $('chart').scrollWidth; });

  const rows = days.filter(d => d[1] > 0).reverse();
  $('table').innerHTML = rows.map(([d, n]) => `<tr><td>${esc(longDay(Date.parse(d + 'T00:00:00Z')))}</td><td class="n">${n}</td></tr>`).join('');
  $('tableBox').hidden = !rows.length;
  tooltips();
}

// Hover (or tap) a day for its date and count.
function tooltips() {
  const svg = $('chart').querySelector('svg'), tip = $('tip'), card = $('chartCard');
  let lit = null;
  const hide = () => { tip.hidden = true; lit?.classList.remove('lit'); lit = null; };
  const show = (e) => {
    const r = e.target.closest?.('rect.day');
    if (!r) return hide();
    if (r === lit) return;
    lit?.classList.remove('lit'); lit = r; r.classList.add('lit');
    tip.textContent = `${people(Number(r.dataset.n))} on ${longDay(Date.parse(r.dataset.day + 'T00:00:00Z'))}`;
    tip.hidden = false;
    const box = r.getBoundingClientRect(), outer = card.getBoundingClientRect(), half = tip.offsetWidth / 2;
    const x = Math.min(Math.max(box.left + box.width / 2 - outer.left, half + 4), outer.width - half - 4);
    tip.style.left = `${x}px`;
    tip.style.top = `${box.top - outer.top - 6}px`;
  };
  svg.addEventListener('pointerover', show);
  svg.addEventListener('pointerdown', show);
  svg.addEventListener('pointerleave', hide);
  $('chart').addEventListener('scroll', hide, { passive: true });
}

load();
