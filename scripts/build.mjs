#!/usr/bin/env node
// Purser command centre: the profile README's generator. Node 22, no dependencies.
//
//   node scripts/build.mjs            fetch every source, write assets/*.svg, data/snapshot.json and README.md
//
// Every figure drawn comes from a public source read at build time:
//   live       the two hosts' health endpoints (build sha, status)
//   security   Mozilla HTTP Observatory (both hosts) and the OpenSSF Scorecard API (x402-business-agents)
//   proof      the record JSON files of x402-business-agents, read from raw.githubusercontent.com at main's commit
//   activity   the GitHub REST API (public data only; GITHUB_TOKEN is used when present, for its rate limit)
//   lighthouse data/lighthouse.json (measured); with PAGESPEED_API_KEY set, measured again through PageSpeed Insights
//
// A source that cannot be read is never guessed: the panels that need it keep their last good SVG (and the README keeps
// the matching words from data/snapshot.json), the error is printed, and the script exits 1 after writing the rest.
// Every SVG follows the viewer's colour scheme (prefers-color-scheme) in its auto file, also comes as a -light and a
// -dark file for <picture>, carries a <title> and <desc>, keeps its text as text, and stops moving under
// prefers-reduced-motion (the still picture is the end state).
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const ASSETS = join(ROOT, "assets");
const SNAPSHOT = join(ROOT, "data/snapshot.json");
const LIGHTHOUSE = join(ROOT, "data/lighthouse.json");
const OWNER = "agamemnon-coder";
const REPO = "x402-business-agents";
const REPO_URL = `https://github.com/${OWNER}/${REPO}`;
const API = "https://api.github.com";
const SITE = "https://kit11.max-31b.workers.dev";
const ENGINE = "https://purser-try.max-31b.workers.dev";
const HOSTS = { site: new URL(SITE).host, engine: new URL(ENGINE).host };
const DEMO_RECORD = "docs/runs/2026-11-21-phone-try/run-1.json";
const NOW = new Date();

// ---------------------------------------------------------------------------------------------------------------
// Fetching: every request has a timeout and a few tries; a non-2xx answer is an error, never a default value.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function request(url, { method = "GET", github = false, tries = 4, accept } = {}) {
  const headers = { "user-agent": "purser-profile-readme (+https://github.com/agamemnon-coder)" };
  if (github) {
    headers.accept = accept ?? "application/vnd.github+json";
    headers["x-github-api-version"] = "2022-11-28";
    if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }
  let last;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url, { method, headers, signal: AbortSignal.timeout(45_000) });
      // GitHub's statistics endpoints answer 202 while they compute: wait and ask again.
      if (res.status === 202 || res.status >= 500 || res.status === 429) { last = new Error(`${method} ${url}: HTTP ${res.status}`); await sleep(2000 * (i + 1)); continue; }
      if (!res.ok) throw Object.assign(new Error(`${method} ${url}: HTTP ${res.status}`), { fatal: true });
      return { body: await res.json(), headers: res.headers };
    } catch (e) {
      if (e.fatal) throw e;
      last = e;
      await sleep(1500 * (i + 1));
    }
  }
  throw last;
}
const getJSON = async (url, o) => (await request(url, o)).body;
const gh = (path, o = {}) => request(`${API}${path}`, { github: true, ...o });

/** Every page of a GitHub list endpoint. */
async function ghAll(path) {
  const out = [];
  let url = `${API}${path}${path.includes("?") ? "&" : "?"}per_page=100`;
  for (let page = 0; url && page < 400; page++) {
    const { body, headers } = await request(url, { github: true });
    if (!Array.isArray(body)) throw new Error(`${url}: not a list`);
    out.push(...body);
    url = /<([^>]+)>;\s*rel="next"/.exec(headers.get("link") ?? "")?.[1] ?? null;
  }
  if (url) throw new Error(`${path}: more than 400 pages`);
  return out;
}

const need = (cond, msg) => { if (!cond) throw new Error(msg); };
const isNum = (n) => typeof n === "number" && Number.isFinite(n);

// ---------------------------------------------------------------------------------------------------------------
// Sources

async function readLive() {
  const site = await getJSON(`${SITE}/health`);
  const engine = await getJSON(`${ENGINE}/v1/health`);
  need(typeof site.build?.sha === "string" && /^[0-9a-f]{7,40}$/.test(site.build.sha), "site /health: no build.sha");
  need(typeof engine.build?.sha === "string" && /^[0-9a-f]{7,40}$/.test(engine.build.sha), "engine /v1/health: no build.sha");
  need(engine.ok === true, `engine /v1/health: ok is ${engine.ok}`);
  return {
    checked_at: NOW.toISOString(),
    site: { host: HOSTS.site, status: String(site.status ?? ""), words: String(site.words ?? ""), runner: String(site.runner ?? ""), sha: site.build.sha, built_at: site.build.built_at ?? null },
    engine: { host: HOSTS.engine, ok: true, d1: String(engine.d1 ?? ""), r2: String(engine.r2 ?? ""), sha: engine.build.sha, built_at: engine.build.built_at ?? null },
  };
}

async function readSecurity() {
  const observatory = {};
  for (const [key, host] of Object.entries(HOSTS)) {
    // POST asks for a scan; the API answers with the newest one (it rescans a host at most once a minute).
    const r = await getJSON(`https://observatory-api.mdn.mozilla.net/api/v2/scan?host=${host}`, { method: "POST" });
    need(!r.error && typeof r.grade === "string" && isNum(r.tests_passed) && isNum(r.tests_quantity), `Observatory ${host}: ${r.error ?? "no grade"}`);
    observatory[key] = { host, grade: r.grade, score: r.score, passed: r.tests_passed, total: r.tests_quantity, scanned_at: r.scanned_at };
  }
  const sc = await getJSON(`https://api.scorecard.dev/projects/github.com/${OWNER}/${REPO}`);
  need(isNum(sc.score), "OpenSSF Scorecard: no score");
  return { observatory, scorecard: { score: sc.score, date: sc.date, commit: sc.repo?.commit ?? null } };
}

