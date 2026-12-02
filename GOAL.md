# GOAL: claude-usage-widget

**Goal:** One desktop glance shows how much Claude and Gemini usage Ivan has left in the 5-hour and weekly windows, and never shows a number it cannot source.
**Deadline:** 2026-12-15 | **State:** draft | **Updated:** 2026-12-01

## Done when
| ID | Check (binary) | Proof (command, file or page) | Status | Now |
|---|---|---|---|---|
| D1 | Claude 5-hour and weekly bars render from the live scrape | Übersicht mirror `http://127.0.0.1:41416/` + `cache/usage.json` `source: "scrape"` | pass | shipped 2026-10-19 (STATUS.md) |
| D2 | Gemini 5-hour and weekly bars render from `manual-entry.mjs --gemini`, grouped under a Gemini subhead | `node tools/check-gemini.mjs` + mirror screenshot | partial | checker passes 2026-12-01 on branch `worktree-gemini-usage`; not yet seen on the desktop |
| D3 | With no Gemini entry the card shows an explicit unsourced state, no percentages | `node tools/check-gemini.mjs` (AC14) | partial | checker passes 2026-12-01; not yet seen on the desktop |
| D4 | No write path drops the other provider's numbers (poll success, poll failure, Claude manual, Gemini manual) | `node tools/check-gemini.mjs` (AC9, AC10, AC12) | pass | 2026-12-01, branch `worktree-gemini-usage` |
| D5 | All `tools/check-*.mjs` pass on main | §10 gate | partial | 7/7 pass on branch 2026-12-01; not merged |

## Review and kill rule
none

## Ship grant
none: every deploy is an ask. (Standing push/PR permission from 2026-07-28 in CLAUDE.md covers git only.)

## Out of scope
- Scraping or calling any Gemini endpoint, or storing a Google credential.
- A Gemini pace projection (manual entry does not compute one).

## Work
| Item | Moves | State | Where |
|---|---|---|---|
| Gemini manual entry + unsourced state | D2 / D3 / D4 | building | branch `worktree-gemini-usage` |

## Next
1. Merge the branch, restart Übersicht, screenshot both states (unsourced, then after `--gemini`).
2. Confirm Gemini's real limit windows match 5-hour / weekly.

## Needs Ivan
- Confirm this goal (draft).
