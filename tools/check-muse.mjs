#!/usr/bin/env node
// Muse section checks: config toggle (muse.enabled default true, no secret
// leakage), schema-1 cache/muse-usage.json validation, read-only fallback to
// cache/muse-usage.last-good.json, 2h staleness / 5m future-skew / 15m reset-
// grace boundaries, legible no-sync placeholder when enabled, enabled=false
// hiding everything, CSS geometry, and live command output. Reads the real
// widget source so it cannot drift.
//
//   node tools/check-muse.mjs

import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(join(ROOT, "widget", "claude-usage.jsx"), "utf8");

let failures = 0;
const check = (ok, msg, detail) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${msg}${!ok && detail ? ` (${detail})` : ""}`);
  if (!ok) failures += 1;
};

/** Source of a top-level declaration, from its first line to `end`. */
function topLevel(startsWith, end) {
  const i = src.indexOf(startsWith);
  if (i < 0) throw new Error(`not found in widget: ${startsWith}`);
  const j = src.indexOf(end, i);
  if (j < 0) throw new Error(`no end ${JSON.stringify(end)} after: ${startsWith}`);
  return src.slice(i, j + end.length);
}

// ---- museEnabledFor --------------------------------------------------------
const museEnabledFor = new Function(`${topLevel("function museEnabledFor(", "\n}")}; return museEnabledFor;`)();
for (const [input, want] of [
  ["true\n", true],
  ["false\n", false],
  ["\nfalse\n", false],
  ["", true],
  [undefined, true],
  ["something else", true],
]) {
  check(museEnabledFor(input) === want, `museEnabledFor(${JSON.stringify(input)}) === ${want}`);
}

// ---- parseMuseUsage --------------------------------------------------------
const parseMuseUsage = new Function(
  `${topLevel("function museWindow(", "\n}")}\n${topLevel("function parseMuseUsage(", "\n}")}; return parseMuseUsage;`,
)();

const VALID = {
  schema: 1,
  computed_at: "2026-12-30T14:35:21Z",
  source: "muse-vm",
  weekly: { pct: 12, basis: "free weekly limit", resets_at: "2026-12-31T20:04:00-05:00" },
  additional_tokens: { pct_used: 0, left: 2000000000 },
  w5h: { input_tokens: 29972178, output_tokens: 67729, total_tokens: 30039907, window_ms: 18000000 },
  w24h: { input_tokens: 127486120, output_tokens: 372554, total_tokens: 127858674, window_ms: 86400000 },
  w7d: { input_tokens: 279569430, output_tokens: 625200, total_tokens: 280194630, window_ms: 604800000 },
  lifetime: { input_tokens: 746494155, output_tokens: 2716563, total_tokens: 749210718 },
};

const parsed = parseMuseUsage(JSON.stringify(VALID));
check(parsed !== null, "valid schema-1 payload parses");
check(parsed?.weekly?.pct === 12 && parsed?.weekly?.resets_at === "2026-12-31T20:04:00-05:00", "weekly pct and resets_at preserved");
check(parsed?.w5h?.total_tokens === 30039907 && parsed?.w7d?.total_tokens === 280194630, "w5h and w7d total_tokens preserved");

// Rule 1 (null vs zero): real 0% and 0 tokens stay 0, never null/hidden.
const zero = parseMuseUsage(
  JSON.stringify({
    ...VALID,
    weekly: { pct: 0, basis: "free weekly limit", resets_at: null },
    w5h: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    w7d: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  }),
);
check(zero !== null && zero.weekly.pct === 0, "0% weekly allowance stays 0 (not treated as missing)");
check(zero?.w5h?.total_tokens === 0 && zero?.w7d?.total_tokens === 0, "0 tokens stay 0 (not coerced to null)");

// Missing window becomes null, never 0.
const partial = parseMuseUsage(JSON.stringify({ ...VALID, w5h: null, w7d: { input_tokens: 5 } }));
check(partial !== null && partial.w5h === null && partial.w7d === null, "missing/incomplete token window becomes null, not 0");

// Invalid payloads all return null (graceful hide, never throw).
const invalidCases = [
  ["missing (null literal)", "null\n"],
  ["empty string", ""],
  ["undefined", undefined],
  ["malformed JSON", "{broken"],
  ["array instead of object", "[]"],
  ["wrong schema version", JSON.stringify({ ...VALID, schema: 2 })],
  ["missing schema", JSON.stringify({ ...VALID, schema: undefined })],
  ["missing computed_at", JSON.stringify({ ...VALID, computed_at: null })],
  ["invalid computed_at", JSON.stringify({ ...VALID, computed_at: "not-a-date" })],
  ["missing weekly", JSON.stringify({ ...VALID, weekly: null })],
  ["null weekly.pct", JSON.stringify({ ...VALID, weekly: { pct: null } })],
  ["string weekly.pct", JSON.stringify({ ...VALID, weekly: { pct: "12" } })],
  ["negative weekly.pct", JSON.stringify({ ...VALID, weekly: { pct: -1 } })],
];
for (const [name, input] of invalidCases) {
  check(parseMuseUsage(input) === null, `rejects invalid payload (${name}) -> null`);
}

// ---- museStale / museFutureSkew / museResetPassed / museDisplayState -------
const museHelpers = new Function(
  [
    topLevel("function fmtTokens(", "\n}"),
    topLevel("function fmtHour(", "\n}"),
    topLevel("function fmtWhen(", "\n}"),
    topLevel("const MUSE_STALE_MINUTES", ";\n"),
    topLevel("const MUSE_FUTURE_SKEW_MINUTES", ";\n"),
    topLevel("const MUSE_RESET_GRACE_MINUTES", ";\n"),
    topLevel("function museWindow(", "\n}"),
    topLevel("function parseMuseUsage(", "\n}"),
    topLevel("function selectMuseFeed(", "\n}"),
    topLevel("function museAgeMinutes(", "\n}"),
    topLevel("function museFutureSkew(", "\n}"),
    topLevel("function museStale(", "\n}"),
    topLevel("function museResetPassed(", "\n}"),
    topLevel("function fmtMuseDuration(", "\n}"),
    topLevel("function fmtMuseAgo(", "\n}"),
    topLevel("function fmtMuseReset(", "\n}"),
    topLevel("function museDisplayState(", "\n}"),
    topLevel("function museRowTitle(", "\n}"),
  ].join("\n") +
    "\nreturn { selectMuseFeed, museFutureSkew, museStale, museResetPassed, fmtMuseAgo, fmtMuseReset, museDisplayState, museRowTitle };",
)();
const {
  selectMuseFeed,
  museFutureSkew,
  museStale,
  museResetPassed,
  fmtMuseAgo,
  museDisplayState,
  museRowTitle,
} = museHelpers;

const NOW = Date.parse("2026-12-30T16:35:21Z");
const minsAgo = (m) => ({ computed_at: new Date(NOW - m * 60000).toISOString() });
const makeMuse = ({ ageMin = 5, resetOffsetMin = 360, pct = 12, totalTokens = 280194630 } = {}) => ({
  ...parsed,
  computed_at: new Date(NOW - ageMin * 60000).toISOString(),
  weekly: {
    pct,
    basis: "free weekly limit",
    resets_at: resetOffsetMin === null ? null : new Date(NOW + resetOffsetMin * 60000).toISOString(),
  },
  w7d: totalTokens === null ? null : { input_tokens: totalTokens, output_tokens: 0, total_tokens: totalTokens },
});

// 2h staleness boundary + 5m future-skew boundary
check(museStale(minsAgo(0), NOW) === false, "fresh (0m) is not stale");
check(museStale(minsAgo(119), NOW) === false, "119m old is not stale");
check(museStale(minsAgo(120), NOW) === false, "exact 2h (120m) boundary is not stale");
check(museStale({ computed_at: new Date(NOW - 120 * 60000 - 1).toISOString() }, NOW) === true, "1ms past 2h is stale");
check(museStale(minsAgo(180), NOW) === true, "3h old is stale");
check(museStale(minsAgo(-2), NOW) === false, "2m clock skew ahead is not stale");
check(museStale(minsAgo(-5), NOW) === false, "exact 5m future boundary is not stale");
check(museFutureSkew(minsAgo(-5), NOW) === false, "exact 5m future boundary is not future-skewed");
check(
  museFutureSkew({ computed_at: new Date(NOW + 5 * 60000 + 1).toISOString() }, NOW) === true,
  "1ms past 5m future is future-skewed",
);
check(
  museStale({ computed_at: new Date(NOW + 5 * 60000 + 1).toISOString() }, NOW) === true,
  "1ms past 5m future is treated as stale",
);
check(museStale({ computed_at: "bad" }, NOW) === true, "invalid computed_at is stale");

// 15m reset grace boundary
check(museResetPassed(makeMuse({ resetOffsetMin: 1 }), NOW) === false, "future resets_at is not reset_passed");
check(museResetPassed(makeMuse({ resetOffsetMin: 0 }), NOW) === false, "exact reset instant is within 15m grace");
check(museResetPassed(makeMuse({ resetOffsetMin: -14 }), NOW) === false, "14m past reset is within 15m grace");
check(museResetPassed(makeMuse({ resetOffsetMin: -15 }), NOW) === false, "exact 15m past reset is within grace");
check(
  museResetPassed(
    { ...parsed, weekly: { ...parsed.weekly, resets_at: new Date(NOW - 15 * 60000 - 1).toISOString() } },
    NOW,
  ) === true,
  "1ms past 15m after reset is reset_passed",
);
check(museResetPassed(makeMuse({ resetOffsetMin: null }), NOW) === false, "null resets_at is not reset_passed");
check(
  museResetPassed({ ...parsed, weekly: { ...parsed.weekly, resets_at: "not-a-date" } }, NOW) === false,
  "unparseable resets_at is not reset_passed",
);

// State: valid + fresh (unchanged)
const stFresh = museDisplayState(makeMuse({ ageMin: 10, resetOffsetMin: 180 }), { now: NOW });
check(
  stFresh.kind === "fresh" && stFresh.stale === false && stFresh.chip === null && stFresh.meta === "resets in 3h 0m · synced 10m ago",
  `valid+fresh rendering unchanged (got ${JSON.stringify(stFresh)})`,
);

// State: within 15m reset grace stays "resetting now" (not reset_passed)
const stGrace = museDisplayState(makeMuse({ ageMin: 2, resetOffsetMin: -15 }), { now: NOW });
check(
  stGrace.kind === "fresh" && stGrace.chip === null && stGrace.resetPassed === false && stGrace.meta === "resetting now · synced 2m ago",
  `15m reset grace keeps "resetting now" (got ${JSON.stringify(stGrace)})`,
);

// State: valid + stale >120m (unchanged)
const stStale = museDisplayState(makeMuse({ ageMin: 180, resetOffsetMin: 180 }), { now: NOW });
check(
  stStale.kind === "stale" && stStale.stale === true && stStale.chip === "stale" && stStale.meta === "3h ago · resets in 3h 0m",
  `valid+stale rendering unchanged (got ${JSON.stringify(stStale)})`,
);

// State (a): missing/corrupt/schema-invalid primary (no fallback) -> legible no-sync placeholder
const stNoSync = museDisplayState(null, { now: NOW });
const tipNoSync = museRowTitle(null, stNoSync, NOW);
check(
  stNoSync.kind === "no_sync" &&
    stNoSync.stale === true &&
    stNoSync.chip === "no sync" &&
    stNoSync.meta === "feed missing or invalid" &&
    stNoSync.pct === null &&
    stNoSync.tok7d === null,
  `state (a) no_sync placeholder fields match spec (got ${JSON.stringify(stNoSync)})`,
);
check(
  tipNoSync.includes("cache/muse-usage.json") && tipNoSync.toLowerCase().includes("externally"),
  "state (a) tooltip names cache/muse-usage.json and that Muse writes it externally",
);

// State (b): resets_at >15m in past -> chip "reset passed", pct dimmed, meta "reset was <ago> · synced <ago>"
const mResetPassed = makeMuse({ ageMin: 3, resetOffsetMin: -25 });
const stReset = museDisplayState(mResetPassed, { now: NOW });
const tipReset = museRowTitle(mResetPassed, stReset, NOW);
check(
  stReset.kind === "reset_passed" &&
    stReset.resetPassed === true &&
    stReset.stale === false &&
    stReset.chip === "reset passed" &&
    stReset.meta === "reset was 25m ago · synced 3m ago",
  `state (b) fresh+reset_passed renders chip & honest meta (got ${JSON.stringify(stReset)})`,
);
check(
  !stReset.meta.includes("resetting now") && tipReset.includes("Reset passed:"),
  "state (b) never shows 'resetting now' and explains reset passed in tooltip",
);
const stResetStale = museDisplayState(makeMuse({ ageMin: 180, resetOffsetMin: -90 }), { now: NOW });
check(
  stResetStale.kind === "reset_passed" &&
    stResetStale.resetPassed === true &&
    stResetStale.stale === true &&
    stResetStale.chip === "reset passed" &&
    stResetStale.meta === "reset was 1h ago · synced 3h ago",
  `state (b) stale+reset_passed dims row and avoids 'resetting now' (got ${JSON.stringify(stResetStale)})`,
);

// State (c): computed_at >5m in future -> stale, chip "clock?", honest sync age (no "just now")
const mFutureBoundary = { ...parsed, computed_at: new Date(NOW + 5 * 60000 + 1).toISOString(), weekly: { ...parsed.weekly, resets_at: new Date(NOW + 180 * 60000).toISOString() } };
const stClockEdge = museDisplayState(mFutureBoundary, { now: NOW });
check(
  stClockEdge.kind === "clock" &&
    stClockEdge.stale === true &&
    stClockEdge.futureSkew === true &&
    stClockEdge.chip === "clock?" &&
    stClockEdge.meta.includes("5m ahead") &&
    !stClockEdge.meta.includes("just now"),
  `state (c) 1ms past 5m future triggers clock? with honest age (got ${JSON.stringify(stClockEdge)})`,
);
const mFuture12 = makeMuse({ ageMin: -12, resetOffsetMin: 180 });
const stClock12 = museDisplayState(mFuture12, { now: NOW });
const tipClock12 = museRowTitle(mFuture12, stClock12, NOW);
check(
  stClock12.kind === "clock" &&
    stClock12.stale === true &&
    stClock12.chip === "clock?" &&
    stClock12.meta === "synced 12m ahead · resets in 3h 0m" &&
    !stClock12.meta.includes("just now"),
  `state (c) 12m future shows 'synced 12m ahead' without 'just now' (got ${JSON.stringify(stClock12)})`,
);
check(
  fmtMuseAgo(new Date(NOW + 125 * 60000).toISOString(), NOW) === "2h ahead" &&
    tipClock12.includes("Clock skew:") &&
    !tipClock12.includes("just now"),
  "state (c) fmtMuseAgo reports hours ahead and tooltip notes clock skew",
);

// State (d): primary invalid + valid last-good fallback -> stale, chip "stale", tooltip notes fallback
const selPrimary = selectMuseFeed(JSON.stringify(VALID), JSON.stringify({ ...VALID, weekly: { ...VALID.weekly, pct: 99 } }));
check(selPrimary.fallback === false && selPrimary.muse?.weekly?.pct === 12, "valid primary wins over fallback");
const selFallback = selectMuseFeed("{broken", JSON.stringify(VALID));
check(selFallback.fallback === true && selFallback.muse?.weekly?.pct === 12, "invalid primary falls back to valid last-good");
const selNone = selectMuseFeed("null", "{broken");
check(selNone.fallback === false && selNone.muse === null, "invalid primary + invalid fallback -> null");

const mFallback = makeMuse({ ageMin: 10, resetOffsetMin: 180 });
const stFallback = museDisplayState(mFallback, { fallback: true, now: NOW });
const tipFallback = museRowTitle(mFallback, stFallback, NOW);
check(
  stFallback.kind === "fallback" &&
    stFallback.fallback === true &&
    stFallback.stale === true &&
    stFallback.chip === "stale" &&
    stFallback.meta === "10m ago · resets in 3h 0m",
  `state (d) fallback always renders stale with chip 'stale' (got ${JSON.stringify(stFallback)})`,
);
check(
  tipFallback.includes("Fallback:") && tipFallback.includes("cache/muse-usage.last-good.json"),
  "state (d) tooltip notes fallback and cache/muse-usage.last-good.json",
);

// ---- command execution with fixture project dirs ---------------------------
const consts = [
  "const STATS_SEPARATOR",
  "const POWER_SEPARATOR",
  "const POLLER_SEPARATOR",
  "const POLLER_LABEL",
  "const MUSE_CFG_SEPARATOR",
  "const MUSE_SEPARATOR",
]
  .map((s) => topLevel(s, ";\n"))
  .join("\n");
const commandDecl = topLevel("export const command =", ";\n").replace("export const command =", "const command =");
const buildCommand = (projectDir) =>
  new Function(`const PROJECT = ${JSON.stringify(projectDir)};\n${consts}\n${commandDecl}\nreturn command;`)();
const MUSE_CFG_SEPARATOR = new Function(`${consts}; return MUSE_CFG_SEPARATOR;`)();
const MUSE_SEPARATOR = new Function(`${consts}; return MUSE_SEPARATOR;`)();

const splitMuse = (stdout) => {
  const afterCfg = stdout.split(MUSE_CFG_SEPARATOR)[1] ?? "";
  const parts = afterCfg.split(MUSE_SEPARATOR);
  const cfgRaw = parts[0] ?? "";
  const museRaw = parts.length > 2 ? parts.slice(1, -1).join(MUSE_SEPARATOR) : (parts[1] ?? "");
  const fallbackRaw = parts.length > 2 ? (parts[parts.length - 1] ?? "") : "";
  return { cfgRaw, museRaw, fallbackRaw };
};

const tmp = mkdtempSync(join(tmpdir(), "cw-muse-"));
try {
  mkdirSync(join(tmp, "config"), { recursive: true });
  mkdirSync(join(tmp, "cache"), { recursive: true });

  // 1. No config.json, no muse-usage.json -> enabled true (default), muse null, last-good never created
  let res = spawnSync("/bin/sh", ["-c", buildCommand(tmp)], { encoding: "utf8" });
  check(res.status === 0, "command exits 0 when config and muse-usage are absent");
  let seg = splitMuse(res.stdout);
  check(museEnabledFor(seg.cfgRaw) === true, "default muse.enabled is true when config.json absent");
  check(parseMuseUsage(seg.museRaw) === null, "missing muse-usage.json parses to null");
  check(!existsSync(join(tmp, "cache", "muse-usage.last-good.json")), "command never creates cache/muse-usage.last-good.json");

  // 2. muse.enabled = false with dummy cookie + valid muse-usage.json -> disabled, zero secret leak
  const SENTINEL = "DUMMY-COOKIE-SENTINEL-DO-NOT-LEAK";
  writeFileSync(
    join(tmp, "config", "config.json"),
    JSON.stringify({ sessionCookie: SENTINEL, muse: { enabled: false } }),
  );
  writeFileSync(join(tmp, "cache", "muse-usage.json"), JSON.stringify(VALID));
  res = spawnSync("/bin/sh", ["-c", buildCommand(tmp)], { encoding: "utf8" });
  check(res.status === 0, "command exits 0 with muse.enabled=false");
  seg = splitMuse(res.stdout);
  check(museEnabledFor(seg.cfgRaw) === false, "config muse.enabled=false disables Muse section");
  check(!res.stdout.includes(SENTINEL) && !res.stdout.includes("sessionCookie"), "config.json secrets never leak to command stdout");

  // 3. muse.enabled omitted + valid muse-usage.json -> enabled true, payload parses
  writeFileSync(join(tmp, "config", "config.json"), JSON.stringify({ sessionCookie: SENTINEL }));
  res = spawnSync("/bin/sh", ["-c", buildCommand(tmp)], { encoding: "utf8" });
  seg = splitMuse(res.stdout);
  check(museEnabledFor(seg.cfgRaw) === true, "omitted muse.enabled defaults to true");
  const fromCmd = parseMuseUsage(seg.museRaw);
  check(fromCmd?.weekly?.pct === 12 && fromCmd?.w5h?.total_tokens === 30039907, "valid muse-usage.json flows intact through command");

  // 4. Corrupt muse-usage.json without fallback -> command exits 0, selectMuseFeed returns null (renders no-sync placeholder)
  writeFileSync(join(tmp, "cache", "muse-usage.json"), "{not json");
  res = spawnSync("/bin/sh", ["-c", buildCommand(tmp)], { encoding: "utf8" });
  seg = splitMuse(res.stdout);
  const corruptNoFb = selectMuseFeed(seg.museRaw, seg.fallbackRaw);
  check(res.status === 0 && corruptNoFb.muse === null && corruptNoFb.fallback === false, "corrupt muse-usage.json without fallback degrades to null (no-sync)");

  // 5. Corrupt muse-usage.json WITH valid muse-usage.last-good.json -> read-only fallback succeeds
  writeFileSync(join(tmp, "cache", "muse-usage.last-good.json"), JSON.stringify({ ...VALID, weekly: { ...VALID.weekly, pct: 37 } }));
  res = spawnSync("/bin/sh", ["-c", buildCommand(tmp)], { encoding: "utf8" });
  seg = splitMuse(res.stdout);
  const corruptWithFb = selectMuseFeed(seg.museRaw, seg.fallbackRaw);
  check(
    res.status === 0 && corruptWithFb.fallback === true && corruptWithFb.muse?.weekly?.pct === 37,
    "corrupt primary + valid muse-usage.last-good.json flows read-only fallback through command",
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// ---- Live checkout command + live cache/muse-usage.json --------------------
const live = spawnSync("/bin/sh", ["-c", buildCommand(ROOT)], { encoding: "utf8" });
check(live.status === 0, `live command exits 0 (got ${live.status})`);
const liveSeg = splitMuse(live.stdout);
const liveMuse = parseMuseUsage(liveSeg.museRaw);
check(liveMuse !== null, "live cache/muse-usage.json parses cleanly through command");
check(
  !live.stdout.includes("sessionKey=") && !live.stdout.includes("sessionCookie"),
  "live command stdout contains no session cookie",
);

// ---- Render wiring, config.example.json, CSS geometry ----------------------
const example = JSON.parse(readFileSync(join(ROOT, "config", "config.example.json"), "utf8"));
check(example?.muse?.enabled === true, "config/config.example.json documents muse.enabled default true");

const museTitleBlock = src.slice(src.indexOf("function museRowTitle"), src.indexOf("function MuseSection"));
const museBlock = src.slice(src.indexOf("function MuseSection"), src.indexOf("function levelFor"));
check(
  museBlock.includes("if (!enabled) return null;") &&
    !museBlock.includes("if (!enabled || !muse) return null;") &&
    museBlock.indexOf("if (!enabled) return null;") < museBlock.indexOf("museDisplayState("),
  "enabled=false hides everything including placeholder and fallback; enabled+missing renders placeholder",
);
check(
  (museBlock.match(/className="cw-muse-top"/g) || []).length === 1 &&
    (museBlock.match(/className="cw-track"/g) || []).length === 1 &&
    !museBlock.includes("state.pct !== null && (") &&
    museBlock.includes('<div className="cw-track">'),
  "placeholder row keeps exact .cw-muse-top + .cw-track structure so section height equals normal 33px",
);
check(src.includes("const showMuse = museEnabled;"), 'footer keeps "Gemini + Muse" whenever muse.enabled !== false, hides when false');
check(!museBlock.includes(">est<") && !museBlock.includes("cw-gem-chip"), "MuseSection has no EST chip (real subscription allowance)");
check(museBlock.includes('data-provider="muse"'), "Muse bar sets data-provider=muse");
check(
  museBlock.includes('typeof state.pct === "number"'),
  "Muse track stays empty (no fill) when pct is null in no-sync placeholder",
);
check(
  !museBlock.includes("Muse 5h") &&
    !museBlock.includes("w5h") &&
    museBlock.includes("Muse 7d") &&
    (museBlock.match(/className="cw-muse-row"/g) || []).length === 1,
  "MuseSection is weekly-only (single Muse 7d row, no Muse 5h row)",
);
check(
  !museTitleBlock.includes("w5h") && !museTitleBlock.includes("last 5 hours"),
  "museRowTitle has no Muse 5h display path",
);
check(
  !museBlock.includes("cw-muse-meta") &&
    !museBlock.includes("museMetaText") &&
    !src.includes("function museMetaText"),
  "no Muse 24h/lifetime/extra meta subline or helper exists",
);
check(
  museBlock.includes("cw-muse-chip") &&
    museBlock.includes('data-stale={state.stale ? "true" : undefined}') &&
    museBlock.includes('data-reset-passed={state.resetPassed ? "true" : undefined}'),
  "MuseSection renders status chip, stale dimming, and reset-passed dimming on the 7d row/section",
);
const fmtTokens = new Function(`${topLevel("function fmtTokens(", "\n}")}; return fmtTokens;`)();
check(fmtTokens(2000000000) === "2.0B", `fmtTokens(2B) === "2.0B" (got ${fmtTokens(2000000000)})`);
check(
  src.includes("<MuseSection muse={muse} fallback={museFeed.fallback} enabled={museEnabled} />"),
  "render mounts MuseSection with fallback flag",
);
check(!/<>|<\/>/.test(src), "no JSX fragments");
check([...src].filter((c) => c === "`").length % 2 === 0, "backticks balanced");

