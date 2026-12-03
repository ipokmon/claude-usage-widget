// Subagent / swarm model attribution for the Gemini scanner (SPEC L1-L5).
// Pure functions, no I/O.
//
// A child conversation spawned by `invoke_subagent` or `swarm` `add` has its
// own transcript with no `<USER_SETTINGS_CHANGE>` line, so its calls carry no
// model. The parent's transcript does record the spawn: the call's requested
// model (`args.Model` / `args.model`, JSON-encoded strings) on the
// PLANNER_RESPONSE line, and the child's id on a later GENERIC line
// (`Created the following subagent: { "conversationId": ... }`). The result
// line carries no call id, so calls and results pair by order (FIFO).
//
// MERGEABILITY (P1): the codec stores the raw ordered spawns and results, each
// result with the number of spawns before it in the file, and derives `links`
// / `pendingLinks` from them with pairSpawns(). Eager in-chunk FIFO would not
// be mergeable: with a spawn still pending at a seam, a later chunk's first
// result belongs to that older spawn, not to one made in the later chunk.

/** Models the scanner can name; anything else is `unknown`. */
export const MODEL_KEYS = Object.freeze(["carbon", "hydrogen", "neon", "unknown"]);
const MODEL_KEY_SET = new Set(MODEL_KEYS);

/** Subagent model names that are not Antigravity selection names. */
export const SUBAGENT_MODEL_ALIASES = Object.freeze({ flash: "hydrogen" });

/** Inheritance is resolved through at most this many parents (L3). */
export const MAX_LINK_DEPTH = 8;

/** Hint for "the parent's model", when the parent had no selection yet. */
export const INHERIT = "inherit";

export const SPAWN_RESULT_MARKER = "Created the following subagent:";
// Ids become map keys compared against brain dir names; nothing else is
// accepted, so a crafted id cannot carry a path or a prototype key past here
// unnoticed (`__proto__` is handled by using Map, see buildLinkMap).
const CONVERSATION_ID_RE = /"conversationId"\s*:\s*"([A-Za-z0-9_-]{1,128})"/;

/**
 * Decode one JSON-encoded string arg (E0: `"\"flash\""`).
 * @returns {{ ok: true, value: string|null } | { ok: false }}  null = omitted
 */
function decodeArg(v) {
  if (v === undefined || v === null) return { ok: true, value: null };
  if (typeof v !== "string") return { ok: false };
  let parsed;
  try {
    parsed = JSON.parse(v);
  } catch {
    return { ok: false };
  }
  return typeof parsed === "string" ? { ok: true, value: parsed } : { ok: false };
}

/**
 * Classify one tool call. Not a spawn -> null. A spawn -> `{ bad: true }` when
 * malformed, else `{ model }` where model is null for "inherit" (omitted,
 * empty or the literal `inherit`) or the requested model name as written.
 *
 * @param {(raw: string) => string} normalize  normalizeGeminiModel
 */
export function classifySpawn(call, normalize) {
  const name = call?.name;
  let arg;
  if (name === "invoke_subagent") {
    arg = call.args?.Model;
  } else if (name === "swarm") {
    const action = decodeArg(call.args?.action);
    if (!action.ok) return { bad: true }; // could be an add: never guess
    if (action.value !== "add") return null;
    arg = call.args?.model;
  } else {
    return null;
  }
  const decoded = decodeArg(arg);
  if (!decoded.ok) return { bad: true };
  const raw = decoded.value === null ? "" : decoded.value.trim();
  if (!raw || raw.toLowerCase() === INHERIT) return { model: null };
  const aliased = SUBAGENT_MODEL_ALIASES[raw.toLowerCase()] ?? raw;
  const model = normalize(aliased);
  return { model, unmapped: model === "unknown" };
}

/** First string at or under `v` (depth-limited) containing the marker. */
function findMarkerText(v, depth = 0) {
  if (typeof v === "string") return v.includes(SPAWN_RESULT_MARKER) ? v : null;
  if (depth >= 3 || v === null || typeof v !== "object") return null;
  for (const x of Array.isArray(v) ? v : Object.values(v)) {
    const hit = findMarkerText(x, depth + 1);
    if (hit !== null) return hit;
  }
  return null;
}

/**
 * The child id on a GENERIC spawn-result line.
 * @returns {string|null|undefined}  undefined: not a result line; null: a
 *   result line with no parseable conversationId (a bad link)
 */
export function spawnResultId(e, line) {
  if (e?.type !== "GENERIC" || !line.includes(SPAWN_RESULT_MARKER)) return undefined;
  const text = findMarkerText(e);
  if (text === null) return undefined;
  const after = text.slice(text.indexOf(SPAWN_RESULT_MARKER) + SPAWN_RESULT_MARKER.length);
  return CONVERSATION_ID_RE.exec(after)?.[1] ?? null;
}

