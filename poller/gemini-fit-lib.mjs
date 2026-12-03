// Calibration fit for the Gemini EST % (SPEC Part 3, C4-C7). Pure: the CLI in
// tools/calibrate-gemini.mjs reads the log and config and prints the result.
//
// MODEL. One shared meter (E0), so one weight vector for both windows and one
// cap per window. Observation i's weighted tokens are
//   X_i = sum over models m of weightedCount(in_im, cr_im, out_im, m, weights)
// (the one definition, TW6), and its used fraction p_i ~ X_i / cap_window. For
// fixed weights each cap is closed-form least squares,
//   1/cap = sum(X_i p_i) / sum(X_i^2),
// so the search only walks the weights, on bounded grids (C6).
//
// HELD, not fitted: the input token weight (reported at its effective held
// value). FIXED at 1: the carbon model weight (the scale is otherwise
// unidentifiable) and the unknown model weight (a mix of models, so a fitted
// value would fit the log's mix, not a model).

import { weightedCount, TOKEN_BASIS_PRESETS, DEFAULT_TOKEN_BASIS, WINDOW_5H_MS, WINDOW_7D_MS } from "./gemini-stats-lib.mjs";
import { MODEL_KEYS } from "./gemini-links.mjs";

export const LOG_SCHEMA = 1;
export const DEFAULT_METER = "gemini";
export const WINDOW_PERIODS = Object.freeze({ "5h": WINDOW_5H_MS, "7d": WINDOW_7D_MS });
const WINDOW_KEYS = Object.freeze(["5h", "7d"]);

/** A 1% reading is dominated by the UI's +-0.5pp rounding. */
export const MIN_USED_PCT = 10;
/** Above this unknown-model share a residual is flagged: its weight is a guess. */
export const UNKNOWN_HEAVY_SHARE = 0.1;
/** A share that moves less than this is collinear with the cap. */
export const MIN_SHARE_SPREAD = 0.1;
/** Relative pivot tolerance for the rank check (columns scaled to max 1). */
export const RANK_TOL = 1e-9;
export const MIN_OBS_PER_CAP = 2;
export const MAX_SWEEPS = 10;
export const MAX_FIT_OBS = 200;
/** The coarse pass samples every 4th grid point. */
export const COARSE_STRIDE = 4;

const snap = (x) => Math.round(x * 1e6) / 1e6;
const linearGrid = (from, step, n) => Object.freeze(Array.from({ length: n }, (_, i) => snap(from + i * step)));

export const GRIDS = Object.freeze({
  // A cached read costs between nothing and a fresh input token.
  cache_read: linearGrid(0, 0.05, 21),
  // Output priced 1/4x to 8x input; quarter-octave steps because price ratios are geometric.
  output: Object.freeze(Array.from({ length: 21 }, (_, i) => snap(2 ** (-2 + i / 4)))),
  // Other models 0.1x to 2x carbon, the anchor fixed at 1.
  hydrogen: linearGrid(0.1, 0.05, 39),
  neon: linearGrid(0.1, 0.05, 39),
});
/** Fit order, also the rank check's fixed drop order (C5). */
export const FITTABLE = Object.freeze(["cache_read", "output", "hydrogen", "neon"]);

const CARBON = MODEL_KEYS.indexOf("carbon");
const UNKNOWN = MODEL_KEYS.indexOf("unknown");
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isCount = (n) => Number.isInteger(n) && n >= 0;
const r4 = (x) => (typeof x === "number" && Number.isFinite(x) ? Math.round(x * 1e4) / 1e4 : null);

/** The fit's weight vector -> weightedCount's `weights`. */
export function weightsOf(vec) {
  return {
    // input is held, never fitted: keep the configured effective vector
    // (input is 0 for the output_tokens / cache_read_tokens bases).
    token: { input: vec.input ?? 1, cache_read: vec.cache_read, output: vec.output },
    model: { carbon: 1, hydrogen: vec.hydrogen, neon: vec.neon, unknown: 1 },
  };
}

/** X_i: an observation's weighted tokens, through weightedCount only. */
export function xOf(obs, weights) {
  let x = 0;
  for (let k = 0; k < MODEL_KEYS.length; k += 1) {
    const c = obs.comps[k];
    x += weightedCount(c[0], c[1], c[2], MODEL_KEYS[k], weights);
  }
  return x;
}

