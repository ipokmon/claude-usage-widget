#!/usr/bin/env node
//
// Asserts the Gemini calibrator (SPEC Part 3, C1-C8): `log` input validation
// and the line it appends, and `fit` on synthetic logs generated from known
// caps and weights (recovery, identifiability reasons, meter selection, the
// evaluation budget and the 100ms bound, the linear fast path against
// weightedCount, the pasted snippet, and leave-one-out folds).
//
//   node tools/check-calibrate.mjs
//
// Every path is redirected into a temp dir via CLAUDE_USAGE_CACHE /
// CLAUDE_USAGE_CONFIG / CLAUDE_USAGE_GEMINI_BRAIN / CLAUDE_PROJECTS_DIR before
// the modules are imported, so this never reads real transcripts or config.

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const tmp = mkdtempSync(join(tmpdir(), "cw-calibrate-"));
const BRAIN = join(tmp, "brain");
const CACHE_DIR = join(tmp, "cache");
const CONFIG = join(tmp, "config.json");
const ENV = {
  CLAUDE_USAGE_CACHE: join(CACHE_DIR, "usage.json"),
  CLAUDE_USAGE_CONFIG: CONFIG,
  CLAUDE_USAGE_GEMINI_BRAIN: BRAIN,
  CLAUDE_PROJECTS_DIR: join(tmp, "no-projects"),
};
Object.assign(process.env, ENV);
mkdirSync(ENV.CLAUDE_PROJECTS_DIR, { recursive: true });

const fit = await import("../poller/gemini-fit-lib.mjs");
const { readCalibration, weightsFor, windowTotals, WINDOW_7D_MS } = await import("../poller/gemini-stats-lib.mjs");
const { MODEL_KEYS } = await import("../poller/gemini-links.mjs");
const { INDEX_VERSION } = await import("../poller/gemini-stats.mjs");
const cli = await import("./calibrate-gemini.mjs");
const { fitLog, parseObservation, linearize, xOf, weightsOf, GRIDS, FITTABLE, DEFAULT_METER } = fit;
const CLI = join(ROOT, "tools", "calibrate-gemini.mjs");
const LOG = join(CACHE_DIR, "calibration-log.jsonl");

let failed = 0;
function check(name, ok, detail = "") {
  console.log(`  ${ok ? "ok  " : "FAIL"}  ${name}${ok ? "" : `  -> ${detail}`}`);
  if (!ok) failed += 1;
}

const H = 3600 * 1000;
const NOW = Math.floor(Date.now() / 1000) * 1000;
const iso = (ms) => new Date(ms).toISOString();

