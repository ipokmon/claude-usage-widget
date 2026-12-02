#!/usr/bin/env node
//
// Derived stats from this Mac's Claude Code transcripts: streak, top tool,
// peak hour, and rolling 5h / 7d Claude Code token totals. Writes
// cache/stats.json next to usage.json; the widget reads both.
//
// SCOPE: ~/.claude/projects only - this machine's Claude Code sessions. Not
// claude.ai chats, not other machines, not cloud sessions. The card says so.
// When gemini-stats.mjs has left a fresh `gemini.activity` block, streak, top
// tool and peak hour combine it with Claude's (`providers` says which); the
// token totals never mix providers.
//
// COST: the transcripts run to hundreds of MB, so each file is parsed once and
// its replies and tool calls kept in cache/stats-index.json keyed by path,
// mtime and size. A normal run re-reads only the session file being written.
//
// Run directly (`node poller/stats.mjs`) or let poll.mjs call runStatsIfDue().

import { readdirSync, readFileSync, statSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CACHE_PATH } from "./lib.mjs";
import {
  topTool,
  peakHour,
  streak,
  firstCompleteDay,
  claudeTokenWindow,
  CLAUDE_WINDOW_5H_MS,
  CLAUDE_WINDOW_7D_MS,
  TOP_TOOL_WINDOW_DAYS,
  PEAK_HOUR_WINDOW_DAYS,
  PEAK_HOUR_MIN_SAMPLE,
} from "./stats-lib.mjs";

export const PROJECTS_DIR = process.env.CLAUDE_PROJECTS_DIR || join(homedir(), ".claude", "projects");
export const STATS_PATH = join(dirname(CACHE_PATH), "stats.json");
const INDEX_PATH = join(dirname(CACHE_PATH), "stats-index.json");
// v2 adds per-reply token usage; a v1 index is discarded and rebuilt once.
const INDEX_VERSION = 2;

/**
 * Gemini's activity block (written by gemini-stats.mjs on its own 2-minute
 * gate) is merged into streak / top tool / peak hour only while it is this
 * fresh. Older means that scanner stopped, and its windowed tallies would be
 * mixed into today's Claude counts on a different calendar.
 */
export const GEMINI_ACTIVITY_MAX_AGE_MS = 30 * 60 * 1000;

/** Streak and top tool move on the scale of hours; no need to rescan per poll. */
export const STATS_INTERVAL_MS = 10 * 60 * 1000;

/**
 * Every transcript under the projects dir. Symlinks are SKIPPED, not followed:
 * the workspace move left `-Users-ivanwu-Desktop-claude*` links pointing at the
 * real folders, and following them counts every session twice.
 */
export function listTranscripts(root) {
  const out = [];
  const walk = (dir) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      // Explicit, though a Dirent for a link is already neither file nor dir.
      if (ent.isSymbolicLink()) continue;
      const p = join(dir, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
        let st;
        try {
          st = statSync(p);
        } catch (e) {
          if (e.code === "ENOENT") continue; // deleted mid-scan by Claude Code's cleanup
          throw e;
        }
        out.push({ path: p, mtimeMs: st.mtimeMs, size: st.size });
      }
    }
  };
  walk(root);
  return out;
}

/**
 * One transcript -> its replies and tool calls, keyed by their own ids so the
 * same message seen in two files (a resumed session) merges instead of counting
 * twice. A reply is written as several lines, one per content block; the
 * message id ties them together.
 */