/**
 * The fast path (C6): X_i is linear in any single weight, so within a 1-D
 * scan X_i = A_i + w B_i, with A and B computed once through weightedCount.
 */
export function linearize(obsList, vec, param) {
  const w0 = weightsOf({ ...vec, [param]: 0 });
  const w1 = weightsOf({ ...vec, [param]: 1 });
  const A = new Float64Array(obsList.length);
  const B = new Float64Array(obsList.length);
  for (let i = 0; i < obsList.length; i += 1) {
    const a = xOf(obsList[i], w0);
    A[i] = a;
    B[i] = xOf(obsList[i], w1) - a;
  }
  return { A, B };
}

/**
 * One log line -> an observation, or the named reason it is skipped (C4).
 * @returns {{ obs: object } | { skip: string }}
 */
export function parseObservation(line, meter) {
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    return { skip: "malformed: not JSON" };
  }
  if (!isPlainObject(o)) return { skip: "malformed: not an object" };
  if (o.schema !== LOG_SCHEMA) return { skip: `other schema (${JSON.stringify(o.schema ?? null)})` };
  if (o.meter !== meter) return { skip: `other meter (${JSON.stringify(o.meter ?? null)})` };
  if (!Object.hasOwn(WINDOW_PERIODS, o.window)) return { skip: "malformed: window" };
  if (typeof o.exhausted !== "boolean") return { skip: "malformed: exhausted" };
  if (o.exhausted ? o.pct_left !== null : !(typeof o.pct_left === "number" && o.pct_left >= 0 && o.pct_left <= 100)) {
    return { skip: "malformed: pct_left" };
  }
  const at = Date.parse(o.at ?? "");
  if (!Number.isFinite(at)) return { skip: "malformed: at" };
  const b = o.breakdown;
  if (!isPlainObject(b) || !isPlainObject(b.by_model) || typeof b.partial !== "boolean") return { skip: "malformed: breakdown" };
  for (const [m, c] of Object.entries(b.by_model)) {
    if (!MODEL_KEYS.includes(m) || !isPlainObject(c) || !isCount(c.input) || !isCount(c.cache_read) || !isCount(c.output)) {
      return { skip: `malformed: breakdown.by_model.${m}` };
    }
  }
  if (b.partial) return { skip: "partial" };
  const usedPct = o.exhausted ? 100 : 100 - o.pct_left;
  if (usedPct < MIN_USED_PCT) return { skip: `under ${MIN_USED_PCT}% used` };
  const comps = MODEL_KEYS.map((m) => {
    const c = b.by_model[m];
    return c ? [c.input, c.cache_read, c.output] : [0, 0, 0];
  });
  let total = 0;
  for (const c of comps) total += c[0] + c[1] + c[2];
  const unknownTotal = comps[UNKNOWN][0] + comps[UNKNOWN][1] + comps[UNKNOWN][2];
  return {
    obs: {
      at,
      atIso: o.at,
      window: o.window,
      usedPct,
      p: usedPct / 100,
      exhausted: o.exhausted,
      comps,
      total,
      unknownShare: total > 0 ? unknownTotal / total : null,
    },
  };
}

/** SSE over the windows being fitted, each cap closed-form; Infinity if a cap has no tokens. */
function sseOf(obsList, X, windows) {
  const acc = { "5h": [0, 0, 0], "7d": [0, 0, 0] }; // sum xp, sum xx, sum pp
  for (let i = 0; i < obsList.length; i += 1) {
    const a = acc[obsList[i].window];
    const x = X[i];
    const p = obsList[i].p;
    a[0] += x * p;
    a[1] += x * x;
    a[2] += p * p;
  }
  let sse = 0;
  for (const w of windows) {
    const a = acc[w];
    if (!(a[1] > 0)) return Infinity;
    sse += Math.max(0, a[2] - (a[0] * a[0]) / a[1]);
  }
  return sse;
}

/** Caps (as 1/cap) and X at a weight vector. */
export function evaluate(obsList, vec, windows) {
  const weights = weightsOf(vec);
  const X = obsList.map((o) => xOf(o, weights));
  return { X, invcap: invcapsFor(obsList, X, windows) };
}

function invcapsFor(obsList, X, windows) {
  const invcap = {};
  for (const w of windows) {
    let sxp = 0;
    let sxx = 0;
    obsList.forEach((o, i) => {
      if (o.window !== w) return;
      sxp += X[i] * o.p;
      sxx += X[i] * X[i];
    });
    invcap[w] = sxx > 0 ? sxp / sxx : null;
  }
  return invcap;
}

