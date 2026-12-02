#!/usr/bin/env node
//
// FALLBACK data path: type the percentages in by hand.
//
// This file is INTENTIONALLY self-contained - it imports nothing from lib.mjs
// and never touches the network. If the scraper breaks completely (endpoint
// moved, cookie dead, payload reshaped), this still works. Keep it that way.
//
//   Usage:  node poller/manual-entry.mjs
//     or:   node poller/manual-entry.mjs 42 61
//
//   Gemini (manual only - there is no Gemini scraper):
//           node poller/manual-entry.mjs --gemini <5h%> <weekly%> [5h_resets_at] [weekly_resets_at]
//
// Each path rewrites only its own part of cache/usage.json: Claude entry keeps
// the `gemini` block, Gemini entry keeps the Claude `data`.

import { readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { stdin, stdout, argv } from "node:process";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
// Same test-only override poll.mjs honours (see lib.mjs); unset in normal use.
const CACHE_PATH = process.env.CLAUDE_USAGE_CACHE || join(ROOT, "cache", "usage.json");

const FIELDS = [
  ["session", "5-hour limit"],
  ["weekly", "Weekly (all models)"],
];

const GEMINI_USAGE =
  "Usage: node poller/manual-entry.mjs --gemini <5h%> <weekly%> [5h_resets_at] [weekly_resets_at]\n" +
  "  percentages 0-100; reset times ISO 8601 (e.g. 2026-12-01T18:00:00Z), or '-' to leave unknown.";

function readCache() {
  try {
    return JSON.parse(readFileSync(CACHE_PATH, "utf8"));
  } catch {
    return null;
  }
}

function writeCache(obj) {
  mkdirSync(dirname(CACHE_PATH), { recursive: true });
  const tmp = `${CACHE_PATH}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(obj, null, 2)}\n`, "utf8");
  renameSync(tmp, CACHE_PATH);
}

function clamp(n) {
  return Math.max(0, Math.min(100, Math.round(n)));
}

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

/** Strict 0-100 for Gemini: an out-of-range number is a typo, not a value to clamp. */
function parseGeminiPct(raw, label) {
  const s = String(raw ?? "").replace("%", "").trim();
  // Plain decimals only: Number() would also take "1e1" or "0x10".
  const n = /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
  if (!Number.isFinite(n)) fail(`Gemini ${label}: "${raw}" is not a number.\n${GEMINI_USAGE}`);
  if (n < 0 || n > 100) fail(`Gemini ${label}: ${n} is outside 0-100.\n${GEMINI_USAGE}`);
  return Math.round(n);
}

function parseResetAt(raw, label) {
  if (raw === undefined || raw === "-" || raw === "") return null;
  // ISO 8601 date-time with an explicit zone; Date.parse alone accepts "2026"
  // or "Dec 1", and a zoneless time would be read in local time.
  const iso = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;
  const t = iso.test(raw) ? Date.parse(raw) : NaN;
  if (!Number.isFinite(t)) fail(`Gemini ${label} reset: "${raw}" is not an ISO 8601 time.\n${GEMINI_USAGE}`);
  return new Date(t).toISOString();
}

function geminiEntry(args) {
  if (args.length < 2 || args.length > 4) fail(GEMINI_USAGE);
  const prev = readCache();
  const session = {
    pct: parseGeminiPct(args[0], "5-hour"),
    resets_at: parseResetAt(args[2], "5-hour"),
  };
  const weekly = {
    pct: parseGeminiPct(args[1], "weekly"),
    resets_at: parseResetAt(args[3], "weekly"),
  };
  // Everything already in the cache (Claude data, poll state) is kept as is.
  writeCache({
    ...(prev ?? { schema: 1 }),
    gemini: {
      fetched_at: new Date().toISOString(),
      source: "manual",
      data: { session, weekly },
    },
  });
  console.log(`Saved Gemini: session=${session.pct}%  weekly=${weekly.pct}%`);
  console.log("The widget will pick this up on its next refresh (<= 30s).");
}

async function claudeEntry(args) {
  const prev = readCache();
  const data = {};

  // Non-interactive mode: one number per field as arguments.
  if (args.length) {
    if (args.length !== FIELDS.length) {
      fail("Usage: node poller/manual-entry.mjs <5hour%> <weekly%>\n       node poller/manual-entry.mjs --gemini <5h%> <weekly%> [5h_resets_at] [weekly_resets_at]");
    }
    FIELDS.forEach(([key, label], i) => {
      const n = Number(args[i]);
      if (Number.isNaN(n)) fail(`"${args[i]}" is not a number.`);
      data[key] = { label, pct: clamp(n), resets_at: prev?.data?.[key]?.resets_at ?? null };
    });
  } else {
    console.log("Enter current usage percentages (blank = keep existing value).\n");

    // Collect one answer per field. Piped stdin is read in one go: readline's
    // question() never settles once a pipe hits EOF, which would silently skip
    // the write and leave the cache untouched.
    let answers;
    if (stdin.isTTY) {
      const rl = createInterface({ input: stdin, output: stdout });
      answers = [];
      for (const [key, label] of FIELDS) {
        const old = prev?.data?.[key]?.pct;
        const hint = old != null ? ` [${old}]` : "";
        answers.push((await rl.question(`  ${label}%${hint}: `)).trim());
      }
      rl.close();
    } else {
      const chunks = [];
      for await (const c of stdin) chunks.push(c);
      const lines = Buffer.concat(chunks).toString().split("\n");
      answers = FIELDS.map((_, i) => (lines[i] ?? "").trim());
    }

    FIELDS.forEach(([key, label], i) => {
      const old = prev?.data?.[key]?.pct;
      const answer = answers[i] ?? "";

      let pct;
      if (answer === "") {
        if (old == null) fail(`  ${label}: no existing value to keep - enter a number.`);
        pct = old;
      } else {
        const n = Number(answer.replace("%", ""));
        if (Number.isNaN(n)) fail(`  ${label}: "${answer}" is not a number.`);
        pct = clamp(n);
      }
      data[key] = { label, pct, resets_at: prev?.data?.[key]?.resets_at ?? null };
    });
  }

  writeCache({
    schema: 1,
    source: "manual",
    fetched_at: new Date().toISOString(),
    stale: false,
    last_error: null,
    last_error_at: null,
    data,
    // Gemini is entered separately; a Claude entry must not wipe it.
    ...(prev?.gemini !== undefined ? { gemini: prev.gemini } : {}),
  });

  console.log(
    `\nSaved: ${FIELDS.map(([k]) => `${k}=${data[k].pct}%`).join("  ")}`
  );
  console.log("The widget will pick this up on its next refresh (<= 30s).");
}

const args = argv.slice(2).filter((a) => a !== "");
if (args[0] === "--gemini") {
  geminiEntry(args.slice(1));
} else if (args[0] === "--help" || args[0] === "-h") {
  console.log("Usage: node poller/manual-entry.mjs [<5hour%> <weekly%>]");
  console.log(GEMINI_USAGE.replace("Usage: ", "       "));
} else {
  await claudeEntry(args);
}
