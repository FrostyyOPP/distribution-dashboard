// Refreshes all dashboard data by running the scrapers in sequence.
// Session-based scrapers open a browser window briefly (needed to pass Cloudflare).
// Resilient: one failing step doesn't stop the rest. Writes last-update.json.
// Run: npm run update
// .env is where UDEMY_SCRAPING lives, so it has to be read here — launchd starts
// this with a bare environment, and without it the switch could never be on.
import 'dotenv/config';
import { spawn } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLAN = process.argv.includes('--plan');

// Datasets that change day to day. Each entry is [label, script file, platform].
const STEPS = [
  ['Udemy revenue', 'scrapeRevenue.js', 'udemy'],
  ['Udemy coupons', 'scrapeCoupons.js', 'udemy'],
  ['Udemy captions', 'scrapeCaptions.js', 'udemy'],
  // Minutes watched and enrollment were never scheduled at all, so both went
  // stale however the Udemy switch was set. Since 2026-11-18 enrollment is the
  // instructor's own student count per course (api-2.0 taught-courses), not the
  // public course pages — one quick read of all 200 courses.
  ['Udemy minutes watched', 'scrapeEngagement.js', 'udemy'],
  ['Udemy enrollment', 'scrapeEnrollment.js', 'udemy'],
  // Every review (stars + date) and today's rating / students / UFB per course,
  // kept as history — Udemy ratings were never stored before 2026-10-26. Uses
  // the API key, not the browser login, so it runs even if that has expired.
  ['Udemy ratings + reviews', 'syncUdemyReviews.js', 'udemy-api'],
  ['Coursera metrics', 'scrapeCourseraMetrics.js', 'coursera'],
  // Looker's course_comparison tile under-reports: on 2026-08-05 it returned
  // 5,453 enrollments for a course whose real total was 36,401, and the same
  // failure recurred in September. Enrollment is monotonic, so a fall is always
  // wrong. These two steps read the admin Courses table — which was verified
  // against the affected courses — and repair coursera_metrics straight after
  // the Looker scrape writes it. Without them the dashboard has run ~20% low.
  ['Coursera enrollment (authoritative)', 'scrapeCourseraEnrollment.js', 'coursera'],
  ['Coursera enrollment fix', 'fixCourseraEnrollment.js', 'coursera'],
  ['Coursera overview', 'scrapeCourseraOverview.js', 'coursera'],
  ['Coursera status + reviews', 'scrapeCourseraStatusReviews.js', 'coursera'],
  // Slow-moving and slow to fetch: who the instructors are, their profiles, and
  // each course's content item by item. Weekly is plenty — each runs only once
  // its table is seven days old. None had been refreshed in 16 to 70 days.
  ['Coursera instructors', 'scrapeCourseraInstructors.js', 'coursera', [], { everyDays: 7, table: 'coursera_course_instructors' }],
  ['Coursera instructor profiles', 'scrapeCourseraInstructorProfiles.js', 'coursera', [], { everyDays: 7, table: 'coursera_instructor_profiles' }],
  ['Coursera course items', 'scrapeCourseraCourseItems.js', 'coursera', [], { everyDays: 7, table: 'coursera_course_items' }],
  // The other three platforms, each skipped on its own if its session is
  // missing. Until 2026-09-24 none of them ran on a schedule at all: Go1 was 72
  // days old, FutureLearn 10 and LinkedIn 9, with nothing on screen saying so.
  // Placed before the CIN metrics step, which is slow and deliberately last.
  ['FutureLearn courses', 'scrapeFutureLearnCourses.js', 'futurelearn'],
  // Since 2026-11-18: each run's admin Stats dashboard (joiners, learners,
  // completions, sales), not the public course pages. Runs read in the last 20 h,
  // and finished runs whose stats stopped updating, are skipped on their own.
  ['FutureLearn enrollment', 'scrapeFutureLearnEnrollment.js', 'futurelearn'],
  ['LinkedIn courses', 'scrapeLinkedInCourses.js', 'linkedin'],
  // The catalogue first: every live Go1 course with its language and link.
  // The two after it are activity (who studied what, per month).
  ['Go1 catalogue', 'scrapeGo1Catalog.js', 'go1'],
  ['Go1 courses (latest month)', 'scrapeGo1Courses.js', 'go1'],
  ['Go1 history (every month)', 'scrapeGo1History.js', 'go1'],
  // The third Coursera partner console (new 2026-09): course list and status
  // from the console, completions and ratings from Looker once launched.
  ['Coursera — Courses for Dummies', 'scrapeCourseraDummies.js', 'coursera'],
  ['Coursera CIN courses', 'scrapeCourseraCinCourses.js', 'coursera'],
  // Named instructors of every CIN course (the CIN tab's Instructor Names column).
  // Coursera's public API, no login — so it runs even if the Coursera session has
  // expired. Weekly: instructors rarely change.
  ['Coursera CIN instructors', 'scrapeCourseraCinInstructors.js', 'coursera-public', [], { everyDays: 7, table: 'coursera_cin_instructors' }],
  // SME names and Boostr batch for every CIN course (the CIN tab's SME and Batch columns).
  // Reads the Mac's Boostr API, no Coursera login — so it runs even if Coursera has expired.
  ['Coursera CIN SME + batch (Boostr)', 'syncCinBoostr.js', 'boostr'],
  // Slowest step by far (~30-50 min: visits all ~467 CIN course pages
  // individually — this account has no org-wide analytics dashboard access,
  // unlike Starweaver, so there's no fast batch source for its enrollment
  // data). Deliberately last so every faster step still completes even if
  // this one runs long or gets interrupted.
  ['Coursera CIN metrics', 'scrapeCourseraCinMetrics.js', 'coursera'],
  // THE source for every Coursera course's enrollments, completions, completion rate and
  // rating (Starweaver, CIN, Dummies, IBM) since 2026-11-17, at the user's request: each
  // course's own Analytics › Summary page. It replaced the Progress Funnel step, whose
  // figures counted only eligible learners. Laid over the tables the steps above write
  // (applyCourseSummary). Last, because it opens one page per course; an interrupted run
  // resumes with the stalest courses.
  // IBM only (2026-11-18, user asked): the 22 courses of the four IBM Professional Certificates
  // (their order C1, C2, … from Coursera's public API) and each one's Analytics › Progress Funnel:
  // completion rate and learner drop-off before / after Module 1. ~8 min.
  ['Coursera IBM progress funnel', 'scrapeCourseraFunnel.js', 'coursera'],
  ['Coursera course Summary pages', 'scrapeCourseraSummary.js', 'coursera'],
];

