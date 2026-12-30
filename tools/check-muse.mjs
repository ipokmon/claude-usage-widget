#!/usr/bin/env node
// Muse section checks: config toggle (muse.enabled default true, no secret
// leakage), schema-1 cache/muse-usage.json validation, 2h staleness boundary,
// graceful hide on missing/invalid payload or disabled toggle, CSS geometry,
// and live command output. Reads the real widget source so it cannot drift.
//
//   node tools/check-muse.mjs

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const src = readFileSync(join(ROOT, "widget", "claude-usage.jsx"), "utf8");

let failures = 0;
const check = (ok, msg, detail) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${msg}${!ok && detail ? ` (${detail})` : ""}`);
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

// ---- museEnabledFor --------------------------------------------------------
const museEnabledFor = new Function(`${topLevel("function museEnabledFor(", "\n}")}; return museEnabledFor;`)();
for (const [input, want] of [
  ["true\n", true],
  ["false\n", false],
  ["\nfalse\n", false],
  ["", true],
  [undefined, true],
  ["something else", true],
]) {
  check(museEnabledFor(input) === want, `museEnabledFor(${JSON.stringify(input)}) === ${want}`);
}

// ---- parseMuseUsage --------------------------------------------------------
const parseMuseUsage = new Function(
  `${topLevel("function museWindow(", "\n}")}\n${topLevel("function parseMuseUsage(", "\n}")}; return parseMuseUsage;`,
)();

const VALID = {
  schema: 1,
  computed_at: "2026-12-30T14:35:21Z",
  source: "muse-vm",
  weekly: { pct: 12, basis: "free weekly limit", resets_at: "2026-12-31T20:04:00-05:00" },
  additional_tokens: { pct_used: 0, left: 2000000000 },
  w5h: { input_tokens: 29972178, output_tokens: 67729, total_tokens: 30039907, window_ms: 18000000 },
  w24h: { input_tokens: 127486120, output_tokens: 372554, total_tokens: 127858674, window_ms: 86400000 },
  w7d: { input_tokens: 279569430, output_tokens: 625200, total_tokens: 280194630, window_ms: 604800000 },
  lifetime: { input_tokens: 746494155, output_tokens: 2716563, total_tokens: 749210718 },
};

const parsed = parseMuseUsage(JSON.stringify(VALID));
check(parsed !== null, "valid schema-1 payload parses");
check(parsed?.weekly?.pct === 12 && parsed?.weekly?.resets_at === "2026-12-31T20:04:00-05:00", "weekly pct and resets_at preserved");
check(parsed?.w5h?.total_tokens === 30039907 && parsed?.w7d?.total_tokens === 280194630, "w5h and w7d total_tokens preserved");

// Rule 1 (null vs zero): real 0% and 0 tokens stay 0, never null/hidden.
const zero = parseMuseUsage(
  JSON.stringify({
    ...VALID,
    weekly: { pct: 0, basis: "free weekly limit", resets_at: null },
    w5h: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    w7d: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
  }),
);
check(zero !== null && zero.weekly.pct === 0, "0% weekly allowance stays 0 (not treated as missing)");
check(zero?.w5h?.total_tokens === 0 && zero?.w7d?.total_tokens === 0, "0 tokens stay 0 (not coerced to null)");

// Missing window becomes null, never 0.
const partial = parseMuseUsage(JSON.stringify({ ...VALID, w5h: null, w7d: { input_tokens: 5 } }));
check(partial !== null && partial.w5h === null && partial.w7d === null, "missing/incomplete token window becomes null, not 0");

// Invalid payloads all return null (graceful hide, never throw).
const invalidCases = [
  ["missing (null literal)", "null\n"],
  ["empty string", ""],
  ["undefined", undefined],
  ["malformed JSON", "{broken"],
  ["array instead of object", "[]"],
  ["wrong schema version", JSON.stringify({ ...VALID, schema: 2 })],
  ["missing schema", JSON.stringify({ ...VALID, schema: undefined })],
  ["missing computed_at", JSON.stringify({ ...VALID, computed_at: null })],
  ["invalid computed_at", JSON.stringify({ ...VALID, computed_at: "not-a-date" })],
  ["missing weekly", JSON.stringify({ ...VALID, weekly: null })],
  ["null weekly.pct", JSON.stringify({ ...VALID, weekly: { pct: null } })],
  ["string weekly.pct", JSON.stringify({ ...VALID, weekly: { pct: "12" } })],
  ["negative weekly.pct", JSON.stringify({ ...VALID, weekly: { pct: -1 } })],
];
for (const [name, input] of invalidCases) {
  check(parseMuseUsage(input) === null, `rejects invalid payload (${name}) -> null`);
}

// ---- museStale (2h threshold, exact boundary) ------------------------------
const museStale = new Function(
  `${topLevel("const MUSE_STALE_MINUTES", ";\n")}\n${topLevel("function museAgeMinutes(", "\n}")}\n${topLevel("function museStale(", "\n}")}; return museStale;`,
)();
const NOW = Date.parse("2026-12-30T16:35:21Z");
const minsAgo = (m) => ({ computed_at: new Date(NOW - m * 60000).toISOString() });
check(museStale(minsAgo(0), NOW) === false, "fresh (0m) is not stale");
check(museStale(minsAgo(119), NOW) === false, "119m old is not stale");
check(museStale(minsAgo(120), NOW) === false, "exact 2h (120m) boundary is not stale");
check(museStale({ computed_at: new Date(NOW - 120 * 60000 - 1).toISOString() }, NOW) === true, "1ms past 2h is stale");
check(museStale(minsAgo(180), NOW) === true, "3h old is stale");
check(museStale(minsAgo(-2), NOW) === false, "2m clock skew ahead is not stale");
check(museStale({ computed_at: "bad" }, NOW) === true, "invalid computed_at is stale");

// ---- command execution with fixture project dirs ---------------------------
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
const buildCommand = (projectDir) =>
  new Function(`const PROJECT = ${JSON.stringify(projectDir)};\n${consts}\n${commandDecl}\nreturn command;`)();
const MUSE_CFG_SEPARATOR = new Function(`${consts}; return MUSE_CFG_SEPARATOR;`)();
const MUSE_SEPARATOR = new Function(`${consts}; return MUSE_SEPARATOR;`)();

const splitMuse = (stdout) => {
  const afterCfg = stdout.split(MUSE_CFG_SEPARATOR)[1] ?? "";
  const [cfgRaw = "", museRaw = ""] = afterCfg.split(MUSE_SEPARATOR);
  return { cfgRaw, museRaw };
};

const tmp = mkdtempSync(join(tmpdir(), "cw-muse-"));
try {
  mkdirSync(join(tmp, "config"), { recursive: true });
  mkdirSync(join(tmp, "cache"), { recursive: true });

  // 1. No config.json, no muse-usage.json -> enabled true (default), muse null
  let res = spawnSync("/bin/sh", ["-c", buildCommand(tmp)], { encoding: "utf8" });
  check(res.status === 0, "command exits 0 when config and muse-usage are absent");
  let seg = splitMuse(res.stdout);
  check(museEnabledFor(seg.cfgRaw) === true, "default muse.enabled is true when config.json absent");
  check(parseMuseUsage(seg.museRaw) === null, "missing muse-usage.json parses to null");

  // 2. muse.enabled = false with dummy cookie + valid muse-usage.json -> disabled, zero secret leak
  const SENTINEL = "DUMMY-COOKIE-SENTINEL-DO-NOT-LEAK";
  writeFileSync(
    join(tmp, "config", "config.json"),
    JSON.stringify({ sessionCookie: SENTINEL, muse: { enabled: false } }),
  );
  writeFileSync(join(tmp, "cache", "muse-usage.json"), JSON.stringify(VALID));
  res = spawnSync("/bin/sh", ["-c", buildCommand(tmp)], { encoding: "utf8" });
  check(res.status === 0, "command exits 0 with muse.enabled=false");
  seg = splitMuse(res.stdout);
  check(museEnabledFor(seg.cfgRaw) === false, "config muse.enabled=false disables Muse section");
  check(!res.stdout.includes(SENTINEL) && !res.stdout.includes("sessionCookie"), "config.json secrets never leak to command stdout");

  // 3. muse.enabled omitted + valid muse-usage.json -> enabled true, payload parses
  writeFileSync(join(tmp, "config", "config.json"), JSON.stringify({ sessionCookie: SENTINEL }));
  res = spawnSync("/bin/sh", ["-c", buildCommand(tmp)], { encoding: "utf8" });
  seg = splitMuse(res.stdout);
  check(museEnabledFor(seg.cfgRaw) === true, "omitted muse.enabled defaults to true");
  const fromCmd = parseMuseUsage(seg.museRaw);
  check(fromCmd?.weekly?.pct === 12 && fromCmd?.w5h?.total_tokens === 30039907, "valid muse-usage.json flows intact through command");

  // 4. Corrupt muse-usage.json -> command still exits 0 and parser returns null
  writeFileSync(join(tmp, "cache", "muse-usage.json"), "{not json");
  res = spawnSync("/bin/sh", ["-c", buildCommand(tmp)], { encoding: "utf8" });
  seg = splitMuse(res.stdout);
  check(res.status === 0 && parseMuseUsage(seg.museRaw) === null, "corrupt muse-usage.json degrades cleanly to null");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

// ---- Live checkout command + live cache/muse-usage.json --------------------
const live = spawnSync("/bin/sh", ["-c", buildCommand(ROOT)], { encoding: "utf8" });
check(live.status === 0, `live command exits 0 (got ${live.status})`);
const liveSeg = splitMuse(live.stdout);
const liveMuse = parseMuseUsage(liveSeg.museRaw);
check(liveMuse !== null, "live cache/muse-usage.json parses cleanly through command");
check(
  !live.stdout.includes("sessionKey=") && !live.stdout.includes("sessionCookie"),
  "live command stdout contains no session cookie",
);

// ---- Render wiring, config.example.json, CSS geometry ----------------------
const example = JSON.parse(readFileSync(join(ROOT, "config", "config.example.json"), "utf8"));
check(example?.muse?.enabled === true, "config/config.example.json documents muse.enabled default true");

const museBlock = src.slice(src.indexOf("function MuseSection"), src.indexOf("function levelFor"));
check(museBlock.includes("if (!enabled || !muse) return null;"), "MuseSection hides when disabled or missing");
check(!museBlock.includes(">est<") && !museBlock.includes("cw-gem-chip"), "MuseSection has no EST chip (real subscription allowance)");
check(museBlock.includes('data-provider="muse"'), "Muse bar sets data-provider=muse");
check(museBlock.includes("Muse 5h") && museBlock.includes("Muse 7d"), "MuseSection renders both Muse 5h and Muse 7d rows");
check(
  museBlock.includes("cw-muse-chip") &&
    museBlock.includes("synced ") &&
    museBlock.includes('data-stale={stale ? "true" : undefined}') &&
    museBlock.includes("cw-muse-meta"),
  "MuseSection keeps STALE chip, sync-age text, dimming, and 24h/lifetime/extra subline",
);
const fmtTokens = new Function(`${topLevel("function fmtTokens(", "\n}")}; return fmtTokens;`)();
const museMetaText = new Function(
  `${topLevel("function fmtTokens(", "\n}")}\n${topLevel("function museMetaText(", "\n}")}; return museMetaText;`,
)();
check(fmtTokens(2000000000) === "2.0B", `fmtTokens(2B) === "2.0B" (got ${fmtTokens(2000000000)})`);
check(
  museMetaText(parsed) === "24h 127.9M · Life 749.2M · Extra 0% (2.0B)",
  `museMetaText renders 24h, lifetime, and extra tokens (got ${museMetaText(parsed)})`,
);
check(
  museMetaText({ ...parsed, w24h: null, lifetime: null, additional_tokens: null }) === "24h — · Life — · Extra —",
  "museMetaText renders dashes for null fields (never 0)",
);
check(src.includes("<MuseSection muse={muse} enabled={museEnabled} />"), "render mounts MuseSection");
check(!/<>|<\/>/.test(src), "no JSX fragments");
check([...src].filter((c) => c === "`").length % 2 === 0, "backticks balanced");

