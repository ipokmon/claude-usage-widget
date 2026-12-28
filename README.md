# Claude Usage — animated desktop widget

An Übersicht desktop widget showing your Claude.ai plan usage limits, with a
pixel-art character whose activity follows the time of day, in a room that
redecorates itself every month.

```
┌─────────────────────────────────┐
│  AI Usage                ● stale│
│  Claude 5h  resets in 2h   1.4M  42%│
│  Claude 7d  resets in 5d   5.2M  13%│
│  On pace for ~26% by reset      │
│  Gemini 5h EST            310k   3%│
│  Gemini 7d EST            2.1M   4%│
│  12d     │ Bash      │ 9pm      │  <- streak / top tool / peak hour (Claude + Gemini)
│ ┌─────────────────────────────┐ │
│ │  ╻    ╭─╮      ▤        ⬛  ♣ │ │  <- character stage
│ │ ═╹════╰─╯══▬▬▬══════════════ │ │
│ └─────────────────────────────┘ │
│  working            synced · 4m │
└─────────────────────────────────┘
```

It renders one bar per metric present in the cache: 5-hour and weekly (all
models). A third bar, weekly (Fable), was removed on 2026-10-19 because the
model is no longer in use; the payload still carries that limit in its
`limits` array if it is ever wanted back (see the filter-bracket syntax under
setup step 6).

Layout (2026-12-01): the card is titled **AI Usage**; all four bars stack
together (`Claude 5h`, `Claude 7d` + pace line, `Gemini 5h`, `Gemini 7d`), the
stats strip sits under them, right above the room. Every bar row ends in the
same right-aligned column: token count, then the %, so the four percentages
line up vertically whatever the token string's length.

The token count beside a Claude bar is **this Mac's Claude Code only**
(`claude_tokens` in `stats.json`): input + output tokens (cache reads and
writes excluded, the same `non_cache` unit as Gemini) over the rolling
`(now − 5h, now]` / `(now − 7d, now]`, one figure per reply (deduplicated by
message id; a reply's lines repeat its usage, so the per-field max is used).
The % beside it is the **account-wide** limit, so the two do not move together
when you use claude.ai or another machine; the tooltip says so. A reply with
no usable usage block is skipped and flags the window partial, never summed as
0. It refreshes with the other stats, every 10 minutes.

Under the bars sit four derived stats:

| Stat | Definition | Source |
| --- | --- | --- |
| Pace | Weekly % used ÷ fraction of the window elapsed: the % you reach at reset if the week continues like it started. When that crosses 100% before reset, it says when. Reads "too early" for the first 24h (too noisy), "n/a" without a window start, "limit reached" at 100%, and is hidden on a held bar. | usage payload: `seven_day` + `seven_day_breakdown.window_started_at` |
| Streak | Consecutive local days with at least one Claude reply (subagent replies included) or Gemini turn. Today counts once used; until then yesterday's run stays alive. Shows `N+d` when the run reaches the oldest transcript Claude Code has kept, or stops on a day older than Gemini's 14-day scan. | transcripts |
| Top tool | Most-called tool over the last 7 local dates including today, every tool counted, subagents' calls included (MCP names shortened). Gemini calls are grouped under the Claude tool doing the same job (`run_command` → Bash, `read_file`/`view_file` → Read, `edit_file` → Edit, `write_file` → Write, `search_web` → WebSearch, `webview_browser` → WebFetch; table in `GEMINI_TOOL_ALIASES`), other Gemini names count under their own name. Ties go alphabetically. | transcripts |
| Peak hour | Local hour with the most Claude replies plus Gemini turns over the last 14 local dates including today, subagent replies included; needs 20+ in total. Ties go to the earlier hour. | transcripts |

Gemini joins streak, top tool and peak hour only while its `gemini.activity`
block in `stats.json` is under 30 minutes old; otherwise the stats are
Claude-only. `stats.json` `providers` records which, and the tooltips follow.

"Transcripts" means `~/.claude/projects/**/*.jsonl`: **this Mac's Claude Code
only**, not claude.ai chats, other machines or cloud sessions. `poller/stats.mjs`
scans them (symlinked folders skipped, so the post-move `-Desktop-` links do not
double-count), caching each file's replies and tool calls in
`cache/stats-index.json` (keyed by path, inode, mtime and size). An unchanged
file is not read at all, and a file that has only grown is **tailed**: just
the bytes appended since the last scan are read and parsed, so a live
multi-MB session costs kilobytes per scan. A different inode, a shrink, a
same-size rewrite, or a changed 64-byte seam before the last read point forces
a full re-parse instead. The tailed result is asserted equal to a full parse,
dedupe and bad-line counts included (`poller/jsonl-tail.mjs`). Known limit: an
in-place edit that grows the file but changes only bytes more than 64 bytes
before the last read point, or a same-size rewrite within the same mtime, is
not detected; transcripts are append-only, and deleting
`cache/stats-index.json` / `cache/gemini-index.json` forces a rebuild. `poll.mjs` calls
it at most every 10 minutes; `node poller/stats.mjs` forces a run. The formulas
live in `poller/stats-lib.mjs` and are checked by `node tools/check-stats.mjs`.
The rabbit also thinks about the top tool (same 7-day window): a small thought bubble drifts in
above its head (terminal for Bash, pencil for Edit, book for Read, new-file
for Write, magnifier for Grep/Glob, globe for web tools, gear for anything
else). It is hidden at night, when the sleeping rabbit's "z" has that spot.

The row dims when stats.json is over 30 minutes old (the poller has stopped),
and a label reads `partial` when part of the record is missing.

Subagents count because their work is Claude Code doing your task; excluding
them would make "top tool" undercount exactly the heavy agentic sessions.

The payload contains **no token counts** of any kind, only percentages, reset
times and credit amounts.

### Gemini rows (local Antigravity tokens)

Two rows directly under the Claude bars, `Gemini 5h` and `Gemini 7d`: exact rolling
sums of the token counts each `PLANNER_RESPONSE` line records in
`~/.gemini/antigravity/brain/*/.system_generated/logs/transcript.jsonl`.
**This Mac's Antigravity calls only**, not a Google account quota; no network,
no Google credentials.

| Field | Definition |
| --- | --- |
| shown tokens | `non_cache_tokens` = input + output (cache reads excluded) |
| `total_tokens` | input + cache_read + output (tooltip and `stats.json`) |
| turns (`t`) | PLANNER_RESPONSE lines in the window |
| window | rolling `(now − 5h, now]` and `(now − 7d, now]` by default (the tooltip says when the oldest turn rolls off); with a reset anchor set, the fixed `[window_start, resets_at)` instead (below) |
| `partial` | a transcript is unreadable, a call with unusable counts falls **inside this window**, or an undated one exists (it could be in either) |

Both rows are full bars with the Claude rows' geometry (5px `.cw-track` /
`.cw-fill`), filled cool blue (`--gemini`: `#4B8BF5` light, `#5B9BF8` dark)
below 70% and the shared amber/red at 70%+ / 90%+. Each is chipped **EST** and
ends in `5.0M  50%`. The tooltip carries the full counts, turns, when the oldest
turn rolls off, and which cap the % is against.

