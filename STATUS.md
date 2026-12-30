# STATUS: claude-usage-widget

**State:** shipped (live), main with AGY CLI + desktop Gemini tracking (desktop/CLI split subline) and **Muse weekly-only rule (Ivan 2026-12-30: display ONLY the Muse 7d weekly limit in all instances; never restore Muse 5h row or 24h/lifetime/extra meta subline)**; Claude off, card 351.5px, server-monitor top 356.5px; Übersicht restarted and verified live
**Last session:** 2026-12-30 | **Last QA:** PASS WITH ISSUES (2026-12-30, R2, 55f0621; 4 LOW findings fixed in follow-up)

## Working (verified)
- Live scrape, adaptive polling, two bars: 5-hour and weekly (all models). Verified via live poll + Übersicht mirror 2026-10-19.
- Derived stats (2026-10-19): weekly pace line, streak, top tool (7d), peak hour (14d). Stats match an independent recount by qa-redteam. Rendered in Übersicht mirror.
- Battery mode (2026-10-20): on battery all animations pause and the card drops its blur. Widget renderer 9.7% CPU -> 0.0-0.1%, measured with `top`; verified in the Übersicht mirror.
- All seven checkers pass (stats, poll cadence, seasons, sprites, cat rules, power, gemini).
- Gemini token rows (2026-12-01, branch `worktree-gemini-tokens`, not yet merged): exact 5h/7d token sums from local Antigravity transcripts, EST % only against user-set caps (superseded by Gemini bars below: default caps, always a bar). Verified by `check-gemini-stats.mjs` on fixtures; NOT yet run against real transcripts or seen in the Übersicht mirror (session had no approval for either).