const rawCss = topLevel("const CSS = `", "`;");
const css = rawCss.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");
check(!rawCss.includes("${"), "no ${ inside raw stylesheet (including comments)");
check(
  /\.cw-root\[data-theme="light"\] \{ --muse: (#[0-9A-Fa-f]{6}); \}/.test(css) &&
    /\.cw-root\[data-theme="dark"\] \{ --muse: (#[0-9A-Fa-f]{6}); \}/.test(css),
  "stylesheet defines --muse for light and dark themes",
);
const lightMuse = css.match(/\.cw-root\[data-theme="light"\] \{ --muse: (#[0-9A-Fa-f]{6}); \}/)?.[1];
const lightGem = css.match(/\.cw-root\[data-theme="light"\] \{ --gemini: (#[0-9A-Fa-f]{6}); \}/)?.[1];
check(lightMuse && lightGem && lightMuse !== lightGem, `--muse (${lightMuse}) differs from --gemini (${lightGem})`);
check(
  css.includes('.cw-fill[data-provider="muse"][data-level="ok"] { background: var(--muse); }') &&
    !css.includes('.cw-fill[data-provider="muse"] {'),
  "Muse accent applies only at level ok so shared warn/crit still win",
);

const px = (re, what) => {
  const m = css.match(re);
  if (!m) throw new Error(`CSS rule not found: ${what}`);
  return Number(m[1]);
};
const stackGap = px(/\.cw-metrics \{[^}]*?gap: ([0-9.]+)px/, ".cw-metrics gap");
const museGap = px(/\.cw-muse \{[^}]*?gap: ([0-9.]+)px/, ".cw-muse gap");
const museTopH = px(/\.cw-muse-top \{[^}]*?height: ([0-9.]+)px/, ".cw-muse-top height");
const trackMt = px(/\.cw-muse-row \.cw-track \{ margin-top: ([0-9.]+)px/, ".cw-muse-row .cw-track margin-top");
const trackH = px(/\.cw-track \{ height: ([0-9.]+)px/, ".cw-track height");
const metaMt = px(/\.cw-muse-meta \{[^}]*?margin-top: ([0-9.]+)px/, ".cw-muse-meta margin-top");
const metaH = px(/\.cw-muse-meta \{[^}]*?height: ([0-9.]+)px/, ".cw-muse-meta height");
const gemGap = px(/\.cw-gem \{[^}]*?gap: ([0-9.]+)px/, ".cw-gem gap");
const splitMt = px(/\.cw-gem-split \{[^}]*?margin-top: (-?[0-9.]+)px/, ".cw-gem-split margin-top");
const splitH = px(/\.cw-gem-split \{[^}]*?height: ([0-9.]+)px/, ".cw-gem-split height");
const gemSplitPx = gemGap + splitMt + splitH;
const museSectionPx = stackGap + museTopH + museGap + (museTopH + trackMt + trackH + metaMt + metaH);
check(gemSplitPx === 17, `Gemini desktop/CLI split subline adds exactly 17px (got ${gemSplitPx}px)`);
check(museSectionPx === 74, `Muse full section adds exactly 74px (got ${museSectionPx}px)`);
check(301.5 + gemSplitPx + museSectionPx === 392.5, "Claude-off anchored card + Gemini split + Muse full = 392.5px (server-monitor top: 397.5px)");

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall muse checks passed");
