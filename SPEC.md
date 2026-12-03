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
- **Index growth is bounded:** one `[childId, hint, ts]` tuple per spawn call,
  pruned with its child file. stats.json grows by one `by_model` object per
  window (at most 4 models x 4 counts).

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

- [ ] TW1: `config.gemini.token_weights` `{ input, cache_read, output }`: all three keys required, each a finite number >= 0, not all 0. Anything else is a config error (B3 behaviour: no cap, `last_error` names the key).
- [ ] TW2: `token_weights` together with an explicit `token_basis` is a config error ("ambiguous: caps would be in two units"), never a silent precedence.
- [ ] TW3: when `token_weights` or `model_weights` is set, each window carries `weighted_tokens` and `weights: { token, model }` (the vectors actually applied), and `est_*` uses `weighted_tokens` with `basis: "weighted_tokens"` (Rule 3: stored data names the variant; never the preset name once weights were applied).
- [ ] TW4: with neither set, every `w5h`, `w7d`, `est_*` value is byte-identical to current output on the existing fixtures, and the preset vectors reproduce `rawForBasis` for all five bases (asserted).
- [ ] TW5: default reference caps (`source: "default_est"`) stay unweighted `non_cache_tokens` whatever weights are configured; they were picked in that unit (B1/B2 unchanged).
- [ ] TW6: `sumEntries`, `estimateFor` and the calibrator share one exported `weightedCount(inp, cr, out, model, weights)`; no other weighted arithmetic exists in `poller/` or `tools/` (grep-asserted in the checker).
- [ ] TW7: README and `config.example.json` `_gemini_help` document `token_weights`, the preset table, and that caps are in weighted units once weights are set.

### Part 2: subagent / swarm model attribution

**Assumptions (each verified in E0 before code; a wrong one stops the build
and comes back to this section).**
- S1: a child conversation's transcript lives at `<brain>/<childId>/...`, so
  its directory name is its `conversationId`.
- S2: the parent's `PLANNER_RESPONSE` `tool_calls` entry carries the requested
  model as `Model` for `invoke_subagent` and `model` for `swarm` (per child
  for a multi-child swarm). An absent value or the literal `inherit` means the
  parent's model at the moment of the call.
- S3: the child `conversationId` is recoverable from the parent transcript,
  either in the call's arguments or on a later line (the tool result) tied to
  the call by a call id. If neither holds, Part 2 ships as `unknown_share`
  reporting only and the gap goes to the CEO.
- S4: a parent is written at or after the moment it spawns a child, so the
  15-day cutoff that keeps a child in scan keeps its parent in scan too, except
  a parent abandoned more than 8 days before its child's last in-window call.
  The persisted link map (L4) covers that case.

- [ ] E0: a redacted fixture (`tools/fixtures/gemini-subagent.jsonl`: UUIDs and paths replaced, no prompt text) captured from one real `invoke_subagent` and one real `swarm` call pins the exact field paths for S2/S3. The codec reads only those paths.
- [ ] L1: `parseGeminiTranscript` emits `links: [[childId, hint, ts]]`; `hint` is a `normalizeGeminiModel` key, the file's `currentModel` for an inherit, or the literal `"inherit"` when the chunk has no selection yet. Malformed spawn calls (no child id, non-string model) are counted in `bad_links`, never linked.
- [ ] L2: mergeability holds (P1 contract): `merge(parse(a), parse(b))` equals `parse(a + b)` for every line-boundary split of the E0 fixture, including a split between a spawn call and the line carrying its child id (unmatched calls carried as `pendingLinks` and matched in `merge`) and a split before the parent's first selection (`"inherit"` resolved from `a.lastModel`, exactly as entries are).
- [ ] L3: resolution for a file's entries tagged `""` (no in-file selection yet): (1) the file's own selection where present (in-file always wins), (2) the link hint for this file's `conversationId`, (3) for `"inherit"`, the parent's resolved model at the spawn `ts`, walking up the chain, (4) `unknown`. Depth capped at `MAX_LINK_DEPTH = 8`; a cycle or the cap resolves to `unknown` and is counted in `scanned.link_errors`.
- [ ] L4: `gemini-index.json` keeps a top-level `links` map `childId -> { parent, hint, ts }`, updated only from files read this tick (so the no-op skip is untouched) and pruned only when its child file leaves the scan set. Index v4 -> v5; the first run after upgrade rebuilds once.
- [ ] L5: each window gains `by_model: { <model>: { input_tokens, cache_read_tokens, output_tokens, turns } }` and `unknown_share` = unknown-model `non_cache_tokens` / window `non_cache_tokens`, `null` (not 0) for an empty window (Rule 1). `scanned` gains `links`, `links_resolved`, `bad_links`, `link_errors`.
- [ ] L6: an unknown-model entry uses `model_weights.unknown` when set. With `model_weights` set, no `unknown` key and `unknown_share > 0`, the window is `partial` with reason `unweighted_unknown_model` (today `sumEntries` silently weights unknown as 1).
- [ ] L7: P1-P3 still pass, plus a perf assertion on a fixture tree with one live parent and one live child: a no-op tick reads 0 transcript bytes and writes no index; an append tick reads only the appended bytes plus the 64-byte seam (byte counter on `readRange` in the checker).
- [ ] L8: on real transcripts, the 7d `unknown_share` is recorded in STATUS before and after (baseline ~20% on 2026-12-02). Target < 2%; if missed, STATUS lists the unmatched spawn shapes. Recorded, not a pass threshold, because the reachable share depends on S3 (Rule 4).