// Udemy scraping is switched OFF (2026-08-13, at the user's request). The daily
// 7am launchd job still runs, so this is the switch that keeps the three Udemy
// steps from firing; the Coursera steps are unaffected.
// To turn it back on: set this to false, or run with UDEMY_SCRAPING=on.
const UDEMY_DISABLED = process.env.UDEMY_SCRAPING !== 'on';

// Skip session-based steps if the session file is missing (avoids noisy failures).
const needsUdemy = !UDEMY_DISABLED && existsSync(join(__dirname, 'udemy-auth.json'));
const needsCoursera = existsSync(join(__dirname, 'coursera-auth.json'));
// One saved session per platform; a platform without one is skipped, not failed.
const SESSION = { futurelearn: 'futurelearn-auth.json', linkedin: 'linkedin-auth.json', go1: 'go1-auth.json' };
const connected = (platform) => existsSync(join(__dirname, SESSION[platform]));
if (UDEMY_DISABLED) console.log('⏸  Udemy scraping is disabled — skipping all Udemy steps.\n');

// Spawn with the SAME node binary that's running us — works under launchd/cron
// where npm/nvm aren't on PATH.
function run(file, args = []) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [join(__dirname, file), ...args], { cwd: __dirname, stdio: 'inherit' });
    p.on('close', (code) => resolve(code));
    p.on('error', () => resolve(1));
  });
}

console.log(`\n=== Dashboard update · ${new Date().toISOString()} ===`);

