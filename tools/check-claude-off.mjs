#!/usr/bin/env node
// Claude-off auto-hide (Dec 27 cutover, Phase 3 slice 3a): when the Claude
// poller is unloaded or cache/usage.json is gone, the widget drops the Claude
// rows and the card collapses to the Gemini 5h/7d bars. Reads the real widget
// source and README, so it cannot drift from either.
//
//   node tools/check-claude-off.mjs

import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(join(ROOT, "widget", "claude-usage.jsx"), "utf8");
const readme = readFileSync(join(ROOT, "README.md"), "utf8");

let failures = 0;
const check = (ok, msg) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${msg}`);
  if (!ok) failures += 1;
};

/** Source of a top-level declaration, from its first line to `end`. */
function topLevel(startsWith, end) {
  const i = src.indexOf(startsWith);
  if (i < 0) throw new Error(`not found in widget: ${startsWith}`);
  const j = src.indexOf(end, i);
  if (j < 0) throw new Error(`no end ${JSON.stringify(end)} after: ${startsWith}`);
  return src.slice(i, j + end.length);
}

// ---- pollerStateFor --------------------------------------------------------
const pollerStateFor = new Function(`${topLevel("function pollerStateFor(", "\n}")}; return pollerStateFor;`)();
for (const [input, want] of [
  ["loaded\n", "loaded"],
  ["unloaded\n", "unloaded"],
  ["\nunloaded\n", "unloaded"],
  ["unknown\n", "unknown"],
  ["", "unknown"],
  [undefined, "unknown"],
  ["something else", "unknown"],
]) {
  check(pollerStateFor(input) === want, `pollerStateFor(${JSON.stringify(input)}) === ${want}`);
}

// ---- claudeOffReason: the decision table -----------------------------------
const claudeOffReason = new Function(
  `${topLevel("const CLAUDE_OFF_STALE_MS", ";\n")}\n${topLevel("function claudeOffReason(", "\n}")}; return claudeOffReason;`,
)();
const NOW = Date.parse("2026-12-27T12:00:00Z");
const hoursAgo = (h) => new Date(NOW - h * 3600 * 1000).toISOString();
const base = { poller: "loaded", noCache: false, fetchedAt: hoursAgo(0.1), hasGemini: true, now: NOW };
const cases = [
  ["healthy: loaded poller, fresh cache", {}, null],
  ["poller unloaded, fresh cache", { poller: "unloaded" }, "poller_unloaded"],
  ["poller unloaded, no cache", { poller: "unloaded", noCache: true, fetchedAt: undefined }, "no_cache"],
  ["manual entry with poller unloaded stays visible", { poller: "unloaded", source: "manual" }, null],
  ["manual entry with poller unknown and 25h old stays visible", { poller: "unknown", source: "manual", fetchedAt: hoursAgo(25) }, null],
  ["config disabled (source: disabled) with loaded poller", { poller: "loaded", source: "disabled" }, "config_disabled"],
  ["config disabled (source: disabled) with no Gemini stays visible", { poller: "loaded", source: "disabled", hasGemini: false }, null],
  ["cache missing, poller loaded", { noCache: true, fetchedAt: undefined }, "no_cache"],
  ["cache missing, poller unknown", { poller: "unknown", noCache: true, fetchedAt: undefined }, "no_cache"],
  ["poller loaded but failing for a week: stays visible (stale badge owns it)", { fetchedAt: hoursAgo(24 * 7) }, null],
  ["poller unknown, cache 25h old", { poller: "unknown", fetchedAt: hoursAgo(25) }, "stale_off"],
  ["poller unknown, cache 23h old", { poller: "unknown", fetchedAt: hoursAgo(23) }, null],
  ["poller unknown, fetched_at null (never fetched)", { poller: "unknown", fetchedAt: null }, null],
  ["poller unknown, fetched_at garbage", { poller: "unknown", fetchedAt: "not a date" }, null],
  ["no Gemini rows to show: never hide, poller unloaded", { poller: "unloaded", hasGemini: false }, null],
  ["no Gemini rows to show: never hide, cache missing", { noCache: true, hasGemini: false }, null],
  ["no Gemini rows to show: never hide, stale + unknown", { poller: "unknown", fetchedAt: hoursAgo(99), hasGemini: false }, null],
];
for (const [name, over, want] of cases) {
  const got = claudeOffReason({ ...base, ...over });
  check(got === want, `${name}: ${JSON.stringify(got)}`);
}

// ---- command: poller segment is well-formed --------------------------------
const consts = [
  "const STATS_SEPARATOR",
  "const POWER_SEPARATOR",
  "const POLLER_SEPARATOR",
  "const POLLER_LABEL",
  "const MUSE_CFG_SEPARATOR",
  "const MUSE_SEPARATOR",
]
  .map((s) => topLevel(s, ";\n"))
  .join("\n");
const commandDecl = topLevel("export const command =", ";\n").replace("export const command =", "const command =");
const buildCommand = (label) =>
  new Function(
    `const PROJECT = ${JSON.stringify(ROOT)};\n${consts.replace(/const POLLER_LABEL = "[^"]*"/, `const POLLER_LABEL = ${JSON.stringify(label)}`)}\n${commandDecl}\nreturn command;`,
  )();