Out of the box the % is against **default reference caps**: 10,000,000
non-cache tokens for 5h and 50,000,000 for 7d (`DEFAULT_CAPS` in
`poller/gemini-stats-lib.mjs`, `source: "default_est"`). They are round
planning numbers, not Google's limits; Google publishes none. To calibrate,
set your own caps in `config/config.json`:

```json
"gemini": { "cap_5h_tokens": 2000000, "cap_7d_tokens": 20000000, "token_basis": "non_cache_tokens" }
```

A user cap overrides the default for its window (`source: "calibrated_est"`)
and is measured in `token_basis` (any of the five token fields above); a window
you leave unset keeps its default, always measured in `non_cache_tokens`. A
malformed `gemini` block applies **no** cap at all: the rows show
`142k  —` over an empty track and the error is in the tooltip, so a typo
never draws a bar against a cap you did not mean.

**Token and model weights (optional).** Every basis is a weight vector over
`{ input, cache_read, output }`, and every weighted count in the poller is one
formula, `weightedCount()` in `poller/gemini-stats-lib.mjs`:
`model_weight × (w.input·input + w.cache_read·cache_read + w.output·output)`,
rounded once on the window's sum. `token_basis` is a named preset of that vector:

| `token_basis` | input | cache_read | output |
| --- | --- | --- | --- |
| `non_cache_tokens` (default) | 1 | 0 | 1 |
| `total_tokens` | 1 | 1 | 1 |
| `input_tokens` | 1 | 0 | 0 |
| `output_tokens` | 0 | 0 | 1 |
| `cache_read_tokens` | 0 | 1 | 0 |

Set `token_weights` instead to price cache reads in between (e.g.
`{ "input": 1, "cache_read": 0.1, "output": 4 }`); setting it together with
`token_basis` is a config error, since the caps would be in two units. Set
`model_weights` (relative to `carbon`) to weigh calls by model. Once either is
set, **your caps are in weighted tokens**: each window carries
`weighted_tokens` and the `weights` applied, and a calibrated estimate says
`basis: "weighted_tokens"`. Windows on a default reference cap stay in plain
`non_cache_tokens`, the unit those caps were picked in.

**Subagent models.** A subagent or swarm child has its own transcript with no
model selection. Its calls take the model the parent asked for
(`invoke_subagent` `Model` / `swarm` `add` `model`; `flash` = hydrogen;
omitted or `inherit` = the parent's model at the spawn), linked through the
parent's `Created the following subagent:` line (`poller/gemini-links.mjs`).
Links ride the existing per-file parse, so they cost no extra read. Each
window reports `by_model` and `unknown_share` (unattributed share of
`total_tokens`; `null` when the window has no tokens), and `weight_gap` when
`model_weights` has no `unknown` entry but unattributed calls exist (they
weigh 1.0). `scanned` counts `links`, `links_resolved`, `bad_links`,
`link_errors` (cycles, or more than 8 inherit hops), `link_conflicts` and
`unmapped_hints`. None of this changes the widget.

**Reset windows (optional).** If you know when a Gemini limit resets, give one
reset moment per window, ISO 8601 **with a timezone** (`Z` or `+hh:mm`):

```json
"gemini": { "reset_5h_at": "2026-12-02T05:34:00Z", "reset_7d_at": "2026-12-09T00:00:00Z" }
```

For 7d, `advanceWindow()` steps `reset_7d_at` by exact 7d (604,800,000 ms)
periods, forward or back, to the window holding now. For 5h,
`advanceSessionWindow()` uses `reset_5h_at` as a seed and starts each
subsequent 5h (18,000,000 ms) window on the **first turn** after the previous
window ended, matching Antigravity's session-triggered 5h quota (idle gaps
between windows read 0 with no reset countdown until the next turn). The
row then sums only `[window_start, now]`, shows `resets in …` like the Claude
rows, and the 7d row gets a pace line from Claude's `paceFor` (est % over the
elapsed fraction of the window; `pace_7d` in `stats.json`; `Pace: n/a` when the
window is `partial`, since it would project an undercount). A rolling window
never resets, so it shows no reset and no pace. An anchor without a timezone,
or unparseable, is a config error handled like a bad cap: no cap applied,
windows stay rolling, error in the tooltip. **The anchors are your assertion,
not a Google reading:** if you only use Antigravity from this Mac, 5h stays
aligned across idle gaps automatically.

