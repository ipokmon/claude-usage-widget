# SPEC: claude-usage-widget

**Created:** 2026-10-20 | **Last revised:** 2026-10-20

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
