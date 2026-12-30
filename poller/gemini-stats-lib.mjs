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
import { classifySpawn, spawnResultId, pairSpawns, MODEL_KEYS, INHERIT } from "./gemini-links.mjs";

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

/**
 * Every basis is a weight vector over { input, cache_read, output } (SPEC
 * Part 1): `token_basis` is a named preset of one, so there is one formula
 * (weightedCount), not a basis switch plus a weighted path.
 */
export const TOKEN_BASIS_PRESETS = Object.freeze({
  non_cache_tokens: Object.freeze({ input: 1, cache_read: 0, output: 1 }),
  total_tokens: Object.freeze({ input: 1, cache_read: 1, output: 1 }),
  input_tokens: Object.freeze({ input: 1, cache_read: 0, output: 0 }),
  output_tokens: Object.freeze({ input: 0, cache_read: 0, output: 1 }),
  cache_read_tokens: Object.freeze({ input: 0, cache_read: 1, output: 0 }),
});
export const TOKEN_WEIGHT_KEYS = Object.freeze(["input", "cache_read", "output"]);

/** The `basis` an estimate names once any weight was applied (Rule 3). */
export const WEIGHTED_BASIS = "weighted_tokens";

/**
 * THE weighted count: model weight x (token-weighted input, cache_read,
 * output). The poller's sums, the estimate and the calibrator all go through
 * this one function; tools/check-gemini-stats.mjs fails if the arithmetic
 * appears anywhere else.
 *
 * Model weight (L6): no model weights -> 1; an unknown-model entry -> the
 * `unknown` weight when set, else 1; a known model absent from the map -> 1,
 * never `unknown`'s weight. Unrounded: callers round once on the final sum.
 *
 * @param {number} inp
 * @param {number} cr
 * @param {number} out
 * @param {string} model  carbon | hydrogen | neon | unknown ("" = unknown)
 * @param {{ token: { input: number, cache_read: number, output: number }, model: Record<string, number>|null }} weights
 */
export function weightedCount(inp, cr, out, model, weights) {
  const t = weights.token;
  const mw = weights.model;
  const m = model || "unknown";
  const k = !mw ? 1 : m === "unknown" ? (mw.unknown ?? 1) : Object.hasOwn(mw, m) ? mw[m] : 1;
  return k * (t.input * inp + t.cache_read * cr + t.output * out);
}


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
 * `model` is tracked per turn from `e.model` on `PLANNER_RESPONSE` (written by
 * Antigravity / Orchestrator) with fallback to `<USER_SETTINGS_CHANGE>` Model
 * Selection lines in `USER_INPUT` entries (`""` before the first selection in a
 * chunk so `mergeGeminiParts(parse(a), parse(b))` equals `parse(a + b)`).
 * `e.model` does not mutate `currentModel`, so a turn without `e.model` still
 * falls back to `<USER_SETTINGS_CHANGE>` or parent-link attribution.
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
 * Subagent links (L1, poller/gemini-links.mjs): `spawns` holds each
 * invoke_subagent / swarm-add call as [hint, ts] (hint: the requested model
 * key, or for an omitted / `inherit` model the file's current model, or
 * `"inherit"` before the chunk's first selection), `spawnResults` each
 * `Created the following subagent:` line as [childId, spawns before it].
 * `links` / `pendingLinks` / `orphanResults` are derived from those two by
 * FIFO pairing. `badLinks` counts malformed spawns and unparseable result
 * ids; `unmappedHints` counts spawns naming a model normalizeGeminiModel
 * cannot map (linked with hint `unknown`).
 *
 * @param {string} text
 */
export function parseGeminiTranscript(text) {
  const entries = [];
  const replies = [];
  const tools = [];
  const incompleteAt = [];
  const spawns = [];
  const spawnResults = [];
  let badLines = 0;
  let incomplete = 0;
  let badLinks = 0;
  let unmappedHints = 0;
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
    if (e?.type !== "PLANNER_RESPONSE") {
      const childId = spawnResultId(e, line);
      if (childId === null) badLinks += 1;
      if (childId !== undefined) spawnResults.push([childId, spawns.length]);
      continue;
    }
    const ts = Date.parse(e.created_at ?? "");
    const lineModel = typeof e.model === "string" && e.model.trim() ? normalizeGeminiModel(e.model) : "";
    const entryModel = lineModel || currentModel;
    const calls = Array.isArray(e.tool_calls) ? e.tool_calls : [];
    for (const c of calls) {
      const spawn = classifySpawn(c, normalizeGeminiModel);
      if (!spawn) continue;
      if (spawn.bad) {
        badLinks += 1;
        spawns.push(null); // placeholder keeps FIFO pairing aligned
        continue;
      }
      if (spawn.unmapped) unmappedHints += 1;
      spawns.push([spawn.model ?? (entryModel || INHERIT), Number.isNaN(ts) ? null : ts]);
    }
    if (!Number.isNaN(ts)) {
      replies.push(ts);
      for (const c of calls) {
        if (typeof c?.name === "string" && c.name) tools.push([ts, c.name]);
      }
    }
    const { input_tokens: inp, cache_read_tokens: cr, output_tokens: out } = e;
    if (Number.isNaN(ts) || !isCount(inp) || !isCount(cr) || !isCount(out)) {
      incomplete += 1;
      if (!Number.isNaN(ts)) incompleteAt.push(ts);
      continue;
    }
    entries.push([ts, inp, cr, out, entryModel]);
  }
  return finishParse({ entries, replies, tools, badLines, incomplete, incompleteAt, lastModel: currentModel, spawns, spawnResults, badLinks, unmappedHints });
}

