// Pure functions behind the Gemini token rows: transcript parsing, rolling
// window totals, and the optional calibrated estimate. No I/O and no clock
// reads - `now` is always passed in - so tools/check-gemini-stats.mjs can pin
// every boundary.
//
// SOURCE: Antigravity's local transcript.jsonl files. Each PLANNER_RESPONSE
// line is one model call and carries its own token counts. These are this
// Mac's Antigravity calls only, never an account-level quota reading; the
// percentage is against a user cap or a default reference cap (DEFAULT_CAPS),
// and is always labelled EST.
//
// Null-vs-zero: an entry with a missing or malformed count is skipped and
// counted in `incomplete`, never summed as 0.

import { recentDateKeys, localDateKey, TOP_TOOL_WINDOW_DAYS, PEAK_HOUR_WINDOW_DAYS } from "./stats-lib.mjs";

const HOUR_MS = 3600 * 1000;

export const WINDOW_5H_MS = 5 * HOUR_MS;
export const WINDOW_7D_MS = 7 * 24 * HOUR_MS;

/** The longest combined-stat window (peak hour, in local dates). */
export const ACTIVITY_WINDOW_DAYS = PEAK_HOUR_WINDOW_DAYS;
/**
 * The scanner's mtime cutoff: one day wider than the 14 local dates, because
 * across a DST fall-back those dates can span slightly more than 14 x 24h.
 */
export const SCAN_CUTOFF_MS = (ACTIVITY_WINDOW_DAYS + 1) * 24 * HOUR_MS;

/** Token fields a calibration may measure against. */
export const TOKEN_BASES = [
  "non_cache_tokens",
  "total_tokens",
  "input_tokens",
  "output_tokens",
  "cache_read_tokens",
];
export const DEFAULT_TOKEN_BASIS = "non_cache_tokens";

const isCount = (n) => typeof n === "number" && Number.isInteger(n) && n >= 0;

/**
 * One transcript -> its model calls as compact [ts, input, cache_read, output]
 * tuples (compact because the index persists them). A corrupt line, usually a
 * half-written last line of a live session, is counted and skipped.
 *
 * Also returns, for the combined streak / top tool / peak hour: `replies`, the
 * timestamp of every dated PLANNER_RESPONSE (a turn counts as activity even
 * when its token counts are unusable), and `tools`, one [ts, name] per entry
 * of its `tool_calls` array.
 *
 * @param {string} text
 * @returns {{ entries: number[][], replies: number[], tools: Array<[number, string]>, badLines: number, incomplete: number }}
 */
export function parseGeminiTranscript(text) {
  const entries = [];
  const replies = [];
  const tools = [];
  let badLines = 0;
  let incomplete = 0;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      badLines += 1;
      continue;
    }
    if (e?.type !== "PLANNER_RESPONSE") continue;
    const ts = Date.parse(e.created_at ?? "");
    if (!Number.isNaN(ts)) {
      replies.push(ts);
      for (const c of Array.isArray(e.tool_calls) ? e.tool_calls : []) {
        if (typeof c?.name === "string" && c.name) tools.push([ts, c.name]);
      }
    }
    const { input_tokens: inp, cache_read_tokens: cr, output_tokens: out } = e;
    if (Number.isNaN(ts) || !isCount(inp) || !isCount(cr) || !isCount(out)) {
      incomplete += 1;
      continue;
    }
    entries.push([ts, inp, cr, out]);
  }
  return { entries, replies, tools, badLines, incomplete };
}

/**
 * Gemini's share of the combined stats, pre-windowed on the same local
 * calendar as poller/stats-lib.mjs so stats.mjs can add it straight in:
 *   active_dates     local dates with a turn, last ACTIVITY_WINDOW_DAYS
 *   tool_counts_7d   raw tool name -> calls over the last 7 local dates
 *   hour_counts_14d  turns per local hour over the last 14 local dates
 * `first_complete_day` is the oldest date fully covered: the scanner opens
 * every file touched in the last 14 x 24h, which spans all 14 local dates.
 *
 * @param {number[]} replies  PLANNER_RESPONSE timestamps
 * @param {Array<[number, string]>} tools
 */
export function activityFor(replies, tools, now) {
  const keys14 = recentDateKeys(now, ACTIVITY_WINDOW_DAYS);
  const in14 = new Set(keys14);
  const in7 = new Set(recentDateKeys(now, TOP_TOOL_WINDOW_DAYS));
  const dates = new Set();
  const byHour = new Array(24).fill(0);
  let sample = 0;
  for (const ts of replies) {
    if (ts > now) continue;
    const key = localDateKey(ts);
    if (!in14.has(key)) continue;
    dates.add(key);
    byHour[new Date(ts).getHours()] += 1;
    sample += 1;
  }
  const toolCounts = {};
  let toolTotal = 0;
  for (const [ts, name] of tools) {
    if (ts > now || !in7.has(localDateKey(ts))) continue;
    toolCounts[name] = (toolCounts[name] ?? 0) + 1;
    toolTotal += 1;
  }
  return {
    first_complete_day: keys14[keys14.length - 1],
    active_dates: [...dates].sort(),
    tool_counts_7d: toolCounts,
    tool_calls_7d: toolTotal,
    hour_counts_14d: byHour,
    replies_14d: sample,
  };
}