/** Deterministic PRNG so a failure reproduces. */
function mulberry32(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The truth sits on coarse-grid points, so recovery is exact when the fit works.
const TRUE = { cache_read: 0.2, output: 2, hydrogen: 0.5, neon: 1.5 };
const CAPS = { "5h": 50_000_000, "7d": 400_000_000 };

/** One log line whose reading is exactly what TRUE weights and CAPS imply. */
function line({ window, comps, at, meter = DEFAULT_METER, exhausted = false, partial = false, schema = 1, usedOverride = null, vec = TRUE, caps = CAPS }) {
  const x = xOf({ comps }, weightsOf(vec));
  const used = usedOverride ?? x / caps[window];
  return JSON.stringify({
    schema,
    logged_at: iso(at),
    at: iso(at),
    window,
    meter,
    pct_left: exhausted ? null : 100 - used * 100,
    pct_left_precision: 0.5,
    resets_in_s: 3600,
    resets_in_precision_s: 60,
    window_start: iso(at - H),
    window_end: iso(at + H),
    exhausted,
    breakdown: {
      by_model: Object.fromEntries(MODEL_KEYS.map((m, k) => [m, { input: comps[k][0], cache_read: comps[k][1], output: comps[k][2] }])),
      turns: 1,
      incomplete: 0,
      partial,
      unknown_share: null,
    },
    config_weights: null,
    index_version: 5,
    note: null,
  });
}

/**
 * Random per-model components scaled so the window reads `used` of its cap
 * under `vec`. `models` picks which models carry tokens.
 */
function comps(rand, window, used, { models = ["carbon", "hydrogen", "neon", "unknown"], vec = TRUE, caps = CAPS } = {}) {
  const raw = MODEL_KEYS.map((m) => {
    if (!models.includes(m)) return [0, 0, 0];
    const mag = m === "unknown" ? 0.03 * rand() : m === "carbon" ? 0.3 + rand() : rand() < 0.15 ? 0 : rand();
    return [mag * 1e6 * (0.2 + rand()), mag * 3e6 * rand(), mag * 1e6 * rand()];
  });
  const x = xOf({ comps: raw }, weightsOf(vec));
  const s = x > 0 ? (used * caps[window]) / x : 0;
  return raw.map((c) => c.map((v) => Math.round(v * s)));
}

/** A log of `n5` 5h and `n7` 7d readings, `exhausted` of them at 100%. */
function synthLog(seed, n5, n7, { exhausted = 0, models, vec = TRUE } = {}) {
  const rand = mulberry32(seed);
  const lines = [];
  let i = 0;
  for (const [window, n] of [["5h", n5], ["7d", n7]]) {
    for (let j = 0; j < n; j += 1) {
      const isEx = j < exhausted && window === "7d";
      const used = isEx ? 1 : 0.15 + 0.8 * rand();
      const c = comps(rand, window, used, { models, vec });
      lines.push(line({ window, comps: c, at: NOW - 6 * 24 * H + (i += 1) * 60_000, exhausted: isEx, usedOverride: isEx ? 1 : null, vec }));
    }
  }
  return lines;
}

const gridStep = (p, value) => GRIDS[p].indexOf(value);
const within1 = (p, got, want) => Math.abs(gridStep(p, got) - gridStep(p, want)) <= 1 && gridStep(p, got) >= 0;

try {
  // --- C6/C7/C8: recovery on a 60-observation synthetic log ---------------------
  console.log("fit: recovery");
  const main = synthLog(1, 40, 20, { exhausted: 2 });
  const junk = [
    "{not json",
    JSON.stringify({ schema: 2, meter: "gemini" }),
    line({ window: "5h", comps: comps(mulberry32(9), "5h", 0.5), at: NOW - H, meter: "other" }),
    line({ window: "5h", comps: comps(mulberry32(10), "5h", 0.5), at: NOW - H, partial: true }),
    line({ window: "5h", comps: comps(mulberry32(11), "5h", 0.05), at: NOW - H }),
  ];
  const res = fitLog([...main, ...junk], { calibration: null });
  check("fit runs on the synthetic log", res.status === "ok", JSON.stringify({ status: res.status, p: res.parameters, c: res.caps }));
  for (const p of FITTABLE) {
    check(`recovers ${p} within one grid step (${TRUE[p]})`, res.parameters?.[p]?.fitted === true && within1(p, res.parameters[p].value, TRUE[p]), JSON.stringify(res.parameters?.[p]));
  }
  for (const w of ["5h", "7d"]) {
    const got = res.caps?.[w]?.value;
    check(`recovers the ${w} cap`, typeof got === "number" && Math.abs(got - CAPS[w]) / CAPS[w] < 1e-3, String(got));
  }
  check("RMSE ~0 on exact synthetic readings", typeof res.rmse_pp === "number" && res.rmse_pp < 0.01, String(res.rmse_pp));
  check("C4: 60 kept, 5 skipped with named reasons", res.observations?.kept === 60 && res.observations.skipped.length === 5, JSON.stringify(res.observations?.skipped));
  const reasons = (res.observations?.skipped ?? []).map((s) => s.reason);
  check(
    "C4: malformed, other schema, other meter, partial and under-10% each named",
    ["malformed", "other schema", "other meter", "partial", "under 10% used"].every((r) => reasons.some((x) => x.startsWith(r))),
    JSON.stringify(reasons)
  );
  check("C7: exhausted readings enter at 100% used and are flagged censored", res.residuals?.filter((r) => r.censored).length === 2 && res.residuals.filter((r) => r.censored).every((r) => r.used_pct === 100));
  check("C7: residual rows carry unknown_share and unknown_heavy", res.residuals?.every((r) => typeof r.unknown_share === "number" && typeof r.unknown_heavy === "boolean"));
  check("C7: leave-one-out RMSE over every fold", res.loo?.folds_used === 60 && res.loo.folds_total === 60 && typeof res.loo.rmse_pp === "number", JSON.stringify({ u: res.loo?.folds_used, r: res.loo?.rmse_pp }));
  check("C7: current-config metrics printed beside the fit", typeof res.current?.refit_caps?.rmse_pp === "number" && res.current.configured_caps === null);
  check("C6: evaluation count within 3,600 + 1,200 x (1 + N)", res.evaluations > 0 && res.evaluations <= 3600 + 1200 * (1 + 60), String(res.evaluations));
  check("C6: no fitted parameter at a grid edge here", Array.isArray(res.at_bound) && res.at_bound.length === 0, JSON.stringify(res.at_bound));

  const times = [];
  for (let k = 0; k < 3; k += 1) {
    const t0 = performance.now();
    fitLog(main, { calibration: null });
    times.push(performance.now() - t0);
  }
  times.sort((a, b) => a - b);
  check("C6: fit + leave-one-out on 60 observations under 100ms (median of 3)", times[1] < 100, `${times.map((t) => t.toFixed(1)).join(", ")} ms`);

  // C6/C8: the fast linear path equals weightedCount.
  const obs = main.map((l) => parseObservation(l, DEFAULT_METER).obs);
  let worst = 0;
  for (const p of FITTABLE) {
    const { A, B } = linearize(obs, TRUE, p);
    for (const gi of [0, Math.floor(GRIDS[p].length / 2), GRIDS[p].length - 1]) {
      const w = GRIDS[p][gi];
      const wts = weightsOf({ ...TRUE, [p]: w });
      obs.forEach((o, i) => {
        const direct = xOf(o, wts);
        worst = Math.max(worst, Math.abs(A[i] + w * B[i] - direct) / Math.max(1, Math.abs(direct)));
      });
    }
  }
  check("C6: A_i + w B_i equals weightedCount at sampled grid points (relative 1e-6)", worst <= 1e-6, String(worst));

  // C7/C8: the snippet, pasted, validates and reproduces the fit's weighted tokens.
  const snip = res.snippet?.gemini;
  check(
    "C7: snippet holds caps, the full token_weights and every model weight incl. carbon: 1, never token_basis",
    snip && !("token_basis" in snip) && Object.keys(snip.token_weights).join() === "input,cache_read,output" && snip.model_weights.carbon === 1 && "unknown" in snip.model_weights && typeof snip.cap_5h_tokens === "number",
    JSON.stringify(snip)
  );
  check("C7: output tells Ivan to remove token_basis", res.notes?.some((n) => /remove token_basis/i.test(n)));
  const pasted = readCalibration({ sessionCookie: "x", gemini: snip });
  check("C8: the pasted snippet passes TW1/TW2 validation", pasted.error === null && pasted.calibration?.basis === "weighted_tokens", JSON.stringify(pasted));
  const pw = weightsFor(pasted.calibration);
  let mismatch = 0;
  for (const row of res.residuals ?? []) {
    const o = obs.find((x) => x.atIso === row.at);
    const ents = MODEL_KEYS.map((m, k) => [NOW - H, o.comps[k][0], o.comps[k][1], o.comps[k][2], m]);
    if (windowTotals(ents, NOW, WINDOW_7D_MS, [], pw).weighted_tokens !== row.weighted_tokens) mismatch += 1;
  }
  check("C8: the pasted weights reproduce every observation's weighted tokens", mismatch === 0 && (res.residuals?.length ?? 0) === 60, `${mismatch} mismatches`);

  // --- C5: identifiability ---------------------------------------------------
  console.log("fit: identifiability");
  const rc = mulberry32(2);
  const constLines = [];
  for (let j = 0; j < 12; j += 1) {
    const window = j < 8 ? "5h" : "7d";
    // Scaled carbon-only, then neon copied in: the reading becomes 2.5x this
    // (neon weighs 1.5), so 5-27% here reads 12.5-67.5% used.
    const c = comps(rc, window, 0.05 + 0.02 * j, { models: ["carbon"] });
    c[MODEL_KEYS.indexOf("neon")] = [...c[MODEL_KEYS.indexOf("carbon")]]; // neon always exactly half the tokens
    constLines.push(line({ window, comps: c, at: NOW - 5 * 24 * H + j * 60_000 }));
  }
  const cs = fitLog(constLines, { calibration: null });
  check("C5: a constant-share model is null with its reason, held at its current value", cs.parameters.neon.fitted === false && /neon share/.test(cs.parameters.neon.reason ?? "") && cs.parameters.neon.value === 1, JSON.stringify(cs.parameters.neon));
  check("C5: a model with no tokens is null with its reason", cs.parameters.hydrogen.fitted === false && /no hydrogen tokens/.test(cs.parameters.hydrogen.reason ?? ""), JSON.stringify(cs.parameters.hydrogen));
  const noCarbon = synthLog(3, 8, 4, { models: ["hydrogen", "unknown"] });
  const nc = fitLog(noCarbon, { calibration: null });
  check("C5: no carbon tokens -> every model weight null, 'no carbon anchor'", ["hydrogen", "neon"].every((m) => nc.parameters[m].fitted === false && /no carbon anchor/.test(nc.parameters[m].reason ?? "")), JSON.stringify(nc.parameters));
  const zeroLines = [
    ...synthLog(4, 0, 8, { models: ["carbon"] }),
    line({ window: "5h", comps: MODEL_KEYS.map(() => [0, 0, 0]), at: NOW - 2 * H, usedOverride: 0.5 }),
    line({ window: "5h", comps: MODEL_KEYS.map(() => [0, 0, 0]), at: NOW - H, usedOverride: 0.6 }),
  ];
  const zr = fitLog(zeroLines, { calibration: null });
  check("C5: a zero-token window's cap is null, 'zero weighted tokens'; the other cap still fits", zr.caps["5h"].value === null && /zero weighted tokens/.test(zr.caps["5h"].reason ?? "") && typeof zr.caps["7d"].value === "number", JSON.stringify(zr.caps));
  const held = fitLog(constLines, { calibration: readCalibration({ gemini: { token_basis: "total_tokens", model_weights: { neon: 0.7 } } }).calibration });
  check("C5: a held weight takes the current effective vector, not raw 1.0", held.parameters.neon.value === 0.7 && held.snippet?.gemini.model_weights.neon === 0.7, JSON.stringify(held.parameters.neon));
  // 7d has one reading (no cap), so 5h's two cannot carry a cap plus k weights.
  const few = fitLog(synthLog(5, 2, 1), { calibration: null });
  check("C5: fewer than k + 2 observations -> insufficient_observations, no fit", few.status === "insufficient_observations" && !("snippet" in few), JSON.stringify({ s: few.status, n: few.needed }));

  // --- C4: meter selection ---------------------------------------------------
  console.log("fit: meters");
  const other = synthLog(6, 8, 4).map((l) => JSON.stringify({ ...JSON.parse(l), meter: "other" }));
  const mixed = [...main.slice(0, 20), ...other];
  const mg = fitLog(mixed, { calibration: null });
  check("C4: default meter fits only gemini lines and names each skipped one", mg.observations.kept === 20 && mg.observations.skipped.length === 12 && mg.observations.skipped.every((s) => /^other meter/.test(s.reason)), JSON.stringify(mg.observations));
  const mo = fitLog(mixed, { meter: "other", calibration: null });
  check("C4: --meter selects the other meter's lines", mo.observations.kept === 12 && mo.observations.skipped.length === 20);

  // --- C6: an LOO fold that empties a cap window ------------------------------
  console.log("fit: leave-one-out");
  const loo = fitLog(synthLog(7, 2, 8, { models: ["carbon"] }), { calibration: null });
  const nullFolds = loo.loo?.folds.filter((f) => f.predicted_pct === null) ?? [];
  check(
    "C6: a fold leaving a cap with < 2 observations predicts null with a reason and is excluded",
    loo.status === "ok" && nullFolds.length === 2 && nullFolds.every((f) => f.window === "5h" && /^loo_fold_unfittable: /.test(f.reason)) && loo.loo.folds_used === 8,
    JSON.stringify({ s: loo.status, f: loo.loo, p: loo.parameters })
  );

  // --- C1/C2/C3: the log command ------------------------------------------------
  console.log("log command");
  const dir = join(BRAIN, "conv-secret-id", ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", created_at: iso(NOW - 2 * H), content: "<USER_SETTINGS_CHANGE>\nThe user changed setting `Model Selection` from None to Gemini 4 Carbon (High).\n</USER_SETTINGS_CHANGE>\nprompt text here" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", created_at: iso(NOW - H), input_tokens: 1000, cache_read_tokens: 500, output_tokens: 100 }),
      "",
    ].join("\n")
  );
  const CONFIG_TEXT = JSON.stringify({ sessionCookie: "sk-ant-sid01-SECRET", gemini: { model_weights: { carbon: 1, hydrogen: 0.4 } } });
  writeFileSync(CONFIG, CONFIG_TEXT);
  const runCli = (...args) => spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, ...ENV }, encoding: "utf8" });
  const logText = () => (existsSync(LOG) ? readFileSync(LOG, "utf8") : "");
  const bad = [
    ["--exhausted with --pct-left", ["--window", "5h", "--pct-left", "20", "--exhausted", "--resets-in", "1h"]],
    ["neither --pct-left nor --exhausted", ["--window", "5h", "--resets-in", "1h"]],
    ["future --at", ["--window", "5h", "--pct-left", "20", "--resets-in", "1h", "--at", iso(Date.now() + H)]],
    ["--at older than 8d", ["--window", "7d", "--pct-left", "20", "--resets-in", "1h", "--at", iso(Date.now() - 9 * 24 * H)]],
    ["--at without a timezone", ["--window", "5h", "--pct-left", "20", "--resets-in", "1h", "--at", "2026-12-02T10:00:00"]],
    ["--resets-in 0", ["--window", "5h", "--pct-left", "20", "--resets-in", "0m"]],
    ["--resets-in over the period", ["--window", "5h", "--pct-left", "20", "--resets-in", "5h1m"]],
    ["--pct-left over 100", ["--window", "5h", "--pct-left", "101", "--resets-in", "1h"]],
    ["--pct-left negative", ["--window", "5h", "--pct-left", "-1", "--resets-in", "1h"]],
    ["bad --window", ["--window", "1d", "--pct-left", "20", "--resets-in", "1h"]],
  ];
  for (const [label, args] of bad) {
    const before = logText();
    const p = runCli("log", ...args);
    check(`C1: ${label} exits non-zero and appends nothing`, p.status !== 0 && logText() === before && /--|window|argument/.test(p.stderr), `status ${p.status}: ${p.stderr}`);
  }
  check("C1: parseDuration reads d/h/m/s parts", cli.parseDuration("2h13m") === 7980 && cli.parseDuration("6d23h") === 601200 && cli.parseDuration("45s") === 45 && cli.parseDuration("2x") === null && cli.parseDuration("") === null);

  const ok = runCli("log", "--window", "5h", "--pct-left", "80", "--resets-in", "3h", "--note", "first");
  const first = logText();
  check("C1: a valid reading exits 0 and appends one line", ok.status === 0 && first.split("\n").filter(Boolean).length === 1, ok.stderr);
  const entry = JSON.parse(first.split("\n")[0] || "{}");
  const KEYS = ["schema", "logged_at", "at", "window", "meter", "pct_left", "pct_left_precision", "resets_in_s", "resets_in_precision_s", "window_start", "window_end", "exhausted", "breakdown", "config_weights", "index_version", "note"];
  check("C3: the line has exactly the schema-1 keys", JSON.stringify(Object.keys(entry)) === JSON.stringify(KEYS), Object.keys(entry).join(","));
  check(
    "C2: window from the UI reading: window_end = at + resets_in, window_start = window_end - 5h",
    Date.parse(entry.window_end) === Date.parse(entry.at) + 3 * H && Date.parse(entry.window_start) === Date.parse(entry.window_end) - 5 * H && entry.resets_in_precision_s === 60 && entry.meter === "gemini",
    JSON.stringify(entry)
  );
  check(
    "C2: breakdown sums [window_start, at] per model from a fresh scan",
    JSON.stringify(entry.breakdown?.by_model) === JSON.stringify({ carbon: { input: 1000, cache_read: 500, output: 100 } }) && entry.breakdown.turns === 1 && entry.breakdown.partial === false && entry.breakdown.unknown_share === 0,
    JSON.stringify(entry.breakdown)
  );
  check("C3: config weights recorded, index version recorded", entry.config_weights?.model?.hydrogen === 0.4 && entry.index_version === INDEX_VERSION, JSON.stringify(entry.config_weights));
  check("C3: no cookie, path, prompt text or conversation id in the line", !/SECRET|conv-secret-id|prompt text|cw-calibrate/.test(first), first);
  check("C2: log updates the index exactly as a tick would", existsSync(join(CACHE_DIR, "gemini-index.json")));
  const ex = runCli("log", "--window", "7d", "--exhausted", "--resets-in", "2d4h");
  const both = logText();
  check("C3: a second reading appends; the first line is untouched", ex.status === 0 && both.startsWith(first) && both.split("\n").filter(Boolean).length === 2, ex.stderr);
  check("C3: exhausted reading has pct_left null", JSON.parse(both.split("\n")[1]).pct_left === null && JSON.parse(both.split("\n")[1]).exhausted === true);
  // weightsOf keeps the effective token vector: no forced input: 1.
  const outW = weightsOf({ input: 0, cache_read: 0, output: 1, hydrogen: 1, neon: 1 });
  check("weightsOf preserves input 0 (output_tokens basis), not a forced 1", outW.token.input === 0 && outW.token.output === 1, JSON.stringify(outW.token));
  check("weightsOf defaults input to 1 when the vector has none", weightsOf({ cache_read: 0.2, output: 2, hydrogen: 1, neon: 1 }).token.input === 1);
  const heldOut = fit.heldVector({ basis: "output_tokens" });
  check("heldVector carries the preset's input weight (0 for output_tokens)", heldOut.input === 0 && heldOut.output === 1, JSON.stringify(heldOut));
  const heldTw = fit.heldVector({ token_weights: { input: 2, cache_read: 0.5, output: 4 } });
  check("heldVector carries configured token_weights.input unchanged", heldTw.input === 2 && weightsOf(heldTw).token.input === 2, JSON.stringify(heldTw));
  const f = runCli("fit");
  let fo = null;
  try {
    fo = JSON.parse(f.stdout);
  } catch {
    fo = null;
  }
  check("C7: fit prints JSON (two readings: insufficient, said so)", f.status === 0 && fo?.status === "insufficient_observations", `${f.status} ${f.stderr}`);
  check("C7: fit never writes config.json", readFileSync(CONFIG, "utf8") === CONFIG_TEXT);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
  console.log(`\n${failed} check(s) FAILED`);
  process.exit(1);
}
console.log("\nall calibrate checks pass");
