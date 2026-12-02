#!/usr/bin/env node
//
// Gemini token totals from this Mac's Antigravity transcripts: rolling 5-hour
// and 7-day sums of the token counts each PLANNER_RESPONSE line records, plus
// an `activity` block (active dates, 7d tool calls, 14d hourly turns) that
// stats.mjs folds into the combined streak / top tool / peak hour.
// Written into cache/stats.json under `gemini`, so the widget's existing `cat`
// picks it up with no extra command.
//
// SCOPE: <brain>/*/.system_generated/logs/transcript.jsonl on this Mac only.
// No network, no Google credentials. Not an account quota: the % is against a
// user cap from config.json or a default reference cap, and is labelled EST.
//
// COST: launchd ticks every 60s, so this must be cheap on battery. Files whose
// mtime is older than 15 days cannot hold a call inside any window (7d tokens,
// 14 local dates for peak hour, plus a day of DST margin) and are never opened. The rest are parsed once and kept in cache/gemini-index.json
// keyed by path, mtime and size; a normal run re-reads only the session file
// being written, and a run with no live session reads no transcript at all.
//
// Run directly (`node poller/gemini-stats.mjs`) or let poll.mjs call
// runGeminiIfDue().

import { readdirSync, readFileSync, lstatSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_PATH, CONFIG_PATH } from "./lib.mjs";
import {
  parseGeminiTranscript,
  windowTotals,
  readCalibration,
  estimateFor,
  capFor,
  activityFor,
  WINDOW_5H_MS,
  WINDOW_7D_MS,
  SCAN_CUTOFF_MS,
} from "./gemini-stats-lib.mjs";

export const BRAIN_DIR =
  process.env.CLAUDE_USAGE_GEMINI_BRAIN || join(homedir(), ".gemini", "antigravity", "brain");
const STATS_PATH = join(dirname(CACHE_PATH), "stats.json");
const INDEX_PATH = join(dirname(CACHE_PATH), "gemini-index.json");
// v2 adds per-file `replies` and `tools`; a v1 index is discarded and rebuilt once.
const INDEX_VERSION = 2;
const TRANSCRIPT_SEGMENTS = [".system_generated", "logs", "transcript.jsonl"];

/** The 5h window moves turn by turn; two minutes keeps it fresh at ~nil cost. */
export const GEMINI_INTERVAL_MS = 2 * 60 * 1000;

/** lstat that treats a vanished path as absent; anything else is a real error. */
function lstatOrNull(p) {
  try {
    return lstatSync(p);
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return null;
    throw e;
  }
}

/**
 * Every transcript under the brain dir modified within the 14-day activity
 * window (the token sums only need 7 days; the combined peak hour needs 14).
 * Every path segment is lstat'ed and symlinks are SKIPPED, never followed: a
 * linked session dir would count its calls twice, and a link can point
 * anywhere on disk.
 *
 * @returns {{ files: Array<{ path: string, mtimeMs: number, size: number }>, skippedOld: number, symlinks: number } | null}
 *   null when the brain dir itself does not exist (Antigravity not installed).
 */