const POLLER_SEPARATOR = new Function(`${consts}; return POLLER_SEPARATOR;`)();
const MUSE_CFG_SEPARATOR = new Function(`${consts}; return MUSE_CFG_SEPARATOR;`)();
const POLLER_LABEL = new Function(`${consts}; return POLLER_LABEL;`)();
check(POLLER_LABEL === "com.claude-usage-poller", "poller label matches the launchd plist label");
check(
  readFileSync(join(ROOT, "launchd", "com.claude-usage-poller.plist.template"), "utf8").includes(`<string>${POLLER_LABEL}</string>`),
  "plist template Label is the one the widget asks launchctl about",
);

const run = (cmd) => spawnSync("/bin/sh", ["-c", cmd], { encoding: "utf8" });
const pollerWord = (out) => ((out.split(POLLER_SEPARATOR)[1] ?? "").split(MUSE_CFG_SEPARATOR)[0] ?? "").trim();

const live = run(buildCommand(POLLER_LABEL));
check(live.status === 0, `command exits 0 (got ${live.status}: ${live.stderr.trim()})`);
check(
  ["loaded", "unloaded", "unknown"].includes(pollerWord(live.stdout)),
  `real label reports a known word (got ${JSON.stringify(pollerWord(live.stdout))})`,
);

// A label launchd cannot have must never read "loaded". It reads "unloaded"
// where launchctl is usable; in a sandbox that blocks launchctl it can only be
// "unknown", which is the safe answer (Claude rows stay), so that is reported
// as a skip rather than a pass.
const bogus = run(buildCommand("com.example.claude-usage-check-no-such-job"));
const bogusWord = pollerWord(bogus.stdout);
check(bogusWord !== "loaded", `nonexistent label never reads loaded (got ${JSON.stringify(bogusWord)})`);
const usable = run("launchctl list >/dev/null 2>&1").status === 0;
if (usable) {
  check(bogusWord === "unloaded", "launchctl usable: nonexistent label reads unloaded (status 113 mapping)");
} else {
  console.log("SKIP launchctl is blocked in this environment: the 113 -> unloaded mapping was not exercised");
}