const vecFrom = (held, idx) => {
  const v = { ...held };
  for (const [p, i] of Object.entries(idx)) v[p] = GRIDS[p][i];
  return v;
};

/** Scan one weight's grid (indices `at`) with the others held; lowest SSE, ties to the lower index. */
function scan1d(obsList, vec, param, at, windows, counter) {
  const { A, B } = linearize(obsList, vec, param);
  const X = new Float64Array(obsList.length);
  let best = -1;
  let bestSse = Infinity;
  for (const i of at) {
    const w = GRIDS[param][i];
    for (let n = 0; n < X.length; n += 1) X[n] = A[n] + w * B[n];
    const s = sseOf(obsList, X, windows);
    counter.evals += 1;
    if (s < bestSse) {
      bestSse = s;
      best = i;
    }
  }
  return { best, sse: bestSse };
}

const allIdx = (p) => GRIDS[p].map((_, i) => i);
const coarseIdx = (p) => allIdx(p).filter((i) => i % COARSE_STRIDE === 0);

/** Joint grid over the fitted weights at every COARSE_STRIDE-th point (C6). */
function coarseSearch(obsList, params, held, windows, counter) {
  if (params.length === 0) {
    counter.evals += 1;
    return { idx: {}, sse: sseOf(obsList, evaluate(obsList, held, windows).X, windows) };
  }
  const outer = params.slice(0, -1);
  const last = params[params.length - 1];
  const cur = { ...held };
  const idx = {};
  let best = null;
  const walk = (d) => {
    if (d === outer.length) {
      const r = scan1d(obsList, cur, last, coarseIdx(last), windows, counter);
      if (r.best >= 0 && (best === null || r.sse < best.sse)) best = { idx: { ...idx, [last]: r.best }, sse: r.sse };
      return;
    }
    const p = outer[d];
    for (const i of coarseIdx(p)) {
      cur[p] = GRIDS[p][i];
      idx[p] = i;
      walk(d + 1);
    }
  };
  walk(0);
  return best;
}

/** Coordinate descent on the full grids from `startIdx` until a sweep changes nothing. */
function coordinateDescent(obsList, params, startIdx, held, windows, counter) {
  const idx = { ...startIdx };
  const vec = vecFrom(held, idx);
  let sweeps = 0;
  while (params.length > 0 && sweeps < MAX_SWEEPS) {
    sweeps += 1;
    let changed = false;
    for (const p of params) {
      const r = scan1d(obsList, vec, p, allIdx(p), windows, counter);
      if (r.best >= 0 && r.best !== idx[p]) {
        idx[p] = r.best;
        vec[p] = GRIDS[p][r.best];
        changed = true;
      }
    }
    if (!changed) break;
  }
  return { idx, vec, sweeps };
}

/** Rank by Gaussian elimination with partial pivoting; columns scaled to max |v| = 1. */
export function matrixRank(cols) {
  if (cols.length === 0) return 0;
  const n = cols[0].length;
  const M = cols.map((c) => {
    let mx = 0;
    for (const v of c) mx = Math.max(mx, Math.abs(v));
    return Array.from(c, (v) => (mx > 0 ? v / mx : 0));
  });
  let rank = 0;
  for (let j = 0; j < M.length && rank < n; j += 1) {
    let piv = rank;
    for (let r = rank + 1; r < n; r += 1) if (Math.abs(M[j][r]) > Math.abs(M[j][piv])) piv = r;
    if (Math.abs(M[j][piv]) <= RANK_TOL) continue;
    for (const col of M) [col[rank], col[piv]] = [col[piv], col[rank]];
    for (let r = rank + 1; r < n; r += 1) {
      const f = M[j][r] / M[j][rank];
      if (f === 0) continue;
      for (let jj = j; jj < M.length; jj += 1) M[jj][r] -= f * M[jj][rank];
    }
    rank += 1;
  }
  return rank;
}

const compSum = (o, j) => o.comps[0][j] + o.comps[1][j] + o.comps[2][j] + o.comps[3][j];
const modelSum = (o, k) => o.comps[k][0] + o.comps[k][1] + o.comps[k][2];

