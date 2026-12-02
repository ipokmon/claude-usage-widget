#!/usr/bin/env node
//
// Asserts the derived-stat rules in poller/stats-lib.mjs: pace, streak, top
// tool, peak hour. Every boundary is pinned with an explicit `now`, and the
// timezone is pinned to one with DST so the calendar-date logic is exercised
// across a clock change rather than just in UTC.
//
//   node tools/check-stats.mjs

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, chmodSync, utimesSync, appendFileSync, statSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";

const TZ = "America/New_York";
if (process.env.TZ !== TZ) {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
    env: { ...process.env, TZ },
    stdio: "inherit",
  });
  process.exit(r.status ?? 1);
}

const {
  paceFor,
  topTool,
  peakHour,
  streak,
  shortToolName,
  firstCompleteDay,
  recentDateKeys,
  canonicalToolName,
  claudeTokenWindow,
  GEMINI_TOOL_ALIASES,
  CLAUDE_WINDOW_5H_MS,
  CLAUDE_WINDOW_7D_MS,
  PACE_MIN_ELAPSED_MS,
} = await import("../poller/stats-lib.mjs");
const { mergeUsage, parseTranscript, mergeTranscriptParts, TRANSCRIPT_CODEC } = await import("../poller/stats.mjs");
const { effective } = await import("../poller/jsonl-tail.mjs");

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${ok ? "" : `  -> ${detail}`}`);
  if (!ok) failed += 1;
}

const H = 3600 * 1000;
const at = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min).getTime(); // local time

// --- pace -----------------------------------------------------------------
console.log("pace");
const start = "2026-10-16T10:00:00Z";
const reset = "2026-10-23T10:00:00Z";
const startMs = Date.parse(start);

let p = paceFor({ pct: 50, windowStart: start, resetsAt: reset, now: startMs + 3.5 * 24 * H });
check("half used at half-time projects 100%", p.status === "ok" && p.projected_pct === 100, JSON.stringify(p));
check("...and hits the limit right at reset", p.limit_at === reset.replace("Z", ".000Z"), p.limit_at);

p = paceFor({ pct: 7, windowStart: start, resetsAt: reset, now: startMs + 3.5 * 24 * H });
check("7% at half-time projects 14%, no limit time", p.projected_pct === 14 && p.limit_at === null, JSON.stringify(p));

p = paceFor({ pct: 60, windowStart: start, resetsAt: reset, now: startMs + 2 * 24 * H });
check("over pace: projects above 100%", p.projected_pct === 210, JSON.stringify(p));
check("over pace: limit lands before reset", p.limit_at !== null && Date.parse(p.limit_at) < Date.parse(reset), p.limit_at);

p = paceFor({ pct: 0, windowStart: start, resetsAt: reset, now: startMs + 2 * 24 * H });
check("0% is a real 0, not unknown", p.status === "ok" && p.projected_pct === 0 && p.limit_at === null, JSON.stringify(p));

p = paceFor({ pct: 5, windowStart: start, resetsAt: reset, now: startMs + PACE_MIN_ELAPSED_MS - 1 });
check("one ms before the minimum elapsed is too_early", p.status === "too_early", JSON.stringify(p));
p = paceFor({ pct: 5, windowStart: start, resetsAt: reset, now: startMs + PACE_MIN_ELAPSED_MS });
check("exactly the minimum elapsed projects", p.status === "ok", JSON.stringify(p));

check("null pct is unknown", paceFor({ pct: null, windowStart: start, resetsAt: reset, now: startMs + 48 * H }).status === "unknown");
check("missing window start is unknown", paceFor({ pct: 5, windowStart: null, resetsAt: reset, now: startMs + 48 * H }).status === "unknown");
check("garbage dates are unknown", paceFor({ pct: 5, windowStart: "x", resetsAt: reset, now: startMs + 48 * H }).status === "unknown");
check("100% used is at_limit, not a limit time of now", paceFor({ pct: 100, windowStart: start, resetsAt: reset, now: startMs + 48 * H }).status === "at_limit");
check("now past reset is unknown", paceFor({ pct: 5, windowStart: start, resetsAt: reset, now: Date.parse(reset) + 1 }).status === "unknown");

// --- calendar dates -------------------------------------------------------
console.log("calendar");
// DST ends in New York at 02:00 on 2026-11-01: that day is 25 hours long.
const keys = recentDateKeys(at(2026, 11, 2, 0, 30), 3);
check("date keys step by calendar day across DST", keys.join() === "2026-11-02,2026-11-01,2026-10-31", keys.join());
check("first complete day is the day after the oldest mtime", firstCompleteDay(at(2026, 8, 28, 23, 59)) === "2026-08-29");
check("no transcripts means no complete day", firstCompleteDay(undefined) === null);

// --- streak ---------------------------------------------------------------
console.log("streak");
const now = at(2026, 10, 19, 21);
const fcd = "2026-08-29";
let s = streak([at(2026, 10, 17), at(2026, 10, 18), at(2026, 10, 19, 9)], now, fcd);
check("three consecutive days ending today", s.days === 3 && s.active_today && !s.capped, JSON.stringify(s));

s = streak([at(2026, 10, 17), at(2026, 10, 18)], now, fcd);
check("nothing yet today keeps yesterday's streak alive", s.days === 2 && !s.active_today, JSON.stringify(s));

s = streak([at(2026, 10, 16), at(2026, 10, 17)], now, fcd);
check("a fully missed day breaks it", s.days === 0, JSON.stringify(s));

s = streak([at(2026, 10, 18, 23, 59), at(2026, 10, 19, 0, 1)], now, fcd);
check("two minutes either side of midnight is two days", s.days === 2, JSON.stringify(s));

s = streak([at(2026, 10, 18), at(2026, 10, 19), at(2026, 10, 25)], now, fcd);
check("future timestamps are ignored", s.days === 2, JSON.stringify(s));

const longRun = Array.from({ length: 10 }, (_, i) => at(2026, 10, 10 + i));
s = streak(longRun, now, "2026-10-10");
check("a run reaching the first complete day is capped", s.days === 10 && s.capped, JSON.stringify(s));
s = streak(longRun, now, "2026-10-09");
check("a run that ends after a complete, empty day is not capped", s.days === 10 && !s.capped, JSON.stringify(s));
check("no activity at all is 0, not capped", streak([], now, fcd).days === 0 && !streak([], now, fcd).capped);

// --- top tool -------------------------------------------------------------
console.log("top tool");
const calls = [
  ...Array.from({ length: 5 }, () => ({ ts: at(2026, 10, 19), name: "Bash" })),
  ...Array.from({ length: 3 }, () => ({ ts: at(2026, 10, 15), name: "Edit" })),
  ...Array.from({ length: 9 }, () => ({ ts: at(2026, 10, 12), name: "Read" })), // 8 days back: outside
];
let t = topTool(calls, now, fcd);
check("only the last 7 local dates count", t.name === "Bash" && t.count === 5 && t.total === 8, JSON.stringify(t));

t = topTool([...calls, ...Array.from({ length: 9 }, () => ({ ts: at(2026, 10, 13, 0, 1), name: "Read" }))], now, fcd);
check("the 7th day back is inside the window", t.name === "Read" && t.count === 9, JSON.stringify(t));

t = topTool([{ ts: at(2026, 10, 19), name: "Write" }, { ts: at(2026, 10, 19), name: "Edit" }], now, fcd);
check("ties break alphabetically", t.name === "Edit", JSON.stringify(t));

t = topTool([], now, fcd);
check("no calls is insufficient, not a zero-count winner", t.status === "insufficient", JSON.stringify(t));

t = topTool(calls, now, "2026-10-16");
check("a window older than the record is flagged partial", t.partial === true, JSON.stringify(t));

check("mcp names shorten to the tool", shortToolName("mcp__ccd_turn__update_plan") === "update_plan");
check("plain names pass through", shortToolName("Bash") === "Bash");

// --- peak hour ------------------------------------------------------------
console.log("peak hour");
const replies = [
  ...Array.from({ length: 12 }, () => at(2026, 10, 18, 22, 10)),
  ...Array.from({ length: 10 }, () => at(2026, 10, 18, 9, 10)),
];
let ph = peakHour(replies, now, fcd);
check("busiest local hour wins", ph.status === "ok" && ph.hour === 22 && ph.count === 12, JSON.stringify(ph));

ph = peakHour(replies.slice(0, 19), now, fcd);
check("19 replies is below the minimum sample", ph.status === "insufficient" && ph.sample === 19, JSON.stringify(ph));
ph = peakHour(replies.slice(0, 20), now, fcd);
check("20 replies is enough", ph.status === "ok", JSON.stringify(ph));

ph = peakHour([...Array(10).fill(at(2026, 10, 18, 9)), ...Array(10).fill(at(2026, 10, 18, 22))], now, fcd);
check("ties go to the earlier hour", ph.hour === 9, JSON.stringify(ph));

// --- combined with Gemini ---------------------------------------------------
console.log("combined with gemini");
check("Gemini tool names group under the Claude tool", canonicalToolName("run_command") === "Bash" && canonicalToolName("read_file") === "Read" && canonicalToolName("edit_file") === "Edit" && canonicalToolName("write_file") === "Write");
check("Claude and unknown names pass through", canonicalToolName("Bash") === "Bash" && canonicalToolName("swarm") === "swarm" && canonicalToolName("toString") === "toString");
// Claude in window: Bash 5, Edit 3. Gemini adds Bash 2 (run_command), Edit 5.
t = topTool(calls, now, fcd, 7, { run_command: 2, edit_file: 5 });
check("Gemini calls add to the grouped tool", t.name === "Edit" && t.count === 8 && t.gemini_count === 5 && t.total === 15, JSON.stringify(t));
t = topTool([], now, fcd, 7, { run_command: 1 });
check("Gemini-only window still names a winner", t.status === "ok" && t.name === "Bash" && t.gemini_count === 1, JSON.stringify(t));
t = topTool(calls, now, fcd, 7, { run_command: -5, read_file: 2.5, edit_file: "9" });
check("malformed Gemini tallies are skipped, not coerced", t.name === "Bash" && t.total === 8, JSON.stringify(t));

const hours = new Array(24).fill(0);
hours[3] = 15;
ph = peakHour(replies, now, fcd, 14, 20, hours);
check("Gemini turns join the hourly histogram", ph.hour === 3 && ph.count === 15 && ph.sample === 37, JSON.stringify(ph));
ph = peakHour(replies.slice(0, 10), now, fcd, 14, 20, hours);
check("Gemini turns count toward the minimum sample", ph.status === "ok" && ph.sample === 25, JSON.stringify(ph));
ph = peakHour(replies, now, fcd, 14, 20, [1, 2, 3]);
check("a malformed histogram is ignored whole", ph.hour === 22 && ph.sample === 22, JSON.stringify(ph));

s = streak([at(2026, 10, 19)], now, fcd, { dates: ["2026-10-17", "2026-10-18"], firstCompleteDay: "2026-10-06" });
check("Gemini days bridge Claude gaps", s.days === 3 && s.active_today && !s.capped, JSON.stringify(s));
s = streak([], now, fcd, { dates: ["2026-10-18", "2026-10-25", "junk"], firstCompleteDay: "2026-10-06" });
check("Gemini-only streak; future and malformed dates ignored", s.days === 1 && !s.active_today, JSON.stringify(s));
s = streak(longRun, now, "2026-10-01", { dates: [], firstCompleteDay: "2026-10-11" });
check("a run stopping on a day Gemini never scanned is capped", s.days === 10 && s.capped, JSON.stringify(s));
s = streak(longRun, now, "2026-10-01", { dates: [], firstCompleteDay: "2026-10-09" });
check("a run stopping on a day Gemini did scan is not capped", s.days === 10 && !s.capped, JSON.stringify(s));

// --- Claude token windows ---------------------------------------------------
console.log("claude tokens");
const NOWT = at(2026, 10, 19, 12);
const rep = new Map([
  ["a", NOWT - 1 * H], // in 5h and 7d
  ["b", NOWT - 5 * H], // exactly 5h: rolled off (window is (now-5h, now])
  ["c", NOWT - 6 * 24 * H], // 7d only
  ["d", NOWT - 7 * 24 * H], // exactly 7d: rolled off
  ["e", NOWT + 60 * 1000], // future: excluded
  ["f", NOWT - 2 * H], // in 5h, no usage: incomplete
]);
const use = new Map([["a", [100, 10]], ["b", [200, 20]], ["c", [400, 40]], ["d", [800, 80]], ["e", [9999, 9]]]);
let tw = claudeTokenWindow(rep, use, NOWT, CLAUDE_WINDOW_5H_MS, "2026-09-01");
check("5h sums input + output of in-window replies only", tw.input_tokens === 100 && tw.output_tokens === 10 && tw.non_cache_tokens === 110 && tw.replies === 1, JSON.stringify(tw));
check("a reply with no usage is incomplete and flags partial, not zero", tw.incomplete === 1 && tw.partial === true, JSON.stringify(tw));
use.set("f", [1, 1]);
tw = claudeTokenWindow(rep, use, NOWT, CLAUDE_WINDOW_7D_MS, "2026-09-01");
check("7d includes the 5h boundary and 6d replies, not the 7d boundary", tw.non_cache_tokens === 110 + 220 + 440 + 2 && tw.replies === 4 && tw.partial === false, JSON.stringify(tw));
tw = claudeTokenWindow(rep, use, NOWT, CLAUDE_WINDOW_7D_MS, "2026-10-15");
check("a 7d window older than the transcript record is partial", tw.partial === true, JSON.stringify(tw));
check("no record at all is partial", claudeTokenWindow({}, {}, NOWT, CLAUDE_WINDOW_5H_MS, null).partial === true);
check("plain objects work like Maps", claudeTokenWindow({ a: NOWT - H }, { a: [3, 4] }, NOWT, CLAUDE_WINDOW_5H_MS, "2026-09-01").non_cache_tokens === 7);
check("usage takes the per-field max across a reply's lines", JSON.stringify(mergeUsage([10, 5], { input_tokens: 10, output_tokens: 7 })) === "[10,7]");
check("a malformed usage block keeps the previous figure", JSON.stringify(mergeUsage([10, 5], { input_tokens: "10", output_tokens: 7 })) === "[10,5]" && mergeUsage(undefined, {}) === null);

// --- scanner (real poller/stats.mjs against a fixture projects dir) ---------
console.log("scanner");
const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), "stats-check-"));
const projects = join(dir, "projects");
mkdirSync(join(projects, "a"), { recursive: true });
mkdirSync(join(projects, "b"));
const iso = new Date().toISOString();
const reply = (id, tools = [], model = "claude-opus-5-5", usage = undefined) =>
  JSON.stringify({
    type: "assistant",
    timestamp: iso,
    message: { id, model, usage, content: tools.map(([tid, name]) => ({ type: "tool_use", id: tid, name })) },
  });
const u = (input_tokens, output_tokens) => ({ input_tokens, output_tokens, cache_read_input_tokens: 5000, cache_creation_input_tokens: 700 });
writeFileSync(
  join(projects, "a", "s1.jsonl"),
  [
    reply("m1", [["t1", "Bash"]], undefined, u(10, 5)), // written mid-stream
    reply("m1", [], undefined, u(10, 7)), // same reply, second content block, final count
    reply("syn", [["t9", "Bash"]], "<synthetic>", u(9999, 9999)),
    "{not json",
    JSON.stringify({ type: "user", timestamp: iso, message: { content: "hi" } }),
  ].join("\n")
);
// A resumed session repeats m1/t1 in a second file.
writeFileSync(
  join(projects, "b", "s2.jsonl"),
  [reply("m1", [["t1", "Bash"]], undefined, u(10, 7)), reply("m2", [["t2", "Edit"]], undefined, u(100, 50))].join("\n")
);
// Backdate mtimes so the record counts as complete for every window; otherwise
// everything is `partial` from the coverage rule and the checks below are moot.
const old = new Date(Date.now() - 40 * 24 * H);
utimesSync(join(projects, "a", "s1.jsonl"), old, old);
utimesSync(join(projects, "b", "s2.jsonl"), old, old);
symlinkSync(join(projects, "a"), join(projects, "a-link")); // the Desktop-era alias shape
symlinkSync(join(projects, "a", "s1.jsonl"), join(projects, "b", "s1-link.jsonl"));

const runScan = (projectsDir) => {
  const r = spawnSync(process.execPath, [join(ROOT, "poller", "stats.mjs")], {
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECTS_DIR: projectsDir, CLAUDE_USAGE_CACHE: join(dir, "cache", "usage.json") },
  });
  return { code: r.status, stats: JSON.parse(readFileSync(join(dir, "cache", "stats.json"), "utf8")) };
};

let sc = runScan(projects);
check("symlinked dirs and files are skipped", sc.stats.scanned.files === 2, JSON.stringify(sc.stats.scanned));
check("a reply split over lines and repeated across files counts once", sc.stats.scanned.replies === 2, JSON.stringify(sc.stats.scanned));
check("tool calls dedupe on tool_use id; synthetic lines are skipped", sc.stats.scanned.tool_calls === 2, JSON.stringify(sc.stats.scanned));
check("a bad line is counted, not fatal", sc.stats.scanned.bad_lines === 1 && sc.code === 0, JSON.stringify(sc.stats.scanned));
check("a complete record is not partial", sc.stats.top_tool.partial === false && sc.stats.peak_hour.status === "insufficient" && sc.stats.streak.partial === undefined, JSON.stringify(sc.stats.top_tool));
check("active today gives a 1-day streak", sc.stats.streak.days === 1 && sc.stats.streak.active_today, JSON.stringify(sc.stats.streak));
const ct = sc.stats.claude_tokens;
check(
  "Claude 5h tokens: input + output, max per reply, once across files, synthetic skipped, cache excluded",
  ct?.w5h?.non_cache_tokens === 17 + 150 && ct.w5h.input_tokens === 110 && ct.w5h.replies === 2 && ct.w5h.partial === false,
  JSON.stringify(ct?.w5h)
);
check("Claude 7d tokens match 5h when all replies are recent", ct?.w7d?.non_cache_tokens === 167 && ct.w7d.window_ms === 7 * 24 * H, JSON.stringify(ct?.w7d));
check("no gemini block: stats are Claude-only", JSON.stringify(sc.stats.providers) === '["claude"]', JSON.stringify(sc.stats.providers));

// A file parsed earlier that turns unreadable keeps its last good parse.
chmodSync(join(projects, "b", "s2.jsonl"), 0o000);
utimesSync(join(projects, "b", "s2.jsonl"), new Date(old.getTime() + 1000), new Date(old.getTime() + 1000));
sc = runScan(projects);
check(
  "an unreadable file parsed before keeps its counts",
  sc.stats.scanned.replies === 2 && sc.stats.top_tool.partial === false && sc.stats.last_error !== null,
  JSON.stringify({ s: sc.stats.scanned, e: sc.stats.last_error })
);
chmodSync(join(projects, "b", "s2.jsonl"), 0o644);
utimesSync(join(projects, "b", "s2.jsonl"), old, old);

writeFileSync(join(projects, "b", "locked.jsonl"), reply("m3", [["t3", "Read"]]));
utimesSync(join(projects, "b", "locked.jsonl"), old, old);
chmodSync(join(projects, "b", "locked.jsonl"), 0o000);
sc = runScan(projects);
check(
  "an unreadable transcript with no earlier parse flags every stat partial",
  sc.stats.top_tool.partial === true && sc.stats.peak_hour.partial === true && sc.stats.streak.partial === true && sc.stats.last_error !== null,
  JSON.stringify({ t: sc.stats.top_tool, e: sc.stats.last_error })
);
chmodSync(join(projects, "b", "locked.jsonl"), 0o644);

// Gemini activity left in stats.json by gemini-stats.mjs joins the combined
// stats when fresh, and is ignored when its scanner has stopped.
const statsFile = join(dir, "cache", "stats.json");
const [todayKey, yesterdayKey] = recentDateKeys(Date.now(), 2);
const hist = new Array(24).fill(0);
hist[3] = 30;
const withGemini = (computedAt, partial = false) => {
  const prev = JSON.parse(readFileSync(statsFile, "utf8"));
  writeFileSync(
    statsFile,
    JSON.stringify({
      ...prev,
      gemini: {
        schema: 1,
        status: "ok",
        computed_at: new Date(computedAt).toISOString(),
        w5h: { non_cache_tokens: 42 },
        activity: {
          first_complete_day: recentDateKeys(Date.now(), 14)[13],
          active_dates: [yesterdayKey, todayKey],
          tool_counts_7d: { run_command: 3, edit_file: 1, swarm: 1 },
          tool_calls_7d: 5,
          hour_counts_14d: hist,
          replies_14d: 30,
          partial,
        },
      },
    })
  );
};
withGemini(Date.now());
sc = runScan(projects);
check("fresh gemini activity: providers list both", JSON.stringify(sc.stats.providers) === '["claude","gemini"]', JSON.stringify(sc.stats.providers));
check("combined streak counts a Gemini-only day", sc.stats.streak.days === 2 && sc.stats.streak.active_today, JSON.stringify(sc.stats.streak));
check(
  "combined top tool groups run_command with Bash",
  sc.stats.top_tool.name === "Bash" && sc.stats.top_tool.count === 4 && sc.stats.top_tool.gemini_count === 3 && sc.stats.top_tool.total === 8,
  JSON.stringify(sc.stats.top_tool)
);
check("combined peak hour uses Gemini turns", sc.stats.peak_hour.status === "ok" && sc.stats.peak_hour.hour === 3 && sc.stats.peak_hour.sample === 33, JSON.stringify(sc.stats.peak_hour));
check("Claude tokens never include Gemini", sc.stats.claude_tokens.w5h.non_cache_tokens === 167 + 0 && sc.stats.gemini?.w5h?.non_cache_tokens === 42, JSON.stringify(sc.stats.claude_tokens.w5h));
withGemini(Date.now(), true);
sc = runScan(projects);
check("a partial Gemini scan flags the combined stats partial", sc.stats.top_tool.partial === true && sc.stats.streak.partial === true, JSON.stringify(sc.stats.top_tool));
withGemini(Date.now() - 2 * H);
sc = runScan(projects);
check("stale gemini activity is ignored, block kept", JSON.stringify(sc.stats.providers) === '["claude"]' && sc.stats.streak.days === 1 && sc.stats.gemini?.status === "ok", JSON.stringify(sc.stats.providers));

sc = runScan(join(dir, "does-not-exist"));
check(
  "a failed scan keeps the previous stats and records the error",
  sc.code === 1 && sc.stats.streak.days === 1 && /stats scan failed/.test(sc.stats.last_error ?? ""),
  JSON.stringify({ code: sc.code, err: sc.stats.last_error })
);
rmSync(dir, { recursive: true, force: true });

// --- incremental tailing (Claude transcripts) --------------------------------
// A live transcript is read from the last newline onward, never re-read whole;
// the result must equal a full parse, with the same dedupe and bad-line count.
console.log("tail");
const lineA = [reply("r1", [["k1", "Bash"]], undefined, u(10, 5)), "{oops"];
const lineB = [reply("r1", [], undefined, u(10, 9)), reply("r2", [["k2", "Edit"]], undefined, u(1, 1))];
// Sorted-key JSON, so the comparison is about content, not insertion order.
const canon = (x) => JSON.stringify(x, (_, v) => (v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v));
check(
  "mergeTranscriptParts(parse(a), parse(b)) equals parse(a + b): later ts wins, usage max, bad lines add",
  canon(mergeTranscriptParts(parseTranscript(`${lineA.join("\n")}\n`), parseTranscript(lineB.join("\n")))) === canon(parseTranscript([...lineA, ...lineB].join("\n")))
);

const tdir = mkdtempSync(join(tmpdir(), "tail-check-"));
const tproj = join(tdir, "projects", "p");
mkdirSync(tproj, { recursive: true });
const tcache = join(tdir, "cache");
const tfile = join(tproj, "live.jsonl");
const tindex = join(tcache, "stats-index.json");
const scanT = () => {
  const r = spawnSync(process.execPath, [join(ROOT, "poller", "stats.mjs")], {
    encoding: "utf8",
    env: { ...process.env, CLAUDE_PROJECTS_DIR: join(tdir, "projects"), CLAUDE_USAGE_CACHE: join(tcache, "usage.json") },
  });
  return { code: r.status, s: JSON.parse(readFileSync(join(tcache, "stats.json"), "utf8")) };
};
const tEntry = () => JSON.parse(readFileSync(tindex, "utf8")).files[tfile];
const tSameAsFull = () => canon(effective(tEntry(), TRANSCRIPT_CODEC)) === canon(parseTranscript(readFileSync(tfile, "utf8")));

writeFileSync(tfile, `${reply("r1", [["k1", "Bash"]], undefined, u(10, 5))}\n`);
let ts = scanT();
check("tail: first scan parses the file whole", ts.s.scanned.reparsed === 1 && ts.s.scanned.tailed === 0 && ts.s.claude_tokens.w5h.non_cache_tokens === 15, JSON.stringify(ts.s.scanned));
appendFileSync(tfile, `${reply("r1", [], undefined, u(10, 9))}\n${reply("r2", [["k2", "Edit"]], undefined, u(100, 50))}\n`);
ts = scanT();
check(
  "tail: appended lines are tailed; a reply continued across the seam counts once at its max",
  ts.s.scanned.tailed === 1 && ts.s.scanned.reparsed === 0 && ts.s.scanned.replies === 2 && ts.s.scanned.tool_calls === 2 && ts.s.claude_tokens.w5h.non_cache_tokens === 19 + 150,
  JSON.stringify({ s: ts.s.scanned, t: ts.s.claude_tokens.w5h })
);
const r3 = reply("r3", [["k3", "Read"]], undefined, u(1000, 1));
appendFileSync(tfile, r3.slice(0, 50));
ts = scanT();
check("tail: a half-written line is counted bad, not summed", ts.s.scanned.tailed === 1 && ts.s.scanned.bad_lines === 1 && ts.s.scanned.replies === 2, JSON.stringify(ts.s.scanned));
check("tail: entry with a pending fragment equals a full parse", tSameAsFull());
appendFileSync(tfile, `${r3.slice(50)}\n`);
ts = scanT();
check(
  "tail: once completed it is parsed from its start, counted once, bad line gone",
  ts.s.scanned.tailed === 1 && ts.s.scanned.bad_lines === 0 && ts.s.scanned.replies === 3 && ts.s.claude_tokens.w5h.non_cache_tokens === 169 + 1001,
  JSON.stringify(ts.s.scanned)
);
check("tail: entry equals a full parse; offset at end of file", tSameAsFull() && tEntry().offset === statSync(tfile).size && tEntry().tail === null);
const longAgo = new Date(Date.now() - 24 * H);
utimesSync(tindex, longAgo, longAgo);
const statsBefore = ts.s.computed_at;
ts = scanT();
check(
  "tail: nothing changed -> nothing read, index not rewritten, stats.json still refreshed",
  ts.s.scanned.tailed === 0 && ts.s.scanned.reparsed === 0 && statSync(tindex).mtimeMs === longAgo.getTime() && ts.s.computed_at !== statsBefore,
  JSON.stringify(ts.s.scanned)
);
const tBefore = statSync(tfile);
writeFileSync(tfile, `${["x1", "x2", "x3", "x4", "x5"].map((id) => reply(id, [], undefined, u(2, 2))).join("\n")}\n`); // same inode, larger
ts = scanT();
check(
  "tail: rewritten in place under the same inode -> full parse, old replies gone",
  statSync(tfile).ino === tBefore.ino && statSync(tfile).size > tBefore.size && ts.s.scanned.reparsed === 1 && ts.s.scanned.replies === 5 && ts.s.claude_tokens.w5h.non_cache_tokens === 20,
  JSON.stringify(ts.s.scanned)
);
writeFileSync(tfile, `${reply("y1", [], undefined, u(3, 3))}\n`);
ts = scanT();
check("tail: truncated -> full parse", ts.s.scanned.reparsed === 1 && ts.s.scanned.replies === 1 && ts.s.claude_tokens.w5h.non_cache_tokens === 6, JSON.stringify(ts.s.scanned));
const inoOld = statSync(tfile).ino;
writeFileSync(`${tfile}.new`, `${[reply("z1", [], undefined, u(4, 4)), reply("z2", [], undefined, u(4, 4))].join("\n")}\n`);
renameSync(`${tfile}.new`, tfile);
ts = scanT();
check("tail: rotated (new inode, grew) -> full parse", statSync(tfile).ino !== inoOld && ts.s.scanned.reparsed === 1 && ts.s.scanned.tailed === 0 && ts.s.claude_tokens.w5h.non_cache_tokens === 16, JSON.stringify(ts.s.scanned));
check("tail: every scan exited 0", ts.code === 0);
rmSync(tdir, { recursive: true, force: true });

// --- tool bubble wiring ------------------------------------------------------
// Every icon the widget can ask for must exist in the generated TOOLS block,
// or <ToolBubble> silently renders nothing for that tool.
console.log("tool bubbles");
const widgetSrc = readFileSync(join(ROOT, "widget", "claude-usage.jsx"), "utf8");
const block = (start) => widgetSrc.slice(widgetSrc.indexOf(start), widgetSrc.indexOf("};", widgetSrc.indexOf(start)));
const iconKeys = new Set([...block("const TOOL_ICONS = {").matchAll(/^  (\w+): \{ w:/gm)].map((m) => m[1]));
const wanted = new Set([...block("const TOOL_ICON_FOR = {").matchAll(/: "(\w+)"/g)].map((m) => m[1]));
check("the fallback bubble exists", iconKeys.has("other"), [...iconKeys].join());
const missing = [...wanted].filter((k) => !iconKeys.has(k));
check("every mapped tool has bubble art", wanted.size > 0 && missing.length === 0, `missing: ${missing.join()}`);
const unused = [...iconKeys].filter((k) => k !== "other" && !wanted.has(k));
check("no bubble art is unreachable", unused.length === 0, `unused: ${unused.join()}`);
const mappedNames = new Set([...block("const TOOL_ICON_FOR = {").matchAll(/^  (\w+): "/gm)].map((m) => m[1]));
const unmappedAliases = [...new Set(Object.values(GEMINI_TOOL_ALIASES))].filter((n) => !mappedNames.has(n));
check("every Gemini alias lands on a tool with its own bubble", mappedNames.size > 0 && unmappedAliases.length === 0, `unmapped: ${unmappedAliases.join()}`);

const propgenSrc = readFileSync(join(ROOT, "tools", "propgen.mjs"), "utf8");
const artStart = propgenSrc.indexOf("const TOOL_ICON_ART = {");
const artKeys = new Set(
  [...propgenSrc.slice(artStart, propgenSrc.indexOf("\n};", artStart)).matchAll(/^  (\w+): \[/gm)].map((m) => m[1])
);
check(
  "TOOLS block keys match propgen's TOOL_ICON_ART (art changes need a propgen re-run)",
  artKeys.size === iconKeys.size && [...artKeys].every((k) => iconKeys.has(k)),
  `art: ${[...artKeys]} block: ${[...iconKeys]}`
);

// Stage bounds: the bubble rides the actor, so its far corner at the actor's
// furthest translateX must stay inside the 350px stage, and its top inside
// the 92px-tall stage (actor box top sits at 92 - 19 - 56 = 17).
const px = (re) => Number(widgetSrc.match(re)?.[1]);
const bubbleLeft = px(/\.cw-bubble \{[^}]*left: (-?\d+)px/);
const bubbleTop = px(/\.cw-bubble \{[^}]*top: (-?\d+)px/);
// The character's walks only: cw-<activity>-move, never the cat's cw-cat-*.
// Each block runs from its header to the first "}" alone on a line.
const moveBlocks = [...widgetSrc.matchAll(/@keyframes cw-(?!cat-)\w+-move \{\n([\s\S]*?)\n\}/g)].map((m) => m[1]);
const maxX = Math.max(...moveBlocks.flatMap((b) => [...b.matchAll(/translateX\((-?\d+)px\)/g)].map((m) => Number(m[1]))));
const bubbleArt = [...block("const TOOL_ICONS = {").matchAll(/\{ w: (\d+), h: (\d+)/g)].map((m) => [Number(m[1]), Number(m[2])]);
const bw = Math.max(...bubbleArt.map((d) => d[0]));
check(
  "bounds inputs were all found (a missed regex must fail, not pass)",
  [bubbleLeft, bubbleTop, maxX, bw].every(Number.isFinite) && moveBlocks.length >= 4,
  JSON.stringify({ bubbleLeft, bubbleTop, maxX, bw, moveBlocks: moveBlocks.length })
);
check("bubble stays inside the stage on the right", maxX + bubbleLeft + bw <= 350, `${maxX}+${bubbleLeft}+${bw}`);
check("bubble stays inside the stage at the top", 17 + bubbleTop >= 0, `top ${17 + bubbleTop}`);

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall stats rules hold");
process.exit(failed ? 1 : 0);