`poller/gemini-stats.mjs` runs from `poll.mjs` at most every 2 minutes, in its
own try/catch, and merges a `gemini` block into `cache/stats.json`, including
an `activity` sub-block (active dates over 14 local dates, raw tool-call counts
over 7, turns per local hour over 14) for the combined stats. Files with an
mtime older than 15 days (14 local dates plus a DST margin) are never opened;
the rest are cached by inode, mtime and size in `cache/gemini-index.json` and
the live session is tailed the same way as Claude's (above), so a normal run
reads only the bytes appended since the last one. A run where nothing changed
does not rewrite the index.
Symlinked session dirs or transcripts are skipped. The section is hidden when
the brain dir does not exist, and dims when the scan is over 10 minutes old.
`CLAUDE_USAGE_GEMINI_BRAIN` overrides the dir (tests only). Checked by
`node tools/check-gemini-stats.mjs`.

**Height.** The section adds exactly **66px** to the card in every state
(9 `.cw-metrics` gap + 24 row + 9 gap + 24 row, each row 15 text + 4 gap + 5
track; fixed CSS heights, and the track is drawn even with no estimate), and
0px when hidden (no brain dir, or before the first scan). It was 72px while it
sat under the stats strip behind its own rule (8 margin + 1 rule + 6 pad); the
2026-12-01 layout moved it into the bar stack. The pre-Gemini card ended at
301.5px, so it now ends at **367.5px** (was 373.5px), and anything stacked
under it, e.g. `infra/server-monitor/widget/server-monitor.jsx`, moves from
`top: 378.5px` to `top: 372.5px`. The token counts sit inside the existing
12.5px line box, so they add no height.

With `reset_7d_at` set, the Gemini 7d pace line adds exactly **17px** (4px
`.cw-pace` margin-top + a line pinned to 13px by `.cw-gem .cw-pace`), so the
section is **83px**, the card ends at **384.5px**, and server-monitor moves
from `top: 372.5px` to `top: 389.5px`. `reset_5h_at` alone adds nothing: the
`resets in` text sits inside the row's fixed 15px line.

## Claude off (Dec 27 cutover)

When Claude is cancelled the widget keeps working as a Gemini-only card. The
Claude rows (5h, 7d, pace) and the "No usage data" text are dropped, a quiet
**Claude off** chip appears in the header (tooltip says why), the footer reads
`Gemini only`, and the Gemini rows and the stats strip stay. Claude is off when
Gemini has rows to show **and** any of:

| Condition | Reason |
|---|---|
| `config.json` sets `"claude": { "enabled": false }` (`usage.json` `source: "disabled"`) | `config_disabled` |
| launchd reports `com.claude-usage-poller` unloaded (`launchctl list`, status 113) | `poller_unloaded` |
| `cache/usage.json` does not exist | `no_cache` |
| launchctl state unreadable **and** `fetched_at` older than 24h | `stale_off` |

A **loaded** poller never hides on age: a running poller that keeps failing is
an expired cookie, and the amber `stale` badge must stay loud about that. With
no Gemini rows (no Antigravity dir, or no scan yet) nothing is hidden, so the
card never goes blank. The widget still makes no network request; the launchd
check is one more local command in `command`. Checked by
`node tools/check-claude-off.mjs`.

**Height.** The Claude block (session row 24 + 9 gap + weekly row 24 + 17 pace
line = 74px) and the 9px stack gap above the Gemini section both go, so the
card is **83px shorter** than Claude-on, in either Gemini mode:

| Gemini section | Claude on (card / server-monitor `top`) | Claude off (card / server-monitor `top`) |
|---|---|---|
| rolling (no `reset_7d_at`) | 367.5px / 372.5px | **284.5px** / **289.5px** |
| anchored (`reset_7d_at` set) | 384.5px / 389.5px | **301.5px** / **306.5px** |

Derived from the CSS, not measured in a browser: it assumes the live Claude
block with a pace line (the pace line is absent for a held bar, which makes
Claude-on 17px shorter and the collapse 66px). `top` is card height + 5px, the
offset the existing 372.5 and 389.5 values already encode. `infra/server-monitor`
does not follow the card by itself: its `top` is a fixed number, so it must be
moved by hand when Claude goes off.

**The poller also feeds Gemini.** `poll.mjs` runs the Claude transcript scan and
the Gemini scan on every launchd tick, before it decides whether to fetch usage.
Setting `"claude": { "enabled": false }` in `config/config.json` is the
supported way to turn off Claude while keeping Gemini scans alive: `poll.mjs`
skips the Claude fetch and writes `source: "disabled"` to `cache/usage.json`,
so `com.claude-usage-poller` can stay loaded and keep refreshing `stats.json`.
Unloading the launchd job stops those scans too, and the Gemini rows then dim
after 10 minutes and stay dimmed.

### Calibrating Gemini

