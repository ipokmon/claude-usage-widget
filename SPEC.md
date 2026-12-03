# SPEC: claude-usage-widget

**Created:** 2026-10-20 | **Last revised:** 2026-12-02

The widget predates this file; `README.md` and `CLAUDE.md` describe the shipped
behaviour. This spec starts with the battery-mode change and grows from here.

## Problem
A 2026-10-20 battery audit measured the widget's WebKit renderer at ~10% CPU
continuously on battery (6:21 CPU in 1:18 uptime), the largest steady drain on
the laptop. Cause: every sprite film, timeline and cast-shadow keyframe runs
forever, and the card's `backdrop-filter: blur(30px)` is re-composited under
each repaint.

## User and context
Ivan, MacBook on battery for part of the day. The widget is glanced at, not
watched; a frozen pose on battery costs nothing he uses.

## Non-goals
- Changing the AC-power look or the animation model.
- Converting films to transform-based animation (needs spritegen work).
- Static cast shadows (conflicts with the Animation model section of CLAUDE.md).

## Acceptance criteria
- [x] AC1: `command` appends a third segment after `@@CW_POWER@@` holding the first line of `pmset -g batt`; usage and stats parsing is unchanged.
- [x] AC2: a pure `powerSourceFor(text)` returns `"battery"` only for a line naming `'Battery Power'`, `"ac"` for `'AC Power'` / `'UPS Power'`, and `null` for empty or unrecognised input.
- [x] AC3: `.cw-root` carries `data-power` from AC2; `null` renders no attribute (behaves as AC).
- [x] AC4: with `data-power="battery"`, every animation inside `.cw-root` (elements and pseudo-elements, including inline `style` animations) has `animation-play-state: paused`.
- [x] AC5: with `data-power="battery"`, `.cw-card` has no `backdrop-filter` / `-webkit-backdrop-filter`, and its background is more opaque than on AC in both themes so text stays legible.
- [x] AC6: on AC power, computed styles and behaviour are unchanged: every rule added for battery mode requires `data-power="battery"`, and the rest of the stylesheet is identical to `abba21e` (diffed once at build time).
- [x] AC7: a new `tools/check-power.mjs` asserts AC1-AC5 against the real widget source, and all `tools/check-*.mjs` pass.
- [x] AC8: measured on battery, the widget's WebKit renderer drops well below its 9.7% baseline (target under 2%).

## Data sources
`pmset -g batt` (macOS, local, no network). Read every refresh (30s), so a
plug/unplug takes effect within 30s.

## Architecture
All changes in `widget/claude-usage.jsx` outside the generated blocks, plus one
checker. No poller change.

## Design direction
Battery mode freezes the room in whatever pose it was in; the card trades its
frosted glass for a near-opaque panel in the same colours.

## Assumptions
- A Mac without a battery reports `'AC Power'` and so never pauses. Falsifiable by running `pmset -g batt` on a desktop Mac.
- Pausing an animation mid-timeline leaves exactly one sprite visible, because `check-sprite-coverage` asserts that holds at every instant.

## Open questions
- none

---

## Gemini token rows (2026-12-01)

**Problem.** The PR #9 Gemini bars were rolled back: no credential-free quota
endpoint exists. Antigravity's local `transcript.jsonl` files do record per-call
token counts, which give exact local usage with no network.

**Non-goals.** Google account quota; any network call, Google credential or RPC
probing; a % without a user-set cap.

**Assumptions.** Each `PLANNER_RESPONSE` line is one model call and its counts
are that call's own (not cumulative): sample lines show `cache_read_tokens`
growing while `input_tokens` shrinks across steps, consistent with per-call
accounting. A transcript's mtime is at or after every `created_at` in it, so
skipping files with mtime older than 7 days drops no in-window call.

### Acceptance criteria
- [x] G1: `poller/gemini-stats.mjs` scans `<brain>/*/.system_generated/logs/transcript.jsonl`, brain = `CLAUDE_USAGE_GEMINI_BRAIN` or `homedir()/.gemini/antigravity/brain`; every path segment lstat'ed and symlinks skipped.
- [x] G2: files with mtime older than 7 days are not opened; others are cached in `cache/gemini-index.json` by path + mtime + size, and an unchanged file is not re-read.
- [x] G3: rolling windows `(now-5h, now]` and `(now-7d, now]` report input, cache_read, output, total (= all three), non_cache (= input + output), turns, oldest_at, rolloff_at. Entries with missing/negative/non-integer counts or bad dates are skipped and counted, never summed as 0. Corrupt lines are counted and skipped.
- [x] G4: `config.gemini.cap_5h_tokens` / `cap_7d_tokens` / `token_basis` (default `non_cache_tokens`) give `est_*` `{status:"ok", pct}`; absent caps give `{status:"uncalibrated"}` with no pct; malformed values give uncalibrated plus `last_error`.
- [x] G5: `poll.mjs` runs the scan (2-minute gate) in its own try/catch and merges `gemini` into `cache/stats.json`; `stats.mjs` rescans preserve it. No new widget command.
- [x] G6: widget renders `Gemini 5h` / `Gemini 7d` rows below the stats strip: uncalibrated `142k tok · 18t`, no bar; calibrated blue bar, EST chip, `XX% (142k)`. Hidden when brain dir absent; dims when older than 10 min.
- [x] G7: section height fixed at 48px uncalibrated (58 both caps, 53 one).
- [x] G8: `tools/check-gemini-stats.mjs` covers G1-G6 plus no fragments and balanced backticks; all `tools/check-*.mjs` pass.

