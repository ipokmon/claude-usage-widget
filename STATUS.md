# STATUS: claude-usage-widget

**State:** shipped (live), main at 08b4e09 (battery mode)
**Last session:** 2026-12-01 | **Last QA:** PASS WITH ISSUES (2026-10-20, issues fixed)

## Working (verified)
- Live scrape, adaptive polling, two bars: 5-hour and weekly (all models). Verified via live poll + Übersicht mirror 2026-10-19.
- Derived stats (2026-10-19): weekly pace line, streak, top tool (7d), peak hour (14d). Stats match an independent recount by qa-redteam. Rendered in Übersicht mirror.
- Battery mode (2026-10-20): on battery all animations pause and the card drops its blur. Widget renderer 9.7% CPU -> 0.0-0.1%, measured with `top`; verified in the Übersicht mirror.
- All seven checkers pass (stats, poll cadence, seasons, sprites, cat rules, power, gemini).
- Gemini token rows (2026-12-01, branch `worktree-gemini-tokens`, not yet merged): exact 5h/7d token sums from local Antigravity transcripts, EST % only against user-set caps (superseded by Gemini bars below: default caps, always a bar). Verified by `check-gemini-stats.mjs` on fixtures; NOT yet run against real transcripts or seen in the Übersicht mirror (session had no approval for either).

## In progress
- Gemini bars (2026-12-01, branch `worktree-gemini-bars`): both Gemini rows always render as Claude-geometry bars in cool blue, against default reference caps (10M / 50M non-cache tokens, `default_est`) unless config caps are set (`calibrated_est`). Section is 72px in every visible state; server-monitor must move `top: 306.5px` -> `378.5px`. Verified by all 7 checkers; NOT yet seen in the Übersicht mirror.

- Design & stats alignment (2026-12-01, branch `worktree-design-align`): title `AI Usage`; `Claude 5h` / `Claude 7d` labels; all four bars in one stack with the stats strip under them; tokens + right-aligned % column on every bar; Claude Code rolling 5h/7d tokens (`claude_tokens`); streak / top tool / peak hour combine Claude + Gemini (`gemini.activity`, Gemini tool names grouped under Claude's). Card 373.5px -> 367.5px (computed from CSS, not measured); server-monitor `top` 378.5px -> 372.5px. **Checkers NOT run**: the build session had no `node` on PATH and no approval surface; SPEC D1-D8 unticked until they run green.

## Known issues
| Sev | Issue | Since |
|---|---|---|
| low | Übersicht does not rebundle when a git checkout replaces the symlinked widget file; restart Übersicht after merges/pulls | 2026-10-19 |

## Blocked on / needs CEO
- none

## Mocked or stubbed (must be replaced before ship)
- none

## Next 3 actions
1. Design alignment: run all 7 `tools/check-*.mjs` in `worktree-design-align`, fix anything red, tick SPEC D1-D8; then `node poller/gemini-stats.mjs && node poller/stats.mjs` on real transcripts, view in the mirror (measure card height), and shift `infra/server-monitor` to `top: 372.5px`.
2. Confirm animations resume within 30s of plugging in (AC path not exercised live; machine was on battery).
3. Glance at the tool bubble on the real desktop in daytime (verified only in mirror clones; hidden at night).

## Session log (newest first, 1-2 lines each)
- 2026-12-01: design & stats alignment (SPEC D1-D8): AI Usage title, unified bar stack + % column, Claude Code tokens, combined Claude + Gemini stats. Built and QA-reviewed by reading only; checkers could not be executed in-session.
- 2026-12-01: Gemini bars: default reference caps (`capFor`, `DEFAULT_CAPS`), rows reuse `.cw-track`/`.cw-fill` with `--gemini` blue, EST chip always, fixed 72px section. SPEC B1-B7.
- 2026-12-01: Gemini token rows from local Antigravity transcripts (no network, no Google creds): `poller/gemini-stats{,-lib}.mjs`, stats.json `gemini`, widget rows, `tools/check-gemini-stats.mjs` (58 checks). Built on branch; QA and live view pending.
- 2026-12-01: Gemini 5h/weekly usage (PR #9, manual-entry + unsourced state) built, merged, and rolled back at CEO request because no documented credential-free endpoint exists yet; revisit once an official endpoint/CLI is available. `CLAUDE.md` updated to allow autonomous PR merge after gate and QA.
- 2026-11-12: activity map built (PR #8), merged, then rolled back the same day at CEO request (keep it as the lot-map app mod only). Hook removed from ~/.claude/settings.json; code reverted, QA_LOG entry kept.
- 2026-10-20: battery mode after a laptop battery audit found the widget the largest steady drain. SPEC.md created. tools/check-power.mjs added.
- 2026-10-19: desktop showed pre-merge widget; Übersicht (up since 21:54) missed the 22:45 checkout. Restarted it; new layout confirmed by screenshot.
- 2026-10-19: merged PRs #5, #6, #7 to main (CEO approval in chat); checkout on main, live poll OK.
- 2026-10-19: added tool thought bubble (7 icons, zero-overlap placement found by pixel sweep).
- 2026-10-19: added pace, streak, top tool, peak hour (transcript scanner with per-file index; symlink-safe).
- 2026-10-19: removed weekly (Fable) bar; fixed PROJECT path after the move off ~/Desktop.