/** First-order design column (C5): an anchor per window, then one per parameter. */
function columnFor(obsList, key) {
  if (key.startsWith("anchor:")) {
    const w = key.slice(7);
    return obsList.map((o) => (o.window === w ? compSum(o, 0) : 0));
  }
  if (key === "cache_read") return obsList.map((o) => compSum(o, 1));
  if (key === "output") return obsList.map((o) => compSum(o, 2));
  const k = MODEL_KEYS.indexOf(key);
  return obsList.map((o) => modelSum(o, k));
}

/** Rank of the anchors plus `params`, as a count check: full column rank or not. */
function designFullRank(obsList, windows, params) {
  const cols = [...windows.map((w) => columnFor(obsList, `anchor:${w}`)), ...params.map((p) => columnFor(obsList, p))];
  return matrixRank(cols) === cols.length;
}

function shareSpread(obsList, share) {
  let lo = Infinity;
  let hi = -Infinity;
  for (const o of obsList) {
    if (o.total === 0) continue; // 0/0: excluded from every share check
    const s = share(o) / o.total;
    lo = Math.min(lo, s);
    hi = Math.max(hi, s);
  }
  return hi >= lo ? hi - lo : 0;
}

/**
 * C5: which caps and weights the kept observations can identify, checked
 * before any search. Everything not fitted gets a named reason.
 */
export function identify(obs, held) {
  const caps = {};
  const windows = [];
  const heldW = weightsOf(held);
  for (const w of WINDOW_KEYS) {
    const inW = obs.filter((o) => o.window === w);
    let sxx = 0;
    for (const o of inW) sxx += xOf(o, heldW) ** 2;
    if (inW.length < MIN_OBS_PER_CAP) {
      caps[w] = { value: null, fitted: false, reason: `not identifiable: ${inW.length} observation(s) in the ${w} window (need ${MIN_OBS_PER_CAP})` };
    } else if (!(sxx > 0)) {
      caps[w] = { value: null, fitted: false, reason: "not identifiable: zero weighted tokens" };
    } else {
      caps[w] = { fitted: true };
      windows.push(w);
    }
  }
  // Only observations in a fitted window enter the SSE, so only they can identify a weight.
  const usable = obs.filter((o) => windows.includes(o.window));
  const reasons = {};
  const candidates = [];
  for (const [p, j] of [["cache_read", 1], ["output", 2]]) {
    const spread = shareSpread(usable, (o) => compSum(o, j));
    if (spread < MIN_SHARE_SPREAD) reasons[p] = `not identifiable: ${p} share of total_tokens spans ${spread.toFixed(3)} (< ${MIN_SHARE_SPREAD})`;
    else candidates.push(p);
  }
  const hasCarbon = usable.some((o) => modelSum(o, CARBON) > 0);
  for (const m of ["hydrogen", "neon"]) {
    const k = MODEL_KEYS.indexOf(m);
    if (!hasCarbon) {
      reasons[m] = "not identifiable: no carbon anchor";
      continue;
    }
    if (!usable.some((o) => modelSum(o, k) > 0)) {
      reasons[m] = `not identifiable: no ${m} tokens`;
      continue;
    }
    const spread = shareSpread(usable, (o) => modelSum(o, k));
    if (spread < MIN_SHARE_SPREAD) reasons[m] = `not identifiable: ${m} share of total_tokens spans ${spread.toFixed(3)} (< ${MIN_SHARE_SPREAD})`;
    else candidates.push(m);
  }
  const fitted = [];
  for (const p of FITTABLE) {
    if (!candidates.includes(p)) continue;
    if (designFullRank(usable, windows, [...fitted, p])) fitted.push(p);
    else reasons[p] = "not identifiable: collinear";
  }
  const k = fitted.length + windows.length;
  return { caps, windows, usable, fitted, reasons, k, enough: windows.length > 0 && usable.length >= k + 2 };
}

/** C5 held values: the current effective vector, never a raw 1.0 for a token weight. */
export function heldVector(calibration) {
  const token = calibration?.token_weights ?? TOKEN_BASIS_PRESETS[calibration?.basis] ?? TOKEN_BASIS_PRESETS[DEFAULT_TOKEN_BASIS];
  const mw = calibration?.model_weights ?? {};
  return {
    input: token.input,
    cache_read: token.cache_read,
    output: token.output,
    hydrogen: Object.hasOwn(mw, "hydrogen") ? mw.hydrogen : 1,
    neon: Object.hasOwn(mw, "neon") ? mw.neon : 1,
  };
}

