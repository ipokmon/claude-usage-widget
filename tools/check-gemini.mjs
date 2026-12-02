#!/usr/bin/env node
//
// Gemini usage (SPEC AC9-AC15): a manual-only `gemini` block in usage.json
// that the Claude poller never wipes, and an explicit unsourced state in the
// widget when it is absent.
//
//   node tools/check-gemini.mjs
//
// Drives the real poll.mjs (fetch stubbed) and the real manual-entry.mjs with
// CLAUDE_USAGE_CACHE pointed at a scratch dir, so neither the desktop's cache
// nor the network is touched. Widget logic is pulled out of the real source
// with new Function, like check-power.mjs; JSX itself cannot run under plain
// node, so the markup is asserted at source level.

import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const dir = mkdtempSync(join(tmpdir(), "gemini-check-"));
const CACHE = join(dir, "usage.json");
const CONFIG = join(dir, "config.json");
const STUB = join(dir, "stub.mjs");
const PROJECTS = join(dir, "projects");
mkdirSync(PROJECTS);

let failed = 0;
function check(name, cond, detail = "") {
  console.log(`${cond ? "  ok  " : "  FAIL"}  ${name}${cond || !detail ? "" : `\n         ${detail}`}`);
  if (!cond) failed++;
}

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));
const writeJson = (p, o) => writeFileSync(p, JSON.stringify(o, null, 2));

writeFileSync(
  CONFIG,
  JSON.stringify({
    sessionCookie: "sessionKey=test-not-a-real-cookie",
    endpoint: "https://claude.ai/api/organizations/test/usage",
    poll: { minSeconds: 60, maxSeconds: 600 },
    fieldMap: {
      session: { pct: "five_hour.utilization", resets_at: "five_hour.resets_at", scale: 1 },
      weekly: { pct: "seven_day.utilization", resets_at: "seven_day.resets_at", scale: 1 },
    },
  })
);
chmodSync(CONFIG, 0o600);
writeFileSync(
  STUB,
  `
globalThis.fetch = async () => {
  if (process.env.STUB_MODE === "netfail") throw new TypeError("fetch failed");
  const body = {
    five_hour: { utilization: 33, resets_at: "2099-01-01T00:00:00Z" },
    seven_day: { utilization: 44, resets_at: "2099-01-07T00:00:00Z" },
  };
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
};
`
);

const env = {
  ...process.env,
  CLAUDE_USAGE_CACHE: CACHE,
  CLAUDE_USAGE_LOG: join(dir, "poller.log"),
  CLAUDE_USAGE_CONFIG: CONFIG,
  CLAUDE_PROJECTS_DIR: PROJECTS,
};

function poll(mode = "ok") {
  return spawnSync(process.execPath, ["--import", STUB, join(ROOT, "poller", "poll.mjs"), "--now"], {
    encoding: "utf8",
    env: { ...env, STUB_MODE: mode },
  });
}

function manual(args, input) {
  return spawnSync(process.execPath, [join(ROOT, "poller", "manual-entry.mjs"), ...args], {
    encoding: "utf8",
    env,
    input: input ?? "",
  });
}

const GEMINI = {
  fetched_at: "2026-12-01T10:00:00.000Z",
  source: "manual",
  data: {
    session: { pct: 12, resets_at: "2099-01-01T05:00:00.000Z" },
    weekly: { pct: 34, resets_at: "2099-01-07T00:00:00.000Z" },
  },
};

console.log("gemini: poller");

// --- a) poll.mjs preserves an existing gemini block -------------------------
writeJson(CACHE, { schema: 1, source: "scrape", fetched_at: null, data: null, gemini: GEMINI });
poll("ok");
{
  const c = readJson(CACHE);
  check("successful poll writes Claude data", c.data?.session?.pct === 33 && c.data?.weekly?.pct === 44, JSON.stringify(c.data));
  check("successful poll keeps the gemini block byte-for-byte", JSON.stringify(c.gemini) === JSON.stringify(GEMINI), JSON.stringify(c.gemini));
}
poll("netfail");
{
  const c = readJson(CACHE);
  check("failed poll records the failure", c.poll?.failures === 1, JSON.stringify(c.poll));
  check("failed poll keeps the gemini block", JSON.stringify(c.gemini) === JSON.stringify(GEMINI));
}
writeJson(CACHE, { schema: 1, data: null });
poll("ok");
check("a cache with no gemini block gets none added", !("gemini" in readJson(CACHE)));

