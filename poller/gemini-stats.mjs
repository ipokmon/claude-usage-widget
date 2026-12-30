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
// 14 local dates for peak hour, plus a day of DST margin) and are never
// opened. The rest are parsed once and kept in cache/gemini-index.json keyed
// by path, inode, mtime and size. An unchanged file is not read at all, and
// the live session's file is TAILED: only the bytes appended since the last
// scan are read and parsed (poller/jsonl-tail.mjs). A run where nothing
// changed does not rewrite the index either.
//
// WINDOWS: rolling (now-5h, now] / (now-7d, now] by default. With
// gemini.reset_5h_at / reset_7d_at in config.json, a window is instead the
// fixed [window_start, resets_at) on that schedule (advanceWindow), with a
// `resets in` on the row and, for 7d, a pace line.
//
// MODELS: calls are tagged by per-turn PLANNER_RESPONSE `model` (Orchestrator)
// falling back to the transcript's Model Selection; a subagent / swarm child
// without one takes the model its parent requested for it (poller/gemini-links.mjs,
// SPEC L1-L5). Links ride the same per-file parse, so they cost no extra file read.
// so they cost no extra file read. Each window reports `by_model` and
// `unknown_share`; `token_weights` / `model_weights` add `weighted_tokens`
// through the one weightedCount() definition.
//
// Run directly (`node poller/gemini-stats.mjs`) or let poll.mjs call
// runGeminiIfDue().

import { readdirSync, readFileSync, lstatSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_PATH, CONFIG_PATH } from "./lib.mjs";
import { updateEntry, effective } from "./jsonl-tail.mjs";
import {
  GEMINI_CODEC,
  geminiWindow,
  windowSliceTotals,
  geminiPace,
  readCalibration,
  readResetAnchors,
  estimateFor,
  capFor,
  weightsFor,
  activityFor,
  WINDOW_5H_MS,
  WINDOW_7D_MS,
  SCAN_CUTOFF_MS,
} from "./gemini-stats-lib.mjs";
import { buildLinkMap, makeModelResolver } from "./gemini-links.mjs";

export const BRAIN_DIR =
  process.env.CLAUDE_USAGE_GEMINI_BRAIN || join(homedir(), ".gemini", "antigravity", "brain");
// Antigravity CLI (`agy -p`) writes transcripts in its own brain store.
// When tests isolate CLAUDE_USAGE_GEMINI_BRAIN without setting
// CLAUDE_USAGE_GEMINI_CLI_BRAIN, leave CLI unset so isolated fixtures never
// silently scan real CLI transcripts.
export const CLI_BRAIN_DIR =
  process.env.CLAUDE_USAGE_GEMINI_CLI_BRAIN !== undefined
    ? process.env.CLAUDE_USAGE_GEMINI_CLI_BRAIN || null
    : process.env.CLAUDE_USAGE_GEMINI_BRAIN !== undefined
      ? null
      : join(homedir(), ".gemini", "antigravity-cli", "brain");
export const BRAIN_SOURCES = Object.freeze([
  { source: "desktop", dir: BRAIN_DIR },
  ...(CLI_BRAIN_DIR ? [{ source: "cli", dir: CLI_BRAIN_DIR }] : []),
]);
const STATS_PATH = join(dirname(CACHE_PATH), "stats.json");
export const INDEX_PATH = join(dirname(CACHE_PATH), "gemini-index.json");
// v5 adds subagent spawns / links to each file's parse and the derived
// top-level `links` map (SPEC L4); v6 stores null placeholders for malformed
// spawns; v7 adds per-turn PLANNER_RESPONSE `e.model` attribution (Orchestrator).
// An older index is discarded and rebuilt once.
export const INDEX_VERSION = 7; // v7: per-turn PLANNER_RESPONSE e.model attribution (Orchestrator)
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
 * @returns {{ files: Array<{ path: string, ino: number, mtimeMs: number, size: number }>, skippedOld: number, symlinks: number } | null}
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
    files.push({ path: p, dev: st.dev, ino: st.ino, mtimeMs: st.mtimeMs, size: st.size });
  }
  return { files, skippedOld, symlinks };
}

