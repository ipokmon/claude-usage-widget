# QA log

## 2026-10-20 | battery mode (pause animations, drop blur on battery) | PASS WITH ISSUES

qa-redteam (Sonnet) verdict, verbatim summary: AC1-AC5, AC7 VERIFIED; AC8 re-measured (renderer pid 1454 at 0.0% over 3 samples vs 9.7% baseline); AC6 FAILED as worded, benign in effect. No backtick or `${` in the CSS literal; generated blocks untouched; missing stats.json / missing pmset / old-format output all parse.
- MED: AC6 claimed the CSS text was unchanged and the checker only guarded one leak. **Fixed**: AC6 reworded to behavioural equivalence; check-power now asserts every battery-block selector requires `data-power="battery"`; the rest of the CSS was diffed against abba21e once and was identical (not kept in the gate, it would fail on any later CSS edit).
- LOW: live pmset check accepted either value. **Fixed**: expected value now read from pmset directly.
- LOW: sprite-coverage argument unconfirmed for the cat. **No change needed**: check-sprite-coverage sweeps both `character` and `cat` (line 93).
- LOW: checker is source-string matching, no DOM render. **Accepted**; runtime verified separately in the Übersicht mirror (data-power="battery", 0 running / 24 paused animations, backdrop none, bg alpha 0.94).
- Not tested: AC path live (machine on battery), plug/unplug switch, non-English pmset output.

## 2026-10-19 | remove weekly (Fable) bar | PASS WITH ISSUES

qa-redteam verdict, verbatim summary:
- All 6 acceptance criteria VERIFIED (no rendered Fable metric; all four checkers pass and carry-over test still exercises the held path; manual-entry validates 2 fields, tested in a sandbox copy; jsx backticks balanced, no fragments; a stale cache with `weekly_fable` is ignored by the widget and dropped on next poll; carried_over/HELD intact).
- MED: README.md:82, :136 and manual-entry.mjs:10 still showed the 3-arg form `42 61 12`. **Fixed** (now `42 61`).
- LOW: carry-over test value equals the stub's live weekly value. **Not changed**: in `noweekly` mode the stub omits `seven_day` entirely, so pct 2 can only come from carry-over.
- LOW: filter-syntax examples still use `display_name=Fable`. Left as generic syntax docs.
- Not tested by QA: Übersicht render. Verified separately in the Übersicht mirror (two bars, 0 held/errors) after a live `poll.mjs --now`.

## 2026-10-19 | derived stats (pace, streak, top tool, peak hour) | PASS WITH ISSUES

Round 1: PASS WITH ISSUES. All 7 criteria verified; independent recount matched stats.json exactly (files, replies, tool calls, streak, top tool, peak hour). 4 MED:
- stats failure in catch path escaped into the usage poll (EISDIR repro) -> **fixed**: own try/catch in poll.mjs, non-throwing catch path.
- unreadable transcript silently dropped -> **fixed**: keeps previous parse, else every stat flagged partial.
- no scanner tests -> **fixed**: fixture section in check-stats.
- subagent inclusion undisclosed -> **fixed**: deliberately included, stated in README.
LOWs fixed: failure tooltips, config help text, at_limit status at 100%, widget window fallbacks, shared date helper, ties/"including today" documented, stale-row dimming, ENOENT skip.

Round 2 (re-verify): PASS WITH ISSUES. All MEDs confirmed fixed by re-running repros; recount still exact (Bash 336/530, peak 22h 260/509, streak 2). Remaining LOWs:
- partial checks could not fail (fixture mtimes = now) -> **fixed**: fixtures backdated, asserts partial false before / true after.
- keep-previous-parse path untested -> **fixed**: added check.
- symlink guard itself not pinned (Dirent already excludes links) -> accepted.
Not tested by QA: real Übersicht render (verified separately in the mirror), DST on streak/peak, Claude Code's mtime pruning assumption.

## 2026-10-19 | tool thought bubble | PASS WITH ISSUES

Round 1: PASS WITH ISSUES, 8/8 criteria verified (propgen deterministic, PROPS byte-identical, bubble never scenery, null/fallback safe, no mirroring, night hidden, in-stage geometry, sprite coverage intact).
- MED tail covered the ear (idle 19px, stretch 31px, yawn 19px overlap) -> **fixed**: offset 42/-10 found by sweeping every offset against all upright frames both facings; QA's own PNG decode confirms 0 overlap.
- MED tooltip said "this week" and ignored staleness/partial -> **fixed**: "last N days", partial note, hidden when stats are stale (shared statsStale()).
- LOW prototype-key lookup -> **fixed** (Object.hasOwn). LOW raw MCP name in title -> **fixed** (display_name).
- LOW tail dots fused -> improved (blank rows added); outlines still touch diagonally, **accepted** as style (more spacing would grow the art and void the verified offset).
- LOW tests -> **fixed**: TOOLS/art key parity and stage-bounds checks.