export function listGeminiTranscripts(root, now) {
  const rootSt = lstatOrNull(root);
  if (!rootSt || !rootSt.isDirectory()) return null;
  const files = [];
  let skippedOld = 0;
  let symlinks = 0;
  for (const ent of readdirSync(root, { withFileTypes: true })) {
    if (ent.isSymbolicLink()) {
      symlinks += 1;
      continue;
    }
    if (!ent.isDirectory()) continue;
    let p = join(root, ent.name);
    let st = null;
    let linked = false;
    for (const seg of TRANSCRIPT_SEGMENTS) {
      p = join(p, seg);
      st = lstatOrNull(p);
      if (!st) break;
      if (st.isSymbolicLink()) {
        linked = true;
        break;
      }
    }
    if (linked) symlinks += 1;
    if (!st || linked || !st.isFile()) continue;
    if (st.mtimeMs <= now - SCAN_CUTOFF_MS) {
      skippedOld += 1;
      continue;
    }
    files.push({ path: p, mtimeMs: st.mtimeMs, size: st.size });
  }
  return { files, skippedOld, symlinks };
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`; // a manual run may overlap a launchd tick
  writeFileSync(tmp, `${JSON.stringify(obj)}\n`, "utf8");
  renameSync(tmp, path);
}

/** Only the `gemini` block is used; the cookie is never touched here. */
function readGeminiConfig() {
  let raw;
  try {
    raw = readFileSync(CONFIG_PATH, "utf8");
  } catch {
    return { calibration: null, error: null }; // no config: uncalibrated
  }
  try {
    return readCalibration(JSON.parse(raw));
  } catch (e) {
    return { calibration: null, error: `config/config.json is not valid JSON: ${e.message}` };
  }
}

/** Rescan changed transcripts, then sum both windows from the merged index. */
export function computeGemini(now = Date.now()) {
  const { calibration, error: configError } = readGeminiConfig();
  const listed = listGeminiTranscripts(BRAIN_DIR, now);
  const base = {
    schema: 1,
    computed_at: new Date(now).toISOString(),
    scope: "this Mac's Antigravity transcripts",
    calibration,
  };
  if (!listed) {
    // Null, not zero: with no transcript dir there is nothing to count.
    return { ...base, status: "no_source", w5h: null, w7d: null, last_error: configError };
  }

  const idx = readJson(INDEX_PATH);
  const prev = idx?.version === INDEX_VERSION ? idx.files : {};
  const files = {};
  const unreadable = [];
  let reparsed = 0;
  let missingFiles = 0;
  for (const f of listed.files) {
    const old = prev[f.path];
    if (old && old.mtimeMs === f.mtimeMs && old.size === f.size) {
      files[f.path] = old;
      continue;
    }
    try {
      files[f.path] = { mtimeMs: f.mtimeMs, size: f.size, ...parseGeminiTranscript(readFileSync(f.path, "utf8")) };
      reparsed += 1;
    } catch (e) {
      unreadable.push(`${f.path}: ${e.message}`);
      if (old) files[f.path] = old; // last good parse beats nothing
      else missingFiles += 1;
    }
  }
  // Only listed (in-window) files are kept, so the index prunes itself.
  writeJsonAtomic(INDEX_PATH, { version: INDEX_VERSION, files });

  const entries = [];
  const replies = [];
  const tools = [];
  let badLines = 0;
  let incomplete = 0;
  for (const f of Object.values(files)) {
    for (const e of f.entries) entries.push(e);
    for (const ts of f.replies) replies.push(ts);
    for (const t of f.tools) tools.push(t);
    badLines += f.badLines;
    incomplete += f.incomplete;
  }
  // Either an unread file or a call whose counts were unusable means the sums
  // undercount; say so on the row instead of rendering a short total as exact.
  const partial = missingFiles > 0 || incomplete > 0;
  const w5h = { ...windowTotals(entries, now, WINDOW_5H_MS), partial };
  const w7d = { ...windowTotals(entries, now, WINDOW_7D_MS), partial };
  const errors = [configError, unreadable.length ? `${unreadable.length} transcript(s) unreadable` : null].filter(Boolean);

  return {
    ...base,
    status: "ok",
    w5h,
    w7d,
    est_5h: estimateFor(w5h, capFor(calibration, configError, "cap_5h_tokens")),
    est_7d: estimateFor(w7d, capFor(calibration, configError, "cap_7d_tokens")),
    // Only an unread file can hide activity; a turn with bad token counts is
    // still dated, so it still counts here.
    activity: { ...activityFor(replies, tools, now), partial: missingFiles > 0 },
    scanned: {
      files: listed.files.length,
      reparsed,
      skipped_old: listed.skippedOld,
      symlinks_skipped: listed.symlinks,
      entries: entries.length,
      bad_lines: badLines,
      incomplete,
      unreadable,
    },
    last_error: errors.length ? errors.join("; ") : null,
  };
}

/**
 * Recompute when the last `gemini` block is older than GEMINI_INTERVAL_MS and
 * merge it into stats.json, leaving every other key alone. A failure keeps the
 * previous numbers with the error recorded on them. Returns the error or null.
 */
export function runGeminiIfDue(now = Date.now(), { force = false } = {}) {
  const stats = readJson(STATS_PATH) ?? {};
  const prev = stats.gemini ?? null;
  const age = now - Date.parse(prev?.computed_at ?? "");
  if (!force && age >= 0 && age < GEMINI_INTERVAL_MS) return null;
  try {
    writeJsonAtomic(STATS_PATH, { ...stats, gemini: computeGemini(now) });
    return null;
  } catch (e) {
    const msg = `gemini scan failed: ${e.message}`;
    try {
      writeJsonAtomic(STATS_PATH, {
        ...stats,
        gemini: { ...(prev ?? { schema: 1, status: "error", computed_at: null }), last_error: msg },
      });
    } catch (writeErr) {
      return `${msg}; could not record it either: ${writeErr.message}`;
    }
    return msg;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const err = runGeminiIfDue(Date.now(), { force: true });
  if (err) {
    console.error(err);
    process.exit(1);
  }
  const g = readJson(STATS_PATH)?.gemini;
  console.log(JSON.stringify(g?.scanned ? { ...g, scanned: { ...g.scanned, unreadable: g.scanned.unreadable.length } } : g, null, 2));
}