/**
 * FIFO pairing: each result takes the oldest unmatched spawn made before it
 * in the file; a result with none is an orphan (counted as a bad link).
 *
 * @param {Array<[string, number|null]>} spawns   [hint, ts] in file order
 * @param {Array<[string, number]>} results       [childId, spawns before it]
 */
export function pairSpawns(spawns, results) {
  const links = [];
  let next = 0;
  let orphans = 0;
  let poisoned = false;
  for (const [childId, before] of results) {
    if (before > next) {
      // An id-less result provably exists, so it consumes its spawn without
      // linking. A malformed spawn (null) may or may not have produced a result
      // line, so from there on the alignment is unknown: poison the rest of the
      // file's pairing and leave those results unlinked (they fall back to
      // `unknown` and surface in unknown_share).
      const spawn = spawns[next];
      if (spawn === null) poisoned = true;
      if (!poisoned && childId !== null) links.push([childId, spawn[0], spawn[1]]);
      next += 1;
    } else {
      orphans += 1;
    }
  }
  return { links, pendingLinks: spawns.slice(next).filter((s) => s !== null), orphanResults: orphans };
}

const tsKey = (ts) => (typeof ts === "number" && Number.isFinite(ts) ? ts : Infinity);

/** Earliest spawn wins, then the lexicographically smaller parent id. */
function beats(a, b) {
  const ta = tsKey(a.ts);
  const tb = tsKey(b.ts);
  if (ta !== tb) return ta < tb;
  return a.parent < b.parent;
}

const isLinkValue = (v) =>
  v !== null &&
  typeof v === "object" &&
  typeof v.parent === "string" &&
  typeof v.hint === "string" &&
  (v.ts === null || typeof v.ts === "number");

/**
 * The top-level link map (L4), rebuilt from scratch: every indexed file's own
 * links, plus previous entries whose parent file has left the index (a parent
 * abandoned long before its child's last call, S4). Entries whose child is not
 * in the scan set are dropped, so the map never outgrows the scan set.
 *
 * @param {Map<string, { links?: Array<[string, string, number|null]> }>} parsedById
 * @param {object|null} prevLinks  the previous index's `links`
 * @returns {{ links: Map<string, { parent: string, hint: string, ts: number|null }>, conflicts: number }}
 */
export function buildLinkMap(parsedById, prevLinks) {
  const candidates = [];
  for (const [parent, p] of parsedById) {
    for (const [child, hint, ts] of p.links ?? []) candidates.push([child, { parent, hint, ts }]);
  }
  if (prevLinks && typeof prevLinks === "object" && !Array.isArray(prevLinks)) {
    for (const [child, v] of Object.entries(prevLinks)) {
      if (isLinkValue(v) && !parsedById.has(v.parent)) candidates.push([child, { parent: v.parent, hint: v.hint, ts: v.ts }]);
    }
  }
  const links = new Map();
  let conflicts = 0;
  for (const [child, v] of candidates) {
    if (!parsedById.has(child)) continue;
    const cur = links.get(child);
    if (!cur) {
      links.set(child, v);
      continue;
    }
    conflicts += 1;
    if (beats(v, cur)) links.set(child, v);
  }
  return { links, conflicts };
}

/**
 * File-level model for a file's entries tagged "" (no in-file selection yet),
 * L3: the link hint for the file's id, or for `inherit` the parent's own
 * file-level resolution, recursively; no link, a pruned parent, a cycle or
 * the depth cap -> `unknown`. Never returns "".
 *
 * @param {Map<string, object>} parsedById  ids in the index
 * @param {Map<string, { parent: string, hint: string }>} links
 */
export function makeModelResolver(parsedById, links) {
  const memo = new Map();
  const counts = { link_errors: 0 };
  const viaLink = new Set(); // ids resolved to a known model by a link

  function resolve(id, depth, visiting) {
    if (memo.has(id)) return memo.get(id);
    const link = links.get(id);
    let model = "unknown";
    if (link) {
      if (link.hint !== INHERIT) {
        model = MODEL_KEY_SET.has(link.hint) ? link.hint : "unknown";
      } else if (visiting.has(link.parent) || depth >= MAX_LINK_DEPTH) {
        counts.link_errors += 1;
      } else if (parsedById.has(link.parent)) {
        visiting.add(id);
        model = resolve(link.parent, depth + 1, visiting);
        visiting.delete(id);
      }
      if (model !== "unknown") viaLink.add(id);
    }
    memo.set(id, model);
    return model;
  }

  return {
    resolve: (id) => resolve(id, 0, new Set([id])),
    counts,
    viaLink,
  };
}