/** Residual rows and summary metrics at given X and caps. */
function metricsFor(obsList, X, invcap) {
  const rows = [];
  let ss = 0;
  let maxAbs = 0;
  let n = 0;
  obsList.forEach((o, i) => {
    const ic = invcap[o.window];
    const pred = typeof ic === "number" ? X[i] * ic : null;
    const res = pred === null ? null : o.p - pred;
    if (res !== null) {
      ss += res * res;
      maxAbs = Math.max(maxAbs, Math.abs(res));
      n += 1;
    }
    rows.push({
      at: o.atIso,
      window: o.window,
      used_pct: r4(o.usedPct),
      predicted_pct: pred === null ? null : r4(pred * 100),
      residual_pp: res === null ? null : r4(res * 100),
      weighted_tokens: Math.round(X[i]),
      unknown_share: r4(o.unknownShare),
      unknown_heavy: o.unknownShare !== null && o.unknownShare > UNKNOWN_HEAVY_SHARE,
      // C7: a 429 reading is censored (true use >= cap), so it biases the cap high.
      censored: o.exhausted,
    });
  });
  return { rmse_pp: n ? r4(Math.sqrt(ss / n) * 100) : null, max_residual_pp: n ? r4(maxAbs * 100) : null, residuals: rows };
}

/** The same metrics for the weights and caps config.json has today. */
function currentMetrics(obsList, calibration) {
  const token = calibration?.token_weights ?? TOKEN_BASIS_PRESETS[calibration?.basis] ?? TOKEN_BASIS_PRESETS[DEFAULT_TOKEN_BASIS];
  const weights = { token, model: calibration?.model_weights ?? null };
  const X = obsList.map((o) => xOf(o, weights));
  const refit = metricsFor(obsList, X, invcapsFor(obsList, X, WINDOW_KEYS));
  const configured = {};
  for (const w of WINDOW_KEYS) {
    const cap = calibration?.[`cap_${w}_tokens`];
    configured[w] = typeof cap === "number" && cap > 0 ? 1 / cap : null;
  }
  const anyConfigured = WINDOW_KEYS.some((w) => configured[w] !== null);
  const withCaps = anyConfigured ? metricsFor(obsList, X, configured) : null;
  return {
    weights,
    refit_caps: { rmse_pp: refit.rmse_pp, max_residual_pp: refit.max_residual_pp },
    configured_caps: withCaps ? { rmse_pp: withCaps.rmse_pp, max_residual_pp: withCaps.max_residual_pp } : null,
  };
}

/** Why a leave-one-out fold cannot be refit, or null (C6). */
function foldProblem(foldObs, windows, fitted, vec) {
  const weights = weightsOf(vec);
  for (const w of windows) {
    const inW = foldObs.filter((o) => o.window === w);
    if (inW.length < MIN_OBS_PER_CAP) return `${w} window has ${inW.length} observation(s)`;
    let sxx = 0;
    for (const o of inW) sxx += xOf(o, weights) ** 2;
    if (!(sxx > 0)) return `${w} window has zero weighted tokens`;
  }
  if (!designFullRank(foldObs, windows, fitted)) return "singular design";
  return null;
}

/**
 * Fit the log (C4-C7).
 * @param {string[]} lines  calibration-log.jsonl lines
 * @param {{ meter?: string, calibration?: object|null }} opts  calibration from readCalibration
 */