// WAIT FOR THE NETWORK FIRST. The job starts at 7am, often straight after the
// Mac wakes, and on 2026-09-27 the network was not up: "getaddrinfo ENOTFOUND
// www.udemy.com", and all fourteen network steps failed in a row. Up to fifteen
// minutes for the platforms' names to resolve before anything is attempted.
async function waitForNetwork(maxMinutes = 15) {
  const hosts = ['www.udemy.com', 'www.coursera.org'];
  const deadline = Date.now() + maxMinutes * 60000;
  for (let n = 0; ; n++) {
    try { await Promise.all(hosts.map((h) => lookup(h))); if (n) console.log(`🌐 network up after ${n} check(s)`); return true; }
    catch (e) {
      if (Date.now() > deadline) { console.log(`⚠️  network still down after ${maxMinutes} minutes (${e.code || e.message}) — running anyway`); return false; }
      if (n === 0) console.log(`⏳ waiting for the network (${e.code || e.message})…`);
      await new Promise((res) => setTimeout(res, 15000));
    }
  }
}
if (!PLAN) await waitForNetwork();

// THE BROWSER FIRST. ~/Library/Caches/ms-playwright vanishes on this Mac (2026-08-21,
// and again before the 2026-10-30 run, which then failed 18 of 23 steps in 90s each).
// Every scraper needs it, so if it is missing, reinstall it before anything runs.
if (!PLAN) {
  try {
    const { chromium } = await import('playwright');
    if (!existsSync(chromium.executablePath())) {
      console.log('\n▶ Playwright browser missing — reinstalling it…');
      await new Promise((resolve) => {
        const p = spawn(process.execPath, [join(__dirname, 'node_modules/playwright/cli.js'), 'install', 'chromium'], { cwd: __dirname, stdio: 'inherit' });
        p.on('close', resolve); p.on('error', resolve);
      });
      console.log(existsSync(chromium.executablePath()) ? '✅ browser reinstalled' : '❌ browser still missing — scrapers will fail');
    }
  } catch (e) { console.log(`⚠️  browser check failed: ${e.message}`); }
}
const results = [];

// CHECK THE LOGINS FIRST (checkSessions.js). An expired login used to fail
// every step of its platform, twice, for days — Udemy and Go1 on 2026-10-20 →
// 22 — and on 2026-10-13 a dead Coursera session held the run up for hours.
// Now an expired platform raises a notification straight away, its steps are
// skipped with the reason, and the dashboard shows a banner until it is
// reconnected. "unknown" (a page that did not load) is not treated as expired.
let expiredPlatforms = new Set();
if (!PLAN) {
  console.log('\n▶ Checking the saved logins…');
  await run('checkSessions.js', []);
  try {
    const st = JSON.parse(readFileSync(join(__dirname, 'session-status.json'), 'utf8'));
    for (const [id, v] of Object.entries(st.platforms || {})) if (v.status === 'expired') expiredPlatforms.add(id);
  } catch { /* no status — run everything as before */ }
}
// A step marked { everyDays, table } runs only once that table is older than
// everyDays. Read from the table itself, so a manual run resets the clock too.
async function ageInDays(table) {
  try {
    const { db } = await import('./db.js');
    const t = db.prepare(`SELECT MAX(updated_at) AS t FROM ${table}`).get().t;
    return t ? (Date.now() - Date.parse(t)) / 864e5 : Infinity;
  } catch { return Infinity; }
}

for (const [name, file, platform, args, opts] of STEPS) {
  if (platform === 'coursera' && !needsCoursera) { results.push({ name, skipped: 'not connected' }); continue; }
  if (SESSION[platform] && !connected(platform)) { results.push({ name, skipped: 'not connected' }); continue; }
  if (platform === 'udemy' && !needsUdemy) {
    results.push({ name, skipped: UDEMY_DISABLED ? 'udemy scraping disabled' : 'not connected' });
    continue;
  }
  if (expiredPlatforms.has(platform)) { results.push({ name, skipped: `login expired — reconnect ${platform} in Settings` }); continue; }
  if (opts?.everyDays) {
    const age = await ageInDays(opts.table);
    if (age < opts.everyDays) {
      results.push({ name, skipped: `up to date — runs every ${opts.everyDays} days (last ${age.toFixed(1)}d ago)` });
      continue;
    }
  }
  // --plan: say what would run and why, and run nothing.
  if (PLAN) { results.push({ name, plan: `would run ${file}${args?.length ? ' ' + args.join(' ') : ''}` }); continue; }
  console.log(`\n▶ ${name}…`);
  const t = Date.now();
  let code = await run(file, args);
  // ONE RETRY, after a pause. What fails at 7am is mostly passing — a dropped
  // connection, or Coursera's Looker dashboard not drawing its table in time —
  // and the same step succeeds minutes later (both seen 2026-09-28). A step
  // that fails twice is reported as failed, exactly as before.
  let retried = false;
  if (code !== 0) {
    console.log(`\n↻ ${name} failed — retrying once in 90s…`);
    await new Promise((res) => setTimeout(res, 90000));
    await waitForNetwork(5);
    code = await run(file, args);
    retried = true;
  }
  results.push({ name, ok: code === 0, secs: Math.round((Date.now() - t) / 1000), ...(retried ? { retried: true } : {}) });
}