export function parseTranscript(text) {
  const replies = {};
  const tools = {};
  const usage = {};
  let badLines = 0;
  for (const line of text.split("\n")) {
    if (!line) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      badLines += 1; // a half-written last line of a live session, usually
      continue;
    }
    if (e?.type !== "assistant") continue;
    const ts = Date.parse(e.timestamp ?? "");
    const id = e.message?.id;
    if (Number.isNaN(ts) || !id) continue;
    if (e.message?.model === "<synthetic>") continue; // client-made, not a reply
    replies[id] = ts;
    const u = mergeUsage(usage[id], e.message.usage);
    if (u) usage[id] = u;
    for (const b of Array.isArray(e.message.content) ? e.message.content : []) {
      if (b?.type === "tool_use" && b.id && b.name) tools[b.id] = [ts, b.name];
    }
  }
  return { replies, tools, usage, badLines };
}

const isCount = (n) => Number.isInteger(n) && n >= 0;

/**
 * [input, output] for one reply. Every line of a reply repeats its usage
 * block, and a line written mid-stream can carry a lower output count than
 * the last, so the per-field max is the reply's figure; taking it also makes
 * a reply seen in two files (a resumed session) count once. A block with
 * either count missing or malformed contributes nothing, so the reply stays
 * unpriced (and counted `incomplete`) rather than summed as 0.
 */
export function mergeUsage(prev, block) {
  const inp = block?.input_tokens;
  const out = block?.output_tokens;
  if (!isCount(inp) || !isCount(out)) return prev ?? null;
  if (!prev) return [inp, out];
  return [Math.max(prev[0], inp), Math.max(prev[1], out)];
}

function readIndex() {
  try {
    const idx = JSON.parse(readFileSync(INDEX_PATH, "utf8"));
    return idx?.version === INDEX_VERSION ? idx : { version: INDEX_VERSION, files: {} };
  } catch {
    return { version: INDEX_VERSION, files: {} }; // first run, or deleted: rebuild
  }
}

