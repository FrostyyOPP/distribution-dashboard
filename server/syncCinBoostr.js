// SME AND BATCH FOR EVERY COURSERA CIN COURSE, from Boostr (user, 2026-12-09:
// "in CIN tab add SME names and Batch number").
//
// CIN courses are the Coursera-branded ones: in Boostr they sit under client
// "Coursera" with a bare contract such as "Batch 6" or "Batch 10 - Part 2", and the
// SMEs assigned to the requirement are the course's SMEs. Matched by the Coursera link
// on the Boostr record (coursera.org/learn/<slug>), then by title — on 2026-12-09 that
// resolved 321 of 325 CIN courses (320 by link, 1 by title); the 4 left were test and
// sandbox entries.
//
// Reads Boostr through the Mac's Boostr API (:5057, key from requirements-dashboard's
// .env — never stored here). Writes coursera_cin_boostr, which publishCloud.js ships
// with the rest of the database, so the online CIN tab shows the same columns.
// Refuses to replace the table with less than half its rows (a Boostr outage must not
// blank the columns).
//
// Run: node syncCinBoostr.js [--dry-run]
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { db, courseMappingKey as K } from './db.js';

const DRY = process.argv.includes('--dry-run');
const BOOSTR = process.env.BOOSTR_API || 'http://127.0.0.1:5057';

function boostrKey() {
  if (process.env.BOOSTR_API_KEY) return process.env.BOOSTR_API_KEY;
  try {
    const env = readFileSync(join(homedir(), 'requirements-dashboard/server/.env'), 'utf8');
    return (env.match(/^BOOSTR_API_KEY=(.*)$/m) || [])[1]?.trim() || '';
  } catch { return ''; }
}

db.exec(`CREATE TABLE IF NOT EXISTS coursera_cin_boostr (
  slug TEXT PRIMARY KEY,
  boostr_id TEXT,
  boostr_title TEXT,
  batch TEXT,          -- Boostr contract number, e.g. "Batch 6"
  smes TEXT,           -- JSON array of the assigned SMEs' names
  match_method TEXT,   -- url | title
  updated_at TEXT NOT NULL
)`);

const res = await fetch(`${BOOSTR}/api/courses?client=Coursera`, { headers: { 'x-api-key': boostrKey() } });
if (!res.ok) { console.error(`❌ Boostr /api/courses -> ${res.status}`); process.exit(1); }
const courses = (await res.json()).results || [];
if (!courses.length) { console.error('❌ Boostr returned no Coursera courses'); process.exit(1); }

const slugOf = (u) => (String(u || '').match(/coursera\.org\/(?:learn|specializations|professional-certificates)\/([^/?#]+)/i) || [])[1]?.toLowerCase() || null;
const byUrl = new Map(), byTitle = new Map();
for (const c of courses) {
  const s = slugOf(c.distributionLink);
  if (s && !byUrl.has(s)) byUrl.set(s, c);
  const k = K(c.title);
  if (k && !byTitle.has(k)) byTitle.set(k, c);
}

const cin = db.prepare('SELECT slug, course_name FROM coursera_cin_metrics WHERE slug IS NOT NULL').all();
const ts = new Date().toISOString();
const rows = [];
const unmatched = [];
for (const r of cin) {
  let c = byUrl.get(String(r.slug).toLowerCase()), how = 'url';
  if (!c) { c = byTitle.get(K(r.course_name)); how = 'title'; }
  if (!c) { unmatched.push(r.course_name); continue; }
  rows.push({ slug: r.slug, id: c.id, title: c.title, batch: (c.contract || '').trim() || null,
    smes: JSON.stringify((c.assignedSmes || []).map((n) => String(n || '').trim()).filter(Boolean)), how });
}

const byBatch = {};
for (const r of rows) byBatch[r.batch || '(none)'] = (byBatch[r.batch || '(none)'] || 0) + 1;
console.log(`${rows.length}/${cin.length} CIN courses matched in Boostr (${rows.filter((r) => r.how === 'url').length} by link, ${rows.filter((r) => r.how === 'title').length} by title)`);
console.log('By batch:', Object.entries(byBatch).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · '));
if (unmatched.length) console.log(`Not in Boostr (${unmatched.length}): ${unmatched.join(' | ')}`);
if (DRY) { console.log('--dry-run: nothing written'); process.exit(0); }

const before = db.prepare('SELECT COUNT(*) AS n FROM coursera_cin_boostr').get().n;
if (before > 0 && rows.length < before * 0.5) {
  console.error(`❌ Refused: ${rows.length} matches vs ${before} stored — kept the existing table`);
  process.exit(1);
}
const ins = db.prepare(`INSERT INTO coursera_cin_boostr (slug, boostr_id, boostr_title, batch, smes, match_method, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)`);
db.transaction(() => {
  db.prepare('DELETE FROM coursera_cin_boostr').run();
  for (const r of rows) ins.run(r.slug, r.id, r.title, r.batch, r.smes, r.how, ts);
})();
console.log(`✅ coursera_cin_boostr: ${rows.length} rows → dashboard.db`);