if (PLAN) {
  console.log('\n=== Plan (nothing run, nothing written) ===');
  for (const r of results) console.log(`  ${r.plan ? '▶' : '⏭'}  ${r.name.padEnd(38)} ${r.plan || r.skipped}`);
  process.exit(0);
}

// Ratings and enrollment are REPLACED by the scrapes above, so yesterday's
// values are gone once they run. Snapshot them into coursera_rating_history
// afterwards — that append-only table is the only thing that makes
// month-over-month comparison possible. Upserts per month, so daily is fine.
try {
  const { snapshotCourseraRatings } = await import('./db.js');
  // Month to date, all three catalogs. The month's final figures are saved on
  // the 4th of the next month by snapshotCourseraMonthly.js.
  const snap = snapshotCourseraRatings({ catalogs: ['starweaver', 'cin', 'dummies'] });
  console.log(`\n📸 Coursera rating snapshot ${snap.month} (Starweaver, CIN, Dummies): ${snap.written} course rows`);
  results.push({ name: 'Coursera rating snapshot', ok: true, secs: 0 });
} catch (e) {
  console.log(`\n⚠️  rating snapshot failed: ${e.message}`);
  results.push({ name: 'Coursera rating snapshot', ok: false, secs: 0 });
}

// LAST: back up the whole database, and copy everything to the cloud (Supabase,
// cloud.js). The backup goes to private cloud storage and is then deleted here
// (30 days + one per month kept); every table is mirrored into the cloud
// Postgres. After the snapshots above, so both hold today's figures.
for (const [name, file] of [['Database backup', 'backupDb.js'], ['Cloud database sync', 'syncCloud.js']]) {
  if (file === 'syncCloud.js' && !process.env.SUPABASE_DB_URL) { results.push({ name, skipped: 'cloud database not set up (.env)' }); continue; }
  console.log(`\n▶ ${name}…`);
  const t = Date.now();
  const code = await run(file, []);
  results.push({ name, ok: code === 0, secs: Math.round((Date.now() - t) / 1000) });
}

writeFileSync(join(__dirname, 'last-update.json'), JSON.stringify({ finishedAt: new Date().toISOString(), results }, null, 2));

// The online (Vercel) copy of the dashboard reads what this publishes — after
// last-update.json, so the online copy shows this run's results too.
if (process.env.SUPABASE_URL && process.env.SUPABASE_SECRET_KEY) {
  console.log('\n▶ Online dashboard data…');
  const t = Date.now();
  const code = await run('publishCloud.js', []);
  results.push({ name: 'Online dashboard data', ok: code === 0, secs: Math.round((Date.now() - t) / 1000) });
  writeFileSync(join(__dirname, 'last-update.json'), JSON.stringify({ finishedAt: new Date().toISOString(), results }, null, 2));
}

console.log('\n=== Summary ===');
for (const r of results) {
  if (r.skipped) console.log(`  ⏭  ${r.name} — ${r.skipped}`);
  else console.log(`  ${r.ok ? '✅' : '❌'} ${r.name} (${r.secs}s)${r.retried ? (r.ok ? ' — passed on retry' : ' — failed twice') : ''}`);
}
const failed = results.filter((r) => r.ok === false);
if (failed.length) {
  // Not "your session expired" by default: on 2026-09-24 neither failure was a
  // session — one was a page that never rendered, the other a redirect race.
  // If other steps on the same platform succeeded, the session is fine.
  console.log(`\n⚠️  ${failed.length} step(s) failed. If other steps on the same platform ran, the session is fine and`);
  console.log('   the page itself changed or failed to load — read that step\'s output above. If EVERY step on a');
  console.log('   platform failed, its session has probably expired: reconnect it from the dashboard.');
}
