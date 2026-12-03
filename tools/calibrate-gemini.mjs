#!/usr/bin/env node
//
// Calibrate the Gemini EST % against readings from Antigravity's own usage
// meter (SPEC Part 3). Manual CLI: the poller never runs this.
//
//   node tools/calibrate-gemini.mjs log --window 5h|7d (--pct-left N | --exhausted) \
//        --resets-in 2h13m [--at ISO] [--meter NAME] [--note TEXT]
//   node tools/calibrate-gemini.mjs fit [--meter NAME]
//
// `log` scans the transcripts exactly as a poll tick does (scanGemini) and
// appends one JSON line to cache/calibration-log.jsonl: the UI reading, the
// window it implies (window_end = at + resets_in), and the per-model token
// counts inside it. `fit` reads that log and prints a proposed `gemini`
// config snippet with its residuals. Neither ever writes config/config.json:
// it holds the session cookie, so Ivan pastes the snippet by hand.

import { closeSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_PATH } from "../poller/lib.mjs";
import { scanGemini, readGeminiConfig, INDEX_VERSION } from "../poller/gemini-stats.mjs";
import { rangeTotals, parseAnchor, weightsFor, TOKEN_BASIS_PRESETS, DEFAULT_TOKEN_BASIS } from "../poller/gemini-stats-lib.mjs";
import { DEFAULT_METER, LOG_SCHEMA, WINDOW_PERIODS, fitLog } from "../poller/gemini-fit-lib.mjs";

export const LOG_PATH = join(dirname(CACHE_PATH), "calibration-log.jsonl");

const DAY_MS = 24 * 3600 * 1000;
/** An older `at` would put a 7d window's start past the 15-day scan horizon. */
export const MAX_AT_AGE_MS = 8 * DAY_MS;
/** The UI shows `resets in` to the minute and `% left` to the whole percent. */
const RESETS_IN_PRECISION_S = 60;
const PCT_LEFT_PRECISION = 0.5;
const MAX_NOTE_CHARS = 500;

const DURATION_RE = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/;
const PCT_RE = /^\d+(?:\.\d+)?$/;
const VALUE_FLAGS = new Set(["--window", "--pct-left", "--resets-in", "--at", "--meter", "--note"]);

/** `2h13m`, `6d23h`, `45s` -> seconds, or null. */
export function parseDuration(s) {
  if (typeof s !== "string" || !s) return null;
  const m = DURATION_RE.exec(s);
  if (!m) return null;
  const [d, h, min, sec] = m.slice(1).map((x) => (x === undefined ? 0 : Number(x)));
  return d * 86400 + h * 3600 + min * 60 + sec;
}

/**
 * Validate `log`'s flags (C1). Pure: `nowMs` is passed in.
 * @returns {{ opts: object } | { error: string }}  error names the flag
 */
export function parseLogArgs(argv, nowMs) {
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--exhausted") {
      flags.exhausted = true;
      continue;
    }
    if (!VALUE_FLAGS.has(a)) return { error: `unknown argument ${a}` };
    if (i + 1 >= argv.length) return { error: `${a} needs a value` };
    flags[a.slice(2)] = argv[(i += 1)];
  }
  const window = flags.window;
  if (!Object.hasOwn(WINDOW_PERIODS, window ?? "")) return { error: "--window must be 5h or 7d" };
  const hasPct = flags["pct-left"] !== undefined;
  if (hasPct === Boolean(flags.exhausted)) return { error: "give exactly one of --pct-left or --exhausted" };
  let pctLeft = null;
  if (hasPct) {
    const v = flags["pct-left"];
    pctLeft = PCT_RE.test(v) ? Number(v) : NaN;
    if (!Number.isFinite(pctLeft) || pctLeft < 0 || pctLeft > 100) return { error: "--pct-left must be a number from 0 to 100" };
  }
  const resetsInS = parseDuration(flags["resets-in"]);
  const periodMs = WINDOW_PERIODS[window];
  if (resetsInS === null) return { error: "--resets-in is required, e.g. 2h13m (d/h/m/s parts)" };
  if (!(resetsInS > 0) || resetsInS * 1000 > periodMs) return { error: `--resets-in must be > 0 and at most ${window}` };
  let at = nowMs;
  if (flags.at !== undefined) {
    at = parseAnchor(flags.at);
    if (Number.isNaN(at)) return { error: "--at must be ISO 8601 with a timezone, e.g. 2026-12-02T15:56:00Z" };
    if (at > nowMs) return { error: "--at is in the future" };
    if (at < nowMs - MAX_AT_AGE_MS) return { error: "--at is more than 8 days ago (past the scan horizon)" };
  }
  const meter = flags.meter ?? DEFAULT_METER;
  if (!meter) return { error: "--meter must not be empty" };
  const note = flags.note ?? null;
  if (note !== null && note.length > MAX_NOTE_CHARS) return { error: `--note must be at most ${MAX_NOTE_CHARS} characters` };
  return { opts: { window, periodMs, pctLeft, exhausted: Boolean(flags.exhausted), resetsInS, at, meter, note } };
}