const rawCss = topLevel("const CSS = `", "`;");
const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
check(!rawCss.includes("${"), "no ${ inside raw stylesheet (including comments)");
check(
  css.includes('.cw-muse[data-reset-passed="true"]:not([data-stale="true"]) .cw-metric-pct') &&
    css.includes('.cw-muse[data-reset-passed="true"]:not([data-stale="true"]) .cw-fill'),
  "reset-passed CSS dims pct and fill without double-dimming when stale",
);
check(
  /\.cw-root\[data-theme="light"\] \{ --muse: (#[0-9A-Fa-f]{6}); \}/.test(css) &&
    /\.cw-root\[data-theme="dark"\] \{ --muse: (#[0-9A-Fa-f]{6}); \}/.test(css),
  "stylesheet defines --muse for light and dark themes",
);
const lightMuse = css.match(/\.cw-root\[data-theme="light"\] \{ --muse: (#[0-9A-Fa-f]{6}); \}/)?.[1];
const lightGem = css.match(/\.cw-root\[data-theme="light"\] \{ --gemini: (#[0-9A-Fa-f]{6}); \}/)?.[1];
check(lightMuse && lightGem && lightMuse !== lightGem, `--muse (${lightMuse}) differs from --gemini (${lightGem})`);
check(
  css.includes('.cw-fill[data-provider="muse"][data-level="ok"] { background: var(--muse); }') &&
    !css.includes('.cw-fill[data-provider="muse"] {'),
  "Muse accent applies only at level ok so shared warn/crit still win",
);

const px = (re, what) => {
  const m = css.match(re);
  if (!m) throw new Error(`CSS rule not found: ${what}`);
  return Number(m[1]);
};
check(!css.includes(".cw-muse-meta"), "stylesheet has no .cw-muse-meta rule");
const stackGap = px(/\.cw-metrics \{[^}]*?gap: ([0-9.]+)px/, ".cw-metrics gap");
const museTopH = px(/\.cw-muse-top \{[^}]*?height: ([0-9.]+)px/, ".cw-muse-top height");
const trackMt = px(/\.cw-muse-row \.cw-track \{ margin-top: ([0-9.]+)px/, ".cw-muse-row .cw-track margin-top");
const trackH = px(/\.cw-track \{ height: ([0-9.]+)px/, ".cw-track height");
const gemGap = px(/\.cw-gem \{[^}]*?gap: ([0-9.]+)px/, ".cw-gem gap");
const splitMt = px(/\.cw-gem-split \{[^}]*?margin-top: (-?[0-9.]+)px/, ".cw-gem-split margin-top");
const splitH = px(/\.cw-gem-split \{[^}]*?height: ([0-9.]+)px/, ".cw-gem-split height");
const gemSplitPx = gemGap + splitMt + splitH;
const museSectionPx = stackGap + (museTopH + trackMt + trackH);
check(gemSplitPx === 17, `Gemini desktop/CLI split subline adds exactly 17px (got ${gemSplitPx}px)`);
check(museSectionPx === 33, `Muse weekly-only section adds exactly 33px (got ${museSectionPx}px)`);
check(
  301.5 + gemSplitPx + museSectionPx === 351.5,
  "Claude-off anchored card + Gemini split + Muse 7d-only = 351.5px (server-monitor top: 356.5px)",
);

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall muse checks passed");