### Part 3: calibration log + fit (`tools/calibrate-gemini.mjs`)

**What is fitted.** Per meter, with the `input` token weight and the `carbon`
model weight fixed at 1 (the scale is otherwise unidentifiable): `cap_5h`,
`cap_7d`, `token_weights.cache_read`, `token_weights.output`, and
`model_weights` for every other model with tokens in the log. For a fixed
weight vector each cap has a closed-form least-squares solution
(`1/cap = Σ X_i·p_i / Σ X_i²`, `X_i` the weighted tokens of observation `i`,
`p_i` its used fraction), so the fit is a deterministic grid over the weights
with caps solved inside it. No dependency, no iterative optimizer.

- [ ] C1: `log` subcommand: `node tools/calibrate-gemini.mjs log --window 5h|7d --pct-left N --resets-in 2h13m [--at ISO] [--meter NAME] [--exhausted] [--note TEXT]`. `--at` defaults to now and must carry a timezone; `--pct-left` is 0-100; `--resets-in` accepts `d`/`h`/`m`/`s` parts. Invalid input exits non-zero naming the flag, and nothing is appended.
- [ ] C2: the observed window comes from the UI, never from config anchors: `window_end = at + resets_in`, `window_start = window_end - period`. The line records the sum over `[window_start, at]` from a fresh scan (the same exported scan `computeGemini` uses, so it updates the index exactly as a tick would) as `by_model x { input, cache_read, output }`, plus `turns`, `incomplete`, `partial`, `unknown_share`.
- [ ] C3: each line is one JSON object `{ schema: 1, logged_at, at, window, meter, pct_left, pct_left_precision: 0.5, resets_in_s, window_start, window_end, exhausted, breakdown, config_weights, index_version, note }`, appended with `O_APPEND` to `cache/calibration-log.jsonl` (path from `dirname(CACHE_PATH)`, so `CLAUDE_USAGE_CACHE` redirects it in the checker). Existing lines are never rewritten. No cookie, path, prompt text or conversation id is written.
- [ ] C4: `fit` subcommand reads the log and skips, with a named reason per line: malformed, other `schema`, `partial`, or under `MIN_USED_PCT = 10` used (a 1% reading is dominated by the ±0.5pp UI rounding). With more than one `meter` in the log, `--meter` is required.
- [ ] C5: a parameter is fitted only if identifiable. A model with no tokens in any kept observation, `cache_read` with no variation across kept observations, or a window with no kept observation is reported `null` with a named reason (`not identifiable: ...`), never a grid default. Fewer kept observations than free parameters + 2 gives `insufficient_observations` and no fit.
- [ ] C6: grid bounds are named constants with a one-line rationale each: `cache_read` 0 to 1 step 0.05, `output` 0.25 to 8 in quarter-octave steps, other models 0.1 to 2 step 0.05 relative to carbon. A best fit on a grid edge is flagged `at_bound`.
- [ ] C7: `fit` prints JSON: the proposed `gemini` snippet (caps, `token_weights`, `model_weights`), RMSE and max residual in pp, per-observation residuals, leave-one-out RMSE (overfit check), and the same metrics for the currently configured weights so the two compare directly. `--exhausted` lines enter as `pct_left = 0`. `fit` never writes `config/config.json`.
- [ ] C8: a checker (`tools/check-calibrate.mjs`, so `check-gemini-stats.mjs` stays focused) asserts C1-C7 on a synthetic log generated from known caps and weights: the fit recovers them within one grid step, a non-identifiable model comes back `null`, a mixed-meter log without `--meter` exits non-zero, and a bad flag appends nothing.
- [ ] C9: README gains a short "Calibrating Gemini" section: when to log a reading, the two commands, how to read the fit output.

### Closing criteria
- [ ] Z1: all `tools/check-*.mjs` pass (8 with `check-calibrate.mjs`); no fragments, backticks balanced.
- [ ] Z2: one real `log` + `fit` round trip on Ivan's transcripts, with the fitted snippet and before/after RMSE recorded in STATUS. Applying it to `config.json` is Ivan's paste.

**Open questions.**
- Does the Antigravity UI show one shared meter or one per model? `--meter`
  supports either; the answer decides whether `model_weights` is fittable at
  all. Ask when logging the first reading.
- Can `swarm` children spawn their own children (depth > 1)? L3 handles
  either case.