/** The config's weights as `log` records them; never the error text (it can quote config.json). */
function configWeights() {
  const { calibration, error } = readGeminiConfig();
  if (error) return null;
  const basis = calibration?.basis ?? DEFAULT_TOKEN_BASIS;
  const w = weightsFor(calibration);
  return { basis, token: w ? w.token : TOKEN_BASIS_PRESETS[basis], model: w ? w.model : null };
}

function runLog(argv) {
  const nowMs = Date.now();
  const parsed = parseLogArgs(argv, nowMs);
  if (parsed.error) return fail(`log: ${parsed.error}`, 2);
  const o = parsed.opts;
  const windowEnd = o.at + o.resetsInS * 1000;
  const windowStart = windowEnd - o.periodMs;
  const scan = scanGemini(nowMs);
  if (!scan) return fail("log: no Antigravity brain dir, nothing to measure", 1);
  // C2: the observed window from the UI, summed over [window_start, at].
  const t = rangeTotals(scan.entries, windowStart, o.at, scan.incompleteAt);
  const undated = scan.incomplete - scan.incompleteAt.length;
  const byModel = {};
  for (const [m, c] of Object.entries(t.by_model)) {
    byModel[m] = { input: c.input_tokens, cache_read: c.cache_read_tokens, output: c.output_tokens };
  }
  const line = {
    schema: LOG_SCHEMA,
    logged_at: new Date(nowMs).toISOString(),
    at: new Date(o.at).toISOString(),
    window: o.window,
    meter: o.meter,
    pct_left: o.exhausted ? null : o.pctLeft,
    pct_left_precision: PCT_LEFT_PRECISION,
    resets_in_s: o.resetsInS,
    resets_in_precision_s: RESETS_IN_PRECISION_S,
    window_start: new Date(windowStart).toISOString(),
    window_end: new Date(windowEnd).toISOString(),
    exhausted: o.exhausted,
    breakdown: {
      by_model: byModel,
      turns: t.turns,
      incomplete: t.incomplete,
      partial: scan.missingFiles > 0 || undated > 0 || t.incomplete > 0,
      unknown_share: t.unknown_share,
    },
    config_weights: configWeights(),
    index_version: INDEX_VERSION,
    note: o.note,
  };
  mkdirSync(dirname(LOG_PATH), { recursive: true });
  // One write on an O_APPEND descriptor: existing lines are never rewritten.
  const fd = openSync(LOG_PATH, "a");
  try {
    writeSync(fd, `${JSON.stringify(line)}\n`);
  } finally {
    closeSync(fd);
  }
  console.log(JSON.stringify(line, null, 2));
  return 0;
}

function runFit(argv) {
  let meter = DEFAULT_METER;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--meter" && i + 1 < argv.length && argv[i + 1]) meter = argv[(i += 1)];
    else return fail(`fit: unknown argument ${argv[i]}`, 2);
  }
  let text;
  try {
    text = readFileSync(LOG_PATH, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return fail("fit: no calibration log yet; record readings with `log` first", 1);
    throw e;
  }
  const { calibration, error } = readGeminiConfig();
  const result = fitLog(text.split("\n"), { meter, calibration: error ? null : calibration });
  console.log(JSON.stringify(error ? { ...result, config_error: "config/config.json has a gemini error; held values use the default preset" } : result, null, 2));
  return 0;
}

function fail(msg, code) {
  console.error(`calibrate-gemini ${msg}`);
  return code;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  let code;
  if (cmd === "log") code = runLog(rest);
  else if (cmd === "fit") code = runFit(rest);
  else code = fail("usage: log --window 5h|7d (--pct-left N | --exhausted) --resets-in 2h13m [--at ISO] [--meter NAME] [--note TEXT] | fit [--meter NAME]", 2);
  process.exit(code);
}