function writeJsonAtomic(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(obj)}\n`, "utf8");
  renameSync(tmp, path);
}

/** A transcript we could not read at all leaves every count short. */
function markPartial(stat, missingFiles) {
  return missingFiles > 0 ? { ...stat, partial: true } : stat;
}

/**
 * Gemini's windowed tallies, if the block is fresh and well-formed; else null
 * and the stats are Claude-only (`providers` says which).
 */
export function geminiActivityFor(gemini, now) {
  const a = gemini?.activity;
  if (gemini?.status !== "ok" || !a || typeof a !== "object") return null;
  const age = now - Date.parse(gemini.computed_at ?? "");
  if (!(age >= 0 && age <= GEMINI_ACTIVITY_MAX_AGE_MS)) return null;
  return a;
}

/**
 * Rescan changed files, then compute every stat from the merged index.
 * `gemini` is the previous stats.json `gemini` block; its `activity` joins the
 * streak, top tool and peak hour when fresh.
 */
export function computeStats(now = Date.now(), gemini = null) {
  const listed = listTranscripts(PROJECTS_DIR);
  const prev = readIndex();
  const files = {};
  const unreadable = [];
  let reparsed = 0;
  let missingFiles = 0;

  for (const f of listed) {
    const old = prev.files[f.path];
    if (old && old.mtimeMs === f.mtimeMs && old.size === f.size) {
      files[f.path] = old;
      continue;
    }
    try {
      const parsed = parseTranscript(readFileSync(f.path, "utf8"));
      files[f.path] = { mtimeMs: f.mtimeMs, size: f.size, ...parsed };
      reparsed += 1;
    } catch (e) {
      unreadable.push(`${f.path}: ${e.message}`);
      // Last good parse beats nothing; with no previous parse the counts are
      // missing a file, and every stat below is flagged partial.
      if (old) files[f.path] = old;
      else missingFiles += 1;
    }
  }
  writeJsonAtomic(INDEX_PATH, { version: INDEX_VERSION, files });

  const replies = new Map();
  const tools = new Map();
  const usage = new Map();
  let badLines = 0;
  for (const entry of Object.values(files)) {
    for (const [id, ts] of Object.entries(entry.replies)) replies.set(id, ts);
    for (const [id, [ts, name]] of Object.entries(entry.tools)) tools.set(id, { ts, name });
    for (const [id, [inp, out]] of Object.entries(entry.usage ?? {})) {
      usage.set(id, mergeUsage(usage.get(id), { input_tokens: inp, output_tokens: out }));
    }
    badLines += entry.badLines;
  }

  const oldest = listed.length ? Math.min(...listed.map((f) => f.mtimeMs)) : undefined;
  const complete = firstCompleteDay(oldest);
  const replyTimes = [...replies.values()];
  const tokens = (windowMs) => {
    const w = claudeTokenWindow(replies, usage, now, windowMs, complete);
    return missingFiles > 0 ? { ...w, partial: true } : w;
  };

  // Gemini joins the combined stats; a partial Gemini scan makes them partial.
  const act = geminiActivityFor(gemini, now);
  const both = (stat) => markPartial(act?.partial ? { ...stat, partial: true } : stat, missingFiles);

  return {
    schema: 1,
    computed_at: new Date(now).toISOString(),
    scope: act ? "this Mac's Claude Code and Antigravity transcripts" : "this Mac's Claude Code transcripts",
    providers: act ? ["claude", "gemini"] : ["claude"],
    first_complete_day: complete,
    streak: both(
      streak(replyTimes, now, complete, act ? { dates: act.active_dates, firstCompleteDay: act.first_complete_day } : null)
    ),
    top_tool: both(topTool([...tools.values()], now, complete, TOP_TOOL_WINDOW_DAYS, act?.tool_counts_7d ?? null)),
    peak_hour: both(
      peakHour(replyTimes, now, complete, PEAK_HOUR_WINDOW_DAYS, PEAK_HOUR_MIN_SAMPLE, act?.hour_counts_14d ?? null)
    ),
    // Rolling, this Mac's Claude Code only; the % bars are account-wide.
    claude_tokens: { w5h: tokens(CLAUDE_WINDOW_5H_MS), w7d: tokens(CLAUDE_WINDOW_7D_MS) },
    scanned: {
      files: listed.length,
      reparsed,
      replies: replies.size,
      tool_calls: tools.size,
      bad_lines: badLines,
      unreadable,
    },
    last_error: unreadable.length ? `${unreadable.length} transcript(s) unreadable` : null,
  };
}

function readStats() {
  try {
    return JSON.parse(readFileSync(STATS_PATH, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Recompute when the last result is older than STATS_INTERVAL_MS. A failure
 * keeps the previous numbers and records the error on them, the same contract
 * usage.json has: never blank good data because one run failed.
 * Returns the error message, or null.
 */
export function runStatsIfDue(now = Date.now(), { force = false } = {}) {
  const prev = readStats();
  const age = now - Date.parse(prev?.computed_at ?? "");
  if (!force && age >= 0 && age < STATS_INTERVAL_MS) return null;
  try {
    // `gemini` is written into the same file by gemini-stats.mjs on its own
    // gate; carry it across so a Claude rescan never blanks it.
    const gemini = prev?.gemini;
    const fresh = computeStats(now, gemini ?? null);
    writeJsonAtomic(STATS_PATH, gemini ? { ...fresh, gemini } : fresh);
    return null;
  } catch (e) {
    const msg = `stats scan failed: ${e.message}`;
    try {
      writeJsonAtomic(STATS_PATH, {
        ...(prev ?? { schema: 1 }),
        computed_at: prev?.computed_at ?? null,
        last_error: msg,
        last_error_at: new Date(now).toISOString(),
      });
    } catch (writeErr) {
      return `${msg}; could not record it either: ${writeErr.message}`;
    }
    return msg;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const err = runStatsIfDue(Date.now(), { force: true });
  if (err) {
    console.error(err);
    process.exit(1);
  }
  const s = readStats();
  console.log(JSON.stringify({ ...s, scanned: { ...s.scanned, unreadable: s.scanned.unreadable.length } }, null, 2));
}