/**
 * Exact totals over the rolling window (now - windowMs, now]. Entries stamped
 * after `now` (clock skew) are excluded rather than counted early.
 *
 * `oldest_at` is the earliest call still inside the window: the next moment the
 * total drops is oldest_at + windowMs.
 *
 * @param {number[][]} entries  [ts, input, cache_read, output]
 */
export function windowTotals(entries, now, windowMs) {
  let input = 0;
  let cacheRead = 0;
  let output = 0;
  let turns = 0;
  let oldest = null;
  const from = now - windowMs;
  for (const [ts, inp, cr, out] of entries) {
    if (ts <= from || ts > now) continue;
    input += inp;
    cacheRead += cr;
    output += out;
    turns += 1;
    if (oldest === null || ts < oldest) oldest = ts;
  }
  return {
    input_tokens: input,
    cache_read_tokens: cacheRead,
    output_tokens: output,
    total_tokens: input + cacheRead + output,
    non_cache_tokens: input + output,
    turns,
    oldest_at: oldest === null ? null : new Date(oldest).toISOString(),
    rolloff_at: oldest === null ? null : new Date(oldest + windowMs).toISOString(),
    window_ms: windowMs,
  };
}

/**
 * Optional calibration from config.json's `gemini` block. Absent means no
 * user caps (capFor() then uses DEFAULT_CAPS). Present but malformed is an error, not a
 * silent default: a typo in a cap must not quietly render a different bar.
 *
 * @returns {{ calibration: { basis: string, cap_5h_tokens: number|null, cap_7d_tokens: number|null } | null, error: string|null }}
 */
export function readCalibration(cfg) {
  const g = cfg?.gemini;
  if (g === undefined || g === null) return { calibration: null, error: null };
  if (typeof g !== "object" || Array.isArray(g)) {
    return { calibration: null, error: "config gemini must be an object" };
  }
  const basis = g.token_basis ?? DEFAULT_TOKEN_BASIS;
  if (!TOKEN_BASES.includes(basis)) {
    return { calibration: null, error: `config gemini.token_basis must be one of ${TOKEN_BASES.join(", ")}` };
  }
  const caps = {};
  for (const key of ["cap_5h_tokens", "cap_7d_tokens"]) {
    const v = g[key];
    if (v === undefined || v === null) caps[key] = null;
    else if (typeof v === "number" && Number.isFinite(v) && v > 0) caps[key] = v;
    else return { calibration: null, error: `config gemini.${key} must be a positive number` };
  }
  if (caps.cap_5h_tokens === null && caps.cap_7d_tokens === null) {
    return { calibration: null, error: null };
  }
  return { calibration: { basis, ...caps }, error: null };
}

/**
 * Reference caps used when config.json sets none, so the bars render out of
 * the box. They are round planning numbers, NOT Google's limits: Google
 * publishes no token quota for Antigravity. Measured in non_cache_tokens
 * (input + output) because that is the unit they were picked in, whatever
 * token_basis a user configures for their own caps.
 */
export const DEFAULT_CAPS = Object.freeze({ cap_5h_tokens: 10_000_000, cap_7d_tokens: 50_000_000 });
export const DEFAULT_CAP_BASIS = "non_cache_tokens";

/**
 * The cap each window is measured against. A user cap wins per window and is
 * tagged `calibrated_est`; a window with no user cap falls back to the default
 * reference cap, tagged `default_est`. A config error yields no caps at all, so
 * a typo shows counts plus the error rather than a bar against a cap the user
 * did not mean.
 *
 * @param {{ basis: string, cap_5h_tokens: number|null, cap_7d_tokens: number|null } | null} calibration
 * @param {string|null} configError
 * @param {"cap_5h_tokens"|"cap_7d_tokens"} key
 * @returns {{ cap: number, basis: string, source: "calibrated_est"|"default_est" } | null}
 */
export function capFor(calibration, configError, key) {
  if (configError) return null;
  const user = calibration?.[key];
  if (typeof user === "number" && user > 0) {
    return { cap: user, basis: calibration.basis, source: "calibrated_est" };
  }
  return { cap: DEFAULT_CAPS[key], basis: DEFAULT_CAP_BASIS, source: "default_est" };
}

/**
 * Estimated % of a cap. No cap returns no number at all, so nothing downstream
 * can draw a fill from it. Not clamped: over 100 means the cap is wrong or
 * exceeded, and both are worth seeing.
 *
 * @param {{ cap: number, basis: string, source: string } | null} capInfo
 */
export function estimateFor(totals, capInfo) {
  if (!totals || !capInfo || typeof capInfo.cap !== "number" || !(capInfo.cap > 0)) {
    return { status: "uncalibrated" };
  }
  const { cap, basis, source } = capInfo;
  const used = totals[basis];
  if (!isCount(used)) return { status: "uncalibrated" };
  return { status: "ok", pct: Math.round((used / cap) * 100), used, cap, basis, source };
}