Round 2: PASS WITH ISSUES. Remaining LOWs:
- bounds check read the cat's 294px park, not the actor, and could pass silently -> **fixed**: limited to cw-*-move (non-cat) blocks (max 250), fails if any input is missing.
- "matches" check compares keys only -> renamed to say so.
- title "last undefined days" -> **fixed** guard.
Not tested by QA: real Übersicht pixels; verified separately via mirror clones at 2x in day/morning/evening.

## 2026-11-12 | activity map (build model: Sonnet 5.5; QA via general-purpose agent running qa-redteam.md, as the qa-redteam type was not registered in the child session) | PASS WITH ISSUES

Round 1: PASS WITH ISSUES. AM1-AM5, AM7, AM8, AM11 verified; privacy probes (secret payloads, 3-5 MB inputs, nested edits) leaked nothing; exit 0/silent on every failure; 60 concurrent appends intact; generated blocks and AC CSS untouched.
- MED STATUS had no hook timing or AC refresh cost (AM6/AM10) -> **fixed** for timing (54 ms vs 51 ms bare node) and tick cost (14 ms); end-to-end CPU at 5 s **recorded as unmeasured** (live widget runs main checkout), with a revert rule in STATUS.
- LOW `station: "__proto__"` polluted aggregate -> **fixed** (Object.hasOwn) + test.
- LOW tool name stored verbatim -> **fixed**: only `[A-Za-z0-9_.:-]{1,80}`, else "invalid" + test.
- LOW error.log quoted stdin via JSON.parse message -> **fixed**: fixed text + test.
- LOW memory path traversal / relative paths -> traversal **fixed** (posix.normalize) + test; relative and Windows paths **accepted** (macOS, absolute paths from Claude Code).
- LOW checker tautology and writing the repo's error.log -> **fixed**.
- LOW rotation race (two hooks rename over events.1.jsonl, losing old history) -> **accepted**, history is non-critical; live appends stay safe.
Not tested by QA: live Übersicht render, a real hook run, AC CPU at 5 s, Windows paths.
Rolled back 2026-11-12 (CEO): PR #8 reverted on main, hook removed; the verdict above stands for the reverted code.

## 2026-12-01 | Gemini token rows from local Antigravity transcripts (build model: Opus 5.5; QA: Sonnet agent running qa-redteam.md, R1 as briefed, qa_tier.py not run) | PASS WITH ISSUES

Round 1 on 86ec76b: PASS WITH ISSUES. Window bounds, 7d mtime skip, stats.json write ordering, failure isolation from Claude polling, null-vs-zero, no fragments/CSS safety, 48/53/58px height arithmetic all verified by reading.
- MED unusable-count entries dropped without flagging the totals partial -> **fixed**: `partial` when `incomplete > 0` + test.
- LOW README "exactly 48px" omits the hidden 0px case -> **fixed** (documented).
- LOW shared `stats.json.tmp` between a manual run and a launchd tick -> **fixed** (pid-suffixed tmp).
- LOW failed scan keeps old totals with old computed_at -> **accepted**, widget dims after 10 min.
Not tested by QA: real Antigravity transcripts (incl. possible duplicate PLANNER_RESPONSE lines across resumed sessions), rendered pixel heights in Übersicht.

## 2026-12-01 | Gemini bars: default reference caps + Claude bar geometry (build model: Opus 5.5; QA: Sonnet agent running qa-redteam.md, R1 as briefed, qa_tier.py blocked by session permissions) | PASS WITH ISSUES

Round 1 on aac0751: PASS WITH ISSUES. Cap default/override/error logic, null-vs-zero, 72px arithmetic, blue-vs-warn/crit specificity, no fragments / no `${` / generated blocks untouched all verified by reading.
- LOW 72px check matched only the CSS comment -> **fixed**: checker now sums the real declarations and asserts the note agrees.
- LOW STATUS/SPEC still described the superseded counts-only behaviour -> **fixed** (superseded notes).
- LOW 10M/50M are invented denominators that can trigger warn/crit -> **accepted**: CEO-specified defaults, chipped EST, tooltip names "default reference cap", SPEC records the assumption.
- LOW user cap in `total_tokens` beside a default `non_cache_tokens` window -> **accepted**: documented; tooltip names the basis.
Not tested by QA: WebKit rendering in Übersicht, real transcripts, server-monitor.jsx position, `--gemini` contrast.

## 2026-12-01 | Design & stats alignment: AI Usage layout, Claude Code tokens, combined Claude + Gemini stats (build model: Opus 5.5; QA: Sonnet agent running qa-redteam.md, R1 as briefed, qa_tier.py not run) | PASS WITH ISSUES