export function fitLog(lines, { meter = DEFAULT_METER, calibration = null } = {}) {
  const skipped = [];
  const kept = [];
  lines.forEach((line, i) => {
    if (!line.trim()) return;
    const r = parseObservation(line, meter);
    if (r.skip) skipped.push({ line: i + 1, reason: r.skip });
    else kept.push({ ...r.obs, line: i + 1 });
  });
  kept.sort((a, b) => a.at - b.at || a.line - b.line);
  const cut = Math.max(0, kept.length - MAX_FIT_OBS);
  const obs = kept.slice(cut);
  const held = heldVector(calibration);
  const id = identify(obs, held);

  const parameters = {
    input: { value: held.input, fixed: "anchor (token scale)" },
    carbon: { value: 1, fixed: "anchor (model scale)" },
    unknown: { value: 1, fixed: "never fitted: a mix of models" },
  };
  for (const p of FITTABLE) parameters[p] = { value: held[p], fitted: false, reason: id.reasons[p] ?? null };
  const observations = { kept: obs.length, used: id.usable.length, cut_oldest: cut, skipped };
  const base = { meter, observations, parameters, caps: id.caps };
  if (!id.enough) {
    return {
      status: "insufficient_observations",
      ...base,
      needed: id.k + 2,
      evaluations: 0,
      current: currentMetrics(id.usable.length ? id.usable : obs, calibration),
    };
  }

  const counter = { evals: 0 };
  const coarse = coarseSearch(id.usable, id.fitted, held, id.windows, counter);
  if (!coarse || !Number.isFinite(coarse.sse)) {
    return { status: "no_finite_fit", ...base, evaluations: counter.evals, current: currentMetrics(id.usable, calibration) };
  }
  const full = coordinateDescent(id.usable, id.fitted, coarse.idx, held, id.windows, counter);
  const ev = evaluate(id.usable, full.vec, id.windows);
  const fitM = metricsFor(id.usable, ev.X, ev.invcap);

  const folds = [];
  let ss = 0;
  let used = 0;
  id.usable.forEach((target, j) => {
    const foldObs = id.usable.filter((_, i) => i !== j);
    const problem = foldProblem(foldObs, id.windows, id.fitted, full.vec);
    if (problem) {
      folds.push({ at: target.atIso, window: target.window, predicted_pct: null, reason: `loo_fold_unfittable: ${problem}` });
      return;
    }
    const cd = coordinateDescent(foldObs, id.fitted, full.idx, held, id.windows, counter);
    const fe = evaluate(foldObs, cd.vec, id.windows);
    const ic = fe.invcap[target.window];
    if (typeof ic !== "number") {
      folds.push({ at: target.atIso, window: target.window, predicted_pct: null, reason: "loo_fold_unfittable: no cap" });
      return;
    }
    const pred = xOf(target, weightsOf(cd.vec)) * ic;
    const res = target.p - pred;
    ss += res * res;
    used += 1;
    folds.push({ at: target.atIso, window: target.window, predicted_pct: r4(pred * 100), residual_pp: r4(res * 100) });
  });

  const caps = {};
  for (const w of WINDOW_KEYS) {
    const ic = ev.invcap[w];
    caps[w] = id.caps[w].fitted && typeof ic === "number" && ic > 0 ? { value: Math.round(1 / ic), fitted: true } : { value: null, fitted: false, reason: id.caps[w].reason ?? "not identifiable: no positive cap" };
  }
  for (const p of id.fitted) parameters[p] = { value: full.vec[p], fitted: true, grid_index: full.idx[p] };
  const atBound = id.fitted.filter((p) => full.idx[p] === 0 || full.idx[p] === GRIDS[p].length - 1);
  const held_ = FITTABLE.filter((p) => !id.fitted.includes(p)).map((p) => ({ parameter: p, value: held[p], reason: id.reasons[p] }));

  return {
    status: "ok",
    ...base,
    caps,
    snippet: {
      gemini: {
        cap_5h_tokens: caps["5h"].value,
        cap_7d_tokens: caps["7d"].value,
        token_weights: { input: full.vec.input ?? 1, cache_read: full.vec.cache_read, output: full.vec.output },
        model_weights: { carbon: 1, hydrogen: full.vec.hydrogen, neon: full.vec.neon, unknown: 1 },
      },
    },
    held: held_,
    notes: [
      "Paste snippet.gemini's keys into config.json's gemini block, and REMOVE token_basis there: token_weights together with token_basis is a config error (caps would be in two units).",
      "Held parameters are at their current effective value (listed under held with the reason); a null cap leaves that window on its default reference cap.",
      "Censored residuals are exhausted (429) readings: true use was at least the cap, so they bias the cap high.",
    ],
    rmse_pp: fitM.rmse_pp,
    max_residual_pp: fitM.max_residual_pp,
    residuals: fitM.residuals,
    loo: { rmse_pp: used ? r4(Math.sqrt(ss / used) * 100) : null, folds_used: used, folds_total: id.usable.length, folds },
    evaluations: counter.evals,
    evaluation_budget: 3600 + 1200 * (1 + id.usable.length),
    sweeps: full.sweeps,
    at_bound: atBound,
    current: currentMetrics(id.usable, calibration),
  };
}