console.log("gemini: manual entry");

// --- b) manual-entry --gemini preserves Claude, Claude entry preserves Gemini
poll("ok"); // fresh Claude data
const claudeBefore = readJson(CACHE);
let r = manual(["--gemini", "25", "60", "2099-01-01T05:00:00Z", "-"]);
{
  const c = readJson(CACHE);
  check("--gemini exits 0", r.status === 0, r.stderr);
  check(
    "--gemini writes session, weekly, source and fetched_at",
    c.gemini?.source === "manual" &&
      c.gemini?.data?.session?.pct === 25 &&
      c.gemini?.data?.weekly?.pct === 60 &&
      c.gemini?.data?.session?.resets_at === "2099-01-01T05:00:00.000Z" &&
      c.gemini?.data?.weekly?.resets_at === null &&
      Number.isFinite(Date.parse(c.gemini?.fetched_at)),
    JSON.stringify(c.gemini)
  );
  check("--gemini leaves Claude data untouched", JSON.stringify(c.data) === JSON.stringify(claudeBefore.data));
  check("--gemini leaves poll state untouched", JSON.stringify(c.poll) === JSON.stringify(claudeBefore.poll));
  check("--gemini leaves the Claude source and timestamp alone", c.source === "scrape" && c.fetched_at === claudeBefore.fetched_at);
}
const geminiAfter = readJson(CACHE).gemini;

r = manual(["42", "61"]);
{
  const c = readJson(CACHE);
  check("Claude manual entry (args) still works", r.status === 0 && c.data?.session?.pct === 42 && c.data?.weekly?.pct === 61 && c.source === "manual");
  check("Claude manual entry (args) keeps gemini", JSON.stringify(c.gemini) === JSON.stringify(geminiAfter));
}
r = manual([], "50\n\n");
{
  const c = readJson(CACHE);
  check("Claude manual entry (piped stdin) still works", r.status === 0 && c.data?.session?.pct === 50 && c.data?.weekly?.pct === 61, r.stderr);
  check("Claude manual entry (piped stdin) keeps gemini", JSON.stringify(c.gemini) === JSON.stringify(geminiAfter));
}

rmSync(CACHE);
r = manual(["--gemini", "5", "6"]);
check("--gemini with no cache file creates one holding only gemini", r.status === 0 && readJson(CACHE).gemini?.data?.weekly?.pct === 6 && !readJson(CACHE).data);

const before = readFileSync(CACHE, "utf8");
for (const [args, why] of [
  [["--gemini", "120", "5"], "above 100"],
  [["--gemini", "-1", "5"], "below 0"],
  [["--gemini", "abc", "5"], "not a number"],
  [["--gemini", "5"], "missing weekly"],
  [["--gemini", "5", "6", "not-a-date"], "bad reset time"],
  [["--gemini", "5", "6", "2026"], "a bare year as reset time"],
  [["--gemini", "5", "6", "2026-12-01T18:00:00"], "a reset time with no zone"],
  [["--gemini", "1e1", "5"], "exponent notation"],
  [["--gemini", "0x10", "5"], "hex"],
]) {
  r = manual(args);
  check(`--gemini rejects ${why} without writing`, r.status !== 0 && readFileSync(CACHE, "utf8") === before, `exit ${r.status}`);
}

console.log("gemini: widget");

// --- c) widget -------------------------------------------------------------
const src = readFileSync(join(ROOT, "widget", "claude-usage.jsx"), "utf8");

function topLevel(startsWith, end) {
  const i = src.indexOf(startsWith);
  if (i < 0) throw new Error(`not found in widget: ${startsWith}`);
  const j = src.indexOf(end, i);
  if (j < 0) throw new Error(`no end ${JSON.stringify(end)} after: ${startsWith}`);
  return src.slice(i, j + end.length);
}

const geminiViewFor = new Function(
  [
    topLevel("const GEMINI_METRICS", "];\n"),
    topLevel("function validPct(", "\n}"),
    topLevel("function geminiViewFor(", "\n}"),
    "return geminiViewFor;",
  ].join("\n")
)();