The EST % is only as good as its caps and weights, so fit them to what
Antigravity's own usage meter shows (one shared Gemini meter, with a 5h and a
weekly limit). **When to log:** whenever you look at the meter, ideally at
varied points (early and late in a window, different model mixes, long
cached sessions). Readings under 10% used are skipped (the UI rounds to the
whole percent), so log when the bar has moved. A 429 counts too
(`--exhausted`).

```bash
# "Gemini 5h: 63% left, resets in 2h13m" (add --at ISO if you read it earlier)
node tools/calibrate-gemini.mjs log --window 5h --pct-left 63 --resets-in 2h13m
# Weekly limit hit
node tools/calibrate-gemini.mjs log --window 7d --exhausted --resets-in 3d4h --note "429"
# Propose caps + weights from every reading so far
node tools/calibrate-gemini.mjs fit
```

`log` scans exactly as a poll tick does and appends one line to
`cache/calibration-log.jsonl`: the reading, the window it implies
(`window_end = at + resets in`), and the per-model token counts in it. No
cookie, path, prompt text or conversation id is written. `fit` prints JSON:

- `snippet.gemini`: caps, the full `token_weights` and every `model_weights`
  entry. Paste its keys into `config.json`'s `gemini` block and **remove
  `token_basis`** there. `fit` never writes `config.json`.
- `parameters`: each weight, `fitted` or held at its current value with the
  reason (`not identifiable: ...`: too little variation in that share, no
  carbon anchor, collinear). Input and carbon are fixed at 1; `unknown` is
  never fitted.
- `rmse_pp` / `max_residual_pp` and per-reading `residuals` (pp of the meter),
  with `unknown_heavy` (over 10% unattributed) and `censored` (a 429: true use
  was at least the cap, so it biases the cap high).
- `loo.rmse_pp`: leave-one-out error. Much larger than `rmse_pp` means the
  fit is chasing noise: log more readings before trusting it.
- `current`: the same metrics for the weights you have today, to compare.
- `at_bound`: a weight that landed on its grid edge (the true value may be
  outside the searched range).

Checked by `node tools/check-calibrate.mjs`.

## Why Übersicht and not a native widget

macOS WidgetKit widgets are periodic snapshots — the system budgets their
refreshes (roughly hourly) and there is no continuous animation loop. A
persistent character that walks around needs a process that keeps rendering, so
this runs as an Übersicht widget: a JSX file Übersicht keeps alive and re-renders
on an interval we control.

## Architecture

Data collection and rendering are deliberately separate. **The widget never
makes a network request** — it only reads a local JSON cache. That keeps the
render loop cheap and means a flaky endpoint can never wedge your desktop.

```
launchd (every 10 min)
   └─ poller/poll.mjs ──fetch──> claude.ai internal usage endpoint
          success → cache/usage.json  {stale:false, source:"scrape"}
          failure → keep old data, flip stale:true, record last_error
          ▼
   cache/usage.json  ◄── poller/manual-entry.mjs   (independent fallback)
          ▲
          │ widget runs: cat cache/usage.json
   widget/claude-usage.jsx   (refreshes every 60s)
```

## Install

1. **Übersicht** (already installed if you ran the build):
   ```bash
   brew install --cask ubersicht
   ```
   Launch it once, then grant it Screen Recording permission if macOS asks —
   Übersicht needs it to sample the desktop wallpaper behind the widget.

2. **Link the widget** into Übersicht's widgets folder (a symlink means edits
   here go live without copying):
   ```bash
   ln -sf "$PWD/widget/claude-usage.jsx" "$HOME/Library/Application Support/Übersicht/widgets/claude-usage.jsx"
   ```

3. **Point the widget at your checkout.** Edit the `PROJECT` constant at the
   top of `widget/claude-usage.jsx` to this folder's absolute path. Übersicht
   runs the widget from its own directory, so there is nothing to infer it
   from. Get the exact line to paste with:
   ```bash
   pwd
   ```
   If you skip this the widget renders **"No cache file at that path."** with a
   hint naming `PROJECT` — that message means this step, not a broken poller.

4. **Seed some data** so the widget has something to show:
   ```bash
   node poller/manual-entry.mjs 42 61
   ```

5. **Configure the live scraper** — see below — then install the poll job. The
   script fills in your checkout path and `node` location and loads it:
   ```bash
   bash tools/install-launchd.sh
   ```

## Setting up the live data path

The usage numbers come from the same internal endpoint claude.ai's own settings
page calls. It is **not a public or documented API**, so you have to capture it
once by hand.

1. Open claude.ai, go to the settings page that shows *Plan usage limits*.
2. Open DevTools → **Network**, filter to **Fetch/XHR**, and reload.
3. Find the request whose JSON response contains the usage percentages.
4. Copy its **URL** into `endpoint` in `config/config.json`. If the URL contains
   your organization UUID, replace it with `{orgId}` and set `orgId` separately.
5. Copy your session cookie: DevTools → **Application** → Cookies → `claude.ai`
   → the **`sessionKey`** value. Put it in `sessionCookie`.
6. Work out the field mapping:
   ```bash
   node poller/probe.mjs
   ```
   This prints the raw response and suggests dot-paths that look like
   percentages and reset timestamps. Copy the right ones into `fieldMap`.
   - `scale`: `100` if the API returns `0.0–1.0`, `1` if it already returns `0–100`.
   - `invert`: `true` if the value is what's **remaining** rather than **used**.
   - For a value inside an array whose order isn't guaranteed (like the
     per-model entries in `limits`), use a filter bracket instead of a fixed
     index: `limits[scope.model.display_name=Fable].percent` finds the first
     element whose nested field matches, wherever it sits in the array.