// ---- render wiring ---------------------------------------------------------
check(
  src.includes("const showClaude = Boolean(hasData) && !claudeOff;"),
  "Claude rows are gated on showClaude (data present and not off)",
);
check(/\{showClaude &&\s*METRIC_ORDER\.map\(/.test(src), "the Claude metric rows render only when showClaude");
check(src.includes("{!hasData && !claudeOff && ("), "the empty-state text is suppressed when Claude is off");
check(src.includes("{showClaude && stale && ("), "the stale badge belongs to the Claude rows only");
check(src.includes("{(showClaude || claudeOff) && <StatsRow stats={stats} />}"), "the stats strip stays in both states");
check(
  /<GeminiSection gemini=\{stats\?\.gemini\} \/>/.test(src) &&
    !/(&&|\?|:)\s*<GeminiSection/.test(src),
  "GeminiSection is rendered unconditionally (its own no_source rule decides)",
);
check(src.includes("hasGemini: geminiVisible(stats?.gemini)"), "off is only possible when the Gemini rows will render");
check(src.includes("if (!geminiVisible(gemini)) return null;"), "GeminiSection and the off rule share one visibility test");
check(!/<>|<\/>/.test(src), "no JSX fragments (Übersicht has no React in scope)");

// ---- layout arithmetic, from the real CSS ----------------------------------
const css = topLevel("const CSS = `", "`;").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
const px = (re, what) => {
  const m = css.match(re);
  if (!m) throw new Error(`CSS rule not found: ${what}`);
  return Number(m[1]);
};
const stackGap = px(/\.cw-metrics \{[^}]*?gap: ([0-9.]+)px/, ".cw-metrics gap");
const gemGap = px(/\.cw-gem \{[^}]*?gap: ([0-9.]+)px/, ".cw-gem gap");
const topH = px(/\.cw-gem-top \{[^}]*?height: ([0-9.]+)px/, ".cw-gem-top height");
const topMb = px(/\.cw-gem-top \{[^}]*?margin-bottom: ([0-9.]+)px/, ".cw-gem-top margin-bottom");
const trackH = px(/\.cw-track \{ height: ([0-9.]+)px/, ".cw-track height");
const paceMt = px(/\.cw-pace \{ margin-top: ([0-9.]+)px/, ".cw-pace margin-top");
const gemPaceH = px(/\.cw-gem \.cw-pace \{[^}]*?height: ([0-9.]+)px/, ".cw-gem .cw-pace height");

const row = topH + topMb + trackH; // 24
const gemRolling = row + gemGap + row; // 57, no leading gap
const gemAnchored = gemRolling + paceMt + gemPaceH; // 74
// The live Claude block: session row, gap, weekly row + its pace line. The
// Claude line boxes are ASSUMED equal to the Gemini ones pinned above (the
// design aligned them); the widget has not been measured in a browser.
const claudeBlock = row + stackGap + row + paceMt + gemPaceH; // 74
const CARD_PRE_GEMINI = 301.5; // README: card before any Gemini rows
const SERVER_MONITOR_GAP = 5; // top - card height, from 372.5 / 367.5 and 389.5 / 384.5

check(row === 24, `bar row is 24px (got ${row})`);
check(stackGap + gemRolling === 66, `Claude-on Gemini section is 66px rolling (got ${stackGap + gemRolling})`);
check(stackGap + gemAnchored === 83, `Claude-on Gemini section is 83px anchored (got ${stackGap + gemAnchored})`);
check(CARD_PRE_GEMINI + stackGap + gemRolling === 367.5, "Claude-on card is 367.5px rolling");
check(CARD_PRE_GEMINI + stackGap + gemAnchored === 384.5, "Claude-on card is 384.5px anchored");

// Off: the Claude block and the stack gap that preceded the Gemini section go.
const offRolling = CARD_PRE_GEMINI - claudeBlock + gemRolling;
const offAnchored = CARD_PRE_GEMINI - claudeBlock + gemAnchored;
check(offRolling === 284.5, `Claude-off card is 284.5px rolling (got ${offRolling})`);
check(offAnchored === 301.5, `Claude-off card is 301.5px anchored (got ${offAnchored})`);
check(367.5 - offRolling === claudeBlock + stackGap && 384.5 - offAnchored === claudeBlock + stackGap, "collapse is 83px in either Gemini mode");

// The README must state the numbers the CSS produces.
for (const [value, what] of [
  [offRolling, "off card, rolling"],
  [offAnchored, "off card, anchored"],
  [offRolling + SERVER_MONITOR_GAP, "server-monitor top, rolling"],
  [offAnchored + SERVER_MONITOR_GAP, "server-monitor top, anchored"],
]) {
  check(readme.includes(`${value}px`), `README documents ${what}: ${value}px`);
}
check(readme.includes("Claude off"), 'README has a "Claude off" section');

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall claude-off checks passed");
