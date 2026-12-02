#!/usr/bin/env node
//
// Asserts the Gemini token tracker: the pure window/calibration rules in
// poller/gemini-stats-lib.mjs, the incremental scanner in
// poller/gemini-stats.mjs against a scratch brain dir (symlinks, stale files,
// corrupt lines, cache hits), the default reference caps, and the widget's
// Gemini bars (no fragments, balanced stylesheet, shared .cw-track geometry,
// blue fill only at level ok, no fill without an estimate, 72px height note).
//
//   node tools/check-gemini-stats.mjs
//
// Every path is redirected into a temp dir via CLAUDE_USAGE_CACHE /
// CLAUDE_USAGE_CONFIG / CLAUDE_USAGE_GEMINI_BRAIN / CLAUDE_PROJECTS_DIR before
// the poller modules are imported, so this never reads real transcripts.

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, symlinkSync, chmodSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const tmp = mkdtempSync(join(tmpdir(), "cw-gemini-"));
const BRAIN = join(tmp, "brain");
const CACHE_DIR = join(tmp, "cache");
const CONFIG = join(tmp, "config.json");
const STATS = join(CACHE_DIR, "stats.json");
process.env.CLAUDE_USAGE_CACHE = join(CACHE_DIR, "usage.json");
process.env.CLAUDE_USAGE_CONFIG = CONFIG;
process.env.CLAUDE_USAGE_GEMINI_BRAIN = BRAIN;
process.env.CLAUDE_PROJECTS_DIR = join(tmp, "no-projects");
mkdirSync(process.env.CLAUDE_PROJECTS_DIR);