7. Test it:
   ```bash
   node poller/poll.mjs
   ```

`config/config.json` is gitignored. Never commit it — it grants access to your
account.

### When the cookie expires

Sessions don't last forever. The symptom is the widget showing the amber
**stale** dot and `poller.log` reporting `HTTP 401`. Redo step 5 above; nothing
else needs to change.

## Manual fallback

Works with the scraper completely broken, and shares no code with it:

```bash
node poller/manual-entry.mjs           # prompts for each value
node poller/manual-entry.mjs 42 61  # or pass them directly
```

**If you want to run manual-only, don't load the launchd job.** The poller flags
the cache stale whenever it can't reach the endpoint — including when it simply
isn't configured — which would put a stale dot on numbers you just typed in
yourself. Manual entry always clears the flag, so with the job unloaded the
widget stays clean.

## Refresh intervals, and why

| Thing | Interval | Reasoning |
|---|---|---|
| launchd → `poll.mjs` | **60 s** | How often the script *runs*, not how often it fetches. Most runs exit without making a request. |
| Poller → endpoint | **60 s – 10 min, adaptive** | Fetches at the floor while your usage is moving, doubles the gap toward the ceiling while it is not, and always fetches when a limit window resets. |
| Widget → cache file | **30 s** | Just a local `cat` of a ~1 KB file. Cheap, and keeps the "resets in…" countdowns honest. |
| Character animation | continuous | Pure CSS, independent of all of the above. |

### Why adaptive rather than a shorter fixed interval

A fixed interval is wrong in both directions at once. Measured over an early
`poller.log`, **60% of polls returned numbers identical to the previous poll** —
those requests bought nothing — while the ones that *did* matter, the 5-hour bar
climbing during a working session, could be up to 10 minutes stale by the time
they reached the desktop.

The obvious fix, a conditional request, is not available: the endpoint returns
**no `ETag`, no `Last-Modified` and no `Cache-Control`** (checked against the
live response), so there is no cheap way to ask "has this changed?" — every
check costs a full fetch. The only remaining lever is *when* to spend one.

So `poll.mjs` gates itself:

- values moved on the last fetch → fetch again at `minSeconds` (you are
  mid-session, and that is when you actually look at the widget)
- values did not move → double the gap, up to `maxSeconds`
- a limit window has reset since the last fetch → fetch now regardless, because
  the numbers being held are certainly wrong
- otherwise → exit without touching the network

Net effect: roughly **10× fresher while you are working, and fewer requests than
the old fixed interval while you are not**. Both bounds live in
`config/config.json`:

```json
"poll": { "minSeconds": 60, "maxSeconds": 600 }
```

`minSeconds` is also what `tools/install-launchd.sh` writes into the plist's
`StartInterval`, so the cadence has one source of truth — **re-run that script
after changing it.** To force a fetch immediately, ignoring the gate:

```bash
node poller/poll.mjs --now
```

### Stale, held, and the difference

Three failure states, deliberately distinguished, because they want different
reactions from you:

| What you see | Means | Cause |
|---|---|---|
| **stale** badge | The poller has failed **three times running** | Expired cookie, moved endpoint, no network |
| **HELD** chip on one bar | That poll *succeeded*, but this metric was missing from the response, so the previous value is being re-shown | The limit is not on your plan right now |
| footer "synced · 2h ago" | Nothing failed; the machine was asleep or the backoff is wide | Normal |

The stale badge deliberately does **not** flip on a single failure. A sleeping
laptop or a wifi handover produces one, and a badge that flickers on those is a
badge you learn to ignore. Age is the footer's job, not the badge's.

The **HELD** chip exists because a carried-over value is otherwise
indistinguishable from a live one — the poll succeeded, so there is no stale
flag either. When the Fable weekly limit vanished from the payload during a plan
lapse, that bar sat frozen for days looking perfectly healthy.

## Time-of-day behaviour