async function readProof() {
  const head = (await gh(`/repos/${OWNER}/${REPO}/commits/main`)).body;
  need(/^[0-9a-f]{40}$/.test(head.sha ?? ""), "x402 main: no commit sha");
  const raw = (p) => getJSON(`https://raw.githubusercontent.com/${OWNER}/${REPO}/${head.sha}/${p}`);

  // Zero-trust harness: attacks on the payment path, each one stopped by a layer outside the attacker's reach.
  const zt = await raw("docs/zero-trust/report.json");
  const stopped = zt.attacks.filter((a) => a.stopped_by && !a.moved).length, moved = zt.attacks.filter((a) => a.moved).length;
  need(zt.attacks.length === zt.attacks_run && stopped === zt.attacks_stopped && moved === zt.attacks_where_money_moved, "zero-trust report: its attacks do not add up to its totals");

  // Mutation testing: the mutants that can change what the code does, caught (as the x402 site counts them).
  const mu = await raw("docs/evidence/mutation-testing.json");
  need(!mu.unclassified_left, "mutation record: mutants left without a class");
  need(String(mu.status).startsWith("complete"), "mutation record: not a complete run");
  let byRun = 0; const classes = {};
  for (const [name, g] of Object.entries(mu.groups ?? {})) {
    const after = Object.values(g.after);
    const d = after.reduce((n, c) => n + c.killed + c.timeout, 0), v = after.reduce((n, c) => n + c.killed + c.timeout + c.survived + c.no_coverage, 0);
    need(g.left_after.length === v - d, `mutation group ${name}: survivors without a class`);
    byRun += d;
    for (const l of g.left_after) classes[l.class] = (classes[l.class] ?? 0) + 1;
  }
  need(byRun > 0, "mutation record: no groups");
  const byHand = classes.uncovered ?? 0, defects = classes["real defect"] ?? 0;
  const mutation = { caught: byRun + byHand, killable: byRun + byHand + defects, groups: Object.keys(mu.groups).length, measured: mu.measured };

  const ts = await raw("docs/assets/test-summary.json");
  need(isNum(ts.passed) && isNum(ts.total) && ts.failed === 0, "test summary: not a passing run");

  const rt = await raw("docs/evidence/redteam-api.json");
  need(isNum(rt.totals?.attacks) && rt.totals.pass + rt.totals.fail + rt.totals.error === rt.totals.attacks, "red team record: totals do not add up");

  const wall = await raw("docs/evidence/evidence-wall.json");
  const tile = (k) => { const t = wall.groups.flatMap((g) => g.tiles).find((x) => x.key === k); need(t, `evidence wall: no ${k} tile`); return { fig: t.fig, label: t.label, note: t.note, asOf: t.asOf ?? null }; };

  // One payment, from the recorded /try walk: above the agent's limit, signed, PAID; one cent more, refused.
  const w = await raw(DEMO_RECORD);
  need(w.ok === true, `${DEMO_RECORD}: the walk did not pass`);
  const starts = w.answers.map((a, i) => (a.path === "/v1/try/start" ? i : -1)).filter((i) => i >= 0);
  const first = w.answers.slice(starts[0], starts[1] ?? w.answers.length);
  const sample = first.find((a) => /\/v1\/engine\/samples\//.test(a.path) && a.body.invoice?.alone_limit?.within === false);
  need(sample, `${DEMO_RECORD}: no invoice above the agent's limit`);
  const inv = sample.body.invoice;
  const proposal = first.find((a) => a.path === `/v1/engine/invoices/${inv.id}/pay`)?.body.proposal;
  need(proposal?.status === "PENDING_APPROVAL", `${DEMO_RECORD}: the invoice did not wait for the CFO`);
  const at = (p) => first.filter((a) => a.path === `/v1/engine/proposals/${proposal.id}/${p}`);
  const paid = at("pay").find((a) => a.body.outcome === "paid")?.body;
  const refused = at("pay").find((a) => a.body.outcome === "refused")?.body;
  const payout = at("payout/simulate").find((a) => a.body.note?.status)?.body.note;
  need(paid && refused && payout, `${DEMO_RECORD}: the payment, the payout or the refusal is missing`);
  need(paid.signed_sha256 === proposal.terms_sha256 && paid.layers?.signature?.verified === true, `${DEMO_RECORD}: not paid over the signed hash`);
  need(refused.sent_sha256 !== refused.signed_sha256 && refused.transfers_after === refused.transfers_before, `${DEMO_RECORD}: the refusal is not a changed term refused before any transfer`);
  const asked = refused.proof?.asked?.terms?.amount;
  need(asked && Math.round((Number(asked) - Number(inv.total)) * 100) === 1, `${DEMO_RECORD}: the refused amount is not one cent more`);

  return {
    commit: head.sha,
    zeroTrust: { run: zt.attacks_run, stopped, moved, layers: zt.layers },
    mutation,
    tests: { passed: ts.passed, total: ts.total, date: ts.date },
    redteam: { attacks: rt.totals.attacks, held: rt.totals.pass, checked: rt.checked },
    cent: tile("try-cent"),
    transfers: tile("try-transfers"),
    demo: {
      day: w.started_at.slice(0, 10), passkey: String(w.passkey ?? ""),
      invoice: inv.invoice_no, vendor: inv.vendor, currency: inv.currency, amount: inv.total,
      limit: inv.alone_limit.amount, signed: proposal.terms_sha256, refused_amount: asked,
      status: payout.status, source: payout.source, transfers_before: refused.transfers_before, transfers_after: refused.transfers_after,
    },
  };
}

async function readActivity() {
  const repo = (await gh(`/repos/${OWNER}/${REPO}`)).body;
  const commits = await ghAll(`/repos/${OWNER}/${REPO}/commits?sha=main`);
  need(commits.length > 0, "no commits");
  const year = NOW.getUTCFullYear();
  const days = {}, hours = Array(24).fill(0), weekdays = Array(7).fill(0); // weekdays: Monday first
  let inYear = 0;
  for (const c of commits) {
    const d = new Date(c.commit?.author?.date ?? c.commit?.committer?.date);
    need(!Number.isNaN(d.getTime()), `commit ${c.sha}: no date`);
    if (d.getUTCFullYear() === year) inYear++;
    const key = d.toISOString().slice(0, 10);
    days[key] = (days[key] ?? 0) + 1;
    hours[d.getUTCHours()]++;
    weekdays[(d.getUTCDay() + 6) % 7]++;
  }
  // Streaks over UTC days, up to today (a streak still counts if today has no commit yet).
  const dayKey = (t) => new Date(t).toISOString().slice(0, 10);
  const today = Date.UTC(year, NOW.getUTCMonth(), NOW.getUTCDate());
  let current = 0;
  for (let t = days[dayKey(today)] ? today : today - 864e5; days[dayKey(t)]; t -= 864e5) current++;
  const sorted = Object.keys(days).sort();
  let best = 0, run = 0, prev = null;
  for (const k of sorted) { const t = Date.parse(k); run = prev !== null && t - prev === 864e5 ? run + 1 : 1; best = Math.max(best, run); prev = t; }
  const busiest = sorted.reduce((b, k) => (days[k] > b.n ? { date: k, n: days[k] } : b), { date: "", n: 0 });

  const search = (await gh(`/search/issues?q=${encodeURIComponent(`repo:${OWNER}/${REPO} is:pr is:merged`)}&per_page=1`)).body;
  need(isNum(search.total_count) && search.incomplete_results === false, "merged pull requests: incomplete search result");
  const releases = (await ghAll(`/repos/${OWNER}/${REPO}/releases`)).filter((r) => !r.draft);
  const latest = releases.filter((r) => !r.prerelease).sort((a, b) => Date.parse(b.published_at) - Date.parse(a.published_at))[0] ?? null;
  const langs = (await gh(`/repos/${OWNER}/${REPO}/languages`)).body;
  const bytes = Object.values(langs).reduce((a, b) => a + b, 0);
  need(bytes > 0, "languages: empty");

  return {
    repo: `${OWNER}/${REPO}`, created_at: repo.created_at, pushed_at: repo.pushed_at, year,
    commits_all: commits.length, commits_year: inYear, prs_merged: search.total_count,
    releases: releases.length, latest_release: latest ? { tag: latest.tag_name, date: latest.published_at } : null,
    weekdays, hours, days, active_days: sorted.length,
    streak_current: current, streak_best: best, busiest,
    languages: Object.entries(langs).sort((a, b) => b[1] - a[1]).map(([name, b]) => ({ name, pct: Math.round((1000 * b) / bytes) / 10 })),
  };
}

async function readLighthouse() {
  const key = process.env.PAGESPEED_API_KEY;
  const old = JSON.parse(readFileSync(LIGHTHOUSE, "utf8"));
  if (!key) return old; // the measured record stays as it is; its date is printed on the panel
  const cats = ["performance", "accessibility", "best-practices", "seo"];
  const pages = [];
  for (const p of old.pages) {
    const q = new URLSearchParams({ url: p.url, strategy: "mobile", key });
    for (const c of cats) q.append("category", c);
    const r = await getJSON(`https://www.googleapis.com/pagespeedonline/v5/runPagespeed?${q}`, { tries: 2 });
    const lh = r.lighthouseResult;
    need(lh?.categories, `PageSpeed ${p.url}: no categories`);
    const scores = Object.fromEntries(cats.map((c) => [c, lh.categories[c]?.score == null ? null : Math.round(lh.categories[c].score * 100)]));
    need(cats.every((c) => isNum(scores[c])), `PageSpeed ${p.url}: a category has no score`);
    pages.push({ url: p.url, final_url: lh.finalDisplayedUrl, runs: [{ fetch_time: lh.fetchTime, scores }], median: scores, lighthouse_version: lh.lighthouseVersion });
  }
  return {
    what: old.what,
    source: "PageSpeed Insights API (Lighthouse in Google's lab, mobile, simulated throttling), 1 run per page",
    lighthouse_version: pages[0].lighthouse_version, form_factor: "mobile", measured_at: pages[0].runs[0].fetch_time,
    pages: pages.map(({ lighthouse_version, ...p }) => p),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Drawing: shared pieces

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const n = (x) => Number(x).toLocaleString("en-US");
const money = (x) => Number(x).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (iso) => { const d = new Date(iso); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const dayShort = (iso) => { const d = new Date(iso); return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`; };
const hhmm = (iso) => new Date(iso).toISOString().slice(11, 16);
const shortHash = (h) => `${h.slice(0, 8)}…${h.slice(-4)}`;

// Primer colours, contribution greens and the Purser accents. -l and -r are a cube's left and right faces.
const THEMES = {
  light: { fg: "#1f2328", muted: "#59636e", faint: "#818b98", line: "#d1d9e0", subtle: "#f6f8fa", accent: "#0969da", ok: "#1a7f37", bad: "#cf222e", warn: "#9a6700", purser: "#246bdd", track: "#e6eaef",
    g: ["#ebedf0", "#9be9a8", "#40c463", "#30a14e", "#216e39"], frame: "#d1d9e0", shadow: "rgba(31,35,40,.18)" },
  dark: { fg: "#f0f6fc", muted: "#9198a1", faint: "#6e7681", line: "#3d444d", subtle: "#151b23", accent: "#4493f8", ok: "#3fb950", bad: "#f85149", warn: "#d29922", purser: "#5996f9", track: "#262c36",
    g: ["#1c2128", "#0e4429", "#006d32", "#26a641", "#39d353"], frame: "#3d444d", shadow: "rgba(1,4,9,.6)" },
};
function shade(hex, f) {
  const v = parseInt(hex.slice(1), 16), c = [(v >> 16) & 255, (v >> 8) & 255, v & 255].map((x) => Math.max(0, Math.min(255, Math.round(x * f))));
  return `#${c.map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}
function vars(t) {
  const g = t.g.map((c, i) => `--g${i}:${c};--g${i}l:${shade(c, 0.82)};--g${i}r:${shade(c, 0.66)}`).join(";");
  return `--fg:${t.fg};--muted:${t.muted};--faint:${t.faint};--line:${t.line};--subtle:${t.subtle};--accent:${t.accent};--ok:${t.ok};--bad:${t.bad};--warn:${t.warn};--purser:${t.purser};--track:${t.track};--frame:${t.frame};--shadow:${t.shadow};${g}`;
}
/** The colour variables: following the viewer (auto), or fixed for one <picture> source. */
function themeCSS(mode) {
  if (mode === "light" || mode === "dark") return `svg{${vars(THEMES[mode])}}`;
  return `svg{${vars(THEMES.light)}}\n@media (prefers-color-scheme: dark){svg{${vars(THEMES.dark)}}}`;
}
const BASE_CSS = `text{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans",Helvetica,Arial,sans-serif;fill:var(--fg)}
.mono{font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace}
.fg{fill:var(--fg)}.muted{fill:var(--muted)}.faint{fill:var(--faint)}.accent{fill:var(--accent)}.ok{fill:var(--ok)}.bad{fill:var(--bad)}.warn{fill:var(--warn)}.purser{fill:var(--purser)}
.s-muted{stroke:var(--muted)}.s-line{stroke:var(--line)}.s-ok{stroke:var(--ok)}.s-bad{stroke:var(--bad)}.s-warn{stroke:var(--warn)}.s-accent{stroke:var(--accent)}.s-track{stroke:var(--track)}
.title{font-size:15px;font-weight:600}.label{font-size:12px}.small{font-size:11px}.big{font-size:22px;font-weight:600}.num{font-size:20px;font-weight:600}
.rise{transform-box:fill-box;transform-origin:50% 100%;animation:rise .7s cubic-bezier(.2,.8,.2,1) both}
@keyframes rise{from{transform:scaleY(0)}to{transform:scaleY(1)}}
.fade{animation:fade .6s ease-out both}
@keyframes fade{from{opacity:0}to{opacity:1}}
.dot{animation:dot 2.4s ease-in-out infinite}
@keyframes dot{0%,100%{opacity:1}50%{opacity:.35}}`;
const REDUCED = "@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation:none!important;transition:none!important}}";

function svg({ w, h, title, desc, css = "", body, mode }) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-labelledby="t d">
<title id="t">${esc(title)}</title>
<desc id="d">${esc(desc)}</desc>
<style>
${themeCSS(mode)}
${BASE_CSS}
${css}
${REDUCED}
</style>
${body}
</svg>
`;
}

// Octicon-like 16px glyphs, drawn here (strokes in the current text colour of the card title).
const ICONS = {
  pulse: `<path d="M1 8h3l2-5 3 10 2-5h4" fill="none" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
  shield: `<path d="M8 1.5 2.5 3.4v4.1c0 3.2 2.3 5.7 5.5 7 3.2-1.3 5.5-3.8 5.5-7V3.4z" fill="none" stroke-width="1.5" stroke-linejoin="round"/><path d="m5.6 8 1.7 1.7 3.2-3.4" fill="none" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
  commit: `<circle cx="8" cy="8" r="2.8" fill="none" stroke-width="1.5"/><path d="M1 8h4.2M10.8 8H15" stroke-width="1.5" stroke-linecap="round"/>`,
  calendar: `<rect x="2" y="3" width="12" height="11" rx="2" fill="none" stroke-width="1.5"/><path d="M2 6.5h12M5.5 1.5v3M10.5 1.5v3" stroke-width="1.5" stroke-linecap="round"/>`,
  gauge: `<path d="M2.5 11.5a5.5 5.5 0 1 1 11 0" fill="none" stroke-width="1.5" stroke-linecap="round"/><path d="m8 11.5 2.6-3.4" stroke-width="1.5" stroke-linecap="round"/>`,
  clock: `<circle cx="8" cy="8" r="6.2" fill="none" stroke-width="1.5"/><path d="M8 4.6V8l2.3 1.5" fill="none" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
};
const icon = (name, x, y) => `<g transform="translate(${x} ${y})" class="s-muted">${ICONS[name]}</g>`;
const cardTitle = (name, text, x = 4, y = 4) => `${icon(name, x, y + 2)}<text class="title" x="${x + 24}" y="${y + 15}">${esc(text)}</text>`;

/** The Purser mark for dark backgrounds, as committed in x402-business-agents (docs/assets/brand/purser-mark-dark.svg). */
const MARK_DARK_BG = `<rect width="30" height="30" rx="9" fill="#f0f3f6"/><g transform="translate(7 7) scale(0.6666667)" fill="none" stroke="#0b1220" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12.67 19a2 2 0 0 0 1.416-.588l6.154-6.172a6 6 0 0 0-8.49-8.49L5.586 9.914A2 2 0 0 0 5 11.328V18a1 1 0 0 0 1 1z"/><path d="M16 8 2 22"/><path d="M17.5 15H9"/></g>`;
const mark = (x, y, size) => `<svg x="${x}" y="${y}" width="${size}" height="${size}" viewBox="0 0 30 30" aria-hidden="true">${MARK_DARK_BG}</svg>`;

const pill = (x, y, text, cls, { w } = {}) => {
  const width = w ?? Math.round(text.length * 6.4 + 14);
  return `<rect x="${x}" y="${y}" width="${width}" height="17" rx="8.5" class="pill-${cls}"/><text class="small pilltext-${cls}" x="${x + width / 2}" y="${y + 12.2}" text-anchor="middle">${esc(text)}</text>`;
};
const PILL_CSS = ["ok", "bad", "warn", "accent", "muted"].map((c) => `.pill-${c}{fill:var(--${c});fill-opacity:.12;stroke:var(--${c});stroke-opacity:.45}.pilltext-${c}{fill:var(--${c});font-weight:600}`).join("\n");

// ---------------------------------------------------------------------------------------------------------------
// The hero: the command-centre terminal and the one-cent moment

const T = { bg: "#0b1220", bar: "#0f1a2e", rule: "#1e2a44", ink: "#e6edf3", dim: "#8b98ad", faint: "#5b6880", blue: "#5996f9", ok: "#34d399", bad: "#fb7185", warn: "#fbbf24", sky: "#38bdf8" };

function statusLines(d) {
  const { live, security, proof } = d;
  const o = security.observatory, sc = security.scorecard;
  return [
    { k: "site", a: live.site.host, v: [["● ", "ok", true], ["up ", "ink"], [`build ${live.site.sha.slice(0, 12)}`, "dim"]] },
    { k: "engine", a: live.engine.host, v: [["● ", "ok", true], ["ok ", "ink"], [`build ${live.engine.sha.slice(0, 12)}`, "dim"]] },
    { k: "headers", a: "Mozilla Observatory", v: [[`${o.site.grade} · ${o.engine.grade}`, "ok"], [`  ${o.site.passed}/${o.site.total} tests each`, "dim"]] },
    { k: "supply", a: "OpenSSF Scorecard", v: [[`${sc.score.toFixed(1)}`, "ink"], [" / 10", "dim"]] },
    { k: "attacks", a: "payment path stopped", v: [[`${proof.zeroTrust.stopped} of ${proof.zeroTrust.run}`, "ok"], [`  ${proof.zeroTrust.moved} moved money`, "dim"]] },
    { k: "mutants", a: "planted bugs caught", v: [[`${n(proof.mutation.caught)} of ${n(proof.mutation.killable)}`, "ok"]] },
    { k: "tests", a: "passing, last full run", v: [[n(proof.tests.passed), "ink"], [`  ${dayShort(proof.tests.date)}`, "dim"]] },
    { k: "money", a: "test only", v: [["sandbox", "warn"], ["  nothing real moves", "dim"]] },
  ];
}
const tspans = (parts) => parts.map(([s, c, blink]) => `<tspan class="t-${c}${blink ? " dot" : ""}">${esc(s)}</tspan>`).join("");

const HERO_CSS = `.t-ink{fill:${T.ink}}.t-dim{fill:${T.dim}}.t-faint{fill:${T.faint}}.t-blue{fill:${T.blue}}.t-ok{fill:${T.ok}}.t-bad{fill:${T.bad}}.t-warn{fill:${T.warn}}.t-sky{fill:${T.sky}}
.term{font-family:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace;font-size:13px}
.frame{fill:${T.bg};stroke:var(--frame)}
.type{animation:type .9s steps(36,end) both}
@keyframes type{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0 0 0 0)}}
.cursor{animation:blink 1.1s steps(1,end) infinite}
@keyframes blink{50%{opacity:0}}
.m1,.m2,.m3,.m4,.m5{animation-duration:10s;animation-iteration-count:infinite;animation-timing-function:ease-out;animation-fill-mode:both}
.m1{animation-name:m1}.m2{animation-name:m2}.m3{animation-name:m3}.m4{animation-name:m4}.m5{animation-name:m5}
@keyframes m1{0%{opacity:0;transform:translateY(6px)}6%,94%{opacity:1;transform:none}100%{opacity:0}}
@keyframes m2{0%,8%{opacity:0}14%,94%{opacity:1}100%{opacity:0}}
@keyframes m3{0%,26%{opacity:0;transform:scale(1.6)}31%{opacity:1;transform:scale(.94)}34%,94%{opacity:1;transform:scale(1)}100%{opacity:0}}
@keyframes m4{0%,42%{opacity:0;transform:translateY(6px)}48%,94%{opacity:1;transform:none}100%{opacity:0}}
@keyframes m5{0%,56%{opacity:0;transform:scale(1.6)}61%{opacity:1;transform:scale(.94)}64%,94%{opacity:1;transform:scale(1)}100%{opacity:0}}
.stamp{transform-box:fill-box;transform-origin:50% 50%}
.ring{transform-box:fill-box;transform-origin:50% 50%;animation:ring 10s ease-out infinite both;opacity:0}
.ring2{animation-delay:.35s}
@keyframes ring{0%,12%{opacity:0;transform:scale(.6)}14%{opacity:.9;transform:scale(.7)}28%{opacity:0;transform:scale(1.9)}100%{opacity:0;transform:scale(1.9)}}
.flash{animation:flash 10s ease-out infinite both;opacity:0}
@keyframes flash{0%,58%{opacity:0}60%{opacity:.55}66%{opacity:.12}70%{opacity:.4}78%,94%{opacity:.14}100%{opacity:0}}
.scan{animation:scan 10s ease-in-out infinite both}
@keyframes scan{0%,12%{opacity:.5}18%{opacity:1}24%{opacity:.6}30%,100%{opacity:1}}
@media (prefers-reduced-motion: reduce){.ring{opacity:0}.flash{opacity:.14}}
${PILL_CSS}`;

/** The moment panel: EUR 1,850.00 signed and PAID; the same signature with EUR 1,850.01, refused. */
function moment(d, x, y, w) {
  const m = d.proof.demo;
  const amt = `${m.currency} ${money(m.amount)}`, bad = `${m.currency} ${money(m.refused_amount)}`;
  const cx = x + 26;
  return `<g>
<text class="term t-faint" style="font-size:11px" x="${x}" y="${y}">replay · recorded /try walk · ${esc(dayShort(m.day))}</text>
<text class="t-dim" style="font-size:11.5px" x="${x}" y="${y + 19}">${esc(m.invoice)} · ${esc(m.vendor)}</text>
<g class="m1"><text class="big t-ink" x="${x}" y="${y + 48}">${esc(amt)}</text>
<text class="t-dim" style="font-size:11.5px" x="${x}" y="${y + 66}">over the agent's ${esc(m.currency)} ${esc(money(m.limit))} limit: the CFO decides</text></g>
<g class="m2">
<circle class="ring" cx="${cx}" cy="${y + 96}" r="17" fill="none" stroke="${T.blue}" stroke-width="2"/>
<circle class="ring ring2" cx="${cx}" cy="${y + 96}" r="17" fill="none" stroke="${T.blue}" stroke-width="1.5"/>
<circle class="scan" cx="${cx}" cy="${y + 96}" r="15" fill="${T.blue}" fill-opacity=".16" stroke="${T.blue}" stroke-width="1.5"/>
<g transform="translate(${cx - 9} ${y + 87})" fill="none" stroke="${T.blue}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M1 5V2.5A1.5 1.5 0 0 1 2.5 1H5M13 1h2.5A1.5 1.5 0 0 1 17 2.5V5M17 13v2.5a1.5 1.5 0 0 1-1.5 1.5H13M5 17H2.5A1.5 1.5 0 0 1 1 15.5V13"/><path d="M6 6.5v1.5M12 6.5v1.5M9 6.5v4H8M6.2 12.4a4 4 0 0 0 5.6 0"/></g>
<text class="t-ink" style="font-size:12.5px;font-weight:600" x="${x + 52}" y="${y + 92}">CFO signs the exact terms</text>
<text class="term t-sky" style="font-size:11px" x="${x + 52}" y="${y + 107}">sha-256 ${esc(shortHash(m.signed))}</text>
<text class="t-faint" style="font-size:10.5px" x="${x + 52}" y="${y + 121}">${/software|virtual/.test(m.passkey) ? "passkey: a virtual test passkey in this walk" : "with the CFO's passkey"}</text></g>
<g class="m3 stamp"><rect x="${x + w - 74}" y="${y + 30}" width="74" height="24" rx="5" fill="${T.ok}" fill-opacity=".14" stroke="${T.ok}" stroke-width="1.5"/><text class="t-ok" style="font-size:12.5px;font-weight:700;letter-spacing:.08em" x="${x + w - 37}" y="${y + 46.5}" text-anchor="middle">✓ ${esc(m.status)}</text></g>
<g class="m4"><rect class="flash" x="${x - 10}" y="${y + 136}" width="${w + 20}" height="50" rx="7" fill="${T.bad}"/>
<text class="big t-ink" x="${x}" y="${y + 164}">${esc(bad)}</text>
<text class="t-dim" style="font-size:11.5px" x="${x}" y="${y + 180}">one cent more: not the signed hash, nothing paid</text></g>
<g class="m5 stamp"><rect x="${x + w - 92}" y="${y + 146}" width="92" height="24" rx="5" fill="${T.bad}" fill-opacity=".16" stroke="${T.bad}" stroke-width="1.5"/><text class="t-bad" style="font-size:12.5px;font-weight:700;letter-spacing:.08em" x="${x + w - 46}" y="${y + 162.5}" text-anchor="middle">✗ REFUSED</text></g>
<text class="t-faint" style="font-size:10.5px" x="${x}" y="${y + 208}">Airwallex sandbox: PAID by its simulation.</text>
<text class="t-faint" style="font-size:10.5px" x="${x}" y="${y + 222}">The refusal came before any transfer. Test money.</text>
</g>`;
}

function heroDesc(d) {
  const L = statusLines(d), m = d.proof.demo;
  return `${L.map((l) => `${l.k}: ${l.a}, ${l.v.map((p) => p[0]).join("").replace(/●\s*/, "").trim()}`).join("; ")}. Replay of the recorded /try walk of ${day(m.day)} (test money): invoice ${m.invoice} from ${m.vendor}, ${m.currency} ${money(m.amount)}, above the agent's ${m.currency} ${money(m.limit)} limit; the CFO signs the SHA-256 of the exact terms (${shortHash(m.signed)})${/software|virtual/.test(m.passkey) ? " with a virtual test passkey" : ""}; paid, Airwallex sandbox ${m.status} (settlement simulated). The same signature with ${m.currency} ${money(m.refused_amount)}: refused, nothing paid.`;
}

function hero(d, mode) {
  const W = 900, H = 326, bar = 40;
  const L = statusLines(d);
  const x0 = 24, ch = 7.83, lh = 24, y0 = bar + 34;
  const line = (l, i) => `<text class="term type" style="animation-delay:${(0.35 + i * 0.28).toFixed(2)}s" x="${x0}" y="${y0 + (i + 1) * lh}"><tspan class="t-blue">${esc(l.k)}</tspan><tspan class="t-ink" x="${(x0 + ch * 9).toFixed(1)}">${esc(l.a)}</tspan><tspan x="${(x0 + ch * 41).toFixed(1)}">${tspans(l.v)}</tspan></text>`;
  const after = 0.35 + L.length * 0.28;
  const body = `<rect class="frame" x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="12"/>
<path d="M1 ${bar}h${W - 2}" stroke="${T.rule}"/>
${mark(14, 10, 20)}
<text class="term t-ink" style="font-size:13.5px;font-weight:600" x="44" y="25">purser <tspan class="t-faint">—</tspan> command centre</text>
<circle class="dot" cx="${W - 196}" cy="20" r="3.5" fill="${T.ok}"/><text class="term t-dim" style="font-size:11.5px" x="${W - 186}" y="24">live</text>
<rect x="${W - 146}" y="11" width="130" height="19" rx="9.5" fill="${T.warn}" fill-opacity=".12" stroke="${T.warn}" stroke-opacity=".6"/><text class="term t-warn" style="font-size:11px" x="${W - 81}" y="24.5" text-anchor="middle">money: test only</text>
<text class="term type" style="animation-delay:.05s" x="${x0}" y="${y0}"><tspan class="t-ok">~</tspan><tspan class="t-blue"> $ </tspan><tspan class="t-ink">purser status --live</tspan></text>
${L.map(line).join("\n")}
<text class="term type" style="animation-delay:${after.toFixed(2)}s" x="${x0}" y="${y0 + (L.length + 1) * lh + 6}"><tspan class="t-ok">~</tspan><tspan class="t-blue"> $ </tspan><tspan class="t-dim">checked ${esc(day(d.live.checked_at))}, ${esc(hhmm(d.live.checked_at))} UTC</tspan></text>
<rect class="cursor" x="${x0 + ch * 37}" y="${y0 + (L.length + 1) * lh - 6}" width="8" height="15" fill="${T.ink}" fill-opacity=".8"/>
<path d="M574 ${bar + 18}v${H - bar - 36}" stroke="${T.rule}"/>
${moment(d, 598, bar + 34, 280)}`;
  return svg({ w: W, h: H, mode, title: "purser — command centre: live status and one payment", desc: heroDesc(d), css: HERO_CSS, body });
}

function heroNarrow(d, mode) {
  const W = 400, bar = 40, x0 = 18, lh = 21, ch = 7.23;
  const L = statusLines(d);
  const rows = [];
  for (const l of L) {
    rows.push([l.k, l.a, null]);
    rows.push(["", null, l.v]);
  }
  const y0 = bar + 30;
  const text = rows.map((r, i) => `<text class="term type" style="font-size:12px;animation-delay:${(0.3 + i * 0.14).toFixed(2)}s" x="${x0}" y="${y0 + (i + 1) * lh}"><tspan class="t-blue">${esc(r[0])}</tspan>${r[1] ? `<tspan class="t-ink" x="${(x0 + ch * 8).toFixed(1)}">${esc(r[1])}</tspan>` : `<tspan x="${(x0 + ch * 8).toFixed(1)}">${tspans(r[2])}</tspan>`}</text>`).join("\n");
  const yEnd = y0 + rows.length * lh + 22;
  const H = yEnd + 262;
  const body = `<rect class="frame" x=".5" y=".5" width="${W - 1}" height="${H - 1}" rx="12"/>
<path d="M1 ${bar}h${W - 2}" stroke="${T.rule}"/>
${mark(12, 10, 20)}
<text class="term t-ink" style="font-size:13px;font-weight:600" x="40" y="25">purser <tspan class="t-faint">—</tspan> command centre</text>
<rect x="${W - 76}" y="11" width="62" height="19" rx="9.5" fill="${T.warn}" fill-opacity=".12" stroke="${T.warn}" stroke-opacity=".6"/><text class="term t-warn" style="font-size:10.5px" x="${W - 45}" y="24.5" text-anchor="middle">test only</text>
<text class="term type" style="font-size:12px;animation-delay:.05s" x="${x0}" y="${y0}"><tspan class="t-ok">~</tspan><tspan class="t-blue"> $ </tspan><tspan class="t-ink">purser status --live</tspan></text>
${text}
<path d="M18 ${yEnd}h${W - 36}" stroke="${T.rule}"/>
${moment(d, 24, yEnd + 26, W - 48)}`;
  return svg({ w: W, h: H, mode, title: "purser — command centre: live status and one payment", desc: heroDesc(d), css: HERO_CSS, body });
}

// ---------------------------------------------------------------------------------------------------------------
// The cards (400 wide; two side by side on a wide screen, one under the other on a phone)

const CW = 400, CH = 266, FOOT = 244;

function liveCard(d, mode) {
  const { live, security } = d;
  const o = security.observatory;
  const same = live.site.sha === live.engine.sha;
  const row = (y, host, role, line2, grade, i) => `<g class="fade" style="animation-delay:${0.15 + i * 0.2}s">
<circle class="ok dot" cx="10" cy="${y - 4}" r="4"/>
<text class="label" style="font-weight:600" x="22" y="${y}">${esc(host)}</text><text class="small muted" x="${CW - 6}" y="${y}" text-anchor="end">${esc(role)}</text>
<text class="small muted" x="22" y="${y + 17}">${line2}</text>
<text class="small muted" x="22" y="${y + 34}">Observatory <tspan class="ok" style="font-weight:700">${esc(grade.grade)}</tspan> · ${grade.passed} of ${grade.total} header tests</text></g>`;
  const mode1 = live.site.status === "recorded_demo" ? "recorded demo, live runner off" : esc(live.site.status.replace(/_/g, " "));
  const body = `${cardTitle("pulse", "Live systems")}
${row(52, live.site.host, "site · /health", `up · ${mode1} · build <tspan class="mono fg">${esc(live.site.sha.slice(0, 12))}</tspan>`, o.site, 0)}
${row(118, live.engine.host, "engine · /v1/health", `ok · d1 ${esc(live.engine.d1)} · r2 ${esc(live.engine.r2)} · build <tspan class="mono fg">${esc(live.engine.sha.slice(0, 12))}</tspan>`, o.engine, 1)}
<g class="fade" style="animation-delay:.6s">
<path class="s-line" d="M4 176.5h${CW - 8}"/>
<text class="label muted" x="4" y="198">OpenSSF Scorecard</text><text class="num" x="${CW - 6}" y="200" text-anchor="end">${security.scorecard.score.toFixed(1)}<tspan class="label muted" style="font-weight:400"> / 10</tspan></text>
<text class="label muted" x="4" y="222">Same build on both hosts</text><text class="label ${same ? "ok" : "warn"}" style="font-weight:600" x="${CW - 6}" y="222" text-anchor="end">${same ? "yes" : "no"}${live.site.built_at ? ` · built ${esc(dayShort(live.site.built_at))}` : ""}</text>
</g>
<text class="small faint" x="4" y="${FOOT}">checked ${esc(day(live.checked_at))}, ${esc(hhmm(live.checked_at))} UTC · test money only</text>`;
  const desc = `${live.site.host}: up, ${mode1}, build ${live.site.sha}. ${live.engine.host}: ok, d1 ${live.engine.d1}, r2 ${live.engine.r2}, build ${live.engine.sha}. Mozilla Observatory ${o.site.grade} and ${o.engine.grade} (${o.site.passed} of ${o.site.total} tests each). OpenSSF Scorecard ${security.scorecard.score.toFixed(1)} of 10. Checked ${day(live.checked_at)} ${hhmm(live.checked_at)} UTC.`;
  return svg({ w: CW, h: CH, mode, title: "Live systems", desc, body, css: PILL_CSS });
}

function proofRows(p) {
  return [
    { fig: `${p.zeroTrust.stopped} of ${p.zeroTrust.run}`, label: "attacks on the payment path stopped", note: `${p.zeroTrust.moved} moved money · harness, rails simulated`, tag: "test" },
    { fig: `${n(p.mutation.caught)} of ${n(p.mutation.killable)}`, label: "planted bugs caught", note: `mutation testing, ${p.mutation.groups} module groups`, tag: "test" },
    { fig: `${p.redteam.held} of ${p.redteam.attacks}`, label: "attacks on the /try API held", note: `red team, local servers, ${dayShort(p.redteam.checked)}`, tag: "test" },
    { fig: n(p.tests.passed), label: "tests passing", note: `last full run, ${dayShort(p.tests.date)}`, tag: "test" },
    { fig: p.cent.fig, label: "one-cent changes refused after approval", note: "public /try walks", tag: "sandbox" },
    { fig: p.transfers.fig, label: "Airwallex transfers PAID from /try", note: "PAID by the sandbox's simulation", tag: "sandbox" },
  ];
}

function proofCard(d, mode) {
  const rows = proofRows(d.proof);
  const y0 = 42, step = 31;
  const body = `${cardTitle("shield", "Proof, from the records")}
${rows.map((r, i) => `<g class="fade" style="animation-delay:${(0.1 + i * 0.12).toFixed(2)}s">
<text class="label ${r.tag === "test" ? "ok" : "warn"}" style="font-weight:700" x="4" y="${y0 + i * step + 13}">${esc(r.fig)}</text>
<text class="label" x="112" y="${y0 + i * step + 13}">${esc(r.label)}</text>
<text class="small muted" x="112" y="${y0 + i * step + 27}">${esc(r.note)}</text></g>`).join("\n")}
<text class="small faint" x="4" y="${FOOT}">records @ ${esc(d.proof.commit.slice(0, 7))} · <tspan class="ok">green</tspan>: offline tests · <tspan class="warn">amber</tspan>: sandbox runs</text>`;
  const desc = `${rows.map((r) => `${r.fig} ${r.label} (${r.note})`).join("; ")}. Read from the records of ${OWNER}/${REPO} at ${d.proof.commit.slice(0, 9)}. Test money only.`;
  return svg({ w: CW, h: CH, mode, title: "Proof, from the records", desc, body });
}

function level(v, max) {
  if (!v) return 0;
  const q = v / max;
  return q > 0.75 ? 4 : q > 0.5 ? 3 : q > 0.25 ? 2 : 1;
}

function activityCard(d, mode) {
  const a = d.activity;
  const stats = [
    { v: n(a.commits_all), l: "commits on main, all time" },
    { v: n(a.commits_year), l: `commits in ${a.year}` },
    { v: n(a.prs_merged), l: "pull requests merged" },
    { v: n(a.releases), l: a.latest_release ? `releases · latest ${a.latest_release.tag}` : "releases" },
  ];
  const stat = (s, i) => { const x = 4 + (i % 2) * 200, y = 52 + Math.floor(i / 2) * 50; return `<g class="fade" style="animation-delay:${0.1 + i * 0.12}s"><text class="num" x="${x}" y="${y}">${esc(s.v)}</text><text class="small muted" x="${x}" y="${y + 17}">${esc(s.l)}</text></g>`; };
  const names = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const max = Math.max(...a.weekdays), bw = 40, gap = 15, bx = 8, base = 224, bh = 50;
  const bars = a.weekdays.map((v, i) => {
    const h = Math.max(2, Math.round((bh * v) / max)), x = bx + i * (bw + gap);
    return `<rect class="rise" style="fill:var(--g${level(v, max) || 1});animation-delay:${(0.4 + i * 0.07).toFixed(2)}s" x="${x}" y="${base - h}" width="${bw}" height="${h}" rx="3"/>
<text class="small muted" x="${x + bw / 2}" y="${base + 14}" text-anchor="middle">${names[i]}</text><text class="small faint" x="${x + bw / 2}" y="${base - h - 4}" text-anchor="middle">${n(v)}</text>`;
  }).join("\n");
  const body = `${cardTitle("commit", `Repo activity · ${REPO}`)}
${stats.map(stat).join("\n")}
<text class="small muted" x="4" y="146">weekly rhythm: commits by weekday (UTC)</text>
${bars}`;
  const desc = `${a.repo}: ${n(a.commits_all)} commits on main all time, ${n(a.commits_year)} in ${a.year}, ${n(a.prs_merged)} pull requests merged, ${a.releases} releases${a.latest_release ? ` (latest ${a.latest_release.tag})` : ""}. Commits by weekday, Monday to Sunday (UTC): ${a.weekdays.map(n).join(", ")}. From the GitHub REST API.`;
  return svg({ w: CW, h: CH, mode, title: `Repo activity: ${REPO}`, desc, body });
}

function calendarCard(d, mode) {
  const a = d.activity;
  const WEEKS = 15;
  // Columns are weeks (Monday first), the last one holding today (UTC).
  const today = Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), NOW.getUTCDate());
  const dow = (new Date(today).getUTCDay() + 6) % 7;
  const start = today - (dow + 7 * (WEEKS - 1)) * 864e5;
  const cells = [];
  let max = 0;
  for (let w = 0; w < WEEKS; w++) for (let k = 0; k < 7; k++) {
    const t = start + (w * 7 + k) * 864e5;
    if (t > today) continue;
    const v = a.days[new Date(t).toISOString().slice(0, 10)] ?? 0;
    max = Math.max(max, v);
    cells.push({ w, k, v });
  }
  const s = 12.5, ax = s * 0.866, ay = s * 0.5, ox = 6 + 6 * ax + 2, oy = 84;
  cells.sort((p, q) => p.w + p.k - (q.w + q.k) || p.k - q.k);
  const cubes = cells.map(({ w, k, v }) => {
    const lv = level(v, max), h = v ? 3 + Math.round(64 * Math.pow(v / max, 0.7)) : 1.5;
    const X = ox + (w - k) * ax, Y = oy + (w + k) * ay; // top corner of the cell's base diamond
    const f = (v) => +v.toFixed(1), A = f(ax), B = f(ay), H = f(h);
    const top = `M${f(X)} ${f(Y - h)}l${A} ${B}l${-A} ${B}l${-A} ${-B}z`;
    const left = `M${f(X - ax)} ${f(Y + ay - h)}l${A} ${B}v${H}l${-A} ${-B}z`;
    const right = `M${f(X + ax)} ${f(Y + ay - h)}l${-A} ${B}v${H}l${A} ${-B}z`;
    return `<g class="rise" style="animation-delay:${(0.2 + w * 0.06).toFixed(2)}s"><path d="${left}" style="fill:var(--g${lv}l)"/><path d="${right}" style="fill:var(--g${lv}r)"/><path d="${top}" style="fill:var(--g${lv})"/></g>`;
  }).join("");
  const perActive = a.active_days ? Math.round(a.commits_all / a.active_days) : 0;
  const sx = 262;
  const stat = (y, v, l, i) => `<g class="fade" style="animation-delay:${0.5 + i * 0.12}s"><text class="num" x="${sx}" y="${y}">${esc(v)}</text><text class="small muted" x="${sx}" y="${y + 16}">${esc(l)}</text></g>`;
  const body = `${cardTitle("calendar", "Commit calendar")}
<g transform="translate(0 8)">${cubes}</g>
${stat(58, `${a.streak_current} day${a.streak_current === 1 ? "" : "s"}`, "current streak", 0)}
${stat(104, `${a.streak_best} days`, "best streak", 1)}
${stat(150, n(perActive), "commits per active day", 2)}
${stat(196, n(a.busiest.n), `busiest day, ${dayShort(a.busiest.date)}`, 3)}
<text class="small faint" x="4" y="${FOOT}">last ${WEEKS} weeks, commits per day (UTC) · since ${esc(dayShort(a.created_at))}</text>`;
  const desc = `An isometric calendar of the last ${WEEKS} weeks of commits on ${a.repo}, one column per week, each block's height the day's commits (UTC). Current streak ${a.streak_current} days, best streak ${a.streak_best} days, ${perActive} commits per active day over ${a.active_days} active days, busiest day ${day(a.busiest.date)} with ${a.busiest.n} commits. Repository created ${day(a.created_at)}.`;
  return svg({ w: CW, h: CH, mode, title: "Commit calendar", desc, body });
}

const LANG_COLOURS = { TypeScript: "#3178c6", HTML: "#e34c26", Dafny: "#ffec25", CSS: "#663399", TLA: "#4b0079", JavaScript: "#f1e05a", "Open Policy Agent": "#7d9199", Python: "#3572a5", Solidity: "#aa6746", Shell: "#89e051" };

function rhythmCard(d, mode) {
  const a = d.activity;
  const max = Math.max(...a.hours), bw = 12.5, gap = 3.6, bx = 6, base = 118, bh = 66;
  const bars = a.hours.map((v, i) => {
    const h = Math.max(2, Math.round((bh * v) / max)), x = bx + i * (bw + gap);
    return `<rect class="rise" style="fill:var(--g${level(v, max) || 1});animation-delay:${(0.2 + i * 0.03).toFixed(2)}s" x="${x.toFixed(1)}" y="${base - h}" width="${bw}" height="${h}" rx="2"/>`;
  }).join("");
  const ticks = [0, 6, 12, 18, 23].map((hr) => `<text class="small muted" x="${(bx + hr * (bw + gap) + bw / 2).toFixed(1)}" y="${base + 14}" text-anchor="middle">${String(hr).padStart(2, "0")}h</text>`).join("");
  const top = a.languages.slice(0, 6), rest = Math.max(0, Math.round((100 - top.reduce((s, l) => s + l.pct, 0)) * 10) / 10);
  const segs = [...top.map((l) => ({ ...l, c: LANG_COLOURS[l.name] ?? "#8b949e" })), ...(rest > 0 ? [{ name: "Other", pct: rest, c: "#8b949e" }] : [])];
  let x = 4; const total = CW - 8;
  const bar = segs.map((s) => { const w = Math.max(2, (total * s.pct) / 100); const r = `<rect x="${x.toFixed(1)}" y="164" width="${w.toFixed(1)}" height="8" fill="${s.c}"/>`; x += w; return r; }).join("");
  const legend = segs.map((s, i) => { const lx = 4 + (i % 3) * 132, ly = 194 + Math.floor(i / 3) * 20; return `<circle cx="${lx + 5}" cy="${ly - 4}" r="4.5" fill="${s.c}"/><text class="small" x="${lx + 15}" y="${ly}">${esc(s.name)} <tspan class="muted">${s.pct}%</tspan></text>`; }).join("");
  const body = `${cardTitle("clock", "Rhythm and languages")}
<text class="small muted" x="4" y="42">commits by hour of day (UTC)</text>
${bars}${ticks}
<text class="small muted" x="4" y="154">languages in ${esc(REPO)}, by bytes</text>
<clipPath id="lb"><rect x="4" y="164" width="${total}" height="8" rx="4"/></clipPath><g clip-path="url(#lb)" class="fade" style="animation-delay:.5s">${bar}</g>
<g class="fade" style="animation-delay:.7s">${legend}</g>`;
  const desc = `Commits on ${a.repo} by hour of day, 00h to 23h UTC: ${a.hours.join(", ")}. Languages by bytes: ${segs.map((s) => `${s.name} ${s.pct}%`).join(", ")}. From the GitHub REST API.`;
  return svg({ w: CW, h: CH, mode, title: "Rhythm and languages", desc, body });
}

function lighthouseCard(d, mode) {
  const lh = d.lighthouse;
  const cats = [["performance", "Perf."], ["accessibility", "A11y"], ["best-practices", "Best pr."], ["seo", "SEO"]];
  const r = 19, C = 2 * Math.PI * r;
  const ring = (cx, cy, v, i) => {
    const cls = v >= 90 ? "ok" : v >= 50 ? "warn" : "bad";
    const off = (C * (1 - v / 100)).toFixed(2);
    return `<circle class="s-track" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke-width="4"/>
<circle class="s-${cls} arc" style="--off:${off};animation-delay:${(0.2 + i * 0.08).toFixed(2)}s" cx="${cx}" cy="${cy}" r="${r}" fill="none" stroke-width="4" stroke-linecap="round" stroke-dasharray="${C.toFixed(2)}" stroke-dashoffset="${off}" transform="rotate(-90 ${cx} ${cy})"/>
<text class="${cls}" style="font-size:13px;font-weight:700" x="${cx}" y="${cy + 4.5}" text-anchor="middle">${v}</text>`;
  };
  const rows = lh.pages.map((p, pi) => {
    const y = 50 + pi * 86, host = new URL(p.url).host;
    const rings = cats.map(([k, label], ci) => { const cx = 176 + ci * 58; return `${ring(cx, y + 18, p.median[k], pi * 4 + ci)}<text class="small muted" x="${cx}" y="${y + 54}" text-anchor="middle">${label}</text>`; }).join("\n");
    return `<text class="label" style="font-weight:600" x="4" y="${y + 14}">${esc(host.split(".")[0])}</text><text class="small muted" x="4" y="${y + 30}">${esc(new URL(p.url).pathname === "/" ? "console" : new URL(p.url).pathname)}</text>
${rings}`;
  }).join("\n");
  const runs = lh.pages[0].runs.length;
  const body = `${cardTitle("gauge", "Lighthouse")}
<text class="small muted" x="${CW - 6}" y="19" text-anchor="end">mobile · ${runs > 1 ? `median of ${runs}` : "1 run"}</text>
${rows}
<text class="small faint" x="4" y="${FOOT}">Lighthouse ${esc(lh.lighthouse_version)} · measured ${esc(day(lh.measured_at))} · ${/PageSpeed/.test(lh.source) ? "PageSpeed Insights" : "local headless Chromium"}</text>`;
  const desc = `Lighthouse ${lh.lighthouse_version}, ${lh.form_factor}, measured ${day(lh.measured_at)} (${lh.source}). ${lh.pages.map((p) => `${p.url}: performance ${p.median.performance}, accessibility ${p.median.accessibility}, best practices ${p.median["best-practices"]}, SEO ${p.median.seo}`).join("; ")}.`;
  const css = `.arc{animation:arc 1.1s cubic-bezier(.2,.8,.2,1) both}
@keyframes arc{from{stroke-dashoffset:${C.toFixed(2)}}to{stroke-dashoffset:var(--off)}}`;
  return svg({ w: CW, h: CH, mode, title: "Lighthouse scores", desc, body, css });
}

// ---------------------------------------------------------------------------------------------------------------
// The README, written from the same snapshot so its words match the pictures

function readme(d) {
  const L = statusLines(d), a = d.activity, p = d.proof, lh = d.lighthouse;
  const alt = (s) => esc(s.replace(/\s+/g, " ").trim());
  const pic = (name, altText, { width, href, narrow } = {}) => {
    const src = [];
    if (narrow) src.push(`<source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="assets/${narrow}-dark.svg">`, `<source media="(max-width: 600px) and (prefers-color-scheme: light)" srcset="assets/${narrow}-light.svg">`, `<source media="(max-width: 600px)" srcset="assets/${narrow}.svg">`);
    src.push(`<source media="(prefers-color-scheme: dark)" srcset="assets/${name}-dark.svg">`, `<source media="(prefers-color-scheme: light)" srcset="assets/${name}-light.svg">`);
    const img = `<picture>${src.join("")}<img src="assets/${name}.svg" alt="${alt(altText)}" width="${width}"></picture>`;
    return href ? `<a href="${href}">${img}</a>` : img;
  };
  const RAW = `https://raw.githubusercontent.com/${OWNER}/${REPO}/main/docs/assets`;
  const lhWords = lh.pages.map((x) => `${new URL(x.url).host}: performance ${x.median.performance}, accessibility ${x.median.accessibility}, best practices ${x.median["best-practices"]}, SEO ${x.median.seo}`).join("; ");
  return `<!-- Written by scripts/build.mjs from data/snapshot.json; edit the generator, not this file. -->
<div align="center">

${pic("hero", `purser — command centre. ${heroDesc(d)}`, { width: "100%", href: `${SITE}/home`, narrow: "hero-narrow" })}

**Purser** lets AI agents pay supplier invoices through Airwallex.<br>Above a limit, the CFO signs the exact terms with Face ID. Test money only.

**Finalist · Airwallex Agentic Banking Hackathon**

Featured by Airwallex in [*What We Learned at the Airwallex Agentic Banking Hackathon: Closing the Trust Gap in AI Payments*](https://www.linkedin.com/pulse/what-we-learned-airwallex-agentic-banking-hackathon-closing-dan-kim-liuhc) · Dan Kim, VP Product Partnerships · 30 Nov 2026

[Try it](${SITE}/try) &nbsp;·&nbsp; [Proof](${SITE}/proof) &nbsp;·&nbsp; [Repo](${REPO_URL}) &nbsp;·&nbsp; [Security](${REPO_URL}/security/policy)

${pic("live", `Live systems. ${L.slice(0, 4).map((l) => `${l.k}: ${l.a} ${l.v.map((v) => v[0]).join("").replace(/●\s*/, "")}`).join("; ")}.`, { width: 400, href: `${SITE}/home` })}
${pic("proof", `Proof, from the records of ${REPO}: ${proofRows(p).map((r) => `${r.fig} ${r.label} (${r.note})`).join("; ")}. Test money only.`, { width: 400, href: `${SITE}/proof` })}

<a href="${SITE}/try"><picture><source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="${RAW}/payment-life-tall-dark.svg"><source media="(max-width: 600px)" srcset="${RAW}/payment-life-tall-light.svg"><source media="(prefers-color-scheme: dark)" srcset="${RAW}/anim/payment-life-dark.svg"><img src="${RAW}/anim/payment-life-light.svg" alt="${alt(`One payment, from the recorded /try walk of ${day(p.demo.day)}: invoice ${p.demo.invoice}, ${p.demo.currency} ${money(p.demo.amount)}, proposed, checked, signed over the SHA-256 of the exact terms (in this walk, a virtual test passkey), then PAID in the Airwallex sandbox (settlement simulated); the same signature with ${p.demo.currency} ${money(p.demo.refused_amount)} is refused and nothing is paid. Test money only.`)}" width="100%"></picture></a>

${pic("activity", `Repo activity, ${a.repo}: ${n(a.commits_all)} commits on main, ${n(a.commits_year)} in ${a.year}, ${n(a.prs_merged)} pull requests merged, ${a.releases} releases. Commits by weekday, Monday to Sunday (UTC): ${a.weekdays.map(n).join(", ")}.`, { width: 400, href: `${REPO_URL}/commits/main` })}
${pic("calendar", `Commit calendar, last 15 weeks: current streak ${a.streak_current} days, best streak ${a.streak_best} days, busiest day ${day(a.busiest.date)} with ${a.busiest.n} commits.`, { width: 400, href: `${REPO_URL}/graphs/commit-activity` })}
${pic("lighthouse", `Lighthouse ${lh.lighthouse_version}, mobile, measured ${day(lh.measured_at)}: ${lhWords}.`, { width: 400, href: `${SITE}/home` })}
${pic("rhythm", `Commits by hour of day (UTC) and languages by bytes: ${a.languages.slice(0, 6).map((l) => `${l.name} ${l.pct}%`).join(", ")}.`, { width: 400, href: `${REPO_URL}` })}

<sub>Every figure is read from a public source by <a href="scripts/build.mjs">scripts/build.mjs</a>, refreshed daily: the hosts' health endpoints, Mozilla Observatory, OpenSSF Scorecard, the record files in <a href="${REPO_URL}">${REPO}</a> and the GitHub REST API. Simulated parts are labelled. Test money only.</sub>

</div>
`;
}

// ---------------------------------------------------------------------------------------------------------------
// Main

const PANELS = [
  { name: "hero", needs: ["live", "security", "proof"], draw: hero },
  { name: "hero-narrow", needs: ["live", "security", "proof"], draw: heroNarrow },
  { name: "live", needs: ["live", "security"], draw: liveCard },
  { name: "proof", needs: ["proof"], draw: proofCard },
  { name: "activity", needs: ["activity"], draw: activityCard },
  { name: "calendar", needs: ["activity"], draw: calendarCard },
  { name: "rhythm", needs: ["activity"], draw: rhythmCard },
  { name: "lighthouse", needs: ["lighthouse"], draw: lighthouseCard },
];
const SOURCES = { live: readLive, security: readSecurity, proof: readProof, activity: readActivity, lighthouse: readLighthouse };

function writeAtomic(file, text) {
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, file);
}

async function main() {
  mkdirSync(ASSETS, { recursive: true });
  const previous = existsSync(SNAPSHOT) ? JSON.parse(readFileSync(SNAPSHOT, "utf8")) : {};
  const fresh = {}, failed = {};
  await Promise.all(Object.entries(SOURCES).map(async ([key, read]) => {
    try { fresh[key] = await read(); console.log(`ok    ${key}`); }
    catch (e) { failed[key] = e; console.error(`FAIL  ${key}: ${e.message}`); }
  }));
  const data = { ...previous, ...fresh };
  delete data.generated_at;
  for (const panel of PANELS) {
    const missing = panel.needs.filter((k) => failed[k]);
    if (missing.length) { console.error(`keep  assets/${panel.name}*.svg (the last good one): ${missing.join(", ")} could not be read`); continue; }
    for (const mode of ["auto", "light", "dark"]) {
      const file = join(ASSETS, `${panel.name}${mode === "auto" ? "" : `-${mode}`}.svg`);
      writeAtomic(file, panel.draw(data, mode));
    }
    console.log(`wrote assets/${panel.name}.svg, -light.svg, -dark.svg`);
  }
  if (fresh.lighthouse && process.env.PAGESPEED_API_KEY) writeAtomic(LIGHTHOUSE, `${JSON.stringify(fresh.lighthouse, null, 1)}\n`);
  // The snapshot keeps, for every source, the last values that were read (and drawn).
  const keep = Object.fromEntries(Object.keys(SOURCES).filter((k) => k !== "lighthouse" && data[k]).map((k) => [k, data[k]]));
  writeAtomic(SNAPSHOT, `${JSON.stringify(keep, null, 1)}\n`);
  if (Object.keys(SOURCES).every((k) => data[k])) writeAtomic(join(ROOT, "README.md"), readme(data));
  else console.error("keep  README.md: a source has never been read");
  if (Object.keys(failed).length) {
    console.error(`\n${Object.keys(failed).length} source(s) could not be read: ${Object.keys(failed).join(", ")}. Their panels were not redrawn.`);
    process.exit(1);
  }
}

await main();
