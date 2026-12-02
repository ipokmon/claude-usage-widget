// Pure functions behind the Gemini token rows: transcript parsing, rolling or
// anchored (fixed reset schedule) window totals, the estimate against a cap,
// and the 7d pace. No I/O and no clock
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

import { recentDateKeys, localDateKey, paceFor, TOP_TOOL_WINDOW_DAYS, PEAK_HOUR_WINDOW_DAYS } from "./stats-lib.mjs";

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

const MODEL_SELECT_RE = /Model Selection`? from .*? to ([^\n.]+)/;

/** Map Antigravity's model selection string to a short stable key. */
export function normalizeGeminiModel(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "unknown";
  const s = raw.toLowerCase();
  if (s.includes("carbon")) return "carbon";
  if (s.includes("hydrogen")) return "hydrogen";
  if (s.includes("neon")) return "neon";
  return "unknown";
}

/**
 * One transcript -> its model calls as compact [ts, input, cache_read, output, model]
 * tuples (compact because the index persists them). A corrupt line, usually a
 * half-written last line of a live session, is counted and skipped.
 *
 * `model` is tracked from `<USER_SETTINGS_CHANGE>` Model Selection lines in
 * `USER_INPUT` entries (`""` before the first selection in a chunk so
 * `mergeGeminiParts(parse(a), parse(b))` equals `parse(a + b)`).
 *
 * Also returns, for the combined streak / top tool / peak hour: `replies`, the
 * timestamp of every dated PLANNER_RESPONSE (a turn counts as activity even
 * when its token counts are unusable), and `tools`, one [ts, name] per entry
 * of its `tool_calls` array.
 *
 * `incomplete` counts every call whose counts are unusable; `incompleteAt`
 * holds the timestamps of the dated ones, so a window is flagged partial only
 * when an unusable call actually falls inside it. An undated one
 * (incomplete - incompleteAt.length) could be anywhere, so it flags both.
 *
 * @param {string} text
 * @returns {{ entries: Array<Array<number|string>>, replies: number[], tools: Array<[number, string]>, badLines: number, incomplete: number, incompleteAt: number[], lastModel: string }}
 */
export function parseGeminiTranscript(text) {
  const entries = [];
  const replies = [];
  const tools = [];
  const incompleteAt = [];
  let badLines = 0;
  let incomplete = 0;
  let currentModel = "";
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      badLines += 1;
      continue;
    }
    if (e?.type === "USER_INPUT" && typeof e.content === "string") {
      const m = MODEL_SELECT_RE.exec(e.content);
      if (m) currentModel = normalizeGeminiModel(m[1]);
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
      if (!Number.isNaN(ts)) incompleteAt.push(ts);
      continue;
    }
    entries.push([ts, inp, cr, out, currentModel]);
  }
  return { entries, replies, tools, badLines, incomplete, incompleteAt, lastModel: currentModel };
}

/**
 * Two parses of consecutive pieces of one file -> the parse of both. Every
 * field is a list or a count, so concatenation and addition make this equal a
 * full parse (poller/jsonl-tail.mjs relies on that). Entries in `b` parsed
 * before `b`'s first model-selection line inherit `a.lastModel`.
 */
export function mergeGeminiParts(a, b) {
  const prior = a.lastModel || "";
  const bEntries = prior
    ? b.entries.map((e) => (e[4] ? e : [e[0], e[1], e[2], e[3], prior]))
    : b.entries;
  return {
    entries: [...a.entries, ...bEntries],
    replies: [...a.replies, ...b.replies],
    tools: [...a.tools, ...b.tools],
    badLines: a.badLines + b.badLines,
    incomplete: a.incomplete + b.incomplete,
    incompleteAt: [...(a.incompleteAt ?? []), ...(b.incompleteAt ?? [])],
    lastModel: b.lastModel || prior,
  };
}

export const GEMINI_CODEC = Object.freeze({ parse: parseGeminiTranscript, merge: mergeGeminiParts });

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

function rawForBasis(inp, cr, out, basis) {
  if (basis === "total_tokens") return inp + cr + out;
  if (basis === "input_tokens") return inp;
  if (basis === "output_tokens") return out;
  if (basis === "cache_read_tokens") return cr;
  return inp + out;
}

/** Sums of the entries `inWindow` accepts, plus how many unusable calls it holds. */
function sumEntries(entries, incompleteAt, inWindow, weightOpts = null) {
  let input = 0;
  let cacheRead = 0;
  let output = 0;
  let turns = 0;
  let oldest = null;
  let weighted = 0;
  const weights = weightOpts?.model_weights ?? null;
  const basis = weightOpts?.basis ?? DEFAULT_TOKEN_BASIS;
  for (const [ts, inp, cr, out, model = ""] of entries) {
    if (!inWindow(ts)) continue;
    input += inp;
    cacheRead += cr;
    output += out;
    turns += 1;
    if (oldest === null || ts < oldest) oldest = ts;
    if (weights) {
      const m = model || "unknown";
      const w = weights[m] ?? weights.unknown ?? 1;
      weighted += rawForBasis(inp, cr, out, basis) * w;
    }
  }
  let incomplete = 0;
  for (const ts of incompleteAt ?? []) if (inWindow(ts)) incomplete += 1;
  return {
    input_tokens: input,
    cache_read_tokens: cacheRead,
    output_tokens: output,
    total_tokens: input + cacheRead + output,
    non_cache_tokens: input + output,
    ...(weights ? { weighted_tokens: Math.round(weighted) } : {}),
    turns,
    incomplete,
    oldest,
  };
}

const isoOrNull = (ms) => (ms === null ? null : new Date(ms).toISOString());

/**
 * Exact totals over the rolling window (now - windowMs, now]. Entries stamped
 * after `now` (clock skew) are excluded rather than counted early.
 *
 * `oldest_at` is the earliest call still inside the window: the next moment the
 * total drops is oldest_at + windowMs. `incomplete` counts the dated calls in
 * the window whose token counts were unusable.
 *
 * @param {number[][]} entries  [ts, input, cache_read, output]
 * @param {number[]} [incompleteAt]  timestamps of dated calls with unusable counts
 */
export function windowTotals(entries, now, windowMs, incompleteAt = [], weightOpts = null) {
  const from = now - windowMs;
  const { oldest, ...sums } = sumEntries(entries, incompleteAt, (ts) => ts > from && ts <= now, weightOpts);
  return {
    mode: "rolling",
    ...sums,
    oldest_at: isoOrNull(oldest),
    rolloff_at: oldest === null ? null : new Date(oldest + windowMs).toISOString(),
    window_ms: windowMs,
  };
}

/**
 * A reset anchor: ISO 8601 with an explicit timezone (Z or +hh:mm). A string
 * without one would be read as local time by Date.parse, silently shifting the
 * window by the UTC offset, so it is rejected (NaN) instead.
 */
const ANCHOR_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/;
export function parseAnchor(s) {
  return typeof s === "string" && ANCHOR_RE.test(s) ? Date.parse(s) : NaN;
}

/**
 * The fixed window containing `nowMs`, for a limit that resets every
 * `periodMs` on a known schedule: the anchor plus a whole number of periods.
 * Steps in exact milliseconds (never calendar days, so DST cannot stretch a
 * week), forward from an anchor in the past and backward from one in the
 * future. The window is [window_start, resets_at); at exactly resets_at the
 * next window has begun.
 *
 * @param {string} anchorIso  any moment the limit resets
 * @param {number} periodMs   WINDOW_5H_MS or WINDOW_7D_MS
 * @param {number} nowMs
 * @returns {{ start_ms: number, end_ms: number, window_start: string, resets_at: string } | null}
 *   null for an unusable anchor or period: no window, never a guessed one
 */
export function advanceWindow(anchorIso, periodMs, nowMs) {
  const anchor = parseAnchor(anchorIso);
  if (Number.isNaN(anchor) || !Number.isInteger(periodMs) || periodMs <= 0 || !Number.isFinite(nowMs)) return null;
  const endMs = anchor + (Math.floor((nowMs - anchor) / periodMs) + 1) * periodMs;
  const startMs = endMs - periodMs;
  return {
    start_ms: startMs,
    end_ms: endMs,
    window_start: new Date(startMs).toISOString(),
    resets_at: new Date(endMs).toISOString(),
  };
}

/**
 * Exact totals for the current fixed window [window_start, resets_at), as
 * far as now: entries in [window_start, now]. Once now passes resets_at,
 * advanceWindow has already moved to the next window, so the total starts
 * again from that window's own calls (zero until there is one). `rolloff_at`
 * is null: in a fixed window nothing rolls off, it all resets at resets_at.
 *
 * @returns {object|null} null when the anchor is unusable
 */
export function anchoredTotals(entries, now, periodMs, anchorIso, incompleteAt = [], weightOpts = null) {
  const win = advanceWindow(anchorIso, periodMs, now);
  if (!win) return null;
  const { oldest, ...sums } = sumEntries(entries, incompleteAt, (ts) => ts >= win.start_ms && ts <= now, weightOpts);
  return {
    mode: "anchored",
    ...sums,
    oldest_at: isoOrNull(oldest),
    rolloff_at: null,
    window_start: win.window_start,
    resets_at: win.resets_at,
    window_ms: periodMs,
  };
}

/**
 * Session-triggered 5h window containing `nowMs`: starting from `anchorIso`
 * (the end of a known 5h window), once `nowMs >= anchor` each subsequent
 * window begins on the first call timestamp >= the previous window's end and
 * lasts `periodMs`. If no call has occurred since the last window ended,
 * returns `idle: true` with null bounds (0 usage, no active reset countdown).
 * If `nowMs < anchor`, returns `[anchor - periodMs, anchor)`.
 *
 * @param {string} anchorIso
 * @param {number} periodMs
 * @param {number} nowMs
 * @param {number[]} callTimestamps
 * @returns {{ start_ms: number|null, end_ms: number|null, window_start: string|null, resets_at: string|null, idle: boolean } | null}
 */
export function advanceSessionWindow(anchorIso, periodMs, nowMs, callTimestamps = []) {
  const anchor = parseAnchor(anchorIso);
  if (Number.isNaN(anchor) || !Number.isInteger(periodMs) || periodMs <= 0 || !Number.isFinite(nowMs)) return null;
  if (nowMs < anchor) {
    const startMs = anchor - periodMs;
    return {
      start_ms: startMs,
      end_ms: anchor,
      window_start: new Date(startMs).toISOString(),
      resets_at: new Date(anchor).toISOString(),
      idle: false,
    };
  }
  const calls = (Array.isArray(callTimestamps) ? callTimestamps : [])
    .filter((ts) => Number.isFinite(ts) && ts >= anchor && ts <= nowMs)
    .sort((a, b) => a - b);
  let cursor = anchor;
  let i = 0;
  while (i < calls.length) {
    while (i < calls.length && calls[i] < cursor) i += 1;
    if (i >= calls.length) break;
    const startMs = calls[i];
    const endMs = startMs + periodMs;
    if (nowMs < endMs) {
      return {
        start_ms: startMs,
        end_ms: endMs,
        window_start: new Date(startMs).toISOString(),
        resets_at: new Date(endMs).toISOString(),
        idle: false,
      };
    }
    cursor = endMs;
  }
  return { start_ms: null, end_ms: null, window_start: null, resets_at: null, idle: true };
}

/**
 * Totals for a session-triggered anchored window (5h). Returns 0s with null
 * window_start/resets_at while idle between windows.
 *
 * @returns {object|null} null when the anchor is unusable
 */
export function sessionAnchoredTotals(entries, now, periodMs, anchorIso, incompleteAt = [], callTimestamps = null, weightOpts = null) {
  const calls = callTimestamps ?? entries.map((e) => e[0]);
  const win = advanceSessionWindow(anchorIso, periodMs, now, calls);
  if (!win) return null;
  if (win.idle) {
    return {
      mode: "anchored",
      input_tokens: 0,
      cache_read_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      non_cache_tokens: 0,
      ...(weightOpts?.model_weights ? { weighted_tokens: 0 } : {}),
      turns: 0,
      incomplete: 0,
      oldest_at: null,
      rolloff_at: null,
      window_start: null,
      resets_at: null,
      window_ms: periodMs,
    };
  }
  const { oldest, ...sums } = sumEntries(entries, incompleteAt, (ts) => ts >= win.start_ms && ts <= now, weightOpts);
  return {
    mode: "anchored",
    ...sums,
    oldest_at: isoOrNull(oldest),
    rolloff_at: null,
    window_start: win.window_start,
    resets_at: win.resets_at,
    window_ms: periodMs,
  };
}

/**
 * Anchored when an anchor is configured (session-triggered for 5h, fixed
 * period for 7d), else the rolling window.
 */
export function geminiWindow(entries, now, periodMs, anchorIso, incompleteAt = [], callTimestamps = null, weightOpts = null) {
  if (anchorIso) {
    const w =
      periodMs === WINDOW_5H_MS
        ? sessionAnchoredTotals(entries, now, periodMs, anchorIso, incompleteAt, callTimestamps, weightOpts)
        : anchoredTotals(entries, now, periodMs, anchorIso, incompleteAt, weightOpts);
    if (w) return w;
  }
  return windowTotals(entries, now, periodMs, incompleteAt, weightOpts);
}

export const RESET_KEYS = ["reset_5h_at", "reset_7d_at"];

/**
 * Optional reset anchors from config.json's `gemini` block. Unset (absent,
 * null or "") keeps that window rolling. Set but unparseable is an error, not
 * a fallback: the caller then applies no cap at all, like a malformed cap.
 *
 * @returns {{ anchors: { reset_5h_at: string|null, reset_7d_at: string|null }, error: string|null }}
 */
export function readResetAnchors(cfg) {
  const none = { reset_5h_at: null, reset_7d_at: null };
  const g = cfg?.gemini;
  // A non-object gemini block is readCalibration's error to report.
  if (g === undefined || g === null || typeof g !== "object" || Array.isArray(g)) return { anchors: none, error: null };
  const anchors = { ...none };
  for (const key of RESET_KEYS) {
    const v = g[key];
    if (v === undefined || v === null || v === "") continue;
    if (Number.isNaN(parseAnchor(v))) {
      return {
        anchors: none,
        error: `config gemini.${key} must be an ISO 8601 timestamp with a timezone, e.g. 2026-12-02T05:34:00Z`,
      };
    }
    anchors[key] = v;
  }
  return { anchors, error: null };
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
  let modelWeights = null;
  if (g.model_weights !== undefined && g.model_weights !== null) {
    if (typeof g.model_weights !== "object" || Array.isArray(g.model_weights)) {
      return { calibration: null, error: "config gemini.model_weights must be an object" };
    }
    const parsed = {};
    for (const [k, v] of Object.entries(g.model_weights)) {
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
        return { calibration: null, error: `config gemini.model_weights.${k} must be a positive number` };
      }
      parsed[k] = v;
    }
    if (Object.keys(parsed).length > 0) modelWeights = parsed;
  }
  if (caps.cap_5h_tokens === null && caps.cap_7d_tokens === null && modelWeights === null) {
    return { calibration: null, error: null };
  }
  return { calibration: { basis, ...caps, ...(modelWeights ? { model_weights: modelWeights } : {}) }, error: null };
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
  const mw = calibration?.model_weights ?? null;
  const user = calibration?.[key];
  if (typeof user === "number" && user > 0) {
    return { cap: user, basis: calibration.basis, source: "calibrated_est", ...(mw ? { model_weights: mw } : {}) };
  }
  return { cap: DEFAULT_CAPS[key], basis: DEFAULT_CAP_BASIS, source: "default_est" };
}

/**
 * Estimated % of a cap. No cap returns no number at all, so nothing downstream
 * can draw a fill from it. Not clamped: over 100 means the cap is wrong or
 * exceeded, and both are worth seeing.
 *
 * @param {{ cap: number, basis: string, source: string, model_weights?: Record<string, number> } | null} capInfo
 */
export function estimateFor(totals, capInfo) {
  if (!totals || !capInfo || typeof capInfo.cap !== "number" || !(capInfo.cap > 0)) {
    return { status: "uncalibrated" };
  }
  const { cap, basis, source, model_weights: mw } = capInfo;
  const used = mw && isCount(totals.weighted_tokens) ? totals.weighted_tokens : totals[basis];
  if (!isCount(used)) return { status: "uncalibrated" };
  return { status: "ok", pct: Math.round((used / cap) * 100), used, cap, basis, source };
}

/**
 * Pace for the Gemini 7d row: Claude's paceFor over the estimated % and the
 * anchored window's own bounds. Null for a rolling window, which never resets
 * and so has no "by reset" to project to; the widget then draws no pace line.
 * No estimate (config error) passes pct null, which paceFor calls "unknown".
 * A partial window is also "unknown": projecting a known undercount forward
 * would print a confident, wrong number on a line that carries no chip.
 */
export function geminiPace(w, est, now) {
  if (w?.mode !== "anchored") return null;
  if (w.partial) return { status: "unknown" };
  return paceFor({
    pct: est?.status === "ok" ? est.pct : null,
    windowStart: w.window_start,
    resetsAt: w.resets_at,
    now,
  });
}
