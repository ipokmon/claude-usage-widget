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

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, appendFileSync, symlinkSync, linkSync, chmodSync, utimesSync, rmSync, statSync, renameSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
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
  weightedCount,
  weightsFor,
  TOKEN_BASES,
  TOKEN_BASIS_PRESETS,
} = lib;
const { makeModelResolver, MAX_LINK_DEPTH } = await import("../poller/gemini-links.mjs");
const { localDateKey, recentDateKeys } = await import("../poller/stats-lib.mjs");
const { effective, splitAtLastNewline, planRead, readStats, resetReadStats } = await import("../poller/jsonl-tail.mjs");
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
const spawnPlanner = (ms, inp, cr, out, calls) =>
  JSON.stringify({ type: "PLANNER_RESPONSE", created_at: iso(ms), input_tokens: inp, cache_read_tokens: cr, output_tokens: out, tool_calls: calls });
const resultLine = (ms, id) =>
  JSON.stringify({ type: "GENERIC", created_at: iso(ms), content: `Created the following subagent: {"conversationId": "${id}"}` });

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

  // Orchestrator per-turn PLANNER_RESPONSE e.model attribution
  const plannerWithModel = (ms, inp, cr, out, modelVal, toolCalls) =>
    JSON.stringify({
      type: "PLANNER_RESPONSE",
      created_at: iso(ms),
      ...(modelVal !== undefined ? { model: modelVal } : {}),
      input_tokens: inp,
      cache_read_tokens: cr,
      output_tokens: out,
      ...(toolCalls ? { tool_calls: toolCalls } : {}),
    });
  const orchLines = [
    modelMsg("Gemini 4 Neon (Medium)", NOW - H),
    plannerWithModel(NOW - 50 * 60 * 1000, 100, 0, 10, "gemini-4-neon-medium"),
    plannerWithModel(NOW - 40 * 60 * 1000, 200, 0, 20, "gemini-4-hydrogen-medium"),
    plannerWithModel(NOW - 30 * 60 * 1000, 300, 0, 30, "gemini-4-hydrogen-tiered-high"),
    plannerWithModel(NOW - 20 * 60 * 1000, 400, 0, 40),
  ];
  const orchParsed = parseGeminiTranscript(orchLines.join("\n"));
  check(
    "Orchestrator per-turn e.model overrides USER_INPUT and falls back when absent",
    JSON.stringify(orchParsed.entries.map((e) => e[4])) === JSON.stringify(["neon", "hydrogen", "hydrogen", "neon"]),
    JSON.stringify(orchParsed.entries.map((e) => e[4])),
  );
  const edgeParsed = parseGeminiTranscript([
    modelMsg("Gemini 4 Neon (Medium)", NOW - H),
    plannerWithModel(NOW - 50 * 60 * 1000, 10, 0, 1, "claude-opus-5-5-medium"),
    plannerWithModel(NOW - 40 * 60 * 1000, 10, 0, 1, "gemini-4-oxygen-medium"),
    plannerWithModel(NOW - 30 * 60 * 1000, 10, 0, 1, ""),
    plannerWithModel(NOW - 20 * 60 * 1000, 10, 0, 1, "  "),
    plannerWithModel(NOW - 10 * 60 * 1000, 10, 0, 1, null),
    plannerWithModel(NOW - 5 * 60 * 1000, 10, 0, 1, 123),
  ].join("\n"));
  check(
    "unrecognized e.model maps to unknown; blank/non-string falls back to currentModel",
    JSON.stringify(edgeParsed.entries.map((e) => e[4])) === JSON.stringify(["unknown", "unknown", "neon", "neon", "neon", "neon"]),
    JSON.stringify(edgeParsed.entries.map((e) => e[4])),
  );
  const oa = [modelMsg("Gemini 4 Neon (Medium)", NOW - H), plannerWithModel(NOW - 50 * 60 * 1000, 10, 0, 1, "gemini-4-hydrogen-medium")];
  const ob = [plannerWithModel(NOW - 40 * 60 * 1000, 20, 0, 2, "gemini-4-hydrogen-tiered-high"), plannerWithModel(NOW - 30 * 60 * 1000, 30, 0, 3)];
  check(
    "mergeGeminiParts preserves Orchestrator per-turn e.model and fallback across seam",
    JSON.stringify(mergeGeminiParts(parseGeminiTranscript(oa.join("\n") + "\n"), parseGeminiTranscript(ob.join("\n")))) ===
      JSON.stringify(parseGeminiTranscript([...oa, ...ob].join("\n"))),
  );
  const spawnOnExec = parseGeminiTranscript([
    modelMsg("Gemini 4 Neon (Medium)", NOW - H),
    plannerWithModel(NOW - 40 * 60 * 1000, 10, 0, 1, "gemini-4-hydrogen-medium", [
      { name: "invoke_subagent", args: { Model: JSON.stringify("inherit") } },
    ]),
  ].join("\n"));
  check(
    "spawn on executor turn with inherit records executor model hint (hydrogen)",
    JSON.stringify(spawnOnExec.pendingLinks.map((s) => s[0])) === JSON.stringify(["hydrogen"]),
    JSON.stringify(spawnOnExec.pendingLinks),
  );

  // --- calibration -----------------------------------------------------------
  console.log("calibration");
  check("no gemini block -> uncalibrated", readCalibration({}).calibration === null && readCalibration({}).error === null);
  const cal = readCalibration({ gemini: { cap_5h_tokens: 10000 } });
  check("one cap set, basis defaults to non_cache_tokens", cal.calibration?.basis === "non_cache_tokens" && cal.calibration.cap_7d_tokens === null, JSON.stringify(cal));
  check("unknown basis is an error, not a default", readCalibration({ gemini: { cap_5h_tokens: 1, token_basis: "tokens" } }).error !== null);
  check("non-positive cap is an error", readCalibration({ gemini: { cap_5h_tokens: 0 } }).error !== null);
  check("string cap is an error", readCalibration({ gemini: { cap_7d_tokens: "1e6" } }).error !== null);
  check("model_weights non-object or non-positive is an error", readCalibration({ gemini: { model_weights: [] } }).error !== null && readCalibration({ gemini: { model_weights: { hydrogen: 0 } } }).error !== null && readCalibration({ gemini: { model_weights: { carbon: -1 } } }).error !== null);
  const typoCal = readCalibration({ gemini: { model_weights: { hydrgen: 0.5 } } });
  check("model_weights unknown key (typo) is an error naming the key", typoCal.calibration === null && /hydrgen/.test(typoCal.error ?? ""), JSON.stringify(typoCal));
  const mwCal = readCalibration({ gemini: { cap_5h_tokens: 1000, token_basis: "total_tokens", model_weights: { carbon: 1, hydrogen: 0.4, unknown: 1 } } });
  check("valid model_weights accepted", mwCal.error === null && mwCal.calibration?.model_weights?.hydrogen === 0.4, JSON.stringify(mwCal));
  const mwParsed = parseGeminiTranscript([...ma, ...mb].join("\n"));
  const mwWin = windowTotals(mwParsed.entries, NOW, WINDOW_5H_MS, [], weightsFor(mwCal.calibration));
  // carbon: 100 + 200 = 300 * 1.0 = 300; hydrogen: 300 * 0.4 = 120 -> 420 weighted vs 600 raw.
  check("weighted_tokens weights carbon vs hydrogen per turn", mwWin.total_tokens === 600 && mwWin.weighted_tokens === 420, JSON.stringify(mwWin));
  const mwEst = estimateFor(mwWin, capFor(mwCal.calibration, null, "cap_5h_tokens"));
  check("estimateFor uses weighted_tokens when model_weights set, named weighted_tokens (TW3)", mwEst.used === 420 && mwEst.pct === 42 && mwEst.basis === "weighted_tokens", JSON.stringify(mwEst));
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

  // --- token_weights (SPEC Part 1) -------------------------------------------
  console.log("token weights (TW1-TW6, L6)");
  // Pre-change copy of rawForBasis, kept here because TW6 removes it from poller/.
  const legacyRawForBasis = (inp, cr, out, basis) => {
    if (basis === "total_tokens") return inp + cr + out;
    if (basis === "input_tokens") return inp;
    if (basis === "output_tokens") return out;
    if (basis === "cache_read_tokens") return cr;
    return inp + out;
  };
  const triples = [[0, 0, 0], [1000, 5000, 100], [7, 3, 11], [123456, 987654, 4321]];
  check(
    "TW4: the five presets reproduce rawForBasis exactly",
    TOKEN_BASES.length === 5 &&
      TOKEN_BASES.every((b) => triples.every(([i, c, o]) => weightedCount(i, c, o, "carbon", { token: TOKEN_BASIS_PRESETS[b], model: null }) === legacyRawForBasis(i, c, o, b)))
  );
  const tw = (v, extra = {}) => readCalibration({ gemini: { cap_5h_tokens: 100, token_weights: v, ...extra } });
  const okTw = tw({ input: 1, cache_read: 0.1, output: 4 });
  check("TW1: valid token_weights accepted; basis becomes weighted_tokens", okTw.error === null && okTw.calibration?.basis === "weighted_tokens" && okTw.calibration.token_weights.cache_read === 0.1, JSON.stringify(okTw));
  const badTw = [
    [{ input: 1, cache_read: 0.1 }, "token_weights.output"],
    [{ input: 1, cache_read: -0.1, output: 1 }, "token_weights.cache_read"],
    [{ input: 1, cache_read: Infinity, output: 1 }, "token_weights.cache_read"],
    [{ input: "1", cache_read: 0, output: 1 }, "token_weights.input"],
    [{ input: 0, cache_read: 0, output: 0 }, "token_weights"],
    [{ input: 1, cache_read: 0, output: 1, cache: 1 }, "token_weights.cache"],
    [[1, 0, 1], "token_weights"],
  ];
  for (const [v, key] of badTw) {
    const r = tw(v);
    check(`TW1: ${JSON.stringify(v)} is a config error naming gemini.${key}`, r.calibration === null && typeof r.error === "string" && r.error.includes(`gemini.${key}`), JSON.stringify(r));
  }
  const amb = tw({ input: 1, cache_read: 0, output: 1 }, { token_basis: "non_cache_tokens" });
  check("TW2: token_weights + explicit token_basis is an error, never a precedence", amb.calibration === null && /ambiguous/.test(amb.error ?? "") && amb.error.includes("token_weights"), JSON.stringify(amb));
  check("TW2: token_basis null is not explicit", tw({ input: 1, cache_read: 0, output: 1 }, { token_basis: null }).error === null);
  check("TW3: neither weight block -> no weights applied", weightsFor(readCalibration({ gemini: { cap_5h_tokens: 5 } }).calibration) === null && weightsFor(okTw.calibration, "config error") === null);
  check("TW3: token_weights applied as given, model null", JSON.stringify(weightsFor(okTw.calibration)) === '{"token":{"input":1,"cache_read":0.1,"output":4},"model":null}', JSON.stringify(weightsFor(okTw.calibration)));
  const wfm = weightsFor(mwCal.calibration);
  check("TW3: model_weights alone use the token_basis preset vector", wfm?.token === TOKEN_BASIS_PRESETS.total_tokens && wfm.model.hydrogen === 0.4, JSON.stringify(wfm));
  check("TW3: a calibrated cap under weights is measured in weighted_tokens", capFor(okTw.calibration, null, "cap_5h_tokens")?.basis === "weighted_tokens" && capFor(mwCal.calibration, null, "cap_5h_tokens")?.basis === "weighted_tokens");
  check(
    "TW5: an uncapped window stays on the default cap in unweighted non_cache_tokens",
    JSON.stringify(capFor(okTw.calibration, null, "cap_7d_tokens")) === JSON.stringify({ cap: 50_000_000, basis: "non_cache_tokens", source: "default_est" })
  );
  const t1 = { input: 1, cache_read: 0, output: 0 };
  check(
    "L6: a known model absent from model_weights weighs 1.0, never unknown's weight",
    weightedCount(10, 0, 0, "hydrogen", { token: t1, model: { unknown: 3 } }) === 10 &&
      weightedCount(10, 0, 0, "unknown", { token: t1, model: { unknown: 3 } }) === 30 &&
      weightedCount(10, 0, 0, "", { token: t1, model: { unknown: 3 } }) === 30 &&
      weightedCount(10, 0, 0, "unknown", { token: t1, model: { carbon: 2 } }) === 10
  );

  // TW4: no weights -> every pre-change field identical; only the L5 keys added.
  const legacySum = (ents, inc, inWindow) => {
    let a = 0;
    let c = 0;
    let o = 0;
    let turns = 0;
    let oldest = null;
    for (const [ts, i2, c2, o2] of ents) {
      if (!inWindow(ts)) continue;
      a += i2;
      c += c2;
      o += o2;
      turns += 1;
      if (oldest === null || ts < oldest) oldest = ts;
    }
    let incomplete = 0;
    for (const ts of inc) if (inWindow(ts)) incomplete += 1;
    return { input_tokens: a, cache_read_tokens: c, output_tokens: o, total_tokens: a + c + o, non_cache_tokens: a + o, turns, incomplete, oldest };
  };
  const legacyRolling = (ents, now, ms, inc) => {
    const from = now - ms;
    const { oldest, ...s } = legacySum(ents, inc, (ts) => ts > from && ts <= now);
    return { mode: "rolling", ...s, oldest_at: oldest === null ? null : new Date(oldest).toISOString(), rolloff_at: oldest === null ? null : new Date(oldest + ms).toISOString(), window_ms: ms };
  };
  const ADDED = ["by_model", "unknown_share", "weight_gap"];
  for (const [label, ms] of [["5h", WINDOW_5H_MS], ["7d", WINDOW_7D_MS]]) {
    const inc = [NOW - H, NOW - 3 * 24 * H];
    const cur = windowTotals(entries, NOW, ms, inc);
    const old = legacyRolling(entries, NOW, ms, inc);
    const same = Object.keys(old).every((k) => JSON.stringify(cur[k]) === JSON.stringify(old[k]));
    const added = Object.keys(cur).filter((k) => !(k in old)).sort();
    check(`TW4 ${label}: pre-change fields identical, added keys exactly ${ADDED.join("/")}`, same && JSON.stringify(added) === JSON.stringify(ADDED), JSON.stringify({ added, cur, old }));
  }
  const anc = anchoredTotals(aEntries, NOW, WINDOW_5H_MS, anchor5);
  check("TW4: anchored window adds the same three keys, no weighted_tokens", ADDED.every((k) => k in anc) && !("weighted_tokens" in anc) && !("weights" in anc));

  // --- L5 / L6 window fields ----------------------------------------------------
  console.log("by_model / unknown_share / weight_gap (L5, L6)");
  const l5 = windowTotals([[NOW - H, 100, 50, 10, "carbon"], [NOW - H, 20, 0, 5, "hydrogen"], [NOW - H, 7, 3, 0, ""]], NOW, WINDOW_5H_MS);
  check(
    "L5: by_model per model, an untagged call counted as unknown",
    JSON.stringify(l5.by_model) ===
      JSON.stringify({
        carbon: { input_tokens: 100, cache_read_tokens: 50, output_tokens: 10, turns: 1 },
        hydrogen: { input_tokens: 20, cache_read_tokens: 0, output_tokens: 5, turns: 1 },
        unknown: { input_tokens: 7, cache_read_tokens: 3, output_tokens: 0, turns: 1 },
      }),
    JSON.stringify(l5.by_model)
  );
  check("L5: unknown_share = unknown total_tokens / window total_tokens", l5.unknown_share === 10 / 195, String(l5.unknown_share));
  const l5e = windowTotals([], NOW, WINDOW_5H_MS);
  check("L5: no tokens -> by_model {}, unknown_share null (not 0%), weight_gap null", JSON.stringify(l5e.by_model) === "{}" && l5e.unknown_share === null && l5e.weight_gap === null);
  const idleW = { token: TOKEN_BASIS_PRESETS.non_cache_tokens, model: { carbon: 1 } };
  const idle = sessionAnchoredTotals(sEntries, firstCall + 5 * H + 1000, WINDOW_5H_MS, iso(prevReset), [], null, idleW);
  check(
    "L5: the idle session branch carries by_model {}, unknown_share null, weight_gap null",
    JSON.stringify(idle?.by_model) === "{}" && idle.unknown_share === null && idle.weight_gap === null && idle.weighted_tokens === 0 && idle.weights === idleW,
    JSON.stringify(idle)
  );
  const gapEntries = [[NOW - H, 100, 0, 0, "carbon"], [NOW - H, 10, 0, 0, "unknown"]];
  const gapW = { token: TOKEN_BASIS_PRESETS.non_cache_tokens, model: { carbon: 1, hydrogen: 0.5 } };
  const gw = windowTotals(gapEntries, NOW, WINDOW_5H_MS, [], gapW);
  check("L6: model_weights without unknown + unknown tokens -> weight_gap, unknown at 1.0", gw.weight_gap === "unweighted_unknown_model" && gw.weighted_tokens === 110, JSON.stringify(gw));
  check("TW3: the window echoes the vectors applied", JSON.stringify(gw.weights) === JSON.stringify(gapW));
  check("L6: an unknown weight set -> no gap", windowTotals(gapEntries, NOW, WINDOW_5H_MS, [], { ...gapW, model: { carbon: 1, unknown: 1 } }).weight_gap === null);
  check("L6: no unknown tokens -> no gap", windowTotals(gapEntries.slice(0, 1), NOW, WINDOW_5H_MS, [], gapW).weight_gap === null);

  // --- subagent links (SPEC Part 2) --------------------------------------------
  console.log("subagent links (E0, L1, L2, L3 depth)");
  const FIXTURE = readFileSync(join(ROOT, "tools", "fixtures", "gemini-subagent.jsonl"), "utf8");
  const fxLines = FIXTURE.split("\n").filter(Boolean);
  const fx = parseGeminiTranscript(FIXTURE);
  const ID = (n) => `aaaaaaaa-0000-4000-8000-00000000000${n}`;
  const fts = (hms) => Date.parse(`2026-12-02T${hms}Z`);
  check(
    "E0/L1: five spawns linked FIFO with their model hints (flash -> hydrogen, omitted/inherit -> current model)",
    JSON.stringify(fx.links) ===
      JSON.stringify([
        [ID(1), "hydrogen", fts("15:01:00")],
        [ID(2), "carbon", fts("15:03:00")],
        [ID(3), "carbon", fts("15:05:00")],
        [ID(4), "hydrogen", fts("15:05:00")],
        [ID(5), "hydrogen", fts("15:08:00")],
      ]),
    JSON.stringify(fx.links)
  );
  check("E0: swarm list is not a spawn; nothing pending, bad, orphaned or unmapped", fx.spawns.length === 5 && fx.pendingLinks.length === 0 && fx.badLinks === 0 && fx.orphanResults === 0 && fx.unmappedHints === 0, JSON.stringify(fx));
  check("E0: the parent's own calls keep its selection", JSON.stringify(fx.entries.map((e) => e[4])) === '["carbon","carbon","carbon","hydrogen","hydrogen"]');
  let badSplit = -1;
  for (let k = 0; k <= fxLines.length && badSplit < 0; k += 1) {
    const a = fxLines.slice(0, k).map((l) => `${l}\n`).join("");
    const b = fxLines.slice(k).map((l) => `${l}\n`).join("");
    if (JSON.stringify(mergeGeminiParts(parseGeminiTranscript(a), parseGeminiTranscript(b))) !== JSON.stringify(fx)) badSplit = k;
  }
  check("L2: merge(parse(a), parse(b)) equals parse(a + b) at every line boundary of the fixture", badSplit < 0, `first bad split before line ${badSplit + 1}`);
  const seamA = `${spawnPlanner(NOW - 3 * H, 1, 0, 1, [{ name: "invoke_subagent", args: { Model: '"flash"' } }])}\n`;
  const seamB = `${spawnPlanner(NOW - 2 * H, 1, 0, 1, [{ name: "invoke_subagent", args: { Model: '"carbon"' } }])}\n${resultLine(NOW - H, "kid-1")}\n`;
  const seamWhole = parseGeminiTranscript(seamA + seamB);
  check(
    "L2: across a seam, a later chunk's result pairs with the older pending spawn (FIFO), merge equals full parse",
    JSON.stringify(mergeGeminiParts(parseGeminiTranscript(seamA), parseGeminiTranscript(seamB))) === JSON.stringify(seamWhole) &&
      seamWhole.links.length === 1 &&
      seamWhole.links[0][0] === "kid-1" &&
      seamWhole.links[0][1] === "hydrogen" &&
      seamWhole.pendingLinks.length === 1 &&
      seamWhole.pendingLinks[0][0] === "carbon",
    JSON.stringify(seamWhole.links)
  );
  const call = (c) => spawnPlanner(NOW - H, 1, 0, 1, [c]);
  const mal = parseGeminiTranscript(
    [
      call({ name: "invoke_subagent", args: { Model: "flash" } }), // not JSON-encoded
      call({ name: "invoke_subagent", args: { Model: "1" } }), // parses to a number
      call({ name: "swarm", args: { action: "add" } }), // action not JSON-encoded
      call({ name: "invoke_subagent", args: { Model: '"gpt-9"' } }), // unmapped name
      resultLine(NOW - H, "kid-2"),
      JSON.stringify({ type: "GENERIC", created_at: iso(NOW - H), content: 'Created the following subagent: {"name": "x"}' }), // no id
      resultLine(NOW - H, "kid-3"), // no pending call
    ].join("\n")
  );
  check("L1: malformed spawns and id-less results are bad links, never linked", mal.badLinks === 4 && mal.orphanResults === 0, JSON.stringify(mal));
  check(
    "L1: kid-2 is NOT mis-linked onto the later valid spawn after malformed ones; placeholders consume pairs",
    mal.unmappedHints === 1 && mal.links.length === 0 && mal.pendingLinks.length === 1 && mal.pendingLinks[0][0] === "unknown",
    JSON.stringify(mal)
  );
  const aligned = parseGeminiTranscript(
    [
      call({ name: "invoke_subagent", args: { Model: "flash" } }), // malformed spawn
      call({ name: "invoke_subagent", args: { Model: '"gpt-9"' } }), // valid, unmapped
      resultLine(NOW - H, "kid-a"), // pairs with the malformed spawn: not linked
      resultLine(NOW - H, "kid-b"), // after a malformed spawn: alignment unknown, not linked
    ].join("\n")
  );
  check("L1: results at or after a malformed spawn are never linked (pairing poisoned)", aligned.links.length === 0, JSON.stringify(aligned));
  const poison = parseGeminiTranscript(
    [
      call({ name: "swarm", args: { action: "run" } }), // bad swarm (not an add)
      call({ name: "invoke_subagent", args: { Model: '"hydrogen"' } }), // A
      call({ name: "invoke_subagent", args: { Model: '"neon"' } }), // B
      resultLine(NOW - H, "kid-A"),
      resultLine(NOW - H, "kid-B"),
    ].join("\n")
  );
  check(
    "L1: [bad swarm, A=hydrogen, B=neon] with [kid-A, kid-B] leaves kid-B unlinked, not mis-linked as hydrogen",
    !poison.links.some(([id]) => id === "kid-B"),
    JSON.stringify(poison)
  );
  const chain = new Map();
  const chainLinks = new Map();
  for (let i = 0; i <= MAX_LINK_DEPTH + 1; i += 1) {
    chain.set(`n${i}`, {});
    if (i > 0) chainLinks.set(`n${i}`, { parent: `n${i - 1}`, hint: "inherit", ts: 0 });
  }
  chainLinks.set("n0", { parent: "root", hint: "carbon", ts: 0 });
  const deep = makeModelResolver(chain, chainLinks);
  const shallow = makeModelResolver(chain, chainLinks);
  check(`L3: an inherit chain deeper than MAX_LINK_DEPTH (${MAX_LINK_DEPTH}) resolves to unknown and is counted`, deep.resolve(`n${MAX_LINK_DEPTH + 1}`) === "unknown" && deep.counts.link_errors === 1);
  check("L3: a shallow inherit chain resolves to the ancestor's model", shallow.resolve("n3") === "carbon" && shallow.counts.link_errors === 0);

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

  // --- subagent attribution end to end (L3-L7, TW3-TW5) -----------------------
  console.log("subagent attribution (scanner)");
  rmSync(BRAIN, { recursive: true, force: true });
  mkdirSync(BRAIN, { recursive: true });
  // The E0 fixture as a live parent "P", shifted to start 50 minutes ago.
  const fxStart = fts("15:00:00");
  const shiftTo = NOW - 50 * 60 * 1000;
  const fileP = session(
    "P",
    fxLines.map((l) => {
      const o = JSON.parse(l);
      o.created_at = iso(Date.parse(o.created_at) - fxStart + shiftTo);
      return JSON.stringify(o);
    })
  );
  const M30 = NOW - 30 * 60 * 1000;
  const GRAND = "bbbbbbbb-0000-4000-8000-000000000007";
  const kidFile = session(ID(1), [planner(M30, 100, 0, 10, 1)]);
  // Child 2 has no selection of its own and spawns a grandchild with an omitted model: "inherit".
  session(ID(2), [spawnPlanner(M30, 200, 0, 20, [{ name: "invoke_subagent", args: {} }]), resultLine(M30 + 1000, GRAND)]);
  session(ID(3), [planner(M30, 300, 0, 30, 1)]);
  session(ID(4), [planner(M30, 400, 0, 40, 1)]);
  session(ID(5), [planner(M30, 500, 0, 50, 1)]);
  session(GRAND, [planner(M30 + 2000, 70, 0, 7, 1)]);
  session("unlinked", [planner(M30, 50, 0, 5, 1)]);
  r = run(NOW + 10_000);
  const bm = r.g.w5h.by_model;
  check(
    "L3: children take the model their parent requested; a grandchild inherits through its parent",
    JSON.stringify(bm.carbon) === JSON.stringify({ input_tokens: 3670, cache_read_tokens: 2300, output_tokens: 327, turns: 6 }) &&
      JSON.stringify(bm.hydrogen) === JSON.stringify({ input_tokens: 1800, cache_read_tokens: 2400, output_tokens: 180, turns: 5 }) &&
      JSON.stringify(bm.unknown) === JSON.stringify({ input_tokens: 50, cache_read_tokens: 0, output_tokens: 5, turns: 1 }),
    JSON.stringify(bm)
  );
  check("L5: unknown_share is the unlinked child's share of total_tokens", r.g.w5h.unknown_share === 55 / 10732 && r.g.w5h.total_tokens === 10732, String(r.g.w5h.unknown_share));
  const sc = r.g.scanned;
  check(
    "L5: link counters (6 links, all resolved, none bad, no cycle, no conflict, nothing unmapped)",
    sc.links === 6 && sc.links_resolved === 6 && sc.bad_links === 0 && sc.link_errors === 0 && sc.link_conflicts === 0 && sc.unmapped_hints === 0,
    JSON.stringify(sc)
  );
  let ix = JSON.parse(readFileSync(INDEX, "utf8"));
  check("L4: index keeps per-file links and the derived top-level map", ix.version === scan.INDEX_VERSION && ix.links[ID(1)]?.parent === "P" && ix.links[ID(1)].hint === "hydrogen" && ix.links[GRAND]?.parent === ID(2) && ix.links[GRAND].hint === "inherit" && Array.isArray(ix.files[fileP].done.links));
  const OLD_W = ["mode", "input_tokens", "cache_read_tokens", "output_tokens", "total_tokens", "non_cache_tokens", "turns", "incomplete", "oldest_at", "rolloff_at", "window_ms", "partial"];
  check(
    "TW4 at the scanner: no weights -> old window keys plus exactly the L5 keys",
    OLD_W.every((k) => k in r.g.w5h) && JSON.stringify(Object.keys(r.g.w5h).filter((k) => !OLD_W.includes(k)).sort()) === JSON.stringify(ADDED),
    Object.keys(r.g.w5h).join(",")
  );
  check("TW4 at the scanner: est keys unchanged", JSON.stringify(Object.keys(r.g.est_5h)) === '["status","pct","used","cap","basis","source"]', Object.keys(r.g.est_5h).join(","));

  // Weights end to end. Weighted per model: carbon 3670 + 0.1x2300 + 4x327 = 5208;
  // hydrogen 0.5 x (1800 + 240 + 720) = 1380; unknown 50 + 20 = 70 -> 6658.
  const TWV = { input: 1, cache_read: 0.1, output: 4 };
  writeFileSync(CONFIG, JSON.stringify({ gemini: { cap_5h_tokens: 13316, token_weights: TWV, model_weights: { carbon: 1, hydrogen: 0.5, unknown: 1 } } }));
  r = run(NOW + 11_000);
  check(
    "TW3: weights set -> each window carries weighted_tokens and the vectors applied",
    r.g.w5h.weighted_tokens === 6658 && JSON.stringify(r.g.w5h.weights) === JSON.stringify({ token: TWV, model: { carbon: 1, hydrogen: 0.5, unknown: 1 } }) && typeof r.g.w7d.weighted_tokens === "number",
    JSON.stringify({ w: r.g.w5h.weighted_tokens, v: r.g.w5h.weights })
  );
  check("TW3: the calibrated cap is measured in weighted_tokens and says so", r.g.est_5h.source === "calibrated_est" && r.g.est_5h.basis === "weighted_tokens" && r.g.est_5h.used === 6658 && r.g.est_5h.pct === 50, JSON.stringify(r.g.est_5h));
  check(
    "TW5: the uncapped 7d window stays on the default cap in unweighted non_cache_tokens",
    r.g.est_7d.source === "default_est" && r.g.est_7d.basis === "non_cache_tokens" && r.g.w7d.non_cache_tokens === 6032 && r.g.est_7d.used === 6032,
    JSON.stringify(r.g.est_7d)
  );
  check("L6: unknown weight set -> no weight_gap", r.g.w5h.weight_gap === null && r.g.w7d.weight_gap === null);
  writeFileSync(CONFIG, JSON.stringify({ gemini: { cap_5h_tokens: 13316, token_weights: TWV, model_weights: { carbon: 1, hydrogen: 0.5 } } }));
  r = run(NOW + 12_000);
  check(
    "L6: no unknown weight + unknown tokens -> weight_gap on both windows, unknown at 1.0, partial untouched",
    r.g.w5h.weight_gap === "unweighted_unknown_model" && r.g.w7d.weight_gap === "unweighted_unknown_model" && r.g.w5h.weighted_tokens === 6658 && r.g.w5h.partial === false,
    JSON.stringify({ gap: r.g.w5h.weight_gap, p: r.g.w5h.partial })
  );
  writeFileSync(CONFIG, JSON.stringify({ gemini: { token_weights: { input: 1, output: 1 } } }));
  r = run(NOW + 13_000);
  check(
    "TW1 at the scanner: bad token_weights applies no cap (B3) and names the key",
    r.g.est_5h.status === "uncalibrated" && r.g.est_7d.status === "uncalibrated" && /token_weights\.cache_read/.test(r.g.last_error ?? "") && !("weighted_tokens" in r.g.w5h),
    r.g.last_error
  );
  writeFileSync(CONFIG, JSON.stringify({ gemini: { token_weights: TWV, token_basis: "total_tokens" } }));
  r = run(NOW + 13_500);
  check("TW2 at the scanner: token_weights + token_basis is a config error", /ambiguous/.test(r.g.last_error ?? "") && r.g.est_5h.status === "uncalibrated", r.g.last_error);
  rmSync(CONFIG);

  // Conflicts: Q claims child 5 with an earlier spawn and wins; a re-parse that loses the claim drops it.
  const fileQ = session("Q", [spawnPlanner(NOW - 2 * H, 1, 0, 1, [{ name: "invoke_subagent", args: { Model: '"carbon"' } }]), resultLine(NOW - 2 * H + 1000, ID(5))]);
  r = run(NOW + 15_000);
  ix = JSON.parse(readFileSync(INDEX, "utf8"));
  check("L4: two parents claim one child: the earliest spawn wins and the loser is counted", r.g.scanned.link_conflicts === 1 && ix.links[ID(5)]?.parent === "Q" && ix.links[ID(5)].hint === "carbon", JSON.stringify(ix.links[ID(5)]));
  writeFileSync(fileQ, `${planner(NOW - 2 * H, 1, 0, 1, 1)}\n`);
  r = run(NOW + 16_000);
  ix = JSON.parse(readFileSync(INDEX, "utf8"));
  check("L4: a full re-parse that loses a link removes it", r.g.scanned.link_conflicts === 0 && ix.links[ID(5)]?.parent === "P", JSON.stringify(ix.links[ID(5)]));
  rmSync(join(BRAIN, "Q"), { recursive: true });

  // A cycle: X and Y each spawn the other with an inherited model.
  session("X", [spawnPlanner(NOW - 20 * 60 * 1000, 5, 0, 1, [{ name: "invoke_subagent", args: {} }]), resultLine(NOW - 20 * 60 * 1000 + 1000, "Y")]);
  session("Y", [spawnPlanner(NOW - 19 * 60 * 1000, 6, 0, 1, [{ name: "invoke_subagent", args: {} }]), resultLine(NOW - 19 * 60 * 1000 + 1000, "X")]);
  r = run(NOW + 17_000);
  check("L3: an inherit cycle resolves to unknown and is counted once", r.g.scanned.link_errors === 1 && r.g.w5h.by_model.unknown?.input_tokens === 50 + 5 + 6, JSON.stringify({ e: r.g.scanned.link_errors, u: r.g.w5h.by_model.unknown }));
  rmSync(join(BRAIN, "X"), { recursive: true });
  rmSync(join(BRAIN, "Y"), { recursive: true });
  run(NOW + 18_000);

  // --- L7: tick I/O ------------------------------------------------------------
  console.log("tick I/O (L7)");
  utimesSync(INDEX, longAgo, longAgo);
  resetReadStats();
  r = run(NOW + 19_000);
  check(
    "L7: a no-op tick reads 0 transcript bytes and writes no index",
    readStats().bytes === 0 && readStats().calls === 0 && statSync(INDEX).mtimeMs === longAgo * 1000 && r.g.scanned.reparsed === 0 && r.g.scanned.tailed === 0,
    JSON.stringify(readStats())
  );
  check("L7: the no-op tick still reports the stored link counters", r.g.scanned.links === 6 && r.g.scanned.link_conflicts === 0 && r.g.scanned.links_resolved === 6, JSON.stringify(r.g.scanned));
  const prevFiles = JSON.parse(readFileSync(INDEX, "utf8")).files;
  appendFileSync(fileP, `${planner(NOW - 5 * 60 * 1000, 10, 0, 1, 20)}\n`);
  appendFileSync(kidFile, `${planner(NOW - 5 * 60 * 1000, 20, 0, 2, 2)}\n`);
  const wantBytes = [fileP, kidFile].reduce((s, f) => {
    const off = prevFiles[f].offset;
    return s + statSync(f).size - (off - Math.min(64, off));
  }, 0);
  check("L7: the main fixture has offset >= seam", prevFiles[fileP].offset >= 64 && prevFiles[kidFile].offset >= 64);
  resetReadStats();
  r = run(NOW + 20_000);
  check(
    "L7: an append tick reads exactly size - (offset - min(seam, offset)) per appended file",
    readStats().bytes === wantBytes && readStats().calls === 2 && r.g.scanned.tailed === 2 && r.g.scanned.reparsed === 0,
    JSON.stringify({ got: readStats(), wantBytes })
  );
  check("L7: tailed parent and child calls keep their models", r.g.w5h.by_model.hydrogen.input_tokens === 1800 + 10 + 20, JSON.stringify(r.g.w5h.by_model.hydrogen));
  const fileS = session("s", ['{"type":"X"}']);
  run(NOW + 21_000);
  const offS = JSON.parse(readFileSync(INDEX, "utf8")).files[fileS].offset;
  appendFileSync(fileS, `${planner(NOW - 60 * 1000, 1, 0, 1, 1)}\n`);
  resetReadStats();
  run(NOW + 22_000);
  check(
    "L7: offset < seam: the read clamps at the file start",
    offS === 13 && readStats().bytes === statSync(fileS).size - (offS - Math.min(64, offS)) && readStats().bytes === statSync(fileS).size,
    JSON.stringify({ offS, got: readStats(), size: statSync(fileS).size })
  );
  rmSync(join(BRAIN, "s"), { recursive: true });

  // S4: the parent ages out of the scan; its children keep their links.
  const oldPT = (NOW - 16 * 24 * H) / 1000;
  utimesSync(fileP, oldPT, oldPT);
  r = run(NOW + 23_000);
  check(
    "S4/L4: a parent pruned from the index keeps its children's links",
    r.g.scanned.links === 6 && r.g.scanned.links_resolved === 6 && r.g.w5h.by_model.hydrogen?.input_tokens === 100 + 20 + 400 + 500 && r.g.w5h.by_model.carbon?.input_tokens === 200 + 300 + 70,
    JSON.stringify({ s: r.g.scanned, b: r.g.w5h.by_model })
  );

  // --- CLI store + multi-store dedupe + missing-field honesty -----------------
  console.log("CLI store & dedupe");
  const DESK_BRAIN = join(tmp, "desk-brain");
  const CLI_BRAIN = join(tmp, "cli-brain");
  mkdirSync(DESK_BRAIN, { recursive: true });
  mkdirSync(CLI_BRAIN, { recursive: true });
  const writeSessionIn = (root, id, lines) => {
    const dir = join(root, id, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    const f = join(dir, "transcript.jsonl");
    writeFileSync(f, `${lines.join("\n")}\n`);
    return f;
  };
  const plannerModel = (ts, inp, cr, out, model) =>
    JSON.stringify({ type: "PLANNER_RESPONSE", created_at: iso(ts), input_tokens: inp, cache_read_tokens: cr, output_tokens: out, ...(model !== undefined ? { model } : {}) });

  // Desktop-only session (hydrogen)
  const deskOnly = writeSessionIn(DESK_BRAIN, "desk-1", [plannerModel(NOW - 30 * 60 * 1000, 1000, 2000, 100, "gemini-4-hydrogen-medium")]);
  // CLI-only session (neon, matching real agy -p format)
  writeSessionIn(CLI_BRAIN, "cli-1", [plannerModel(NOW - 20 * 60 * 1000, 5000, 10000, 500, "gemini-4-neon-high")]);
  // Overlapping conversation id: desktop has 1 turn, CLI has 2 turns (larger size -> CLI wins, no double count)
  writeSessionIn(DESK_BRAIN, "shared-conv", [plannerModel(NOW - 40 * 60 * 1000, 400, 0, 40, "gemini-4-neon-high")]);
  writeSessionIn(CLI_BRAIN, "shared-conv", [
    plannerModel(NOW - 40 * 60 * 1000, 400, 0, 40, "gemini-4-neon-high"),
    plannerModel(NOW - 10 * 60 * 1000, 600, 1000, 60, "gemini-4-neon-high"),
  ]);
  // Hardlink across stores under a different id -> deduped by (dev, ino)
  const hardDir = join(CLI_BRAIN, "hardlink-copy", ".system_generated", "logs");
  mkdirSync(hardDir, { recursive: true });
  linkSync(deskOnly, join(hardDir, "transcript.jsonl"));
  // CLI record without model (must map honestly to unknown + surface in unknown_share)
  writeSessionIn(CLI_BRAIN, "cli-nomodel", [plannerModel(NOW - 15 * 60 * 1000, 200, 300, 50)]);
  // CLI record lacking cache_read_tokens (must NOT fabricate 0; counted incomplete + flags partial)
  writeSessionIn(CLI_BRAIN, "cli-nocr", [JSON.stringify({ type: "PLANNER_RESPONSE", created_at: iso(NOW - 2 * 24 * H), input_tokens: 777, output_tokens: 77, model: "gemini-4-neon-high" })]);

  const dualSources = [
    { source: "desktop", dir: DESK_BRAIN },
    { source: "cli", dir: CLI_BRAIN },
  ];
  writeFileSync(
    CONFIG,
    JSON.stringify({
      gemini: {
        cap_5h_tokens: 100000,
        cap_7d_tokens: 500000,
        reset_5h_at: iso(NOW + 2 * H),
        reset_7d_at: iso(NOW + 3 * 24 * H),
        token_weights: { input: 1, cache_read: 0.1, output: 4 },
        model_weights: { carbon: 1, hydrogen: 0.12, neon: 0.15, unknown: 0.12 },
      },
    }),
  );
  const dual = scan.computeGemini(NOW, dualSources);
  check("dual store: status ok, 2 duplicates skipped (shared-conv + hardlink)", dual.status === "ok" && dual.scanned.duplicates_skipped === 2 && dual.scanned.files === 5, JSON.stringify(dual.scanned));
  // 5h expected: desk-1 (1000/2000/100) + cli-1 (5000/10000/500) + shared-conv CLI 2 turns (1000/1000/100) + cli-nomodel (200/300/50) = 5 turns
  // input=7200, cache_read=13300, output=750, total=21250, non_cache=7950
  check(
    "dual store: combined 5h sums desktop + CLI without double-counting shared-conv or hardlink",
    dual.w5h.turns === 5 && dual.w5h.input_tokens === 7200 && dual.w5h.cache_read_tokens === 13300 && dual.w5h.output_tokens === 750 && dual.w5h.total_tokens === 21250,
    JSON.stringify(dual.w5h),
  );
  check(
    "dual store: by_source slices reconcile exactly with combined window totals",
    dual.by_source?.desktop?.w5h?.turns === 1 &&
      dual.by_source?.cli?.w5h?.turns === 4 &&
      dual.by_source.desktop.w5h.total_tokens + dual.by_source.cli.w5h.total_tokens === dual.w5h.total_tokens &&
      dual.by_source.desktop.w5h.non_cache_tokens + dual.by_source.cli.w5h.non_cache_tokens === dual.w5h.non_cache_tokens &&
      dual.by_source.desktop.w7d.total_tokens + dual.by_source.cli.w7d.total_tokens === dual.w7d.total_tokens &&
      Math.abs((dual.by_source.desktop.w5h.weighted_tokens + dual.by_source.cli.w5h.weighted_tokens) - dual.w5h.weighted_tokens) <= 1 &&
      Math.abs((dual.by_source.desktop.w7d.weighted_tokens + dual.by_source.cli.w7d.weighted_tokens) - dual.w7d.weighted_tokens) <= 1,
    JSON.stringify(dual.by_source),
  );
  check("test isolation: CLI_BRAIN_DIR is null when CLAUDE_USAGE_GEMINI_BRAIN is set without CLAUDE_USAGE_GEMINI_CLI_BRAIN", scan.CLI_BRAIN_DIR === null);
  const idleSlice = lib.windowSliceTotals([[NOW - 60_000, 100, 0, 10, "neon"]], { mode: "anchored", window_start: null, window_ms: WINDOW_5H_MS }, NOW, dual.w5h.weights);
  check("windowSliceTotals: idle anchored window returns zeros (weighted_tokens: 0)", idleSlice?.turns === 0 && idleSlice?.weighted_tokens === 0, JSON.stringify(idleSlice));
  check(
    "dual store: CLI record with no model maps honestly to unknown and sets unknown_share = 550/21250",
    dual.w5h.by_model.unknown?.turns === 1 && dual.w5h.by_model.neon?.turns === 3 && dual.w5h.by_model.hydrogen?.turns === 1 && dual.w5h.unknown_share === 550 / 21250,
    JSON.stringify({ bm: dual.w5h.by_model, u: dual.w5h.unknown_share }),
  );
  check(
    "dual store: CLI record lacking cache_read_tokens is skipped (incomplete=1, 7d partial=true, 5h partial=false)",
    dual.scanned.incomplete === 1 && dual.w7d.partial === true && dual.w5h.partial === false && dual.w7d.incomplete === 1,
    JSON.stringify({ inc: dual.scanned.incomplete, p5: dual.w5h.partial, p7: dual.w7d.partial }),
  );
  // CLI-only machine (desktop brain absent -> desktop is null, not zero; status still ok)
  const cliOnly = scan.computeGemini(NOW, [
    { source: "desktop", dir: join(tmp, "missing-desktop") },
    { source: "cli", dir: CLI_BRAIN },
  ]);
  check(
    "CLI-only machine: status ok, desktop slice is null (not zero), cli slice populated",
    cliOnly.status === "ok" && cliOnly.by_source.desktop === null && cliOnly.by_source.cli?.w5h?.turns >= 4,
    JSON.stringify(cliOnly.by_source),
  );
  // Neither store exists -> status no_source
  const neither = scan.computeGemini(NOW, [
    { source: "desktop", dir: join(tmp, "missing-desktop") },
    { source: "cli", dir: join(tmp, "missing-cli") },
  ]);
  check("both stores absent -> status no_source", neither.status === "no_source" && neither.w5h === null && neither.w7d === null);
  rmSync(CONFIG);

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
  const basisLabel = src.match(/\$\{est\.basis\.replace\((\/[^/]+\/g), "([^"]*)"\)\}/);
  const labelFor = (basis) => basis.replace(new RegExp(basisLabel[1].slice(1, -2), "g"), basisLabel[2]);
  check("TW3: the tooltip renders basis weighted_tokens as words, not the raw key", basisLabel !== null && labelFor("weighted_tokens") === "weighted tokens", basisLabel?.[0]);

  // --- TW6: one definition of the weighted count -------------------------------
  console.log("one weighted-count definition (TW6)");
  const WEIGHTED_ARITH_RE = /\b(?:input|cache_read|output)(?:_tokens)?\s*\*|\*\s*(?:[\w$]+\.)*(?:input|cache_read|output)(?:_tokens)?\b|model_weights\s*\[[^\]]*\]\s*\*|\*\s*model_weights\s*\[/g;
  // Blank comments but keep line breaks, so the body range is still by line.
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/\/\/.*$/gm, "");
  const sourceFiles = [
    ...readdirSync(join(ROOT, "poller")).filter((f) => f.endsWith(".mjs")).map((f) => join(ROOT, "poller", f)),
    ...readdirSync(join(ROOT, "tools")).filter((f) => f.endsWith(".mjs") && !f.startsWith("check-")).map((f) => join(ROOT, "tools", f)),
  ];
  const stray = [];
  let insideBody = 0;
  let rawRefs = 0;
  for (const f of sourceFiles) {
    const text = stripComments(readFileSync(f, "utf8"));
    if (text.includes("rawForBasis")) rawRefs += 1;
    let lo = -1;
    let hi = -1;
    if (basename(f) === "gemini-stats-lib.mjs") {
      lo = text.indexOf("export function weightedCount(");
      const end = lo < 0 ? -1 : text.slice(lo).search(/^\}$/m);
      hi = end < 0 ? -1 : lo + end + 1;
    }
    for (const m of text.matchAll(WEIGHTED_ARITH_RE)) {
      if (lo >= 0 && m.index >= lo && m.index < hi) insideBody += 1;
      else stray.push(`${basename(f)}:${text.slice(0, m.index).split("\n").length}: ${m[0]}`);
    }
  }
  check("TW6: token/model weight arithmetic appears only inside weightedCount", stray.length === 0 && insideBody > 0, stray.join(" | ") || `inside ${insideBody}`);
  check("TW6: rawForBasis is gone from poller/ and tools/", rawRefs === 0);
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
  const cases = [[950, "950"], [9412, "9.4k"], [142318, "142k"], [999499, "999k"], [999500, "1.0M"], [1234567, "1.2M"], [2000000000, "2.0B"], [null, null], [-1, null]];
  for (const [n, want] of cases) check(`fmtTokens(${n}) = ${want}`, fmtTokens(n) === want, fmtTokens(n));
  check("GeminiSection renders GeminiSplit", src.includes("<GeminiSplit gemini={gemini} />") && cssBody.includes(".cw-gem-split"));
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
  console.log(`\n${failed} check(s) FAILED`);
  process.exit(1);
}
console.log("\nall gemini checks pass");
