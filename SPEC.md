# SPEC: claude-usage-widget

**Created:** 2026-10-20 | **Last revised:** 2026-12-01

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

## Gemini usage (2026-12-01)

Ivan also uses Gemini and wants its 5-hour and weekly usage on the same card.
Option 1: manual entry only. No Gemini endpoint, scraper, cookie or network
call; a missing number renders as an explicit unsourced state, never 0%.

Cache: optional top-level `gemini: { fetched_at, source: "manual", data: { session: { pct, resets_at }, weekly: { pct, resets_at } } }` in `cache/usage.json`, schema stays 1 (additive).

- [x] AC9: `poll.mjs` keeps an existing `gemini` block byte-for-byte on a successful poll and on a failed one, and adds none when absent. The block is re-read at write time in `writeCache` so an entry made mid-fetch survives.
- [x] AC10: `manual-entry.mjs --gemini <5h%> <weekly%> [5h_resets_at] [weekly_resets_at]` writes the `gemini` block and leaves Claude `data`, `source`, `fetched_at` and `poll` unchanged; works with no cache file.
- [x] AC11: `--gemini` rejects (exit 1, no write) a percentage outside 0-100 or not a plain decimal (no `1e1`, `0x10`), a missing weekly value, or a reset time that is not an ISO 8601 date-time with a zone (`Z` or `+hh:mm`). `-` leaves a reset time unknown (null).
- [x] AC12: Claude manual entry (args and piped stdin) behaves as before and keeps the `gemini` block. `manual-entry.mjs` still imports nothing from `lib.mjs`.
- [x] AC13: the widget groups bars under **Claude** and **Gemini** subheads; Gemini ok bars (<70%) use `--gemini` blue, warn (>=70) and crit (>=90) are the shared colours.
- [x] AC14: with `gemini` absent, null, without `data`, or with no percentage that is a finite number in 0-100, the Gemini section renders an **unsourced** chip plus the entry command and no percentage or fill. A single missing metric renders its row as unsourced with a dash.
- [x] AC15: the Gemini subhead shows `manual · <age>` from `gemini.fetched_at`; a metric whose `resets_at` has passed is hatched with an **expired** chip and no pace.
- [x] AC16: no JSX fragments, balanced backticks, no `${` in the CSS literal; battery rules unchanged (check-power passes). `tools/check-gemini.mjs` asserts AC9-AC16 and all `tools/check-*.mjs` pass.

Assumption: Gemini's limits are a 5-hour and a weekly window like Claude's, per the request; the widget does not know Gemini's real limit structure. Falsifiable by Gemini's plan page. Pace is drawn if a `pace` object is present but manual entry does not compute one (it must not import `stats-lib`).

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