Round 1 on 98612f5: PASS WITH ISSUES, confidence medium. **Checkers not executed** (no `node` on PATH for builder or QA, no approval surface); every new assertion in check-stats / check-gemini-stats hand-traced as passing, no syntax errors found by reading. Per-field-max usage dedupe confirmed against a real transcript (each line of a message repeats an identical usage block). No Claude/Gemini double count; 66px / 367.5px arithmetic verified; alias targets all have bubble art.
- MED the 7 checkers have not run -> **open**: SPEC D1-D8 left unticked; must run green before merge.
- LOW Claude token span has no visible partial marker (tooltip only) -> **accepted**: tooltip states it; Gemini chip pattern can be added later.
- LOW Gemini activity windowed at its own computed_at (up to 30 min old) can straddle local midnight vs Claude -> **accepted**: at most a one-day shift for minutes after midnight, documented.
- LOW 14-day mtime cutoff vs 14 local dates across DST fall-back -> **fixed**: cutoff 15 days (`SCAN_CUTOFF_MS`).
- LOW Gemini -> Claude tool grouping is a judgment call -> **accepted**: table in `GEMINI_TOOL_ALIASES`, disclosed in tooltip and README.
Not tested by QA: any execution, Übersicht render and measured card height, row wrapping at 12.5px, server-monitor position.

## 2026-12-01 | Gemini reset windows + 7d pace; incremental JSONL tailing for both scanners (build model: Opus 5.5; QA: Sonnet agent running qa-redteam.md, R2 as briefed, qa_tier.py and qa_record.py blocked by session permissions) | PASS WITH ISSUES

Round 1 on 9d1815f (base 3509614): PASS WITH ISSUES, confidence medium. QA re-ran all 7 checkers (green). R1-R6, P1-P3, A1-A2 verified, by reading for the tail edge cases: offset/seam arithmetic, empty file, no-newline file, file ending at the offset, CRLF, UTF-8 split, and growth between stat and read. Builder mutation check: removing the seam comparison fails the rewrite-in-place test.
- MED 64-byte seam + size/mtime hit cannot see an in-place edit that grows the file but only changes bytes more than 64B before the offset, or a same-size rewrite in the same mtime -> **accepted + documented** (README; transcripts are append-only; deleting the index forces a rebuild).
- LOW pace projected from a `partial` window -> **fixed**: `geminiPace` returns `unknown` when partial, plus a test.
- LOW pace against the uncalibrated default cap -> **accepted**: chipped EST, wording never claims a limit, tooltip names the cap kind.
- LOW `On pace for ~0%` on an empty anchored window -> **accepted**: a true zero when not partial (partial now gives n/a).
- LOW fixed-ms anchors drift from Google's real schedule across idle gaps -> **accepted**: SPEC assumption (1), README warning.
- LOW `resets in` may be squeezed in the 15px no-wrap row next to est + partial chips -> **open**: check in the mirror.
- LOW 0-byte, CRLF, multi-byte and stat/read-race cases unpinned -> **fixed** for 0-byte + CRLF (new test). Multi-byte was already pinned (QA missed it). The race is correct by reading and stays unpinned.
Not tested by QA: real transcripts, Übersicht render and the measured 384.5px card, launchd end to end, its own fuzz fixtures (mktemp denied).
- 2026-12-02 | 8deb096 | R2 | PASS | CRIT 0 HIGH 0 MED 0 | qa Gemini 4 Carbon | build Gemini 4 Carbon | [qa/2026-12-02-8deb096.md](qa/2026-12-02-8deb096.md) | session-triggered Gemini 5h window
- 2026-12-02 | b9ce1a3 | R2 | PASS WITH ISSUES | CRIT 0 HIGH 0 MED 0 | qa Gemini 4 Hydrogen | build Gemini 4 Hydrogen | [qa/2026-12-02-b9ce1a3.md](qa/2026-12-02-b9ce1a3.md) | per-turn model tracking and model_weights
- 2026-12-02 | a492950 | R2 | PASS WITH ISSUES | CRIT 0 HIGH 0 MED 0 | qa opus | build sonnet | [qa/2026-12-02-a492950.md](qa/2026-12-02-a492950.md) | re-run of FAIL 2dba92f
- 2026-12-02 | 0166ea9 | R2 | PASS WITH ISSUES | CRIT 0 HIGH 0 MED 0 | qa claude-sonnet | build claude-opus | [qa/2026-12-02-0166ea9.md](qa/2026-12-02-0166ea9.md) | PASS WITH ISSUES: Gemini token accuracy & calibration; all 8 checkers pass on main; real-transcript unknown_share 5h 0%, 7d 0.26%.
- 2026-12-08 | c26f9e7 | R2 | PASS WITH ISSUES | CRIT 0 HIGH 0 MED 0 | qa claude-opus | build gemini-4-neon-medium | [qa/2026-12-08-c26f9e7.md](qa/2026-12-08-c26f9e7.md) | Orchestrator per-turn e.model attribution (index v7)
- 2026-12-28 | 03de516 | R1 | PASS | CRIT 0 HIGH 0 MED 0 | qa gemini-neon-medium | build gemini-neon-medium | [qa/2026-12-28-03de516.md](qa/2026-12-28-03de516.md) | R1 PASS: claude.enabled=false toggle and config_disabled UI state