## In progress
- Gemini token accuracy & calibration (2026-12-02, branch `worktree-cuw-gemini-accuracy`, SPEC TW1-TW7 / E0 / L1-L8 / C1-C9): `token_weights` + one `weightedCount()` definition, subagent/swarm model attribution (`poller/gemini-links.mjs`, index v6), `by_model` / `unknown_share` / `weight_gap` per window, `tools/calibrate-gemini.mjs` log + fit, `tools/check-calibrate.mjs`. **Verified on real transcripts (E0/L8):** 27/27 `links_resolved`; `unknown_share` 5h 20.4% -> 0%, 7d 13.2% -> 0.26% (target < 2%); scan cold 276ms / warm 68ms. QA fixes (pairing drift `null` placeholders + unknown-on-ambiguity poison after malformed spawns, strict `model_weights` keys, `weightsOf` / `heldVector` / `fitLog` input weight preservation) applied and **all 8 `tools/check-*.mjs` checkers verified passing**. **Z2 open:** after merge, run one real `log` + `fit` on live `config.json`.
- Gemini reset windows + 7d pace + scanner tailing (2026-12-01, branch `worktree-gemini-reset-perf`, SPEC R1-R6 / P1-P3 / A1-A2): optional `gemini.reset_5h_at` / `reset_7d_at` anchors give fixed windows that roll over by themselves (`advanceWindow`), `resets in` on the Gemini rows, `pace_7d` + pace line under Gemini 7d (+17px: section 83px, card 384.5px, server-monitor `top` 372.5 -> 389.5px, only once `reset_7d_at` is set). Both scanners tail appended bytes instead of re-parsing; no-op scans skip the index rewrite; Gemini `partial` now per window. Verified by all 7 checkers on fixtures; NOT run against real transcripts or seen in the mirror (session had no approval surface for the real cache dir).
- Earlier 2026-12-01 work (Gemini bars, design alignment D1-D8) is merged to main (PR #11, #12).

## Known issues
| Sev | Issue | Since |
|---|---|---|
| low | Übersicht does not rebundle when a git checkout replaces the symlinked widget file; restart Übersicht after merges/pulls | 2026-10-19 |

## Blocked on / needs CEO
- none

## Mocked or stubbed (must be replaced before ship)
- none

## Next 3 actions
1. After merging `worktree-gemini-reset-perf`: `node poller/stats.mjs && node poller/gemini-stats.mjs` on real transcripts (first run rebuilds both v3 indexes once), then time a second run to confirm it tails; set `gemini.reset_5h_at` / `reset_7d_at` if Ivan knows Gemini's reset times; view in the mirror and measure the card (384.5px expected with the 7d anchor), then shift `infra/server-monitor` to `top: 389.5px`.
2. Confirm animations resume within 30s of plugging in (AC path not exercised live; machine was on battery).
3. Glance at the tool bubble on the real desktop in daytime (verified only in mirror clones; hidden at night).

## Session log (newest first, 1-2 lines each)
- 2026-12-30: **Rule encoded (Ivan 2026-12-30): Muse shows ONLY the weekly limit in all instances (no Muse 5h row, no 24h/lifetime/additional meta subline; feed schema fields stay parsed as data).** Removed Muse 5h row, `museMetaText`/`.cw-muse-meta`, and 5h tooltip path from `widget/claude-usage.jsx`, keeping sync-age + `STALE` chip + dimming on the single Muse 7d bar row (teal); Gemini desktop/CLI 5h+7d + split subline unchanged. Card height -41px (392.5px -> 351.5px, Muse section 33px); shifted `infra/server-monitor` `top` 397.5px -> 356.5px; updated `tools/check-muse.mjs` to enforce weekly-only, verified all 10 `tools/check-*.mjs`, headless Chrome render, and live Übersicht mirror after restart.
- 2026-12-30: Extended Gemini scanner (`poller/gemini-stats.mjs`, `poller/gemini-stats-lib.mjs`) to include `~/.gemini/antigravity-cli/brain` alongside desktop with `(dev, ino)` + `conversationId` dedupe and per-source `by_source` slices; restored Muse 5h row + added Gemini desktop/CLI split (+17px) and Muse 24h/Life/Extra subline (+41px vs 7d-only; total card 392.5px, `infra/server-monitor` `top: 397.5px`). Verified on real transcripts (5h 0% -> 6%, 7d 6% -> 11%, `unknown_share` 0%), all 10 `tools/check-*.mjs` green, headless Chrome + live Übersicht mirror verified after restart.
- 2026-12-30: Removed Muse 5h row from `widget/claude-usage.jsx`, keeping Muse 7d only (weekly % bar, resets-in, 7d tokens) with sync-age text, `STALE` chip, and dimming moved onto the 7d row/section; `parseMuseUsage` schema unchanged (`w5h` retained in data). Card height -24px (358.5px -> 334.5px, Muse section +33px); shifted `infra/server-monitor` `top` 363.5px -> 339.5px; updated `tools/check-muse.mjs` and verified all 10 `tools/check-*.mjs`.
- 2026-12-30: Added Muse usage section (`widget/claude-usage.jsx`, `config/config.example.json`, `tools/check-muse.mjs`) reading `cache/muse-usage.json` (weekly % bar in teal `#34B89A`/`#44CBA9` with `resets in`, 5h/7d tokens, `computed_at` sync age, >2h stale mark, `muse.enabled` toggle default `true`, graceful hide on missing/invalid payload). Card height +57px (301.5px -> 358.5px anchored); shifted `infra/server-monitor` `top` 306.5px -> 363.5px; all 10 `tools/check-*.mjs` green + headless Chrome render verified (`+57px` delta).
- 2026-12-28: Added `claude.enabled: false` toggle (`poller/lib.mjs`, `poller/poll.mjs`, `widget/claude-usage.jsx`) to disable Claude polling while keeping launchd Gemini/stats scans active; enabled it locally (`source: "disabled"`, card collapsed to 301.5px).
- 2026-12-08: Per-turn `PLANNER_RESPONSE.model` attribution (index v7) so Orchestrator executor turns (`hydrogen`) are weighted at 0.1 instead of inheriting the planner's `neon` selection; `est_5h` dropped 182% -> 44%, `est_7d` 160% -> 48%, `unknown_share` -> 0. Logged 2026-12-08 16:09Z UI readings.
- 2026-12-02: Built SPEC "Gemini token accuracy & calibration" (token_weights, subagent links, calibrator CLI). All 8 checkers green; R2 QA PASS WITH ISSUES.
- 2026-12-02: Phase 3 slice 3a, Claude-off auto-hide. Widget hides the Claude rows when launchd reports `com.claude-usage-poller` unloaded (new `@@CW_POLLER@@` segment of `command`), `usage.json` is missing, or launchctl is unreadable and the cache is >24h old; needs Gemini rows to show, keeps `source: "manual"` entries visible, never hides on a loaded-but-failing poller. Collapsed card 284.5px / 301.5px (Claude-on 367.5 / 384.5), server-monitor `top` 289.5 / 306.5 (derived from CSS, not measured). All `tools/check-*.mjs` green. Open design gap for Dec 27: unloading the poller also stops Gemini scans (needs separate Gemini launchd job or poller flag).
- 2026-12-02: Added per-turn Gemini model tracking (`carbon`/`hydrogen`/`neon`, index v4) and optional `gemini.model_weights` (`1.0` Carbon / `0.4` Hydrogen, calibrated `93.8M` 5h / `399.4M` 7d) so quota estimates stay accurate across model switches.
- 2026-12-02: Session-triggered Gemini 5h window (`advanceSessionWindow` / `sessionAnchoredTotals`) so idle gaps no longer drift `reset_5h_at` and roll over early; calibrated `config.json` Gemini caps (`108.73M` 5h, `518.84M` 7d) from observed 429 + 65%-left UI reading.
- 2026-12-01: Gemini reset anchors (`advanceWindow`, `anchoredTotals`, `readResetAnchors`), `pace_7d` + widget reset/pace, incremental JSONL tailing for both scanners (`poller/jsonl-tail.mjs`, index v3), no-op index writes skipped, per-window Gemini `partial`. All 7 checkers green on fixtures.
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
