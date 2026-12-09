// BOOSTR BATCH (AND SMEs) FOR THE COURSERA COURSES — both Coursera tabs.
//
//   CIN tab       (user, 2026-12-09: "in CIN tab add SME names and Batch number")
//                 → coursera_cin_boostr. CIN courses sit in Boostr under client
//                 "Coursera" with a bare contract such as "Batch 6". The SMEs fill the
//                 CIN tab's Instructor Names (Coursera's own names are not scraped here).
//   Coursera tab  (user, 2026-12-09: "add that in Coursera tab as well … same batches
//                 for Starweaver branded courses") → coursera_sw_boostr. Starweaver's
//                 own catalogue: Coursera-branded Batch 1/3/5 plus the SWO and LPS
//                 courses' Coursera copies ("SWO - Batch 2", "LPS - Batch 1", …).
//
// Match, in order: the Coursera link on a Boostr "Coursera" record (coursera.org/learn/
// <slug>); its title; then (Starweaver tab only) the course map's curated contract; then
// the title among every client's records, a parent preferred. On 2026-12-09: CIN 321/325
// (the 4 left are test/sandbox entries); Starweaver 169+/177.
//
// Reads Boostr through the Mac's Boostr API (:5057, key from requirements-dashboard's
// .env — never stored here). publishCloud.js ships both tables with the database, so the
// online dashboard shows the same columns. A table is never replaced with less than half
// its rows (a Boostr outage must not blank the column).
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

for (const table of ['coursera_cin_boostr', 'coursera_sw_boostr']) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
    slug TEXT PRIMARY KEY,
    boostr_id TEXT,
    boostr_title TEXT,
    batch TEXT,          -- Boostr contract number, e.g. "Batch 6", "SWO - Batch 2"
    smes TEXT,           -- JSON array of the assigned SMEs' names
    match_method TEXT,   -- url | title | title-any-client | course-map
    updated_at TEXT NOT NULL
  )`);
}

const res = await fetch(`${BOOSTR}/api/courses`, { headers: { 'x-api-key': boostrKey() } });
if (!res.ok) { console.error(`❌ Boostr /api/courses -> ${res.status}`); process.exit(1); }
const all = (await res.json()).results || [];
const coursera = all.filter((c) => c.client === 'Coursera');
if (!coursera.length) { console.error('❌ Boostr returned no Coursera courses'); process.exit(1); }

const slugOf = (u) => (String(u || '').match(/coursera\.org\/(?:learn|specializations|professional-certificates)\/([^/?#]+)/i) || [])[1]?.toLowerCase() || null;
const isParent = (c) => c.relationship === 'Parent' || c.relationship === 'N/A';
const byUrl = new Map(), byTitle = new Map(), byTitleAny = new Map();
for (const c of coursera) {
  const s = slugOf(c.distributionLink);
  if (s && !byUrl.has(s)) byUrl.set(s, c);
  const k = K(c.title);
  if (k && !byTitle.has(k)) byTitle.set(k, c);
}
for (const c of all) {
  const k = K(c.title);
  if (!k) continue;
  const had = byTitleAny.get(k);
  if (!had || (!isParent(had) && isParent(c))) byTitleAny.set(k, c);
}
// The course map's curated contracts (titleMapOverrides.json), for the few Starweaver
// courses whose Coursera title matches no Boostr record. Absent on the online copy.
const courseMap = new Map();
try {
  for (const r of db.prepare("SELECT platform_title, contract, sme FROM course_map WHERE platform = 'Coursera' AND contract IS NOT NULL").all())
    courseMap.set(K(r.platform_title), r);
} catch { /* no course map */ }

const ts = new Date().toISOString();
// Boostr's contract numbers are typed by hand: "SWO batch 4", "RD - B3". Shown as
// "SWO - Batch 4", "RD - Batch 3", so the same batch sorts and filters as one.
// A bare "Batch 6" or "Batch 10 - Part 2" is kept as it is.
const tidyBatch = (v) => {
  const s = String(v || '').trim();
  if (!s) return null;
  return s.replace(/^([A-Za-z]+)\s*-?\s*(?:batch|b)\s*(\d+)/i, (m, p, n) => (/^batch$/i.test(p) ? m : `${p.toUpperCase()} - Batch ${n}`));
};
const smesOf = (list) => JSON.stringify((list || []).map((n) => String(n || '').trim()).filter(Boolean));

function match(courses, { wide }) {
  const rows = [], unmatched = [];
  for (const r of courses) {
    let c = byUrl.get(String(r.slug).toLowerCase()), how = 'url';
    if (!c) { c = byTitle.get(K(r.name)); how = 'title'; }
    // The course map's curated contract beats a title found under another client.
    const m = !c && wide && courseMap.get(K(r.name));
    if (m) {
      rows.push({ slug: r.slug, id: null, title: m.platform_title, batch: tidyBatch(m.contract), smes: smesOf(m.sme ? m.sme.split(/\s*,\s*/) : []), how: 'course-map' });
      continue;
    }
    if (!c && wide) { c = byTitleAny.get(K(r.name)); how = 'title-any-client'; }
    if (c) {
      rows.push({ slug: r.slug, id: c.id, title: c.title, batch: tidyBatch(c.contract), smes: smesOf(c.assignedSmes), how });
      continue;
    }
    unmatched.push(r.name);
  }
  return { rows, unmatched };
}

function store(table, label, total, { rows, unmatched }) {
  const byBatch = {}, byHow = {};
  for (const r of rows) { byBatch[r.batch || '(none)'] = (byBatch[r.batch || '(none)'] || 0) + 1; byHow[r.how] = (byHow[r.how] || 0) + 1; }
  console.log(`\n${label}: ${rows.length}/${total} matched in Boostr (${Object.entries(byHow).map(([k, v]) => `${v} by ${k}`).join(', ')})`);
  console.log('  By batch:', Object.entries(byBatch).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join(' · '));
  if (unmatched.length) console.log(`  Not in Boostr (${unmatched.length}): ${unmatched.join(' | ')}`);
  if (DRY) return true;
  const before = db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  if (before > 0 && rows.length < before * 0.5) {
    console.error(`  ❌ Refused: ${rows.length} matches vs ${before} stored — kept ${table} as it was`);
    return false;
  }
  const ins = db.prepare(`INSERT INTO ${table} (slug, boostr_id, boostr_title, batch, smes, match_method, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
  db.transaction(() => {
    db.prepare(`DELETE FROM ${table}`).run();
    for (const r of rows) ins.run(r.slug, r.id, r.title, r.batch, r.smes, r.how, ts);
  })();
  console.log(`  ✅ ${table}: ${rows.length} rows → dashboard.db`);
  return true;
}

const cin = db.prepare('SELECT slug, course_name AS name FROM coursera_cin_metrics WHERE slug IS NOT NULL').all();
// The Coursera tab's slugs come from coursera_course_status (coursera_metrics has none).
const sw = db.prepare(`SELECT s.slug, m.course_name AS name FROM coursera_metrics m
                         JOIN coursera_course_status s ON s.course_name = m.course_name
                        WHERE s.slug IS NOT NULL`).all();

let ok = store('coursera_cin_boostr', 'Coursera CIN', cin.length, match(cin, { wide: false }));
ok = store('coursera_sw_boostr', 'Coursera (Starweaver)', sw.length, match(sw, { wide: true })) && ok;
if (DRY) console.log('\n--dry-run: nothing written');
process.exit(ok ? 0 : 1);