/**
 * Tie-breaker when the same conversation id exists in more than one store
 * (desktop + cli): keep the larger (more complete append-only) transcript,
 * then the newer mtime, then earlier source order (desktop before cli).
 */
function preferTranscript(candidate, current) {
  if (candidate.size !== current.size) return candidate.size > current.size;
  if (candidate.mtimeMs !== current.mtimeMs) return candidate.mtimeMs > current.mtimeMs;
  return candidate.order < current.order;
}

/**
 * List transcripts across all configured Antigravity stores (desktop + CLI)
 * and dedupe so overlapping stores never double-count a conversation or
 * hardlinked file. Returns null only when none of the source dirs exist.
 *
 * @param {Array<{ source: string, dir: string }>} sources
 * @param {number} now
 */
export function listGeminiSources(sources, now) {
  let anySource = false;
  let skippedOld = 0;
  let symlinks = 0;
  let duplicates = 0;
  const bySource = {};
  const byDevIno = new Set();
  const byId = new Map();

  sources.forEach(({ source, dir }, order) => {
    const res = listGeminiTranscripts(dir, now);
    if (!res) {
      bySource[source] = { exists: false, files: 0, skipped_old: 0, symlinks_skipped: 0 };
      return;
    }
    anySource = true;
    skippedOld += res.skippedOld;
    symlinks += res.symlinks;
    bySource[source] = { exists: true, files: 0, skipped_old: res.skippedOld, symlinks_skipped: res.symlinks };
    for (const f of res.files) {
      const devIno = `${f.dev}:${f.ino}`;
      if (byDevIno.has(devIno)) {
        duplicates += 1;
        continue;
      }
      byDevIno.add(devIno);
      const id = conversationIdFor(f.path);
      const item = { ...f, id, source, order };
      const prev = byId.get(id);
      if (!prev) {
        byId.set(id, item);
      } else {
        duplicates += 1;
        if (preferTranscript(item, prev)) byId.set(id, item);
      }
    }
  });

  if (!anySource) return null;
  const files = [...byId.values()].map(({ order: _order, ...rest }) => rest);
  for (const f of files) bySource[f.source].files += 1;
  return { files, skippedOld, symlinks, duplicates, bySource };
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

/**
 * Only the `gemini` block is used; the cookie is never touched here. A bad
 * cap and a bad reset anchor are both config errors: either one means no cap
 * is applied (B3), and a bad anchor leaves both windows rolling.
 */
export function readGeminiConfig() {
  const none = { calibration: null, anchors: { reset_5h_at: null, reset_7d_at: null }, error: null };
  let raw;
  try {
    raw = readFileSync(CONFIG_PATH, "utf8");
  } catch {
    return none; // no config: default caps, rolling windows
  }
  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch (e) {
    return { ...none, error: `config/config.json is not valid JSON: ${e.message}` };
  }
  const cal = readCalibration(cfg);
  const res = readResetAnchors(cfg);
  const errors = [cal.error, res.error].filter(Boolean);
  return { calibration: cal.calibration, anchors: res.anchors, error: errors.length ? errors.join("; ") : null };
}

/** S1: a transcript's conversation id is its session directory's name. */
export const conversationIdFor = (transcriptPath) => basename(dirname(dirname(dirname(transcriptPath))));

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Bring the index up to date and return every call in the scan set, with
 * subagent models resolved (L3). Shared by computeGemini and the calibrator's
 * `log` (C2), so a logged reading sums exactly what a tick would.
 *
 * I/O stays O(changed bytes): unchanged files are index hits, live ones are
 * tailed, and a tick that read and pruned nothing neither rebuilds the link
 * map nor rewrites the index (P3).
 *
 * @returns {object|null}  null when the brain dir does not exist
 */
export function scanGemini(now, sources = BRAIN_SOURCES) {
  const listed = listGeminiSources(sources, now);
  if (!listed) return null;

  const idx = readJson(INDEX_PATH);
  const valid = idx?.version === INDEX_VERSION && isPlainObject(idx.files);
  const prev = valid ? idx.files : {};
  const files = {};
  const sourceById = new Map();
  const unreadable = [];
  let reparsed = 0;
  let tailed = 0;
  let missingFiles = 0;
  for (const f of listed.files) {
    const old = prev[f.path];
    try {
      const { entry, mode } = updateEntry(f.path, f, old, GEMINI_CODEC);
      files[f.path] = entry;
      sourceById.set(f.id, f.source);
      if (mode === "full") reparsed += 1;
      else if (mode === "append") tailed += 1;
    } catch (e) {
      unreadable.push(`${f.path}: ${e.message}`);
      if (old) {
        files[f.path] = old; // last good parse beats nothing
        sourceById.set(f.id, f.source);
      } else missingFiles += 1;
    }
  }
  // Only listed (in-window) files are kept, so the index prunes itself. With
  // nothing read and nothing pruned the index is byte-for-byte what is on
  // disk, so skip the write (the common case on a 2-minute tick with no live
  // session).
  const pruned = Object.keys(prev).length !== Object.keys(files).length;

  const parsedById = new Map();
  for (const [path, entry] of Object.entries(files)) parsedById.set(conversationIdFor(path), effective(entry, GEMINI_CODEC));

  // L4: the link map is derived, so it is rebuilt exactly when the index is
  // rewritten; a no-op tick reuses the stored one and writes nothing.
  let links;
  let linkConflicts;
  if (reparsed > 0 || tailed > 0 || pruned || !valid) {
    const built = buildLinkMap(parsedById, valid ? idx.links : null);
    links = built.links;
    linkConflicts = built.conflicts;
    writeJsonAtomic(INDEX_PATH, {
      version: INDEX_VERSION,
      files,
      links: Object.fromEntries(links),
      link_conflicts: linkConflicts,
    });
  } else {
    links = new Map(isPlainObject(idx.links) ? Object.entries(idx.links) : []);
    linkConflicts = Number.isInteger(idx.link_conflicts) ? idx.link_conflicts : 0;
  }

  const resolver = makeModelResolver(parsedById, links);
  const entries = [];
  const entriesBySource = {};
  for (const [src, info] of Object.entries(listed.bySource)) {
    if (info.exists) entriesBySource[src] = [];
  }
  const replies = [];
  const tools = [];
  const incompleteAt = [];
  let badLines = 0;
  let incomplete = 0;
  let badLinks = 0;
  let unmappedHints = 0;
  let linksResolved = 0;
  for (const [id, f] of parsedById) {
    const srcBucket = entriesBySource[sourceById.get(id)] ?? null;
    // One resolution per file, and only for a file with untagged calls.
    let fileModel = null;
    for (const e of f.entries) {
      let row = e;
      if (!e[4]) {
        if (fileModel === null) {
          fileModel = resolver.resolve(id);
          if (resolver.viaLink.has(id)) linksResolved += 1;
        }
        row = [e[0], e[1], e[2], e[3], fileModel];
      }
      entries.push(row);
      if (srcBucket) srcBucket.push(row);
    }
    for (const ts of f.replies) replies.push(ts);
    for (const t of f.tools) tools.push(t);
    for (const ts of f.incompleteAt ?? []) incompleteAt.push(ts);
    badLines += f.badLines;
    incomplete += f.incomplete;
    badLinks += (f.badLinks ?? 0) + (f.orphanResults ?? 0);
    unmappedHints += f.unmappedHints ?? 0;
  }
  return {
    listed,
    entries,
    entriesBySource,
    replies,
    tools,
    incompleteAt,
    incomplete,
    badLines,
    missingFiles,
    unreadable,
    reparsed,
    tailed,
    linkStats: {
      links: links.size,
      links_resolved: linksResolved,
      bad_links: badLinks,
      link_errors: resolver.counts.link_errors,
      link_conflicts: linkConflicts,
      unmapped_hints: unmappedHints,
    },
  };
}

/** Rescan changed transcripts, then sum both windows from the merged index. */
export function computeGemini(now = Date.now(), sources = BRAIN_SOURCES) {
  const { calibration, anchors, error: configError } = readGeminiConfig();
  const base = {
    schema: 1,
    computed_at: new Date(now).toISOString(),
    scope: "this Mac's Antigravity desktop and CLI transcripts",
    calibration,
    reset_anchors: anchors,
  };
  const scan = scanGemini(now, sources);
  if (!scan) {
    // Null, not zero: with no transcript dir there is nothing to count.
    return { ...base, status: "no_source", w5h: null, w7d: null, pace_7d: null, last_error: configError };
  }
  const { listed, entries, entriesBySource, replies, tools, incompleteAt, incomplete, badLines, missingFiles, unreadable, reparsed, tailed } = scan;

  // An unread file, an undated call with unusable counts (it could be in any
  // window), or a dated one inside this window means the sums undercount; say
  // so on the row instead of rendering a short total as exact.
  const undated = incomplete - incompleteAt.length;
  const weights = weightsFor(calibration, configError);
  const windowFor = (periodMs, anchor) => {
    const w = geminiWindow(entries, now, periodMs, anchor, incompleteAt, replies, weights);
    return { ...w, partial: missingFiles > 0 || undated > 0 || w.incomplete > 0 };
  };
  const w5h = windowFor(WINDOW_5H_MS, anchors.reset_5h_at);
  const w7d = windowFor(WINDOW_7D_MS, anchors.reset_7d_at);
  const est5h = estimateFor(w5h, capFor(calibration, configError, "cap_5h_tokens"));
  const est7d = estimateFor(w7d, capFor(calibration, configError, "cap_7d_tokens"));
  // Per-source slices over the exact same window bounds; absent store -> null (Rule 1).
  const sourceSlice = (key) =>
    listed.bySource[key]?.exists
      ? {
          w5h: windowSliceTotals(entriesBySource[key] ?? [], w5h, now, weights),
          w7d: windowSliceTotals(entriesBySource[key] ?? [], w7d, now, weights),
        }
      : null;
  const bySource = {
    desktop: sourceSlice("desktop"),
    cli: sourceSlice("cli"),
  };
  const errors = [configError, unreadable.length ? `${unreadable.length} transcript(s) unreadable` : null].filter(Boolean);

  return {
    ...base,
    status: "ok",
    w5h,
    w7d,
    by_source: bySource,
    est_5h: est5h,
    est_7d: est7d,
    pace_7d: geminiPace(w7d, est7d, now),
    // Only an unread file can hide activity; a turn with bad token counts is
    // still dated, so it still counts here.
    activity: { ...activityFor(replies, tools, now), partial: missingFiles > 0 },
    scanned: {
      files: listed.files.length,
      reparsed,
      tailed,
      skipped_old: listed.skippedOld,
      symlinks_skipped: listed.symlinks,
      duplicates_skipped: listed.duplicates,
      by_source: listed.bySource,
      entries: entries.length,
      bad_lines: badLines,
      incomplete,
      unreadable,
      ...scan.linkStats,
    },
    last_error: errors.length ? errors.join("; ") : null,
  };
}

/**
 * Recompute when the last `gemini` block is older than GEMINI_INTERVAL_MS and
 * merge it into stats.json, leaving every other key alone. A failure keeps the
 * previous numbers with the error recorded on them. Returns the error or null.
 */
export function runGeminiIfDue(now = Date.now(), { force = false, sources = BRAIN_SOURCES } = {}) {
  const stats = readJson(STATS_PATH) ?? {};
  const prev = stats.gemini ?? null;
  const age = now - Date.parse(prev?.computed_at ?? "");
  if (!force && age >= 0 && age < GEMINI_INTERVAL_MS) return null;
  try {
    writeJsonAtomic(STATS_PATH, { ...stats, gemini: computeGemini(now, sources) });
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
