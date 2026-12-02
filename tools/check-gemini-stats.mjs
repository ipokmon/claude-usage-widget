#!/usr/bin/env node
//
// Asserts the Gemini token tracker: the pure window/calibration rules in
// poller/gemini-stats-lib.mjs, the incremental scanner in
// poller/gemini-stats.mjs against a scratch brain dir (symlinks, stale files,
// corrupt lines, cache hits), the default reference caps, and the widget's
// Gemini bars (no fragments, balanced stylesheet, shared .cw-track geometry,
// blue fill only at level ok, no fill without an estimate, 66px section), the
// Gemini activity block, and the combined layout (title, Claude labels, four
// bars in one stack, stats strip below them, right-aligned % column).
//
//   node tools/check-gemini-stats.mjs
//
// Every path is redirected into a temp dir via CLAUDE_USAGE_CACHE /
// CLAUDE_USAGE_CONFIG / CLAUDE_USAGE_GEMINI_BRAIN / CLAUDE_PROJECTS_DIR before
// the poller modules are imported, so this never reads real transcripts.

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, symlinkSync, chmodSync, utimesSync, rmSync, statSync, renameSync } from "node:fs";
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
const {
  parseGeminiTranscript,
  normalizeGeminiModel,
  windowTotals,
  readCalibration,
  estimateFor,
  capFor,
  activityFor,
  advanceWindow,
  advanceSessionWindow,
  anchoredTotals,
  sessionAnchoredTotals,
  geminiWindow,
  geminiPace,
  readResetAnchors,
  mergeGeminiParts,
  GEMINI_CODEC,
  DEFAULT_CAPS,
  WINDOW_5H_MS,
  WINDOW_7D_MS,
} = lib;
const { localDateKey, recentDateKeys } = await import("../poller/stats-lib.mjs");
const { effective, splitAtLastNewline, planRead } = await import("../poller/jsonl-tail.mjs");
const INDEX = join(CACHE_DIR, "gemini-index.json");

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${ok ? "" : `  -> ${detail}`}`);
  if (!ok) failed += 1;
}

const H = 3600 * 1000;
const NOW = Math.floor(Date.now() / 1000) * 1000;
const iso = (ms) => new Date(ms).toISOString().replace(".000Z", "Z");
const planner = (ms, inp, cr, out, step = 0, toolNames = []) =>
  JSON.stringify({
    step_index: step,
    source: "MODEL",
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: iso(ms),
    input_tokens: inp,
    cache_read_tokens: cr,
    output_tokens: out,
    ...(toolNames.length ? { tool_calls: toolNames.map((name) => ({ name, args: {} })) } : {}),
  });
const other = (ms) => JSON.stringify({ step_index: 0, type: "USER_INPUT", created_at: iso(ms), content: "hi" });

try {
  // --- parsing ---------------------------------------------------------------
  console.log("parse");
  const text = [
    other(NOW - H),
    planner(NOW - H, 100, 50, 10, 0, ["run_command", "read_file"]),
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
  check("every dated turn is activity, even with unusable counts", p.replies.length === 4, JSON.stringify(p.replies));
  check("each tool_calls entry is one tool call", JSON.stringify(p.tools.map((t) => t[1])) === '["run_command","read_file"]', JSON.stringify(p.tools));

  // --- activity (combined streak / top tool / peak hour inputs) ----------------
  console.log("activity");
  const DAY = 24 * H;
  const act = activityFor(
    [NOW - H, NOW - H, NOW - 5 * DAY, NOW - 20 * DAY, NOW + H],
    [[NOW - H, "run_command"], [NOW - 3 * DAY, "run_command"], [NOW - 5 * DAY, "edit_file"], [NOW - 9 * DAY, "read_file"], [NOW + H, "swarm"]],
    NOW
  );
  const in14 = new Set(recentDateKeys(NOW, 14));
  const wantDates = [...new Set([NOW - H, NOW - 5 * DAY].map(localDateKey))].sort();
  check("active dates: last 14 local dates only, future excluded", JSON.stringify(act.active_dates) === JSON.stringify(wantDates), JSON.stringify(act.active_dates));
  check("14d hourly histogram counts every in-window turn", act.replies_14d === 3 && act.hour_counts_14d.length === 24 && act.hour_counts_14d[new Date(NOW - H).getHours()] >= 2, JSON.stringify(act.hour_counts_14d));
  check("7d tool counts keep raw names; 9-day-old and future calls excluded", JSON.stringify(act.tool_counts_7d) === '{"run_command":2,"edit_file":1}' && act.tool_calls_7d === 3, JSON.stringify(act.tool_counts_7d));
  check("first_complete_day is the oldest of the 14 local dates", act.first_complete_day === recentDateKeys(NOW, 14)[13] && in14.has(act.first_complete_day));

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
  check("rolling window says so", w5.mode === "rolling" && !("resets_at" in w5), JSON.stringify(w5));
  const inc = windowTotals([], NOW, WINDOW_5H_MS, [NOW - H, NOW - 3 * 24 * H, NOW + H]);
  check("in-window unusable calls counted per window (future excluded)", inc.incomplete === 1 && windowTotals([], NOW, WINDOW_7D_MS, [NOW - H, NOW - 3 * 24 * H]).incomplete === 2, JSON.stringify(inc));

  // --- reset anchors: advanceWindow ------------------------------------------
  console.log("advanceWindow");
  let aw = advanceWindow(iso(NOW - 12 * H), WINDOW_5H_MS, NOW);
  check("anchor 12h ago, 5h period: window [now-2h, now+3h)", aw?.start_ms === NOW - 2 * H && aw.end_ms === NOW + 3 * H, JSON.stringify(aw));
  check("ISO fields match the ms bounds", aw?.window_start === new Date(NOW - 2 * H).toISOString() && aw.resets_at === new Date(NOW + 3 * H).toISOString(), JSON.stringify(aw));
  aw = advanceWindow(iso(NOW + 12 * H), WINDOW_5H_MS, NOW);
  check("anchor in the future steps backward: [now-3h, now+2h)", aw?.start_ms === NOW - 3 * H && aw.end_ms === NOW + 2 * H, JSON.stringify(aw));
  aw = advanceWindow(iso(NOW), WINDOW_5H_MS, NOW);
  check("now exactly on a reset: the new window has begun [now, now+5h)", aw?.start_ms === NOW && aw.end_ms === NOW + 5 * H, JSON.stringify(aw));
  aw = advanceWindow(iso(NOW), WINDOW_5H_MS, NOW - 1);
  check("1ms before a reset: still the old window", aw?.end_ms === NOW && aw.start_ms === NOW - 5 * H, JSON.stringify(aw));
  aw = advanceWindow(iso(NOW - 3 * WINDOW_7D_MS - H), WINDOW_7D_MS, NOW);
  check("7d steps forward in whole periods from an old anchor", aw?.end_ms === NOW + WINDOW_7D_MS - H && aw.end_ms - aw.start_ms === WINDOW_7D_MS, JSON.stringify(aw));
  // US DST ended 2026-11-01: exact-ms stepping keeps the UTC instant, never 7 local days.
  aw = advanceWindow("2026-10-31T00:00:00Z", WINDOW_7D_MS, Date.parse("2026-11-05T12:00:00Z"));
  check("7d across a DST change stays exactly 604800000ms", aw?.resets_at === "2026-11-07T00:00:00.000Z" && aw.end_ms - aw.start_ms === 604_800_000, JSON.stringify(aw));
  aw = advanceWindow("2026-12-02T05:34:00+08:00", WINDOW_5H_MS, Date.parse("2026-12-01T21:00:00Z"));
  check("offset timezone honoured", aw?.resets_at === "2026-12-01T21:34:00.000Z", JSON.stringify(aw));
  check("anchor without a timezone is rejected, not read as local time", advanceWindow("2026-12-02T05:34:00", WINDOW_5H_MS, NOW) === null);
  check("garbage anchor -> null", advanceWindow("soon", WINDOW_5H_MS, NOW) === null && advanceWindow(null, WINDOW_5H_MS, NOW) === null);
  check("non-positive or fractional period -> null", advanceWindow(iso(NOW), 0, NOW) === null && advanceWindow(iso(NOW), 1.5, NOW) === null);

  console.log("anchored totals");
  const anchor5 = iso(NOW + 2 * H); // window [now-3h, now+2h)
  const aEntries = [
    [NOW - 3 * H - 1, 1, 0, 1], // 1ms before window_start: previous window
    [NOW - 3 * H, 10, 5, 1], // exactly window_start: included
    [NOW, 100, 0, 10], // now: included
    [NOW + 2 * H + 500, 9999, 0, 9], // future now; the first call of the next window
  ];
  const at = anchoredTotals(aEntries, NOW, WINDOW_5H_MS, anchor5, [NOW - H, NOW - 4 * H]);
  check("anchored sums [window_start, now]", at?.turns === 2 && at.non_cache_tokens === 121 && at.total_tokens === 126, JSON.stringify(at));
  check("anchored exposes window_start / resets_at, no rolloff", at?.mode === "anchored" && at.window_start === new Date(NOW - 3 * H).toISOString() && at.resets_at === new Date(NOW + 2 * H).toISOString() && at.rolloff_at === null, JSON.stringify(at));
  check("anchored incomplete counts only in-window unusable calls", at?.incomplete === 1, JSON.stringify(at));
  const rolled = anchoredTotals(aEntries, NOW + 2 * H, WINDOW_5H_MS, anchor5);
  check("after the reset the window rolls forward and usage restarts at 0", rolled?.turns === 0 && rolled.non_cache_tokens === 0 && rolled.window_start === new Date(NOW + 2 * H).toISOString(), JSON.stringify(rolled));
  const rolled2 = anchoredTotals(aEntries, NOW + 2 * H + 1000, WINDOW_5H_MS, anchor5);
  check("...and counts the new window's own calls", rolled2?.turns === 1 && rolled2.non_cache_tokens === 10008, JSON.stringify(rolled2));
  check("rolling and anchored differ on the same data", windowTotals(aEntries, NOW, WINDOW_5H_MS).turns === 3 && at.turns === 2);
  check("geminiWindow: no anchor -> rolling", geminiWindow(aEntries, NOW, WINDOW_5H_MS, null).mode === "rolling");
  check("geminiWindow: anchor -> anchored", geminiWindow(aEntries, NOW, WINDOW_5H_MS, anchor5).mode === "anchored");

  console.log("session-triggered 5h window");
  // Anchor ended 15h ago (e.g. 05:34Z); idle for 10h22m, then first call at -4h38m (15:56Z).
  // Fixed-period advanceWindow would have rolled over 38m ago (-5h..0h); session-triggered stays
  // in [firstCall, firstCall + 5h) until 22m from now!
  const prevReset = NOW - 15 * H;
  const firstCall = NOW - 4 * H - 38 * 60 * 1000;
  const sEntries = [
    [prevReset - 30 * 60 * 1000, 50, 0, 5], // before anchor: excluded
    [firstCall, 1000, 500, 100],
    [NOW - 10 * 60 * 1000, 2000, 1000, 200],
  ];
  const sw = sessionAnchoredTotals(sEntries, NOW, WINDOW_5H_MS, iso(prevReset));
  const fullIso = (ms) => new Date(ms).toISOString();
  check(
    "idle gap shifts 5h start to first call after previous reset",
    sw?.mode === "anchored" &&
      sw.window_start === fullIso(firstCall) &&
      sw.resets_at === fullIso(firstCall + 5 * H) &&
      sw.turns === 2 &&
      sw.total_tokens === 4800,
    JSON.stringify(sw),
  );
  // Once firstCall + 5h passes with no new call, the window is idle (0 usage, null bounds).
  const swIdle = sessionAnchoredTotals(sEntries, firstCall + 5 * H + 1000, WINDOW_5H_MS, iso(prevReset));
  check(
    "after 5h window ends with no new call, state is idle (0 turns, null resets_at)",
    swIdle?.mode === "anchored" && swIdle.turns === 0 && swIdle.total_tokens === 0 && swIdle.window_start === null && swIdle.resets_at === null,
    JSON.stringify(swIdle),
  );
  // A subsequent call starts the next 5h window at that call's timestamp.
  const nextCall = firstCall + 5 * H + 5 * 60 * 1000;
  const sEntries2 = [...sEntries, [nextCall, 300, 0, 30]];
  const swNext = sessionAnchoredTotals(sEntries2, nextCall + 60 * 1000, WINDOW_5H_MS, iso(prevReset));
  check(
    "next call after idle starts a fresh 5h window",
    swNext?.window_start === fullIso(nextCall) && swNext.resets_at === fullIso(nextCall + 5 * H) && swNext.turns === 1 && swNext.total_tokens === 330,
    JSON.stringify(swNext),
  );
  // Dated reply with unusable counts (in callTimestamps, not in entries) still starts the 5h window.
  const swReply = sessionAnchoredTotals(sEntries, nextCall + 60 * 1000, WINDOW_5H_MS, iso(prevReset), [nextCall], [...sEntries.map((e) => e[0]), nextCall]);
  check(
    "dated reply without valid counts still starts 5h session window and counts incomplete",
    swReply?.window_start === fullIso(nextCall) && swReply.turns === 0 && swReply.incomplete === 1,
    JSON.stringify(swReply),
  );
  // Future anchor behaves identically to fixed window until it passes.
  const swFuture = advanceSessionWindow(iso(NOW + 2 * H), WINDOW_5H_MS, NOW, []);
  check("future 5h anchor uses [anchor-5h, anchor)", swFuture?.idle === false && swFuture.resets_at === fullIso(NOW + 2 * H), JSON.stringify(swFuture));
  // 5h uses session-triggered via geminiWindow; 7d stays fixed-period.
  const gw5 = geminiWindow(sEntries, NOW, WINDOW_5H_MS, iso(prevReset));
  check("geminiWindow(5h) is session-triggered", gw5.window_start === fullIso(firstCall), JSON.stringify(gw5));
  const gw7 = geminiWindow(sEntries, NOW, WINDOW_7D_MS, iso(NOW + 2 * 24 * H));
  check("geminiWindow(7d) stays fixed-period", gw7.resets_at === fullIso(NOW + 2 * 24 * H), JSON.stringify(gw7));
  check("invalid anchor -> null", advanceSessionWindow("bad", WINDOW_5H_MS, NOW, []) === null);

  console.log("reset anchor config");
  const ra = readResetAnchors({ gemini: { reset_5h_at: "2026-12-02T05:34:00Z", reset_7d_at: null } });
  check("valid 5h anchor, null 7d stays rolling", ra.error === null && ra.anchors.reset_5h_at === "2026-12-02T05:34:00Z" && ra.anchors.reset_7d_at === null, JSON.stringify(ra));
  check("no gemini block / empty string -> no anchors, no error", readResetAnchors({}).error === null && readResetAnchors({ gemini: { reset_7d_at: "" } }).anchors.reset_7d_at === null);
  const raBad = readResetAnchors({ gemini: { reset_7d_at: "2026-12-09T00:00:00" } });
  check("anchor without timezone is a config error naming the key", /reset_7d_at/.test(raBad.error ?? "") && raBad.anchors.reset_7d_at === null, JSON.stringify(raBad));
  check("numeric anchor is a config error", readResetAnchors({ gemini: { reset_5h_at: 1764653640000 } }).error !== null);

  console.log("gemini pace");
  const w7a = { mode: "anchored", window_start: new Date(NOW - 3.5 * 24 * H).toISOString(), resets_at: new Date(NOW + 3.5 * 24 * H).toISOString() };
  const gp = geminiPace(w7a, { status: "ok", pct: 50 }, NOW);
  check("anchored 7d: 50% at half-time projects 100% via paceFor", gp?.status === "ok" && gp.projected_pct === 100, JSON.stringify(gp));
  check("rolling 7d has no pace (null, no line)", geminiPace({ mode: "rolling" }, { status: "ok", pct: 50 }, NOW) === null);
  check("no estimate -> pace unknown, not a projection from 0", geminiPace(w7a, { status: "uncalibrated" }, NOW)?.status === "unknown");
  check("partial window -> pace unknown, not a projection of an undercount", geminiPace({ ...w7a, partial: true }, { status: "ok", pct: 50 }, NOW)?.status === "unknown");
  check("first day of the window -> too_early", geminiPace({ ...w7a, window_start: new Date(NOW - H).toISOString() }, { status: "ok", pct: 5 }, NOW)?.status === "too_early");

  // --- incremental tailing: pure parts ---------------------------------------
  console.log("tail (pure)");
  const sp = splitAtLastNewline(Buffer.from("a\nb\nhalf"));
  check("split at last newline keeps the unterminated rest", sp.complete.toString() === "a\nb\n" && sp.rest.toString() === "half");
  check("no newline: all rest", splitAtLastNewline(Buffer.from("half")).complete.length === 0);
  const prevE = { ino: 7, size: 100, mtimeMs: 1, offset: 90, seam: "", done: {} };
  check("planRead: unchanged -> hit", planRead(prevE, { ino: 7, size: 100, mtimeMs: 1 }) === "hit");
  check("planRead: grew, same inode -> append", planRead(prevE, { ino: 7, size: 150, mtimeMs: 2 }) === "append");
  check("planRead: new inode (rotated) -> full", planRead(prevE, { ino: 8, size: 150, mtimeMs: 2 }) === "full");
  check("planRead: shrank (truncated) -> full", planRead(prevE, { ino: 7, size: 50, mtimeMs: 2 }) === "full");
  check("planRead: same size, new mtime (rewritten) -> full", planRead(prevE, { ino: 7, size: 100, mtimeMs: 2 }) === "full");
  check("planRead: old index shape / no entry -> full", planRead({ mtimeMs: 1, size: 100 }, { ino: 7, size: 150, mtimeMs: 2 }) === "full" && planRead(undefined, { ino: 7, size: 1, mtimeMs: 1 }) === "full");
  const pa = [planner(NOW - H, 1, 2, 3, 0, ["run_command"]), "{bad", JSON.stringify({ type: "PLANNER_RESPONSE", created_at: iso(NOW - H), input_tokens: 1 })];
  const pb = [planner(NOW - 2 * H, 4, 5, 6, 1, ["edit_file"]), JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "x" })];
  check(
    "mergeGeminiParts(parse(a), parse(b)) equals parse(a + b)",
    JSON.stringify(mergeGeminiParts(parseGeminiTranscript(pa.join("\n") + "\n"), parseGeminiTranscript(pb.join("\n")))) === JSON.stringify(parseGeminiTranscript([...pa, ...pb].join("\n"))),
  );
  const modelMsg = (toModel, ms) => JSON.stringify({
    step_index: 0,
    type: "USER_INPUT",
    created_at: iso(ms),
    content: `<USER_SETTINGS_CHANGE>\nThe user changed setting \`Model Selection\` from None to ${toModel}.\n</USER_SETTINGS_CHANGE>`,
  });
  const ma = [modelMsg("Gemini 4 Carbon (Medium)", NOW - H), planner(NOW - H, 100, 0, 0, 1)];
  const mb = [planner(NOW - 30 * 60 * 1000, 200, 0, 0, 2), modelMsg("Gemini 4 Hydrogen (Medium)", NOW - 10 * 60 * 1000), planner(NOW - 10 * 60 * 1000, 300, 0, 0, 3)];
  check(
    "mergeGeminiParts carries lastModel across the seam into b's pre-switch turns",
    JSON.stringify(mergeGeminiParts(parseGeminiTranscript(ma.join("\n") + "\n"), parseGeminiTranscript(mb.join("\n")))) === JSON.stringify(parseGeminiTranscript([...ma, ...mb].join("\n"))),
  );
  check("normalizeGeminiModel maps Carbon/Hydrogen/Neon/unknown", normalizeGeminiModel("Gemini 4 Carbon (Medium)") === "carbon" && normalizeGeminiModel("Gemini 4 Hydrogen (Medium)") === "hydrogen" && normalizeGeminiModel("Gemini 4 Neon (Medium)") === "neon" && normalizeGeminiModel("") === "unknown");

  // --- calibration -----------------------------------------------------------
  console.log("calibration");
  check("no gemini block -> uncalibrated", readCalibration({}).calibration === null && readCalibration({}).error === null);
  const cal = readCalibration({ gemini: { cap_5h_tokens: 10000 } });
  check("one cap set, basis defaults to non_cache_tokens", cal.calibration?.basis === "non_cache_tokens" && cal.calibration.cap_7d_tokens === null, JSON.stringify(cal));
  check("unknown basis is an error, not a default", readCalibration({ gemini: { cap_5h_tokens: 1, token_basis: "tokens" } }).error !== null);
  check("non-positive cap is an error", readCalibration({ gemini: { cap_5h_tokens: 0 } }).error !== null);
  check("string cap is an error", readCalibration({ gemini: { cap_7d_tokens: "1e6" } }).error !== null);
  check("model_weights non-object or non-positive is an error", readCalibration({ gemini: { model_weights: [] } }).error !== null && readCalibration({ gemini: { model_weights: { hydrogen: 0 } } }).error !== null && readCalibration({ gemini: { model_weights: { carbon: -1 } } }).error !== null);
  const mwCal = readCalibration({ gemini: { cap_5h_tokens: 1000, token_basis: "total_tokens", model_weights: { carbon: 1, hydrogen: 0.4, unknown: 1 } } });
  check("valid model_weights accepted", mwCal.error === null && mwCal.calibration?.model_weights?.hydrogen === 0.4, JSON.stringify(mwCal));
  const mwParsed = parseGeminiTranscript([...ma, ...mb].join("\n"));
  const mwWin = windowTotals(mwParsed.entries, NOW, WINDOW_5H_MS, [], { model_weights: mwCal.calibration.model_weights, basis: "total_tokens" });
  // carbon: 100 + 200 = 300 * 1.0 = 300; hydrogen: 300 * 0.4 = 120 -> 420 weighted vs 600 raw.
  check("weighted_tokens weights carbon vs hydrogen per turn", mwWin.total_tokens === 600 && mwWin.weighted_tokens === 420, JSON.stringify(mwWin));
  const mwEst = estimateFor(mwWin, capFor(mwCal.calibration, null, "cap_5h_tokens"));
  check("estimateFor uses weighted_tokens when model_weights set", mwEst.used === 420 && mwEst.pct === 42, JSON.stringify(mwEst));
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
  const fileA = session("a", [other(NOW - H), planner(NOW - H, 1000, 500, 100, 1, ["run_command"]), planner(NOW - 30 * 24 * H, 1, 1, 1, 2)]);
  session("e", [planner(NOW - 2 * 24 * H, 3000, 0, 300, 1, ["edit_file", "run_command"]), "{broken"]);
  // Last touched 10 days ago: outside both token windows, inside the 14-day
  // activity window, so it is opened for the peak hour and streak only.
  const fileMid = session("mid", [planner(NOW - 10 * 24 * H, 5555, 0, 5, 1, ["read_file"])]);
  const midT = (NOW - 10 * 24 * H) / 1000;
  utimesSync(fileMid, midT, midT);
  const fileOld = session("old", [planner(NOW - 15 * 24 * H, 7777, 0, 7, 1)]);
  const oldT = (NOW - 15 * 24 * H) / 1000;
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
  check("no anchors configured: rolling windows, no pace line", g.w5h.mode === "rolling" && g.w7d.mode === "rolling" && g.pace_7d === null, JSON.stringify({ m: g.w5h.mode, p: g.pace_7d }));
  check("Claude stats keys preserved in stats.json", stats.streak?.days === 4, JSON.stringify(stats.streak));
  check("symlinked dir and symlinked transcript both skipped", g.scanned.symlinks_skipped === 2, JSON.stringify(g.scanned));
  check("file older than 14d skipped by mtime, never opened; 10-day-old file listed", g.scanned.skipped_old === 1 && g.scanned.files === 3, JSON.stringify(g.scanned));
  check("corrupt JSONL line counted, rest of file used", g.scanned.bad_lines === 1, g.scanned.bad_lines);
  check("first run parses all three files", g.scanned.reparsed === 3, g.scanned.reparsed);
  check("5h: only session a's recent call (no double count via links)", g.w5h.turns === 1 && g.w5h.non_cache_tokens === 1100 && g.w5h.total_tokens === 1600, JSON.stringify(g.w5h));
  check("7d: a + e, 10- and 30-day-old calls excluded", g.w7d.turns === 2 && g.w7d.non_cache_tokens === 4400, JSON.stringify(g.w7d));
  check(
    "activity: 14d turns include the 10-day-old file, not the 30-day-old call",
    g.activity?.replies_14d === 3 && g.activity.active_dates.includes(localDateKey(NOW - 10 * 24 * H)) && g.activity.partial === false,
    JSON.stringify(g.activity)
  );
  check(
    "activity: 7d tool counts from tool_calls, 10-day-old call excluded",
    g.activity?.tool_counts_7d?.run_command === 2 && g.activity.tool_counts_7d.edit_file === 1 && !("read_file" in g.activity.tool_counts_7d),
    JSON.stringify(g.activity?.tool_counts_7d)
  );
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
  check("appended file is tailed (only new bytes read), the others not read", g.scanned.reparsed === 0 && g.scanned.tailed === 1 && g.w5h.turns === 2 && g.w5h.non_cache_tokens === 1115, JSON.stringify(g.scanned));

  // --- incremental tailing against real files --------------------------------
  console.log("tail (scanner)");
  const run = (t) => {
    const e = scan.runGeminiIfDue(t, { force: true });
    return { err: e, g: JSON.parse(readFileSync(STATS, "utf8")).gemini };
  };
  const entryFor = (f) => JSON.parse(readFileSync(INDEX, "utf8")).files[f];
  const sameAsFull = (f) =>
    JSON.stringify(effective(entryFor(f), GEMINI_CODEC)) === JSON.stringify(parseGeminiTranscript(readFileSync(f, "utf8")));
  const fileT = session("t", [planner(NOW - 20 * 60 * 1000, 7, 0, 3, 1)]);
  let r = run(NOW + 2100);
  check("new file: full parse", r.g.scanned.reparsed === 1 && r.g.scanned.tailed === 0 && r.g.w5h.non_cache_tokens === 1125, JSON.stringify(r.g.scanned));
  const lineT = planner(NOW - 5 * 60 * 1000, 20, 0, 2, 2);
  appendFileSync(fileT, lineT.slice(0, 40));
  r = run(NOW + 2200);
  check(
    "half-written last line: tailed, counted bad, nothing summed from it",
    r.g.scanned.tailed === 1 && r.g.scanned.reparsed === 0 && r.g.scanned.bad_lines === 2 && r.g.w5h.non_cache_tokens === 1125,
    JSON.stringify(r.g.scanned)
  );
  check("tailed entry (with its fragment) equals a full parse", sameAsFull(fileT));
  appendFileSync(fileT, `${lineT.slice(40)}\n`);
  r = run(NOW + 2300);
  check(
    "completed line: re-read from its start, summed once, bad line gone",
    r.g.scanned.tailed === 1 && r.g.scanned.bad_lines === 1 && r.g.w5h.non_cache_tokens === 1147 && r.g.w5h.turns === 4,
    JSON.stringify({ s: r.g.scanned, w: r.g.w5h })
  );
  check("offset is end of file after a newline, no pending tail", entryFor(fileT).offset === statSync(fileT).size && entryFor(fileT).tail === null);
  check("tailed entry equals a full parse", sameAsFull(fileT));
  const uline = Buffer.from(`${JSON.stringify({ type: "USER_INPUT", created_at: iso(NOW), content: "héllo ✓ 日本" })}\n`);
  const cut = uline.indexOf(Buffer.from("✓")) + 1; // inside the 3-byte character
  appendFileSync(fileT, uline.subarray(0, cut));
  run(NOW + 2400);
  appendFileSync(fileT, uline.subarray(cut));
  r = run(NOW + 2450);
  check("a multi-byte character split across two appends parses cleanly", r.g.scanned.bad_lines === 1 && sameAsFull(fileT), JSON.stringify(r.g.scanned));
  const before = statSync(fileT);
  const rewritten = [other(NOW - H), ...[1, 2, 3].map((i) => planner(NOW - 30 * 60 * 1000, i * 100, 0, 0, i)), other(NOW)];
  writeFileSync(fileT, `${rewritten.join("\n")}\n`); // truncate + write: same inode
  r = run(NOW + 2460);
  check(
    "rewritten in place (same inode, grew): seam mismatch forces a full parse",
    statSync(fileT).ino === before.ino && statSync(fileT).size > before.size && r.g.scanned.reparsed === 1 && r.g.scanned.tailed === 0 && r.g.w5h.non_cache_tokens === 1115 + 600,
    JSON.stringify({ s: r.g.scanned, w: r.g.w5h.non_cache_tokens })
  );
  writeFileSync(fileT, `${planner(NOW - 30 * 60 * 1000, 1, 0, 0, 1)}\n`);
  r = run(NOW + 2470);
  check("truncated (shrank): full parse", r.g.scanned.reparsed === 1 && r.g.w5h.non_cache_tokens === 1116, JSON.stringify(r.g.scanned));
  const inoOld = statSync(fileT).ino;
  writeFileSync(`${fileT}.new`, `${[planner(NOW - 30 * 60 * 1000, 1, 0, 0, 1), planner(NOW - 20 * 60 * 1000, 4, 0, 0, 2)].join("\n")}\n`);
  renameSync(`${fileT}.new`, fileT);
  r = run(NOW + 2480);
  check("rotated (new inode, grew): full parse, not an append", statSync(fileT).ino !== inoOld && r.g.scanned.reparsed === 1 && r.g.scanned.tailed === 0 && r.g.w5h.non_cache_tokens === 1120, JSON.stringify(r.g.scanned));
  const fileU = session("u", []);
  writeFileSync(fileU, ""); // 0 bytes: offset 0, empty seam
  run(NOW + 2481);
  appendFileSync(fileU, `${planner(NOW - 15 * 60 * 1000, 3, 0, 0, 1)}\r\n${planner(NOW - 14 * 60 * 1000, 3, 0, 0, 2)}\r\n`);
  r = run(NOW + 2482);
  check("0-byte file then CRLF lines: tailed, equals a full parse", r.g.scanned.tailed === 1 && r.g.scanned.reparsed === 0 && sameAsFull(fileU) && r.g.w5h.non_cache_tokens === 1126, JSON.stringify({ s: r.g.scanned, w: r.g.w5h.non_cache_tokens }));
  rmSync(join(BRAIN, "u"), { recursive: true });
  run(NOW + 2483);
  const longAgo = (NOW - 24 * H) / 1000;
  utimesSync(INDEX, longAgo, longAgo);
  r = run(NOW + 2490);
  check("nothing changed: no file read and the index is not rewritten", r.g.scanned.reparsed === 0 && r.g.scanned.tailed === 0 && statSync(INDEX).mtimeMs === longAgo * 1000, JSON.stringify(r.g.scanned));
  rmSync(join(BRAIN, "t"), { recursive: true });
  r = run(NOW + 2495);
  check("a pruned file does rewrite the index", statSync(INDEX).mtimeMs !== longAgo * 1000 && !(fileT in JSON.parse(readFileSync(INDEX, "utf8")).files) && r.g.w5h.non_cache_tokens === 1115);

  check("clean counts are not flagged partial", g.w5h.partial === false && g.w7d.partial === false, JSON.stringify(g.w5h));
  const fileBad = session("bad", [JSON.stringify({ type: "PLANNER_RESPONSE", created_at: iso(NOW - H), input_tokens: 5, cache_read_tokens: null, output_tokens: 1 })]);
  scan.runGeminiIfDue(NOW + 2500, { force: true });
  g = JSON.parse(readFileSync(STATS, "utf8")).gemini;
  check("a call with unusable counts flags both windows partial", g.w5h.partial === true && g.w7d.partial === true && g.scanned.incomplete === 1, JSON.stringify(g.scanned));
  rmSync(dirname(dirname(dirname(fileBad))), { recursive: true });
  scan.runGeminiIfDue(NOW + 2600, { force: true });
  const fileBad7 = session("bad7", [JSON.stringify({ type: "PLANNER_RESPONSE", created_at: iso(NOW - 3 * 24 * H), input_tokens: 5, cache_read_tokens: null, output_tokens: 1 })]);
  r = run(NOW + 2610);
  check("an unusable call 3 days ago flags 7d partial, not 5h", r.g.w5h.partial === false && r.g.w7d.partial === true && r.g.w7d.incomplete === 1, JSON.stringify({ a: r.g.w5h.partial, b: r.g.w7d }));
  writeFileSync(fileBad7, `${JSON.stringify({ type: "PLANNER_RESPONSE", created_at: "garbage", input_tokens: 5 })}\n`);
  r = run(NOW + 2620);
  check("an undated unusable call could be in either window: both partial", r.g.w5h.partial === true && r.g.w7d.partial === true, JSON.stringify(r.g.scanned));
  rmSync(join(BRAIN, "bad7"), { recursive: true });
  scan.runGeminiIfDue(NOW + 2630, { force: true });
  g = JSON.parse(readFileSync(STATS, "utf8")).gemini;
  check("clean again once removed", g.w5h.partial === false && g.w7d.partial === false);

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

  // Reset anchors end to end. 5h resets at now+30min -> window [now-4.5h, now+30m);
  // 7d resets at now+3.5d -> window [now-3.5d, now+3.5d), half elapsed.
  console.log("reset anchors (scanner)");
  writeFileSync(CONFIG, JSON.stringify({ gemini: { cap_7d_tokens: 8830, reset_5h_at: iso(NOW + 30 * 60 * 1000), reset_7d_at: iso(NOW + 3.5 * 24 * H) } }));
  r = run(NOW + 5100);
  check(
    "anchored 5h: window_start / resets_at from the anchor, sums the calls in it",
    r.g.w5h.mode === "anchored" && r.g.w5h.window_start === new Date(NOW - 4.5 * H).toISOString() && r.g.w5h.resets_at === new Date(NOW + 30 * 60 * 1000).toISOString() && r.g.w5h.non_cache_tokens === 1115 && r.g.w5h.turns === 2,
    JSON.stringify(r.g.w5h)
  );
  check("anchored 7d: a + e in [now-3.5d, now], 4415 of 8830 = 50%", r.g.w7d.mode === "anchored" && r.g.w7d.non_cache_tokens === 4415 && r.g.est_7d.pct === 50 && r.g.est_7d.source === "calibrated_est", JSON.stringify(r.g.est_7d));
  check("pace_7d: 50% at half-time projects ~100%", r.g.pace_7d?.status === "ok" && r.g.pace_7d.projected_pct === 100 && r.g.pace_7d.limit_at === null, JSON.stringify(r.g.pace_7d));
  check("anchors echoed in the block for audit", r.g.reset_anchors?.reset_5h_at === iso(NOW + 30 * 60 * 1000), JSON.stringify(r.g.reset_anchors));
  r = run(NOW + 31 * 60 * 1000);
  check(
    "past the 5h reset with no new call: idle (0 usage, null resets_at)",
    r.g.w5h.turns === 0 && r.g.w5h.non_cache_tokens === 0 && r.g.est_5h.pct === 0 && r.g.w5h.resets_at === null && r.g.w7d.non_cache_tokens === 4415,
    JSON.stringify(r.g.w5h)
  );
  writeFileSync(CONFIG, JSON.stringify({ gemini: { reset_7d_at: "2026-12-09T00:00:00" } }));
  r = run(NOW + 5300);
  check(
    "anchor without a timezone: config error, no cap applied, windows rolling, no pace",
    /reset_7d_at/.test(r.g.last_error ?? "") && r.g.est_5h.status === "uncalibrated" && r.g.est_7d.status === "uncalibrated" && r.g.w7d.mode === "rolling" && r.g.pace_7d === null,
    JSON.stringify({ e: r.g.last_error, m: r.g.w7d.mode, p: r.g.pace_7d })
  );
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
  check("row value is tokens then est % through the shared ValueGroup", /<ValueGroup tok=\{tok\} pct=\{hasEst \? est\.pct : null\} \/>/.test(comp));
  check("resets in shown only for an anchored window, with Claude's reset style", comp.includes('const reset = w?.mode === "anchored" ? fmtReset(w.resets_at) : null;') && /\{reset && <span className="cw-metric-reset">\{reset\}<\/span>\}\s*<ValueGroup/.test(comp));
  check("pace line rendered under the track, est wording", /<div className="cw-track">[\s\S]*<\/div>\s*<PaceLine pace=\{pace\} est \/>\s*<\/div>/.test(comp));
  check("only the 7d row carries a pace key", /key: "w5h", est: "est_5h", pace: null/.test(src) && /key: "w7d", est: "est_7d", pace: "pace_7d"/.test(src));
  const paceSrc = src.slice(src.indexOf("function PaceLine"), src.indexOf("const STATS_STALE_MINUTES"));
  check("est pace never claims a real limit was reached", /est \? "At or over the est\. cap" : "Weekly limit reached"/.test(paceSrc));
  const vg = src.slice(src.indexOf("function ValueGroup"), src.indexOf("const CLAUDE_LABELS"));
  check("ValueGroup: tokens before the %, null % is a dash not 0%", vg.indexOf('className="cw-tok"') > 0 && vg.indexOf('className="cw-tok"') < vg.indexOf('className="cw-metric-pct"') && /typeof pct === "number" \? `\$\{pct\}%` : "—"/.test(vg));
  check("tooltip distinguishes default vs configured cap", src.includes('est.source === "calibrated_est"') && src.includes("default reference cap"));
  check("section hidden when brain dir absent", /function geminiVisible\(gemini\) \{\s*return Boolean\(gemini\) && gemini\.status !== "no_source";\s*\}/.test(src) && /if \(!geminiVisible\(gemini\)\) return null;/.test(src));
  // Sum the real declarations, not the comment. The section now sits inside
  // .cw-metrics, so it costs the stack's gap + 2 rows (top height + its
  // margin-bottom + track) + its own inner gap, and carries no margin, rule or
  // padding of its own.
  const rule = (sel) => {
    const at = cssBody.indexOf(`\n${sel} {`);
    return at < 0 ? "" : cssBody.slice(at, cssBody.indexOf("}", at));
  };
  const px = (body, re) => Number(body.match(re)?.[1] ?? NaN);
  const gem = rule(".cw-gem");
  const top = rule(".cw-gem-top");
  const track = rule(".cw-track");
  const metrics = rule(".cw-metrics");
  check("Gemini section has no margin, rule or padding of its own", /margin:\s*0;/.test(gem) && !/border|padding/.test(gem), gem);
  const rowPx = px(top, /[^-]height:\s*(\d+)px/) + px(top, /margin-bottom:\s*(\d+)px/) + px(track, /height:\s*(\d+)px/);
  const sectionPx = px(metrics, /gap:\s*(\d+)px/) + 2 * rowPx + px(gem, /gap:\s*(\d+)px/);
  check("CSS declarations sum to a 24px row and a 66px section", rowPx === 24 && sectionPx === 66, `row ${rowPx}, section ${sectionPx}`);
  const heightNote = cssBody.match(/section\s+is exactly (\d+)px/);
  check("stylesheet height note agrees with the CSS sum", Number(heightNote?.[1]) === sectionPx, heightNote?.[0]);
  // The anchored 7d pace line: .cw-pace's margin-top + the pinned 13px line.
  const gemPace = rule(".cw-gem .cw-pace");
  const pacePx = px(rule(".cw-pace"), /margin-top:\s*(\d+)px/) + px(gemPace, /[^-]height:\s*(\d+)px/);
  check("Gemini pace line pinned: height = line-height, no wrap", /line-height:\s*13px/.test(gemPace) && /white-space:\s*nowrap/.test(gemPace) && /overflow:\s*hidden/.test(gemPace), gemPace);
  check("pace line adds exactly 17px (4 margin + 13 line)", pacePx === 17, `${pacePx}`);
  const paceNote = cssBody.match(/pace line of exactly (\d+)px/);
  const anchoredNote = cssBody.match(/anchored section is (\d+)px/);
  check("stylesheet notes 17px pace / 83px anchored section", Number(paceNote?.[1]) === pacePx && Number(anchoredNote?.[1]) === sectionPx + pacePx, `${paceNote?.[0]} | ${anchoredNote?.[0]}`);

  // Layout: all four bars in one stack, stats strip under them, % column aligned.
  const metricsAt = src.indexOf('<div className="cw-metrics">');
  const gemAt = src.indexOf("<GeminiSection gemini={stats?.gemini} />");
  const statsAt = src.indexOf("<StatsRow stats={stats} />");
  const stageAt = src.indexOf('<div className="cw-stage">');
  const metricsClose = src.lastIndexOf("</div>", statsAt);
  check("Gemini rows render inside .cw-metrics, after the Claude bars", metricsAt > 0 && gemAt > src.indexOf("METRIC_ORDER.map", metricsAt) && gemAt < metricsClose, `${metricsAt} ${gemAt} ${metricsClose}`);
  check("stats strip sits below all four bars and above the room", statsAt > metricsClose && statsAt < stageAt, `${statsAt} ${stageAt}`);
  check("title reads AI Usage", src.includes('<div className="cw-title">AI Usage</div>') && !src.includes(">Claude Usage<"));
  check("Claude bars labelled Claude 5h / Claude 7d", src.includes('const CLAUDE_LABELS = { session: "Claude 5h", weekly: "Claude 7d" };') && src.includes("CLAUDE_LABELS[key] || m.label || key"));
  check("Claude rows show local tokens via ValueGroup", /<ValueGroup\s+tok=\{tokWin \? fmtTokens\(tokWin\.non_cache_tokens\) : null\}\s+pct=\{pct\}/.test(src) && src.includes("stats?.claude_tokens?.[tw.key]"));
  const pctRule = rule(".cw-metric-pct");
  const valRule = rule(".cw-val");
  check("% is a fixed-width right-aligned column; the group, not the %, takes margin-left: auto", /min-width:\s*\d+px/.test(pctRule) && /text-align:\s*right/.test(pctRule) && !/margin-left/.test(pctRule) && /margin-left:\s*auto/.test(valRule), `${pctRule} | ${valRule}`);
  check("value group keeps the 12.5px line box of the bare % it replaced", /font-size:\s*12\.5px/.test(valRule) && /font-size:\s*12\.5px/.test(pctRule));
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