const NOW = Date.parse("2026-12-01T12:00:00Z");
for (const [cache, why] of [
  [null, "unreadable cache"],
  [{ __nocache: true }, "missing cache file"],
  [{ schema: 1, data: {} }, "no gemini key"],
  [{ schema: 1, gemini: null }, "gemini null"],
  [{ schema: 1, gemini: { data: null } }, "gemini without data"],
  [{ schema: 1, gemini: { data: { session: { pct: null }, weekly: {} } } }, "no usable percentage"],
  [{ schema: 1, gemini: { data: { session: { pct: "40" }, weekly: { pct: 140 } } } }, "string / out-of-range pct"],
]) {
  check(`unsourced when ${why}`, geminiViewFor(cache, NOW).status === "unsourced", JSON.stringify(geminiViewFor(cache, NOW)));
}

{
  const v = geminiViewFor({ gemini: GEMINI }, NOW);
  check(
    "both Gemini bars present with their numbers",
    v.status === "ok" && v.metrics.map((m) => `${m.key}=${m.pct}`).join() === "session=12,weekly=34",
    JSON.stringify(v)
  );
  check("sync age source carried through", v.fetched_at === GEMINI.fetched_at && v.source === "manual");
  check("a live window is not expired", v.metrics.every((m) => !m.expired));
}
{
  const v = geminiViewFor(
    { gemini: { ...GEMINI, data: { session: { pct: 80, resets_at: "2026-12-01T11:00:00Z" }, weekly: { pct: 0 } } } },
    NOW
  );
  check("a window that has reset is marked expired", v.metrics[0].expired === true);
  check("0% is a real value, not unsourced", v.metrics[1].pct === 0 && v.metrics[1].expired === false);
}
{
  const v = geminiViewFor({ gemini: { data: { session: { pct: 20 } } } }, NOW);
  check("one missing metric stays null (row shows unsourced, not 0%)", v.status === "ok" && v.metrics[1].pct === null);
}

// Markup, at source level.
const render = topLevel("export const render =", "\n};");
check("render draws the Gemini section from the pure view model", render.includes("<GeminiSection view={geminiViewFor(cache, Date.now())} />"));
check("render groups Claude under its own subhead", render.includes('<ProviderHead provider="claude" name="Claude" />'));
check("Claude bars go through MetricBar with provider claude", /<MetricBar[\s\S]*?provider="claude"/.test(render));
const section = topLevel("function GeminiSection(", "\n}");
check("Gemini section has a subhead", section.includes('name="Gemini"'));
check(
  "unsourced branch renders the explicit chip and the fix, no MetricBar",
  /if \(view\.status !== "ok"\) \{[\s\S]*?unsourced[\s\S]*?manual-entry --gemini[\s\S]*?\n {2}\}/.test(section) &&
    !section.split('if (view.status !== "ok")')[1].split("\n  }")[0].includes("MetricBar")
);
check("Gemini bars get provider gemini", /<MetricBar[\s\S]*?provider="gemini"/.test(section));
check("Gemini subhead shows sync age", section.includes("fmtAgo(view.fetched_at)"));
const bar = topLevel("function MetricBar(", "\n}");
check("a null pct renders a dash and no fill", bar.includes('pct === null ? "—"') && bar.includes("{pct !== null && ("));

const css = topLevel("const CSS = `", "`;");
check("Gemini ok bars use the --gemini colour", /\.cw-fill\[data-provider="gemini"\]\[data-level="ok"\]\s*\{\s*background:\s*var\(--gemini\)/.test(css));
check("--gemini is defined", /--gemini:\s*#[0-9A-Fa-f]{6}/.test(css));
check("warn/crit rules are not provider-scoped", /\n\.cw-fill\[data-level="warn"\]/.test(css) && /\n\.cw-fill\[data-level="crit"\]/.test(css));
check("no ${ inside the CSS template literal", !css.slice("const CSS = `".length, -2).includes("${"));
check("no JSX fragments in the widget", !/<>|<\/>/.test(src));
check("backticks balanced in the widget", [...src].filter((c) => c === "`").length % 2 === 0);

rmSync(dir, { recursive: true, force: true });

console.log(failed ? `\n${failed} check(s) FAILED` : "\nall gemini checks hold");
process.exit(failed ? 1 : 0);