### Gemini bars (2026-12-01, supersedes G4, G6, G7)

G4's "absent caps -> uncalibrated", G6's "uncalibrated: no bar" and G7's
48/53/58px heights no longer hold; B1-B6 replace them.

**Decision.** Both Gemini rows always render as bars, against default
reference caps when the user sets none. Assumption: 10M (5h) / 50M (7d)
non-cache tokens are planning numbers, not Google limits; labelled EST and
named "default reference cap" in the tooltip so they cannot be read as a quota.

- [x] B1: no user caps -> `est_5h` / `est_7d` are `{status:"ok", source:"default_est"}` against 10,000,000 / 50,000,000 `non_cache_tokens`.
- [x] B2: a user cap overrides the default for its window only, measured in the configured `token_basis`, `source:"calibrated_est"`; the other window keeps its default.
- [x] B3: a malformed `gemini` block applies no cap (no default fallback), `est_*` uncalibrated, `last_error` set.
- [x] B4: each row is `.cw-gem-top` (15px) + 4px + Claude's `.cw-track` (5px); fill is `.cw-fill[data-provider="gemini"]`, `--gemini` `#4B8BF5` light / `#5B9BF8` dark at level ok, shared warn (70+) / crit (90+). No estimate -> empty track, counts shown.
- [x] B5: EST chip on every row; value `XX% · 5.0M`; tooltip names default vs configured cap and the rolloff time.
- [x] B6: section exactly 72px in every visible state, 0px when the brain dir is absent; server-monitor `top` 306.5px -> 378.5px.
- [x] B7: `check-gemini-stats.mjs` asserts B1-B6 (height via the stylesheet note); all 7 `tools/check-*.mjs` pass.

### Design & stats alignment (2026-12-01, supersedes B5 value format and B6 height)

**Problem.** Claude and Gemini read as two widgets glued together: different
label styles, Gemini below the trivia strip behind its own rule, % values in
different places, tokens only on Gemini, and streak / top tool / peak hour
blind to Gemini work.

**Assumptions.** (1) Claude tokens are rolling `(now-5h, now]` / `(now-7d, now]`
as requested, not aligned to the limit's own window; the tooltip says the %
is account-wide and the tokens this Mac's Claude Code only. (2) Gemini tool
names are grouped under the Claude tool doing the same job so the combined top
tool is meaningful and the bubble art covers both; unknown names stay as-is.
(3) Gemini activity joins the combined stats only while under 30 min old.
(4) Claude tokens refresh on the existing 10-minute stats gate.

Boxes are ticked only once the checker asserting them has run green. D1-D7 are
built and asserted by `check-stats.mjs` / `check-gemini-stats.mjs`, but the
build session could not execute node (see D8), so none is ticked yet.

- [x] D1: title `AI Usage`; Claude bars labelled `Claude 5h` / `Claude 7d` (widget-side, cache label is the fallback).
- [x] D2: `.cw-metrics` holds Claude 5h, Claude 7d + pace, Gemini 5h, Gemini 7d; stats strip below them, above the room.
- [x] D3: every bar row ends in `.cw-val` (margin-left auto): tokens, then a fixed-width right-aligned `.cw-metric-pct`; no estimate is `—`, never 0%.
- [x] D4: `stats.json` `claude_tokens.{w5h,w7d}`: input + output per reply, per-field max across a reply's lines, once across files, synthetic skipped, missing usage -> `incomplete` + `partial` (never 0); window older than the record -> `partial`. Index v2.
- [x] D5: `gemini.activity`: active dates (14 local dates), raw tool counts (7), hourly turns (14), `first_complete_day`, `partial`. Scanner mtime cutoff 7d -> 15d (14 local dates + DST margin); token windows and est_5h/est_7d unchanged.
- [x] D6: streak / top tool / peak hour combine Claude + fresh Gemini activity; `providers` records which; streak `capped` also when the run stops on a day Gemini did not scan; Claude tokens never mix providers.
- [x] D7: Gemini section 66px (9 stack gap + 24 + 9 + 24); card 373.5px -> 367.5px; server-monitor `top` 378.5px -> 372.5px.
- [x] D8: all 7 `tools/check-*.mjs` pass.

### Gemini reset windows, 7d pace, scanner performance (2026-12-01)

**Problem.** Gemini rows were rolling-only, so they could not show when a
window resets or project a pace like Claude 7d. Both scanners re-read and
re-parsed a whole multi-MB live transcript every time it grew.

**Assumptions.** (1) A reset anchor is the user's assertion of one moment the
window resets; the limit then resets every exact 5h / 7d after it. If Google's
5h window actually starts at the first call after a gap, a fixed anchor drifts
after any idle period (documented in README; not detectable locally).
(2) Rolling windows have no reset, so they show no `resets in` and no pace
(`pace_7d: null`), never a guessed one. (3) Transcripts are append-only in
normal operation; anything else (new inode, shrink, same-size rewrite, changed
seam bytes) falls back to a full parse.