const lib = await import("../poller/gemini-stats-lib.mjs");
const scan = await import("../poller/gemini-stats.mjs");
const { runStatsIfDue } = await import("../poller/stats.mjs");
const { parseGeminiTranscript, windowTotals, readCalibration, estimateFor, capFor, DEFAULT_CAPS, WINDOW_5H_MS, WINDOW_7D_MS } = lib;

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${ok ? "" : `  -> ${detail}`}`);
  if (!ok) failed += 1;
}

const H = 3600 * 1000;
const NOW = Math.floor(Date.now() / 1000) * 1000;
const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");
const planner = (ms, inp, cr, out, step = 0) =>
  JSON.stringify({ step_index: step, source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE", created_at: iso(ms), input_tokens: inp, cache_read_tokens: cr, output_tokens: out });
const other = (ms) => JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: iso(ms), content: "hi" });

try {
  // --- parsing ---------------------------------------------------------------
  console.log("parse");
  const text = [
    other(NOW - H),
    planner(NOW - H, 100, 50, 10),
    "{not json",
    JSON.stringify({ type: "PLANNER_RESPONSE", created_at: iso(NOW), input_tokens: 5, output_tokens: 1 }), // no cache_read
    JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "garbage", input_tokens: 5, cache_read_tokens: 0, output_tokens: 1 }),
    JSON.stringify({ type: "PLANNER_RESPONSE", created_at: iso(NOW), input_tokens: -3, cache_read_tokens: 0, output_tokens: 1 }),
    planner(NOW - 2 * H, 200, 0, 20),
    '{"type":"PLANNER_RESPONSE","created_at":"2026-', // half-written last line
  ].join("\n");
  const p = parseGeminiTranscript(text);
  check("keeps only PLANNER_RESPONSE with valid counts", p.entries.length === 2, JSON.stringify(p));
  check("corrupt lines counted, not fatal", p.badLines === 2, p.badLines);
  check("missing/negative/undated counts are skipped, not zeroed", p.incomplete === 3, p.incomplete);

  // --- windows ---------------------------------------------------------------
  console.log("windows");
  const entries = [
    [NOW - 1 * H, 1000, 5000, 100], // in 5h and 7d
    [NOW - 4.9 * H, 2000, 0, 200], // in 5h and 7d, oldest in 5h
    [NOW - 5 * H, 4000, 0, 400], // exactly 5h old: rolled off (window is (now-5h, now])
    [NOW - 6 * 24 * H, 8000, 1000, 800], // 7d only
    [NOW - 7 * 24 * H, 16000, 0, 1600], // exactly 7d: rolled off
    [NOW + 60 * 1000, 99999, 0, 9], // future (clock skew): excluded
  ];
  const w5 = windowTotals(entries, NOW, WINDOW_5H_MS);
  check("5h input/cache/output", w5.input_tokens === 3000 && w5.cache_read_tokens === 5000 && w5.output_tokens === 300, JSON.stringify(w5));
  check("5h total = input + cache_read + output", w5.total_tokens === 8300, w5.total_tokens);
  check("5h non_cache = input + output", w5.non_cache_tokens === 3300, w5.non_cache_tokens);
  check("5h turns, boundary entry excluded", w5.turns === 2, w5.turns);
  check("5h oldest_at is the earliest in-window call", w5.oldest_at === new Date(NOW - 4.9 * H).toISOString(), w5.oldest_at);
  check("5h rolloff_at = oldest + 5h", Date.parse(w5.rolloff_at) === NOW - 4.9 * H + WINDOW_5H_MS, w5.rolloff_at);
  const w7 = windowTotals(entries, NOW, WINDOW_7D_MS);
  check("7d includes 5h-boundary and 6d entries, not the 7d boundary", w7.turns === 4 && w7.non_cache_tokens === 3300 + 4400 + 8800, JSON.stringify(w7));
  const empty = windowTotals([], NOW, WINDOW_5H_MS);
  check("empty window is zero turns with null oldest_at", empty.turns === 0 && empty.oldest_at === null && empty.rolloff_at === null, JSON.stringify(empty));

  // --- calibration -----------------------------------------------------------
  console.log("calibration");
  check("no gemini block -> uncalibrated", readCalibration({}).calibration === null && readCalibration({}).error === null);
  const cal = readCalibration({ gemini: { cap_5h_tokens: 10000 } });
  check("one cap set, basis defaults to non_cache_tokens", cal.calibration?.basis === "non_cache_tokens" && cal.calibration.cap_7d_tokens === null, JSON.stringify(cal));
  check("unknown basis is an error, not a default", readCalibration({ gemini: { cap_5h_tokens: 1, token_basis: "tokens" } }).error !== null);
  check("non-positive cap is an error", readCalibration({ gemini: { cap_5h_tokens: 0 } }).error !== null);
  check("string cap is an error", readCalibration({ gemini: { cap_7d_tokens: "1e6" } }).error !== null);
  const userCap = (cap, basis = "non_cache_tokens") => ({ cap, basis, source: "calibrated_est" });
  const est = estimateFor(w5, userCap(6600));
  check("calibrated estimate: 3300 of 6600 = 50%", est.status === "ok" && est.pct === 50 && est.used === 3300 && est.source === "calibrated_est", JSON.stringify(est));
  check("total_tokens basis uses cache reads too", estimateFor(w5, userCap(8300, "total_tokens")).pct === 100);
  const unc = estimateFor(w5, null);
  check("no cap -> estimate carries no pct", unc.status === "uncalibrated" && !("pct" in unc), JSON.stringify(unc));

  // Default reference caps.
  check("DEFAULT_CAPS are 10M (5h) and 50M (7d)", DEFAULT_CAPS.cap_5h_tokens === 10_000_000 && DEFAULT_CAPS.cap_7d_tokens === 50_000_000);
  const d5 = capFor(null, null, "cap_5h_tokens");
  check("no config -> default 5h cap, non_cache basis, default_est", d5?.cap === 10_000_000 && d5.basis === "non_cache_tokens" && d5.source === "default_est", JSON.stringify(d5));
  check("no config -> default 7d cap 50M", capFor(null, null, "cap_7d_tokens")?.cap === 50_000_000);
  const mixed = readCalibration({ gemini: { cap_5h_tokens: 2000, token_basis: "total_tokens" } }).calibration;
  const m5 = capFor(mixed, null, "cap_5h_tokens");
  const m7 = capFor(mixed, null, "cap_7d_tokens");
  check("user cap overrides the default and keeps its basis", m5?.cap === 2000 && m5.basis === "total_tokens" && m5.source === "calibrated_est", JSON.stringify(m5));
  check("window without a user cap still gets the default (in its own non_cache unit)", m7?.cap === 50_000_000 && m7.basis === "non_cache_tokens" && m7.source === "default_est", JSON.stringify(m7));
  check("config error -> no cap at all (no bar against an unintended cap)", capFor(null, "bad", "cap_5h_tokens") === null);
  const dEst = estimateFor({ non_cache_tokens: 5_000_000 }, d5);
  check("5.0M of default 10M = 50%, tagged default_est", dEst.pct === 50 && dEst.source === "default_est", JSON.stringify(dEst));
  check("over-cap is not clamped", estimateFor({ non_cache_tokens: 15_000_000 }, d5).pct === 150);

  // --- scanner: symlinks, stale files, corrupt lines, cache hits ---------------
  console.log("scanner");
  check("missing brain dir lists as null (no_source), not zero", scan.listGeminiTranscripts(join(tmp, "nope"), NOW) === null);

  const session = (id, lines) => {
    const dir = join(BRAIN, id, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    const f = join(dir, "transcript.jsonl");
    writeFileSync(f, `${lines.join("\n")}\n`);
    return f;
  };
  const fileA = session("a", [other(NOW - H), planner(NOW - H, 1000, 500, 100, 1), planner(NOW - 30 * 24 * H, 1, 1, 1, 2)]);
  session("e", [planner(NOW - 2 * 24 * H, 3000, 0, 300, 1), "{broken"]);
  const fileOld = session("old", [planner(NOW - 10 * 24 * H, 7777, 0, 7, 1)]);
  const oldT = (NOW - 8 * 24 * H) / 1000;
  utimesSync(fileOld, oldT, oldT);
  symlinkSync(join(BRAIN, "a"), join(BRAIN, "linked-dir")); // whole session dir is a link
  const cLogs = join(BRAIN, "c", ".system_generated", "logs");
  mkdirSync(cLogs, { recursive: true });
  symlinkSync(fileA, join(cLogs, "transcript.jsonl")); // transcript file is a link
  writeFileSync(join(BRAIN, "stray.txt"), "not a session");

  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(STATS, JSON.stringify({ schema: 1, computed_at: new Date(NOW).toISOString(), streak: { status: "ok", days: 4 } }));

  let err = scan.runGeminiIfDue(NOW, { force: true });
  let stats = JSON.parse(readFileSync(STATS, "utf8"));
  let g = stats.gemini;
  check("first run: no error", err === null && g?.status === "ok", err ?? JSON.stringify(g));
  check("Claude stats keys preserved in stats.json", stats.streak?.days === 4, JSON.stringify(stats.streak));
  check("symlinked dir and symlinked transcript both skipped", g.scanned.symlinks_skipped === 2, JSON.stringify(g.scanned));
  check("file older than 7d skipped by mtime, never opened", g.scanned.skipped_old === 1 && g.scanned.files === 2, JSON.stringify(g.scanned));
  check("corrupt JSONL line counted, rest of file used", g.scanned.bad_lines === 1, g.scanned.bad_lines);
  check("first run parses both files", g.scanned.reparsed === 2, g.scanned.reparsed);
  check("5h: only session a's recent call (no double count via links)", g.w5h.turns === 1 && g.w5h.non_cache_tokens === 1100 && g.w5h.total_tokens === 1600, JSON.stringify(g.w5h));
  check("7d: a + e, 30-day-old call excluded", g.w7d.turns === 2 && g.w7d.non_cache_tokens === 4400, JSON.stringify(g.w7d));
  check("no config: both windows estimated against default caps", g.calibration === null && g.est_5h.status === "ok" && g.est_5h.source === "default_est" && g.est_5h.cap === 10_000_000 && g.est_7d.source === "default_est" && g.est_7d.cap === 50_000_000, JSON.stringify(g.est_5h));
  check("default 5h estimate: 1100 of 10M rounds to 0%", g.est_5h.pct === 0 && g.est_5h.used === 1100, JSON.stringify(g.est_5h));

  // Cache hit: make the unchanged file unreadable. A run that tried to read it
  // would report it unreadable; a cache hit never notices.
  chmodSync(fileA, 0o000);
  err = scan.runGeminiIfDue(NOW + 1000, { force: true });
  g = JSON.parse(readFileSync(STATS, "utf8")).gemini;
  chmodSync(fileA, 0o644);
  check("unchanged files are not re-read (mtime+size hit)", err === null && g.scanned.reparsed === 0 && g.scanned.unreadable.length === 0, JSON.stringify(g.scanned));
  check("cache-hit totals unchanged", g.w5h.non_cache_tokens === 1100 && g.w7d.turns === 2, JSON.stringify(g.w5h));

  appendFileSync(fileA, `${planner(NOW - 10 * 60 * 1000, 10, 0, 5, 9)}\n`);
  err = scan.runGeminiIfDue(NOW + 2000, { force: true });
  g = JSON.parse(readFileSync(STATS, "utf8")).gemini;
  check("appended file is re-read, the other is not", g.scanned.reparsed === 1 && g.w5h.turns === 2 && g.w5h.non_cache_tokens === 1115, JSON.stringify(g.scanned));

  check("clean counts are not flagged partial", g.w5h.partial === false && g.w7d.partial === false, JSON.stringify(g.w5h));
  const fileBad = session("bad", [JSON.stringify({ type: "PLANNER_RESPONSE", created_at: iso(NOW - H), input_tokens: 5, cache_read_tokens: null, output_tokens: 1 })]);
  scan.runGeminiIfDue(NOW + 2500, { force: true });
  g = JSON.parse(readFileSync(STATS, "utf8")).gemini;
  check("a call with unusable counts flags both windows partial", g.w5h.partial === true && g.w7d.partial === true && g.scanned.incomplete === 1, JSON.stringify(g.scanned));
  rmSync(dirname(dirname(dirname(fileBad))), { recursive: true });
  scan.runGeminiIfDue(NOW + 2600, { force: true });
  g = JSON.parse(readFileSync(STATS, "utf8")).gemini;

  const computedAt = g.computed_at;
  scan.runGeminiIfDue(NOW + 3000);
  g = JSON.parse(readFileSync(STATS, "utf8")).gemini;
  check("interval gate: no rescan inside GEMINI_INTERVAL_MS", g.computed_at === computedAt, g.computed_at);

  // Calibrated.
  writeFileSync(CONFIG, JSON.stringify({ sessionCookie: "x", gemini: { cap_5h_tokens: 2230, cap_7d_tokens: 100000 } }));
  scan.runGeminiIfDue(NOW + 4000, { force: true });
  g = JSON.parse(readFileSync(STATS, "utf8")).gemini;
  check("calibrated 5h: 1115 of 2230 = 50%", g.est_5h.status === "ok" && g.est_5h.pct === 50 && g.est_5h.source === "calibrated_est", JSON.stringify(g.est_5h));
  check("calibrated 7d: 4415 of 100000 = 4%", g.est_7d.status === "ok" && g.est_7d.pct === 4 && g.est_7d.source === "calibrated_est", JSON.stringify(g.est_7d));
  writeFileSync(CONFIG, JSON.stringify({ gemini: { cap_5h_tokens: -1 } }));
  scan.runGeminiIfDue(NOW + 5000, { force: true });
  g = JSON.parse(readFileSync(STATS, "utf8")).gemini;
  check("bad cap: no estimate (no default fallback) and the error is surfaced", g.est_5h.status === "uncalibrated" && g.est_7d.status === "uncalibrated" && /cap_5h_tokens/.test(g.last_error ?? ""), g.last_error);
  rmSync(CONFIG);

  // stats.mjs rewriting stats.json must not drop the gemini block.
  runStatsIfDue(NOW + 6000, { force: true });
  stats = JSON.parse(readFileSync(STATS, "utf8"));
  check("Claude stats rescan keeps the gemini block", stats.gemini?.status === "ok" && typeof stats.streak === "object", Object.keys(stats).join(","));

  // --- poll.mjs wiring --------------------------------------------------------
  console.log("poll.mjs");
  const poll = readFileSync(join(ROOT, "poller", "poll.mjs"), "utf8");
  check("runGeminiIfDue is called inside its own try/catch", /try\s*\{\s*const geminiError = runGeminiIfDue\(\);[\s\S]*?\}\s*catch/.test(poll));

  // --- widget -----------------------------------------------------------------
  console.log("widget");
  const src = readFileSync(join(ROOT, "widget", "claude-usage.jsx"), "utf8");
  check("no JSX fragments", !/<>|<\/>/.test(src));
  check("backticks balanced", [...src].filter((c) => c === "`").length % 2 === 0);
  const css = src.slice(src.indexOf("const CSS = `") + 13);
  const cssBody = css.slice(0, css.indexOf("`"));
  check("no ${ inside the stylesheet", !cssBody.includes("${"));
  check("stylesheet defines the Gemini rows", cssBody.includes(".cw-gem-chip") && cssBody.includes(".cw-gem-top"));
  check("--gemini is #4B8BF5 light / #5B9BF8 dark", /\.cw-root\[data-theme="light"\] \{ --gemini: #4B8BF5; \}/.test(cssBody) && /\.cw-root\[data-theme="dark"\]\s+\{ --gemini: #5B9BF8; \}/.test(cssBody));
  check("blue only at level ok, so shared warn/crit still win", /\.cw-fill\[data-provider="gemini"\]\[data-level="ok"\] \{ background: var\(--gemini\); \}/.test(cssBody) && !/\.cw-fill\[data-provider="gemini"\] \{/.test(cssBody));
  check("old 3px Gemini track removed", !cssBody.includes("cw-gem-track") && !cssBody.includes("cw-gem-fill"));
  const comp = src.slice(src.indexOf("function GeminiRow"), src.indexOf("function GeminiSection"));
  check("row reuses the Claude .cw-track, drawn unconditionally", /<\/div>\s*<div className="cw-track">/.test(comp) && comp.split('className="cw-track"').length === 2);
  check("fill drawn only with an estimate, as .cw-fill data-provider=gemini", /\{hasEst && \(\s*<div\s+className="cw-fill"\s+data-provider="gemini"/.test(comp));
  check("EST chip on every Gemini row", /<span className="cw-gem-label">\{row\.label\}<\/span>\s*<span className="cw-gem-chip">est<\/span>/.test(comp));
  check("estimated value reads 'XX% · tok'", /\{est\.pct\}%<span className="cw-gem-sub"> · \{tok\}<\/span>/.test(comp));
  check("no-estimate fallback shows tok and turns", /tok · \{turns \?\? "—"\}t/.test(comp));
  check("tooltip distinguishes default vs configured cap", src.includes('est.source === "calibrated_est"') && src.includes("default reference cap"));
  check("section hidden when brain dir absent", /if \(!gemini \|\| gemini\.status === "no_source"\) return null;/.test(src));
  // Sum the real declarations, not the comment: margin-top + border + padding +
  // 2 rows (top height + its margin-bottom + track) + 1 gap.
  const rule = (sel) => {
    const at = cssBody.indexOf(`\n${sel} {`);
    return at < 0 ? "" : cssBody.slice(at, cssBody.indexOf("}", at));
  };
  const px = (body, re) => Number(body.match(re)?.[1] ?? NaN);
  const gem = rule(".cw-gem");
  const top = rule(".cw-gem-top");
  const track = rule(".cw-track");
  const rowPx = px(top, /[^-]height:\s*(\d+)px/) + px(top, /margin-bottom:\s*(\d+)px/) + px(track, /height:\s*(\d+)px/);
  const sectionPx = px(gem, /margin:\s*(\d+)px/) + px(gem, /border-top:\s*(\d+)px/) + px(gem, /padding-top:\s*(\d+)px/) + 2 * rowPx + px(gem, /gap:\s*(\d+)px/);
  check("CSS declarations sum to a 24px row and a 72px section", rowPx === 24 && sectionPx === 72, `row ${rowPx}, section ${sectionPx}`);
  const heightNote = cssBody.match(/section\s+is exactly (\d+)px/);
  check("stylesheet height note agrees with the CSS sum", Number(heightNote?.[1]) === sectionPx, heightNote?.[0]);
  for (const tag of ["SPRITES", "CAT", "PROPS", "TOOLS"]) {
    const block = src.slice(src.indexOf(`/* ${tag}:BEGIN */`), src.indexOf(`/* ${tag}:END */`));
    check(`Gemini code outside the ${tag} block`, !/gem/i.test(block.replace(/data:image[^"]*/g, "")));
  }
  check("GeminiSection rendered from stats.gemini", src.includes("<GeminiSection gemini={stats?.gemini} />"));

  const fmtSrc = src.slice(src.indexOf("function fmtTokens"), src.indexOf("const GEMINI_ROWS"));
  const fmtTokens = new Function(`${fmtSrc}; return fmtTokens;`)();
  const cases = [[950, "950"], [9412, "9.4k"], [142318, "142k"], [999499, "999k"], [999500, "1.0M"], [1234567, "1.2M"], [null, null], [-1, null]];
  for (const [n, want] of cases) check(`fmtTokens(${n}) = ${want}`, fmtTokens(n) === want, fmtTokens(n));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
  console.log(`\n${failed} check(s) FAILED`);
  process.exit(1);
}
console.log("\nall gemini checks pass");
