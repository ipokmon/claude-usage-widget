// Pure functions behind the Gemini token rows: transcript parsing, rolling
// window totals, and the optional calibrated estimate. No I/O and no clock
// reads - `now` is always passed in - so tools/check-gemini-stats.mjs can pin
// every boundary.
//
// SOURCE: Antigravity's local transcript.jsonl files. Each PLANNER_RESPONSE
// line is one model call and carries its own token counts. These are this
// Mac's Antigravity calls only, never an account-level quota reading; the
// percentage exists only when the user configures a cap, and is labelled EST.
//
// Null-vs-zero: an entry with a missing or malformed count is skipped and
// counted in `incomplete`, never summed as 0.

const HOUR_MS = 3600 * 1000;

export const WINDOW_5H_MS = 5 * HOUR_MS;
export const WINDOW_7D_MS = 7 * 24 * HOUR_MS;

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
 * @param {string} text
 * @returns {{ entries: number[][], badLines: number, incomplete: number }}
 */
export function parseGeminiTranscript(text) {
  const entries = [];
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
    const { input_tokens: inp, cache_read_tokens: cr, output_tokens: out } = e;
    if (Number.isNaN(ts) || !isCount(inp) || !isCount(cr) || !isCount(out)) {
      incomplete += 1;
      continue;
    }
    entries.push([ts, inp, cr, out]);
  }
  return { entries, badLines, incomplete };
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
 * Optional calibration from config.json's `gemini` block. Absent means
 * uncalibrated (counts only, no %). Present but malformed is an error, not a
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
 * Estimated % of a user-supplied cap. Uncalibrated returns no number at all,
 * so nothing downstream can draw a bar from it. Not clamped: over 100 means
 * the cap is wrong or exceeded, and both are worth seeing.
 */
export function estimateFor(totals, cap, basis) {
  if (!totals || typeof cap !== "number" || !(cap > 0)) return { status: "uncalibrated" };
  const used = totals[basis];
  if (!isCount(used)) return { status: "uncalibrated" };
  return { status: "ok", pct: Math.round((used / cap) * 100), used, cap, basis };
}