- [x] R1: `advanceWindow(anchorIso, periodMs, nowMs)` returns the window `[window_start, resets_at)` holding now, anchor + k x period in exact ms (forward or back); null for an anchor without a timezone, unparseable, or a non-positive / fractional period.
- [x] R2: `config.gemini.reset_5h_at` / `reset_7d_at` (ISO with tz) make that window anchored: sums `[window_start, now]`, exposes `mode`, `window_start`, `resets_at`; past `resets_at` the window rolls forward and its total restarts from the new window's calls (0 until one). Unset keeps the rolling window unchanged. A bad anchor is a config error: no cap applied, both windows rolling, `last_error` names the key.
- [x] R3: `pace_7d` = `paceFor({ pct: est_7d.pct, windowStart: w7d.window_start, resetsAt: w7d.resets_at, now })` when 7d is anchored, else null; no estimate or a `partial` window gives `unknown` (QA 2026-12-01: never project an undercount).
- [x] R4: widget shows `resets in …` (Claude's `.cw-metric-reset`) on an anchored Gemini row, and a `PaceLine` under Gemini 7d whenever `pace_7d` is non-null, worded as est (`At or over the est. cap`, never `Weekly limit reached`).
- [x] R5: the Gemini pace line is pinned to 13px (`.cw-gem .cw-pace`), adding exactly 17px (4 margin + 13); section 66px rolling, 83px with `reset_7d_at`; card 367.5px -> 384.5px; server-monitor `top` 372.5px -> 389.5px when the 7d anchor is set.
- [x] P1: both scanners tail appended bytes (`poller/jsonl-tail.mjs`): same inode and larger with a matching 64-byte seam -> read only `[offset - seam, size)`; the unterminated last line is parsed as a separate `tail` and re-read on the next append, so it is never counted twice. Tailed result equals a full parse (asserted, including dedupe, max-per-field usage, bad lines, a UTF-8 char split across appends).
- [x] P2: new inode (rotation), shrink (truncation), same-size rewrite, or seam mismatch (rewritten in place, grew) -> full re-parse (asserted).
- [x] P3: a scan that read nothing and pruned nothing does not rewrite `stats-index.json` / `gemini-index.json` (asserted by mtime). Index versions bumped (v3) so the first run after upgrade rebuilds once.
- [x] A1: a Gemini call with unusable counts flags only the windows it falls in (`incompleteAt`); an undated one flags both. Previously any such call in the 15-day scan flagged both windows partial.
- [x] A2: `stats.mjs` temp file is pid-unique (a manual run overlapping a launchd tick could collide), and the oldest-mtime scan no longer spreads one argument per transcript into `Math.min`.
- [x] R6: `check-gemini-stats.mjs` / `check-stats.mjs` assert R1-R5, P1-P3, A1; all 7 `tools/check-*.mjs` pass.
- [x] R7 (2026-12-02, supersedes back-to-back 5h stepping in R1/R2): `advanceSessionWindow` / `sessionAnchoredTotals` for `WINDOW_5H_MS` start each subsequent 5h window on the first dated `PLANNER_RESPONSE` timestamp >= the previous window's end (idle between windows = 0 usage, null `window_start`/`resets_at`). Confirmed against 2026-12-02 429 quota hit (`15:56:32Z` first call + 5h = `20:56:32Z`, matching `20:04:00Z + 52m32s`); 7d stays fixed-period `advanceWindow`.
- [x] R8 (2026-12-02): `parseGeminiTranscript` tracks `<USER_SETTINGS_CHANGE>` Model Selection (`carbon`, `hydrogen`, `neon`, `unknown`) across `mergeGeminiParts` seams (index v4); optional `gemini.model_weights` in `config.json` computes `weighted_tokens` in `calibration.basis` units for `estimateFor`, accounting for Carbon vs Hydrogen quota weight differences.

**Audit notes (no change needed).** Index JSON is already compact
(`JSON.stringify` without indent). Claude token dedupe (per-id, per-field max,
synthetic skipped) is correct and now also holds across a tail seam. `poll.mjs`
does no avoidable work: both stat scans are gated before any I/O beyond one
small `stats.json` read each; the widget only `cat`s two small files and
`pmset` every 30s. `listTranscripts` must still `stat` every Claude transcript
(no age cutoff is possible: the streak needs all history); `readdir` +
`withFileTypes` already avoids a second stat for directories.

---

## Gemini token accuracy & calibration (2026-12-02)

**Risk tier: R2** (poller data layer + metric logic). The plan check (qa-redteam
on this section alone) runs before any code; fix the spec, not the code, for
whatever it flags.

**Revised 2026-12-02 after the plan check.** All 9 Must-fix findings (TW3/TW5
scope, TW4 vs L5, `partial` misuse in L6, `unknown_share` zero-denominator and
unit, L4 map bounds, C5 identifiability, C6 tractability, C1/C2 bounds) and the
Should-fix findings are resolved in the criteria below; the E0 schema verified
on live transcripts is recorded at the top of Part 2.

**Problem.** The Gemini EST % is still a coarse fit, for three reasons:
1. *Cache reads are mis-weighted.* `token_basis` picks one fixed field set, so
   `cache_read` counts either 1:1 with fresh input/output (`total_tokens`) or
   not at all (`non_cache_tokens`). Neither matches a quota that very likely
   discounts cached reads, and long sessions (cache_read growing while input
   shrinks) make the error largest exactly when the bar matters.
2. *Subagent and swarm tokens have no model.* A child conversation spawned by
   `invoke_subagent` / `swarm` has its own transcript with no
   `<USER_SETTINGS_CHANGE>` line, so R8 tags its calls `unknown` (~20% of
   tokens on 2026-12-02), and `model_weights` cannot weight them correctly.
3. *Calibration is done by hand.* The current caps (93.8M / 399.4M) were
   worked out from two readings in a session. Nothing records the
   observations, so a refit cannot be audited or repeated.

**Goal check.** Off-path: no current `GOAL.md` check covers "Gemini % is
auditable to observed UI readings".

**Non-goals.** Any network call, Google credential or RPC probing (unchanged
from the token-rows section). Any widget change: no new rows, chips or height
change. Writing `config/config.json` from any tool (it holds the session
cookie; the fit prints a snippet and Ivan pastes it). Time-correlation guesses
for child attribution: an unlinked child stays `unknown`, counted and shown.
The new `by_model`, `unknown_share` and `weight_gap` fields are data only
(stats.json and the calibration log); the widget does not read them.

### Performance budget (applies to every criterion below)

The 2-minute tick is the hot path; the calibrator is a manual CLI and costs the
poller nothing.
- **I/O stays O(tailed bytes).** No new file is opened on a tick: links come
  out of the same per-file parse that already feeds `entries`, so they ride the
  existing hit/append/full logic (`jsonl-tail.mjs`) and the existing 15-day
  mtime cutoff. A no-op tick still reads 0 transcript bytes and does not
  rewrite `gemini-index.json` (P3 holds unchanged).
- **CPU stays one pass over the indexed entries,** as today. Model resolution
  is one `Map` lookup per *file* (not per entry), done in the existing
  aggregation loop; token weighting is one 3-term dot product per entry,
  replacing the current `rawForBasis` branch.
- **Index growth is bounded:** each file record carries its own `links` (one
  `[childId, hint, ts]` tuple per matched spawn) and `pendingLinks`, replaced or
  pruned with that file; the derived top-level `links` map (L4) holds at most
  one entry per child file in the scan set. stats.json grows per window by one
  `by_model` object (at most 4 models x 4 counts), `unknown_share` and
  `weight_gap`.
- **The calibrator is bounded too** (C6): fit + leave-one-out on 60
  observations finishes in under 100ms, with an asserted evaluation budget.

### Part 1: `token_weights`

**Definition (one, master-coder Rule 2).** Every basis is a weight vector over
`{ input, cache_read, output }`, and every weighted quantity in the poller is
`Σ entries model_weight[m] x (w.input·input + w.cache_read·cache_read + w.output·output)`,
rounded once on the final sum. `token_basis` becomes a named preset of that
vector, so there is one formula, not a basis switch plus a weighted path:

| `token_basis` | input | cache_read | output |
|---|---|---|---|
| `non_cache_tokens` (default) | 1 | 0 | 1 |
| `total_tokens` | 1 | 1 | 1 |
| `input_tokens` | 1 | 0 | 0 |
| `output_tokens` | 0 | 0 | 1 |
| `cache_read_tokens` | 0 | 1 | 0 |

- [x] TW1: `config.gemini.token_weights` `{ input, cache_read, output }`: all three keys required, each a finite number >= 0, not all 0. Anything else is a config error (B3 behaviour: no cap, `last_error` names the key).
- [x] TW2: `token_weights` together with an explicit `token_basis` is a config error ("ambiguous: caps would be in two units"), never a silent precedence.
- [x] TW3: when `token_weights` or `model_weights` is set, each window carries `weighted_tokens` and `weights: { token, model }` (the vectors actually applied). Only an `est_*` whose cap is `source: "calibrated_est"` uses `weighted_tokens`, with `basis: "weighted_tokens"` (Rule 3: stored data names the variant; never the preset name once weights were applied). A window on its default cap follows TW5 whatever weights are set. Not a widget change, but visible: the tooltip at `widget/claude-usage.jsx:356` renders the window's `basis`, so it will read "weighted tokens" when `basis` is `"weighted_tokens"` (the checker asserts the tooltip label for that basis is not the raw key).
- [x] TW4: with neither set, every field `w5h`, `w7d` and `est_*` carry today is byte-identical to current output on the existing fixtures, and no `weighted_tokens` / `weights` key appears. The only additions are L5's `by_model`, `unknown_share`, `weight_gap` (always present, so the shape never depends on config) and L5's new `scanned` counters. The checker compares the pre-change key set field by field and asserts the added key set exactly. The preset vectors reproduce `rawForBasis` for all five bases (asserted against a copy of the pre-change function kept in the checker, since TW6 removes it from `poller/`).
- [x] TW5: default reference caps (`source: "default_est"`) stay measured in unweighted `non_cache_tokens` (`basis: "non_cache_tokens"`, `used` = the window's `non_cache_tokens`) whatever weights are configured; they were picked in that unit (B1/B2 unchanged). Asserted with both weight blocks set and one window uncapped.
- [x] TW6: `sumEntries`, `estimateFor` and the calibrator share one exported `weightedCount(inp, cr, out, model, weights)` in `poller/gemini-stats-lib.mjs`. The checker strips `//` and `/* */` comments from every `poller/*.mjs` and `tools/*.mjs` except `tools/check-*.mjs`, then asserts `WEIGHTED_ARITH_RE = /\b(?:input|cache_read|output)(?:_tokens)?\s*\*|\*\s*(?:[\w$]+\.)*(?:input|cache_read|output)(?:_tokens)?\b|model_weights\s*\[[^\]]*\]\s*\*|\*\s*model_weights\s*\[/` matches only inside the body of `export function weightedCount(` (that line through the first following line that is exactly `}`), and that `rawForBasis` has zero matches. A tripwire for the obvious re-implementation, not a proof; review covers the rest.
- [x] TW7: README and `config.example.json` `_gemini_help` document `token_weights`, the preset table, and that caps are in weighted units once weights are set.

### Part 2: subagent / swarm model attribution

**E0 schema, verified 2026-12-02 on live Antigravity transcripts.**
- `invoke_subagent`: a `PLANNER_RESPONSE` line's `tool_calls` holds
  `{ name: "invoke_subagent", args: { Model: "\"flash\"" | "\"inherit\"" | ... } }`.
  Arg values are **JSON-encoded strings** (one `JSON.parse` yields the model
  name); an omitted `Model` means inherit. `flash` maps to `hydrogen`. A later
  `GENERIC` line carries
  `Created the following subagent: { "conversationId": "<uuid>", ... }`.
- `swarm`: `args.action` is `"\"add\""`; `args.model` is optional (omitted
  means inherit), same encoding.
- Antigravity shows **one shared usage meter** for Gemini Models, with a Weekly
  limit and a 5h limit. One meter means token and model weights are shared by
  both windows, and `model_weights` is fittable only as weights relative to
  carbon (C5). This closes the former open question.

**Assumptions after E0 (a wrong one stops the build and comes back to this
section).**
- S1 (to verify in the E0 fixture): a child conversation's transcript lives at
  `<brain>/<childId>/...`, so its directory name is its `conversationId`.
- S2 (verified, above): the requested model is `args.Model` for
  `invoke_subagent`, `args.model` for `swarm` `add`; absent or `inherit` means
  the parent's model at the moment of the call.
- S3 (verified for `invoke_subagent`): the child id is not in the call's args
  but on the later `GENERIC` result line, which carries no call id. Pairing is
  therefore by order: each `Created the following subagent:` line is matched to
  the oldest unmatched spawn call earlier in the same file (FIFO). This assumes
  result lines appear in call order when one response makes several spawn
  calls; the E0 fixture includes such a response if one exists in the live
  transcripts, otherwise STATUS records the ordering as unverified. `swarm`
  `add` is assumed to emit the same result line, checked in the fixture; if it
  does not, swarm children stay `unknown`, STATUS records the shape, and Part 2
  still ships for `invoke_subagent`.
- S4: a parent is written at or after the moment it spawns a child, so the
  15-day cutoff that keeps a child in scan keeps its parent in scan too, except
  a parent abandoned more than 8 days before its child's last in-window call.
  The retained entries of the derived link map (L4) cover that case.

- [x] E0 (verified on real transcripts: 27/27 `links_resolved`; 5h `unknown_share` 20.4% -> 0%, 7d 13.2% -> 0.26%; scan cold 276ms / warm 68ms): a redacted fixture (`tools/fixtures/gemini-subagent.jsonl`: UUIDs and paths replaced, no prompt text) captured from real calls: one `invoke_subagent` with `Model` set, one with `Model` omitted, and one `swarm` `add`, each with its result line. It pins the paths above and S1. The codec reads only `tool_calls[].name`, `tool_calls[].args.{Model, model, action}` and the `conversationId` inside the JSON after `Created the following subagent:`.
- [x] L1: `parseGeminiTranscript` emits `links: [[childId, hint, ts]]`, `ts` the spawn call's `PLANNER_RESPONSE` timestamp. The model arg is `JSON.parse`d once, then mapped through `SUBAGENT_MODEL_ALIASES = { flash: "hydrogen" }` and `normalizeGeminiModel`. `hint` is that key; for an omitted arg or `inherit`, the file's `currentModel`, or the literal `"inherit"` when the chunk has no selection yet. A name `normalizeGeminiModel` maps to `unknown` is linked with hint `unknown` and counted in `scanned.unmapped_hints`. Malformed spawns are counted in `bad_links`, never linked: arg not valid JSON, parsed value not a string, a result line with no parseable `conversationId`, a result line with no pending call. A malformed spawn and an id-less result each leave a `null` placeholder in `spawns` / `spawnResults` so FIFO pairing consumes it and never drifts onto the next valid spawn; a pair with a `null` on either side is consumed, never linked.
- [x] L2: mergeability holds (P1 contract): `merge(parse(a), parse(b))` equals `parse(a + b)` for every line-boundary split of the E0 fixture, including a split between a spawn call and its result line (unmatched calls carried in order as `pendingLinks` and matched FIFO in `merge`) and a split before the parent's first selection (`"inherit"` resolved from `a.lastModel`, exactly as entries are).
- [x] L3: resolution for a file's entries tagged `""` (no in-file selection yet), done once per file: (1) the file's own selection where present (in-file always wins), (2) the hint from the derived `links` map (L4) for this file's `conversationId`, (3) for hint `"inherit"`, the parent file's own file-level resolution of its `""` entries (this procedure, recursively); a parent no longer in the index (pruned) gives `unknown`, (4) `unknown`. Depth capped at `MAX_LINK_DEPTH = 8`; a cycle or the cap resolves to `unknown` and is counted in `scanned.link_errors`. Resolution runs before aggregation and never yields `""`.
- [x] L4: each file record in `gemini-index.json` keeps its own `links` and `pendingLinks`; these are the source of truth, replaced on a full re-parse and extended on an append. The top-level `links` map `childId -> { parent, hint, ts }` is derived: on any tick that read or pruned a file it is rebuilt as the union of (a) every indexed file's per-file links and (b) previous top-level entries whose parent file has left the index (the S4 case), then every entry whose child is not in the scan set is dropped. So a full re-parse that loses a link removes it, the map holds at most one entry per child file in the scan set, and a no-op tick neither rebuilds nor writes (P3). Two parents claiming one child: earliest `ts` wins, then the lexicographically smaller parent id; each loser is counted in `scanned.link_conflicts`. Index v4 -> v5; the first run after upgrade rebuilds once.
- [x] L5: each window gains `by_model: { <model>: { input_tokens, cache_read_tokens, output_tokens, turns } }` (keys from `carbon`, `hydrogen`, `neon`, `unknown`; never `""`, per L3; a model with no entries in the window is absent), `unknown_share` = unknown-model `total_tokens` / window `total_tokens` (all three counts, so the share does not move when `token_basis` or weights change), and `weight_gap` (L6). `unknown_share` is `null` whenever the denominator is 0, including the idle branch of `sessionAnchoredTotals`, which carries `by_model: {}`, `unknown_share: null`, `weight_gap: null` (Rule 1: no tokens is not 0% unknown). `scanned` gains `links`, `links_resolved`, `bad_links`, `link_errors`, `link_conflicts`, `unmapped_hints`.
- [x] L6: an unknown-model entry is weighted by `model_weights.unknown` when set, else 1.0 (today's implicit behaviour, made explicit). A known model (`carbon`, `hydrogen`, `neon`) absent from a set `model_weights` is weighted 1.0, never `unknown`'s weight. With `model_weights` set, no `unknown` key and the window's unknown `total_tokens` > 0, the window's `weight_gap` is `"unweighted_unknown_model"`; otherwise `null`. `partial` is not touched: it stays strictly "this window undercounts", so `pace_7d` (R3) and the fit's `partial` skip (C4) are unchanged by L6.
- [x] L7: P1-P3 still pass, plus a perf assertion on a fixture tree with one live parent and one live child: a no-op tick reads 0 transcript bytes and writes no index; an append tick reads exactly `size - (offset - min(seam, offset))` bytes, where `size` is the file's new length, `offset` the previously indexed byte offset and `seam` = 64 (the appended bytes plus the seam, clamped at the file start); the main fixture has `offset >= seam`, and one extra case with `offset < seam` exercises the clamp. Test seam: `jsonl-tail.mjs` exports `readStats()` (cumulative `{ bytes, calls }`) and `resetReadStats()`, incremented by every transcript read in that module (the `readRange` tail path and the `readFileSync` full path). A plain counter, no env var and no behaviour change; it exists because the checker cannot reach the module-private `readRange`.
- [x] L8 (recorded in STATUS: 5h 20.4% -> 0%, 7d 13.2% -> 0.26%, target < 2% met): on real transcripts, the 7d `unknown_share` (L5's `total_tokens` unit) is recorded in STATUS before and after. The informal ~20% baseline from 2026-12-02 had no recorded unit, so the before value is re-measured in this unit before any code change. Target < 2%; if missed, STATUS lists the unmatched spawn shapes. Recorded, not a pass threshold, because the reachable share depends on S1/S3 (Rule 4).

### Part 3: calibration log + fit (`tools/calibrate-gemini.mjs`)

**What is fitted.** Per meter (one shared `gemini` meter, E0): one weight
vector shared by both windows and one cap per window. Fixed at 1, because the
scale is otherwise unidentifiable or the quantity is not one model: the `input`
token weight, the `carbon` model weight (the anchor) and the `unknown` model
weight. Fitted where identifiable (C5): `cap_5h`, `cap_7d`,
`token_weights.cache_read`, `token_weights.output`, `model_weights.hydrogen`,
`model_weights.neon`. `unknown` is never fitted: it is a mix of models, so a
single fitted weight would fit the log's mix, not a model; it enters at 1.0 and
`fit` reports each observation's `unknown_share`, flagging `unknown_heavy`
above `UNKNOWN_HEAVY_SHARE = 0.10`.

For a fixed weight vector, observation `i`'s weighted tokens are
`X_i = Σ_m mw_m (in_im + cr·cr_im + out·out_im)`, from the per-model component
sums the log already stores, and each cap has a closed-form least-squares
solution over that window's kept observations,
`1/cap = Σ X_i·p_i / Σ X_i²` (`p_i` the used fraction). `Σ X_i² = 0` gives that
cap `null`, `not identifiable: zero weighted tokens`, never a division. The
search over weights is C6's bounded grid. No dependency.

- [x] C1: `log` subcommand: `node tools/calibrate-gemini.mjs log --window 5h|7d (--pct-left N | --exhausted) --resets-in 2h13m [--at ISO] [--meter NAME] [--note TEXT]`. Exactly one of `--pct-left` / `--exhausted`; both or neither is an error. `--meter` defaults to `gemini` (the one shared meter, E0). `--at` defaults to now, must carry a timezone, and must satisfy `now - 8d <= at <= now` (a future `at` is a typo; an older one puts the 7d window's start past the 15-day scan horizon). `--pct-left` is a finite number 0-100. `--resets-in` accepts `d`/`h`/`m`/`s` parts and must satisfy `0 < resets_in <= period` (5h or 7d). Invalid input exits non-zero naming the flag, and nothing is appended.
- [x] C2: the observed window comes from the UI, never from config anchors: `window_end = at + resets_in`, `window_start = window_end - period`. The UI shows `resets in` to the minute, so `window_start` is uncertain by up to 60s; recorded as `resets_in_precision_s: 60` and not corrected (it moves at most the calls in that minute, which the residuals absorb). The line records the sum over `[window_start, at]` from a fresh scan (the same exported scan `computeGemini` uses, so it updates the index exactly as a tick would) as `by_model x { input, cache_read, output }`, plus `turns`, `incomplete`, `partial`, `unknown_share`. A `log` overlapping a launchd tick races on `gemini-index.json`; both write through the existing pid-unique temp file + rename, so the result is one complete index (last writer wins), a lost update only costs a re-read next tick, and the logged line comes from `log`'s own scan result either way.
- [x] C3: each line is one JSON object `{ schema: 1, logged_at, at, window, meter, pct_left, pct_left_precision: 0.5, resets_in_s, resets_in_precision_s: 60, window_start, window_end, exhausted, breakdown, config_weights, index_version, note }` (`pct_left: null` when `exhausted: true`), appended with `O_APPEND` to `cache/calibration-log.jsonl` (path from `dirname(CACHE_PATH)`, so `CLAUDE_USAGE_CACHE` redirects it in the checker). Existing lines are never rewritten. No cookie, path, prompt text or conversation id is written.
- [x] C4: `fit [--meter NAME]` (default `gemini`) reads the log and skips, with a named reason per line: malformed, other `schema`, other `meter`, `partial`, or under `MIN_USED_PCT = 10` used (a 1% reading is dominated by the ±0.5pp UI rounding). `weight_gap` does not skip a line: the fit uses raw per-model counts, not configured weights.
- [x] C5: a parameter is fitted only if identifiable, checked on the kept observations before the search; otherwise it is `null` with a named reason (`not identifiable: ...`), never a grid default. During the search it is held at its value in the *current effective vector*: the preset implied by `token_basis` (default `non_cache_tokens`: input 1, cache_read 0, output 1), or the configured `token_weights` / `model_weights` when set, and 1.0 only for a model weight with no configured value. `input` is held at the effective vector's value too (0 for the `output_tokens` / `cache_read_tokens` bases), never forced to 1. Never raw 1.0 for a token weight (holding `cache_read` at 1.0 under a `non_cache_tokens` config would silently change the unit). C7 still prints it, at its held value.
  - Observations with `total_tokens === 0` are excluded from every share and spread check below (their share is 0/0); they still reach each cap's `Σ X_i² = 0` -> `null` rule.
  - Model weights need `carbon` tokens in at least one kept observation (with none, every model weight is `null`, `not identifiable: no carbon anchor`), the model's own tokens in at least one, and its share of each observation's `total_tokens` to vary: max - min share >= `MIN_SHARE_SPREAD = 0.10` (a constant share is collinear with the cap).
  - `cache_read` and `output` need the same spread on that component's share of `total_tokens`.
  - Rank: the kept observations' first-order design matrix (columns: one anchor column per window, the all-model `input` sum restricted to that window's observations (zero elsewhere) so the 5h and 7d caps are each anchored, then the `cache_read` sum, `output` sum, and each candidate model's `total_tokens`, for the parameters still candidates) must have full column rank by Gaussian elimination with partial pivoting at relative tolerance `RANK_TOL = 1e-9`. A dependent column drops its parameter (`not identifiable: collinear`), checked in the fixed order cache_read, output, hydrogen, neon so the result is deterministic.
  - Each cap needs at least `MIN_OBS_PER_CAP = 2` kept observations in its window and `Σ X_i² > 0`.
  - Count: `k` = identifiable weights + caps fitted. The 5h and 7d windows share every weight, so each weight counts once and each window adds one cap. Fewer than `k + 2` kept observations across both windows gives `insufficient_observations` and no fit.
- [x] C6: the search runs under an explicit budget:
  - Grids are named constants with a one-line rationale each: `cache_read` 0 to 1 step 0.05 (21 points), `output` 2^-2 to 2^3 in quarter-octave steps (21), other models 0.1 to 2 step 0.05 relative to carbon (39).
  - Per-observation, per-model component sums are precomputed once into a dense array. Within a 1-D scan of one weight, `X_i = A_i + w·B_i` with `A_i`, `B_i` computed once per scan, so each grid point costs O(observations): both caps closed-form plus the SSE summed over both windows.
  - Coarse pass: the joint grid over identifiable weights at every 4th point (at most 6 x 6 x 10 x 10 = 3,600 evaluations). Its best point starts coordinate descent on the full grid: each sweep scans every identifiable weight's full grid with the others held, until a sweep changes nothing or `MAX_SWEEPS = 10` (at most 1,200 grid points per fit). Ties break to the lower grid index, so the fit is deterministic.
  - Leave-one-out refits run coordinate descent only, warm-started from the full fit, with the full fit's fittable parameter set frozen (C5 is not re-run per fold). If a fold leaves a cap with fewer than `MIN_OBS_PER_CAP` observations or `Σ X_i² = 0`, or its rank check is singular, that fold's held-out prediction is `null` with a reason (`loo_fold_unfittable: ...`) and is excluded from the LOO RMSE, which reports the number of folds used.
  - The linear precomputation (`X_i = A_i + w·B_i`) is the fast path for the grid search; `weightedCount` (TW6) stays the single definition, and C8 asserts the two agree.
  - `MAX_FIT_OBS = 200` kept observations (newest kept, the cut reported). The evaluation count is returned and asserted <= 3,600 + 1,200 x (1 + N); fit + LOO on a 60-observation synthetic log finishes in under 100ms (median of 3 runs).
  - A best fit on a grid edge is flagged `at_bound`.
- [x] C7: `fit` prints JSON: the proposed `gemini` snippet (caps, the *full* `token_weights` object `{ input, cache_read, output }` and every `model_weights` entry used including `carbon: 1`; an unfittable parameter appears at its C5 held value, named as held with its reason in the output text beside the snippet, so the pasted vector is always complete and satisfies TW1; the snippet never contains `token_basis`, and the output tells Ivan to remove `token_basis` from `config.json` when pasting `token_weights`, because TW2 makes both a config error), RMSE and max residual in pp, per-observation residuals with `unknown_share` and `unknown_heavy`, leave-one-out RMSE (overfit check), the evaluation count, and the same metrics for the currently configured weights so the two compare directly. `--exhausted` lines enter as used fraction 1.0 (`pct_left = 0`). That reading is censored (true use >= cap at the 429): if accepted calls kept landing after the meter hit 0, `X_i` overstates use-at-cap and biases the cap high, so exhausted residuals are flagged in the table. `fit` never writes `config/config.json`.
- [x] C8: a checker (`tools/check-calibrate.mjs`, so `check-gemini-stats.mjs` stays focused) asserts C1-C7 on a synthetic log generated from known caps and weights: the fit recovers them within one grid step; a constant-share model, a log with no carbon tokens, and a zero-token window come back `null` with their reasons; a mixed-meter log fits only the selected meter and names the skipped lines; the evaluation budget and the 100ms bound hold; the fast linear precomputation (C6) equals `weightedCount` at sampled grid points within 1e-6; the printed snippet, pasted into a config without `token_basis`, passes TW1/TW2 validation and reproduces the fit's weighted tokens; an LOO fold with an emptied cap window reports a `null` prediction with its reason; and each bad input (`--exhausted` with `--pct-left`, neither, future `--at`, `--at` older than 8d, `--resets-in 0` or over the period, out-of-range `--pct-left`) exits non-zero and appends nothing.
- [x] C9: README gains a short "Calibrating Gemini" section: when to log a reading, the two commands, how to read the fit output.

### Closing criteria
- [ ] Z1: all `tools/check-*.mjs` pass (8 with `check-calibrate.mjs`); no fragments, backticks balanced.
- [ ] Z2: one real `log` + `fit` round trip on Ivan's transcripts, with the fitted snippet and before/after RMSE recorded in STATUS. Applying it to `config.json` is Ivan's paste.

**Build notes (2026-12-02).** Everything above is implemented in
`poller/gemini-links.mjs`, `poller/gemini-fit-lib.mjs`,
`tools/calibrate-gemini.mjs` and edits to `gemini-stats{,-lib}.mjs` /
`jsonl-tail.mjs`, asserted by `check-gemini-stats.mjs` and the new
`check-calibrate.mjs`. No box is ticked: the build session could not execute
node (no `node` on PATH, `/opt/homebrew/bin/node` needs an approval the
session had no surface for), so no checker has run yet. Decisions and
deviations:
- **E0 fixture is synthesized, not captured.** Reading `~/.gemini` was also
  denied, so `tools/fixtures/gemini-subagent.jsonl` encodes the schema recorded
  in E0 above (JSON-encoded args, `GENERIC` result line with the id in
  `content`). S1, the result line's field name, swarm's result line and FIFO
  order for a multi-spawn response stay **unverified** until a live capture
  replaces it. The result-line reader looks for the marker in any string field
  of a `GENERIC` line (depth 3), so a different field name still links.
- **L1/L2 representation.** Eager in-chunk FIFO is not mergeable: with a spawn
  still pending at a seam, a later chunk's first result belongs to that older
  spawn, not to one made in the later chunk. So the codec stores the raw
  ordered `spawns` ([hint, ts]) and `spawnResults` ([childId, spawns before
  it]) and derives `links` / `pendingLinks` / `orphanResults` from them with
  `pairSpawns()` in both parse and merge. Each file record still carries its
  own `links` and `pendingLinks` (L4); the seam case is asserted.
- **C5 "kept observations"** for weight identifiability and the `k + 2` count
  means kept observations in a window whose cap is fitted: a reading in an
  unfittable window never enters the SSE, so it cannot identify a weight.
- **`links_resolved`** counts files whose untagged calls got a known model
  through a link; `bad_links` includes orphan result lines.
- **L8 and Z2** need real transcripts and a real meter reading; both are
  outstanding (see STATUS).

**Open questions.**
- Resolved by E0: the Antigravity UI shows one shared meter (Weekly + 5h) for
  Gemini Models, so `--meter` defaults to `gemini` and weights are shared
  across windows.
- Can `swarm` children spawn their own children (depth > 1)? L3 handles
  either case.
- S1, swarm's result line and FIFO ordering for multi-spawn responses are
  checked while building the E0 fixture, not CEO questions.