Both axes are computed from local `Date` — no location lookup, no system
appearance API. A third, [seasonal](#seasonal-decoration) axis works the same
way off the month.

**Theme:** dark 20:00–07:00, light 07:00–20:00.

Both themes run **dark, cobalt-tinted chrome** — the card is meant to sit with a
dark desktop wallpaper rather than glow against it. The day/night difference
lives in the *stage*: a warm mid-tone lit room by day, a dark one at night. So
"light" here means a lit room, not a light card.

The wall and floor are near-opaque (alpha ~0.95) on purpose. They used to be
thin washes that took their lightness from the card behind them, which meant
darkening the chrome dragged the room down with it. At these alphas the room
holds its own colour whatever the card does.

**Character activity:**

| Hours | State | What it does |
|---|---|---|
| 06:00–11:00 | morning | stretches awake, walks over for coffee, sips, wanders back |
| 11:00–18:00 | day | works at the desk; periodically gets up, walks the width of the widget, has a coffee, stretches, walks back |
| 18:00–21:00 | evening | strolls out, reads on a stool, stretches, strolls back |
| 21:00–22:00 | bedtime | ambles across, yawns, ambles back and settles |
| 22:00–06:00 | night | curled up asleep with a `z`, no traversal |

Activity and theme boundaries deliberately don't line up — the theme is dark
20:00–07:00 regardless of activity, so morning starts in the dark and evening
crosses into it. Only the shadow-flip keyframes are light-theme-scoped; movement
runs in both.

Props (desk, mug, book, stool, the `z`) are drawn **into** the sprites rather
than composited separately, so the desk only appears while the character is
actually working. That is intentional, not a missing element.

Note the axes are independent on purpose: 06:00–07:00 is "morning" activity
while still in the dark theme, which is correct — it's dark out but you're up.

### Testing all states without waiting

Set `DEBUG_HOUR` near the top of `widget/claude-usage.jsx` to an hour `0–23`
(e.g. `3`, `7.5`, `13`, `19`, `22.5`), save, and Übersicht reloads instantly.
Set it back to `null` for real time. `DEBUG_MONTH` (`0–11`) does the same for
the [seasonal decoration](#seasonal-decoration) below, independently of
`DEBUG_HOUR`.

To inspect it without minimising every window, Übersicht mirrors the widget
canvas over HTTP:

```bash
open http://127.0.0.1:41416/
```

Widgets are pushed over a websocket **on connect**, so if the page comes up
empty, reload it — touching the `.jsx` afterwards will not repopulate an
already-loaded page. In devtools you can scrub a state without waiting for its
slot in the cycle:

```js
const r = document.querySelector('.cw-root');
r.setAttribute('data-activity', 'evening');   // or morning/day/bedtime/night
r.setAttribute('data-theme', 'dark');
r.setAttribute('data-season', 'pumpkin');     // any value from the table below
document.querySelectorAll('.cw-sprite, .cw-actor').forEach(el =>
  el.getAnimations().forEach(a => { a.currentTime = 40000 * 0.30; a.pause(); }));
```

Note this only sticks until the next 60s refresh, which re-renders from real
`Date` and overwrites it — for anything longer than a quick look, set
`DEBUG_HOUR`/`DEBUG_MONTH` in the file instead.

## Seasonal decoration

A third axis, independent of both theme and activity: purely a `Date` check,
no network, no poller. Every month has one.

| Month | `data-season` | What appears |
|---|---|---|
| January | `frost` | Frost creeping in over the window's corners |
| February | `hearts` | Three hearts on the wall over the armchair |
| March | `balloons` | A bunch tied to the armchair |
| April | `umbrella` | Stood open on the floor to dry |
| May | `flowers` | A potted bunch on the windowsill |
| June | `icecream` | A cone on the sill |
| July | `beachball` | On the floor |
| August | `watermelon` | A slice on the sill |
| September | `books` | A pile on the floor, in the bookcase's own spine colours |
| October | `pumpkin` | On the sill |
| November | `turkey` | On a platter, cooling on the sill |
| December | `lights` | The ceiling string stays lit all day, not just after dark |

Each season is named after **the thing that appears**, so the CSS is a flat 1:1
mapping onto a `.cw-prop-*` class — or, for `frost` and `lights`, onto the one
element that isn't a prop. Naming them for holidays instead would break that,
and would put a culture-specific label on months like May that are only
decorated for the season.

Only ever one is on screen, which is why several share a spot: five sit on the
windowsill, three on the floor, two on the wall above the armchair. The ten
that are props stay mounted year round at `opacity: 0` and are switched on by
`data-season` — CSS decides which shows, not React, exactly as the two window
variants already work. See `SEASONS` and `SEASONAL_PROPS` in
`widget/claude-usage.jsx`, and `DEBUG_MONTH` beside `DEBUG_HOUR` for testing
without waiting for the calendar.

Adding or renaming a month means four places have to agree — the art in
`tools/propgen.mjs`, `SEASONS`, `SEASONAL_PROPS`, and the CSS position and
show rules — and one of them fails in a direction you won't notice: leave a prop
out of `SEASONAL_PROPS` and nothing hides it, so it sits in the room every day
of the year rather than going missing. Run:

```bash
node tools/check-seasons.mjs
```

It reads the real lists and the real CSS, prints a line per month, and exits
non-zero if any of the four disagree.

The art is drawn in `tools/propgen.mjs` with the rest of the scenery and
regenerated the same way. A few things that had to be learned the hard way at
this size, all noted in the source:

- **The turkey's drumsticks must splay.** Stood upright beside the body they
  vanish into the silhouette and it reads as a loaf of bread.
- **The flower stems must fan** from one point in the pot. Three parallel
  stems of equal length read as a fence.
- **The book pile needs its page-edges at alternating ends.** A light band
  running the full width of every book turns the stack into a layer cake.
- **The beach ball can't sit under the window.** It stands exactly as tall as
  the gap below the sill, and touching the frame it reads as stuck to the glass.

## The character

A pixel-art rabbit, built from the eight AI-generated sheets in `sprite/`. Each
sheet is a 2×2 grid of poses for one state: idle, walk, stretch, coffee, work,
read, yawn, sleep.

It shares the room with a cat, from the single 4×3 sheet in `sprite/cat/`. Only
some of the grid is used: frames 0–1 for the walk (the rest of row 0 is lying
poses), **6–7** for sleep, and row 2 for grooming. Sleep skips frames 4–5
because both are a cat rising with its rear in the air, which made it look like
it kept waking up; the two curled frames alternating slowly read as breathing.

The room runs left to right: lamp, window, shelf, armchair on the rug,
fireplace, and the cat's basket closing the right end.

**The cat's three rules**, which `node tools/check-cat-rules.mjs` verifies
against the real keyframes rather than by eye:

1. it only *moves about* while the rabbit is standing still
2. it doesn't move every time the rabbit is still — at bedtime and overnight it
   never leaves the basket at all, and otherwise it uses just one of the
   rabbit's several stationary stretches
3. it covers 67px against the rabbit's 142–220px, so it reads as the calmer of
   the two

That first rule only holds because each cat timeline shares its activity's
duration with the rabbit's. Retime one of the rabbit's walks and the two can
drift into each other — run the checker.

### Regenerating the sprites

```bash
node tools/spritegen.mjs
```

That reads `sprite/*.png`, writes cleaned strips to `sprite/out/`, and rewrites
the `SPRITES` block inside `widget/claude-usage.jsx` in place. Never hand-edit
that block — it is generated. Sprites are inlined as base64 data URIs because
the widget is symlinked into Übersicht's widgets dir, where a relative asset
path would resolve against that dir and 404.

`tools/spritegen.mjs` does its own PNG decode/encode against `node:zlib`. This
machine has no ImageMagick, PIL or ffmpeg, and `sips` cannot key transparency,
so the pipeline is dependency-free on purpose.

What it fixes, and why (all four were real defects in the source art):

| Problem in the source | Fix |
| --- | --- |
| Backgrounds are grey **gradients**, not transparent, with a glow around each sprite | Region-grow from the border comparing each pixel to *the neighbour it spread from*, so it follows a gradient but stops at the hard dark outline. A flat colour key fails here. |
| A ground line under the feet survives keying as loose crumbs | Connected-component pass drops disconnected blobs at or below the feet — while keeping ones **above** the body, which are the sleep "z" and the coffee sparkles |
| Bottom-row poses render ~7% smaller than top-row in every sheet, so the character visibly pulses mid-cycle | Two-level scaling: normalise frames *within* a state to kill the jitter, keep each state's natural size *across* states so the curled-up sleep pose stays shorter than idle |
| The `work` sheet mixes two front-facing idle poses with two desk poses | `use: [2, 3]` in `SHEETS` takes only the desk frames; cycling all four teleported the character in and out of the scene |

Frames are rendered at the art's own pixel grid (~48px tall) and quantised to a
shared 24-colour palette. That restores a hard pixel-art read *and* takes the
inlined payload from 366 KB to 21 KB — the earlier 112px box-filtered version
was neither crisp nor small.

Alignment depends on two numbers agreeing: `spritegen` leaves 2px under the feet
inside the 56px frame box, and `.cw-floor` sits at 21px, so `.cw-actor` is
pinned to `bottom: 19px` to put the feet on the line. Change one, change both.

## Scenery

The stage also has background props — a string of lights across the top, a
floor lamp, a window, a full-height bookcase, an armchair on a rug, a lit stone
fireplace, and the cat's basket — so the character isn't standing in an empty
void. They are decorative only and always sit behind the actor.

Left to right the room reads: lamp, the character's working area, window,
bookcase, armchair on the rug, fireplace, the cat's basket. The fireplace
claims the right side, which is why the window and rug sit further left than
the space would otherwise suggest.

A potted plant used to hold the right-hand corner and was dropped when the
basket took that spot. `plant()` is deliberately still in `propgen.mjs` so it
can be put back by uncommenting its line in the prop table.

Ten of the props are generated but only shown for one month each — see
[Seasonal decoration](#seasonal-decoration). They are always in `PROPS` and in
the DOM like every other prop, just held at `opacity: 0` the rest of the year.

The bookcase's forty-odd book spines are laid out pseudo-randomly from a
**fixed seed**, not hand-placed. Too many to author by hand, and the fixed seed
means every regeneration produces identical art rather than reshuffling the
shelves underneath you.

```bash
node tools/propgen.mjs
```

These are hand-authored in code rather than generated, because they are small
regular shapes that are quicker to draw than to generate and then clean up —
and at this size it is the only way they stay on-palette. The organic shapes
(the unused plant, the pumpkin, the hearts, the ice cream, the watermelon) are
ASCII grids, since an outline like that is awkward to express any other way;
everything else is composed from rectangles and loops. All of it is drawn at the
same 1-art-pixel-per-output-pixel scale as the character, which is what keeps
the stage looking like one set. Total cost is about 4 KB for all twenty props.

The window follows the **theme**, not the activity, so it agrees with the card
around it: blue sky and sun in light, stars and a moon in dark. The lamp's warm
spill is a CSS radial gradient shown only in the dark theme, and the string
lights pick up a `drop-shadow` halo the same way — both cheaper than authoring
second, lit variants of the artwork.

The fire's glow is the one light that burns in **both** themes, just stronger
after dark. The lamp and the string lights are switched off by day; a fire that
went out at 07:00 would look broken rather than tasteful.

The light string is a run of shallow arcs rather than one long sag: a single
deep catenary dips into the character's headroom at mid-span.

Two things that bit during authoring, worth knowing before you edit the props:

- **Cream on the light theme is invisible.** The lamp shade needed a dark
  outline; without one it vanished into the pale stage and only its top edge
  showed.
- **Seen side-on there is no perspective**, so a thick rug reads as a floating
  lozenge. It works as a wide, thin band lying on the floor plane — which is
  why `.cw-prop-rug` is the one prop whose `bottom` is well *below* the 21px
  line everything else stands on.
- **A prop's colour depends on what it sits against.** The rug started muted,
  because at the time it sat against the wall and anything saturated pulled the
  eye. Once the floor became a wood-toned plane the muted version vanished into
  it, and it had to go back to terracotta.

### The stage is a wall and a floor

`.cw-floor` is a filled plane (0–21px) with its own gradient and a 1px top
edge, not the hairline it started as — otherwise the stage is one flat wash and
the character looks like it's floating in a void. It paints **behind** the
scenery, which is why it is the first child of `.cw-stage`: the rug lies on the
floor and would be painted over if the order were reversed.

Wall colour lives in `--stage-a/b`, floor in `--floor-a/b/--floor-edge`, per
theme. They are deliberately separate variables — retinting the floor should
never touch the wall.

## Security

The session cookie in `config/config.json` is a **bearer credential for your
whole Claude account** — not just usage data. Anyone who reads that file can
act as you until it expires. Three things follow from that:

**Keep the file to yourself.** It is created at the default `0644`, which is
readable by every account and unsandboxed process on the machine:

```bash
chmod 600 config/config.json
```

The poller checks this on every run and prints a warning to `poller.log` if the
mode is looser. It warns rather than refuses — a noisy poll beats a dead widget.

**The endpoint is allowlisted on purpose.** `poller/lib.mjs` will only send the
cookie to `claude.ai` or `anthropic.com` over HTTPS. `endpoint` is a value you
paste in by hand, which makes it exactly the kind of thing that gets copied out
of a fork or an issue thread; without the check one wrong hostname would ship
your session cookie to a stranger on every poll while the widget carried on
showing a healthy green bar. If Anthropic genuinely moves to a new host, add it
to `ALLOWED_HOSTS`.

**Be careful what you paste when reporting a bug.** `probe.mjs` prints a real
API response. `redact()` masks credentials, UUIDs and email addresses, but the
remainder is still your account's data — re-read it before posting it anywhere
public.

Never commit `config/config.json`. It is gitignored; confirm with:

```bash
git check-ignore -v config/config.json
```

## ⚠️ Known-fragile points

Read this before filing a bug against yourself.

1. **The usage endpoint is undocumented.** Anthropic can change the URL, the
   payload shape, or the auth scheme at any time with no notice or changelog.
   This is the single most likely thing to break. When it does, the widget keeps
   showing the last good numbers with a stale flag — it does not crash. Recover
   with `node poller/probe.mjs` and update `fieldMap`, or fall back to
   `manual-entry.mjs`.
2. **Session cookies expire.** Expect to re-extract yours periodically. Symptom:
   persistent stale dot + `HTTP 401` in `poller.log`.
3. **Polling an internal endpoint is not a supported use case.** The adaptive
   cadence keeps the *average* request rate at or below the old fixed 10-minute
   one, which is the number that matters — don't lower `minSeconds` below 60s
   just because the gate makes it feel free.
4. **`fieldMap` is a guess until you verify it.** If percentages look wrong
   (inverted, or 100× off), you've got `invert` or `scale` wrong — not a bug in
   the poller.
5. **launchd needs absolute paths.** The generated plist bakes in your `node`
   location and this project's path, so **moving the folder breaks the job** —
   and launchd reports that by doing nothing at all. Re-run
   `bash tools/install-launchd.sh` after moving, and update `PROJECT` in
   `widget/claude-usage.jsx` to match.

## Files

```
widget/claude-usage.jsx    the widget: layout, state machine, sprites, all CSS
tools/spritegen.mjs        rabbit + cat pipeline; rewrites SPRITES and CAT blocks
tools/propgen.mjs          scenery + seasonal props; rewrites the PROPS block
tools/check-cat-rules.mjs  asserts the cat's movement rules against the CSS
tools/check-sprite-coverage.mjs  asserts exactly one sprite is visible at all times
tools/check-seasons.mjs    asserts each month's decoration is wired up in all four places
tools/check-poll-cadence.mjs  asserts the poller's backoff, stale and held rules
tools/check-gemini-stats.mjs  asserts Gemini windows, reset anchors, pace, tailing, caps, weights, links, widget bars
tools/check-calibrate.mjs  asserts the calibrator's log validation and fit
tools/calibrate-gemini.mjs log / fit CLI for Gemini caps and weights (manual; never writes config.json)
tools/fixtures/gemini-subagent.jsonl  redacted subagent / swarm spawn shapes
poller/gemini-stats.mjs    Antigravity transcript scanner -> stats.json `gemini`
poller/gemini-stats-lib.mjs  pure window / anchor / calibration / pace / weightedCount functions
poller/gemini-links.mjs    pure subagent spawn parsing, FIFO pairing, link map, model resolution
poller/gemini-fit-lib.mjs  pure calibration fit (grids, closed-form caps, identifiability, LOO)
poller/jsonl-tail.mjs      incremental JSONL reader shared by both transcript scanners
tools/install-launchd.sh   generates + loads the poll job for THIS checkout
sprite/*.png               rabbit source sheets, one per state (2x2 poses each)
sprite/cat/sheet.png       cat source sheet (one 4x3 grid, all three states)
sprite/out/                generated strips + manifest
sprite/out/cat/            generated cat strips
sprite/out/props/          generated scenery
poller/poll.mjs            primary scraper; degrades gracefully, always exits 0
poller/probe.mjs           dev/repair tool: dump response, suggest field paths
poller/manual-entry.mjs    fallback; self-contained, no network, no shared code
poller/lib.mjs             shared helpers for the scraper path only
config/config.example.json template — copy to config.json (gitignored)
cache/usage.json           last-known-good data (gitignored)
launchd/*.plist.template   the poll job; interval + paths filled in by install-launchd.sh
```

## License

MIT — see [LICENSE](LICENSE).