/** One key order for parse and merge, so their JSON compares byte for byte. */
function finishParse(p) {
  const { links, pendingLinks, orphanResults } = pairSpawns(p.spawns, p.spawnResults);
  return {
    entries: p.entries,
    replies: p.replies,
    tools: p.tools,
    badLines: p.badLines,
    incomplete: p.incomplete,
    incompleteAt: p.incompleteAt,
    lastModel: p.lastModel,
    spawns: p.spawns,
    spawnResults: p.spawnResults,
    links,
    pendingLinks,
    orphanResults,
    badLinks: p.badLinks,
    unmappedHints: p.unmappedHints,
  };
}

/**
 * Two parses of consecutive pieces of one file -> the parse of both. Every
 * stored field is a list or a count, so concatenation and addition make this
 * equal a full parse (poller/jsonl-tail.mjs relies on that). Entries and
 * spawns in `b` parsed before `b`'s first model-selection line inherit
 * `a.lastModel`; `b`'s results are re-based onto `a`'s spawn count and the
 * links re-paired over the whole file.
 */
export function mergeGeminiParts(a, b) {
  const prior = a.lastModel || "";
  const bEntries = prior
    ? b.entries.map((e) => (e[4] ? e : [e[0], e[1], e[2], e[3], prior]))
    : b.entries;
  const aSpawns = a.spawns ?? [];
  const bSpawns = prior ? (b.spawns ?? []).map((s) => (s !== null && s[0] === INHERIT ? [prior, s[1]] : s)) : b.spawns ?? [];
  return finishParse({
    entries: [...a.entries, ...bEntries],
    replies: [...a.replies, ...b.replies],
    tools: [...a.tools, ...b.tools],
    badLines: a.badLines + b.badLines,
    incomplete: a.incomplete + b.incomplete,
    incompleteAt: [...(a.incompleteAt ?? []), ...(b.incompleteAt ?? [])],
    lastModel: b.lastModel || prior,
    spawns: [...aSpawns, ...bSpawns],
    spawnResults: [...(a.spawnResults ?? []), ...(b.spawnResults ?? []).map(([id, n]) => [id, n + aSpawns.length])],
    badLinks: (a.badLinks ?? 0) + (b.badLinks ?? 0),
    unmappedHints: (a.unmappedHints ?? 0) + (b.unmappedHints ?? 0),
  });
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

const MODEL_KEY_SET = new Set(MODEL_KEYS);

/** An entry's model as a by_model key: "" or anything unnamed is `unknown`. */
export const modelKey = (model) => (MODEL_KEY_SET.has(model) ? model : "unknown");

/**
 * L6: set model weights with no `unknown` key leave unknown-model tokens at
 * 1.0, which is a guess, not a calibration; say so on the window.
 */
function weightGapFor(weights, unknownTotal) {
  if (!weights?.model || Object.hasOwn(weights.model, "unknown") || unknownTotal === 0) return null;
  return "unweighted_unknown_model";
}

/**
 * Sums of the entries `inWindow` accepts, plus how many unusable calls it
 * holds. `weights` ({ token, model } or null) adds `weighted_tokens`, rounded
 * once on the final sum, and echoes the vectors applied (TW3).
 */
function sumEntries(entries, incompleteAt, inWindow, weights = null) {
  let input = 0;
  let cacheRead = 0;
  let output = 0;
  let turns = 0;
  let oldest = null;
  let weighted = 0;
  const byModel = new Map();
  for (const [ts, inp, cr, out, model] of entries) {
    if (!inWindow(ts)) continue;
    input += inp;
    cacheRead += cr;
    output += out;
    turns += 1;
    if (oldest === null || ts < oldest) oldest = ts;
    const m = modelKey(model);
    let b = byModel.get(m);
    if (!b) {
      b = { input_tokens: 0, cache_read_tokens: 0, output_tokens: 0, turns: 0 };
      byModel.set(m, b);
    }
    b.input_tokens += inp;
    b.cache_read_tokens += cr;
    b.output_tokens += out;
    b.turns += 1;
    if (weights) weighted += weightedCount(inp, cr, out, m, weights);
  }
  let incomplete = 0;
  for (const ts of incompleteAt ?? []) if (inWindow(ts)) incomplete += 1;
  const total = input + cacheRead + output;
  const unk = byModel.get("unknown");
  const unknownTotal = unk ? unk.input_tokens + unk.cache_read_tokens + unk.output_tokens : 0;
  return {
    input_tokens: input,
    cache_read_tokens: cacheRead,
    output_tokens: output,
    total_tokens: total,
    non_cache_tokens: input + output,
    ...(weights ? { weighted_tokens: Math.round(weighted), weights } : {}),
    turns,
    incomplete,
    oldest,
    by_model: Object.fromEntries(MODEL_KEYS.filter((k) => byModel.has(k)).map((k) => [k, byModel.get(k)])),
    // Rule 1: no tokens is not "0% unknown".
    unknown_share: total > 0 ? unknownTotal / total : null,
    weight_gap: weightGapFor(weights, unknownTotal),
  };
}

/**
 * Totals over [fromMs, toMs], both inclusive: the calibrator's observed UI
 * window (tools/calibrate-gemini.mjs log), summed exactly as a window is.
 */
export function rangeTotals(entries, fromMs, toMs, incompleteAt = []) {
  const { oldest, ...sums } = sumEntries(entries, incompleteAt, (ts) => ts >= fromMs && ts <= toMs);
  return { ...sums, oldest_at: isoOrNull(oldest) };
}

/**
 * Totals for a subset of entries (e.g. desktop vs cli) over the exact bounds
 * of an already-computed window `win`, using the same sumEntries + weightedCount
 * path so source slices reconcile with the combined window totals (Rule 2, TW6).
 *
 * @param {Array} entries
 * @param {object|null} win  output of geminiWindow / windowTotals / anchoredTotals / sessionAnchoredTotals
 * @param {number} now
 * @param {object|null} [weights]
 */
export function windowSliceTotals(entries, win, now, weights = null) {
  if (!win) return null;
  if (win.mode === "anchored") {
    if (!win.window_start) {
      return {
        input_tokens: 0,
        cache_read_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        non_cache_tokens: 0,
        ...(weights ? { weighted_tokens: 0 } : {}),
        turns: 0,
      };
    }
    const startMs = Date.parse(win.window_start);
    if (Number.isNaN(startMs)) return null;
    const s = sumEntries(entries, [], (ts) => ts >= startMs && ts <= now, weights);
    return {
      input_tokens: s.input_tokens,
      cache_read_tokens: s.cache_read_tokens,
      output_tokens: s.output_tokens,
      total_tokens: s.total_tokens,
      non_cache_tokens: s.non_cache_tokens,
      ...(weights ? { weighted_tokens: s.weighted_tokens } : {}),
      turns: s.turns,
    };
  }
  const from = now - win.window_ms;
  const s = sumEntries(entries, [], (ts) => ts > from && ts <= now, weights);
  return {
    input_tokens: s.input_tokens,
    cache_read_tokens: s.cache_read_tokens,
    output_tokens: s.output_tokens,
    total_tokens: s.total_tokens,
    non_cache_tokens: s.non_cache_tokens,
    ...(weights ? { weighted_tokens: s.weighted_tokens } : {}),
    turns: s.turns,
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
      ...(weightOpts ? { weighted_tokens: 0, weights: weightOpts } : {}),
      turns: 0,
      incomplete: 0,
      // L5: an idle window has no tokens, so no share (null, not 0%).
      by_model: {},
      unknown_share: null,
      weight_gap: null,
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
 * `token_weights` (TW1): exactly { input, cache_read, output }, each a finite
 * number >= 0, not all 0. Anything else names the offending key.
 */
function parseTokenWeights(v) {
  if (typeof v !== "object" || Array.isArray(v)) {
    return { error: "config gemini.token_weights must be an object { input, cache_read, output }" };
  }
  for (const k of Object.keys(v)) {
    if (!TOKEN_WEIGHT_KEYS.includes(k)) {
      return { error: `config gemini.token_weights.${k} is not a token weight (use input, cache_read, output)` };
    }
  }
  const out = {};
  for (const k of TOKEN_WEIGHT_KEYS) {
    const w = v[k];
    if (typeof w !== "number" || !Number.isFinite(w) || w < 0) {
      return { error: `config gemini.token_weights.${k} must be a number >= 0 (all three keys are required)` };
    }
    out[k] = w;
  }
  if (TOKEN_WEIGHT_KEYS.every((k) => out[k] === 0)) {
    return { error: "config gemini.token_weights must not be all 0" };
  }
  return { value: out };
}

/**
 * Optional calibration from config.json's `gemini` block. Absent means no
 * user caps (capFor() then uses DEFAULT_CAPS). Present but malformed is an error, not a
 * silent default: a typo in a cap must not quietly render a different bar.
 *
 * `basis` is the `token_basis` preset name, or WEIGHTED_BASIS when
 * `token_weights` is set. `token_weights` together with an explicit
 * `token_basis` is an error (TW2): caps would be in two units.
 *
 * @returns {{ calibration: { basis: string, cap_5h_tokens: number|null, cap_7d_tokens: number|null, model_weights?: Record<string, number>, token_weights?: { input: number, cache_read: number, output: number } } | null, error: string|null }}
 */
export function readCalibration(cfg) {
  const g = cfg?.gemini;
  if (g === undefined || g === null) return { calibration: null, error: null };
  if (typeof g !== "object" || Array.isArray(g)) {
    return { calibration: null, error: "config gemini must be an object" };
  }
  const basisSet = g.token_basis !== undefined && g.token_basis !== null;
  const basis = basisSet ? g.token_basis : DEFAULT_TOKEN_BASIS;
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
    const parsed = [];
    for (const [k, v] of Object.entries(g.model_weights)) {
      if (!MODEL_KEYS.includes(k)) {
        return { calibration: null, error: `config gemini.model_weights.${k} is not a model key (use ${MODEL_KEYS.join(", ")})` };
      }
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
        return { calibration: null, error: `config gemini.model_weights.${k} must be a positive number` };
      }
      parsed.push([k, v]);
    }
    if (parsed.length > 0) modelWeights = Object.fromEntries(parsed);
  }
  let tokenWeights = null;
  if (g.token_weights !== undefined && g.token_weights !== null) {
    const tw = parseTokenWeights(g.token_weights);
    if (tw.error) return { calibration: null, error: tw.error };
    if (basisSet) {
      return {
        calibration: null,
        error: "config gemini.token_weights with gemini.token_basis is ambiguous: caps would be in two units (remove token_basis)",
      };
    }
    tokenWeights = tw.value;
  }
  if (caps.cap_5h_tokens === null && caps.cap_7d_tokens === null && modelWeights === null && tokenWeights === null) {
    return { calibration: null, error: null };
  }
  return {
    calibration: {
      basis: tokenWeights ? WEIGHTED_BASIS : basis,
      ...caps,
      ...(modelWeights ? { model_weights: modelWeights } : {}),
      ...(tokenWeights ? { token_weights: tokenWeights } : {}),
    },
    error: null,
  };
}

/**
 * The weight vectors applied to a window (TW3), or null when neither
 * `token_weights` nor `model_weights` is set (TW4: output then carries no
 * weighted_tokens at all). `model: null` means every model weighs 1.
 *
 * @returns {{ token: { input: number, cache_read: number, output: number }, model: Record<string, number>|null } | null}
 */
export function weightsFor(calibration, configError = null) {
  if (configError || !calibration) return null;
  const tw = calibration.token_weights ?? null;
  const mw = calibration.model_weights ?? null;
  if (!tw && !mw) return null;
  return { token: tw ?? TOKEN_BASIS_PRESETS[calibration.basis], model: mw };
}

/**
 * Reference caps used when config.json sets none, so the bars render out of
 * the box. They are round planning numbers, NOT Google's limits: Google
 * publishes no token quota for Antigravity. Measured in non_cache_tokens
 * (input + output) because that is the unit they were picked in, whatever
 * token_basis or weights a user configures for their own caps (TW5).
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
    // TW3: once any weight is applied the cap is in weighted units, and the
    // estimate names that variant, never the preset it was derived from.
    const basis = weightsFor(calibration) ? WEIGHTED_BASIS : calibration.basis;
    return { cap: user, basis, source: "calibrated_est" };
  }
  return { cap: DEFAULT_CAPS[key], basis: DEFAULT_CAP_BASIS, source: "default_est" };
}

/**
 * Estimated % of a cap: the window's count in the cap's own `basis` (a token
 * field, or `weighted_tokens`). No cap returns no number at all, so nothing
 * downstream can draw a fill from it. Not clamped: over 100 means the cap is
 * wrong or exceeded, and both are worth seeing.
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
