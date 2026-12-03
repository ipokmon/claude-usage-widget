// Incremental JSONL reading for the two transcript scanners (stats.mjs for
// Claude Code, gemini-stats.mjs for Antigravity). A live transcript only ever
// grows, so once a file has been parsed, the next scan reads just the bytes
// appended since, instead of re-reading and re-parsing a multi-MB file.
//
// An index entry is:
//   { ino, mtimeMs, size, offset, seam, done, tail }
//   offset  bytes consumed: always just after a "\n", so it is a UTF-8 char
//           boundary and the next read starts on a fresh line
//   seam    base64 of up to SEAM_BYTES bytes before `offset`; re-read and
//           compared on every append, so a file rewritten in place under the
//           same inode (truncate + write) is caught and fully re-parsed
//   done    parse of [0, offset): complete lines only
//   tail    parse of [offset, size): the unterminated last line, usually a
//           half-written one (counted bad, exactly as a full parse counts it),
//           or null when the file ends in "\n". Re-read on the next append
//           rather than merged, so nothing in it is ever counted twice.
//
// The scanner's view of the file is codec.merge(done, tail), which equals a
// full parse whenever codec.merge(parse(a), parse(b)) === parse(a + b) for a
// split on a line boundary. Both codecs are written to hold that; the
// checkers assert it against a full parse.

import { closeSync, openSync, readFileSync, readSync } from "node:fs";

export const SEAM_BYTES = 64;
const NL = 0x0a;

// Test seam (SPEC L7): cumulative transcript bytes read and read calls, so a
// checker can assert a no-op tick reads 0 bytes and an append reads only the
// appended bytes plus the seam. A plain counter; no behaviour depends on it.
let readBytes = 0;
let readCalls = 0;

/** Cumulative `{ bytes, calls }` over every transcript read in this module. */
export function readStats() {
  return { bytes: readBytes, calls: readCalls };
}

export function resetReadStats() {
  readBytes = 0;
  readCalls = 0;
}

/** Split at the last newline: complete lines (ending in "\n") and the rest. */
export function splitAtLastNewline(buf) {
  const cut = buf.lastIndexOf(NL);
  if (cut < 0) return { complete: buf.subarray(0, 0), rest: buf };
  return { complete: buf.subarray(0, cut + 1), rest: buf.subarray(cut + 1) };
}

/**
 * How to bring an entry up to date with a fresh stat:
 *   "hit"     same inode, size and mtime: reuse as-is, read nothing
 *   "append"  same inode and larger: read from the seam onward
 *   "full"    anything else: new file, a different inode (rotated or
 *             replaced), shrank (truncated), rewritten at the same size, or an
 *             entry from an older index shape
 *
 * @param {object|undefined} prev
 * @param {{ ino: number, size: number, mtimeMs: number }} st
 * @returns {"hit"|"append"|"full"}
 */
export function planRead(prev, st) {
  if (!prev || !prev.done || typeof prev.seam !== "string") return "full";
  if (!Number.isInteger(prev.offset) || prev.offset < 0 || prev.offset > prev.size) return "full";
  if (prev.ino !== st.ino) return "full";
  if (prev.size === st.size && prev.mtimeMs === st.mtimeMs) return "hit";
  if (st.size > prev.size) return "append";
  return "full";
}

/** Bytes [from, to) of a file; shorter if the file shrank under us. */
function readRange(path, from, to) {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(to - from);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got);
      if (n === 0) break;
      got += n;
    }
    readBytes += got;
    readCalls += 1;
    return buf.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

function makeEntry(st, offset, seamBuf, done, rest, codec) {
  return {
    ino: st.ino,
    mtimeMs: st.mtimeMs,
    size: st.size,
    offset,
    seam: seamBuf.toString("base64"),
    done,
    tail: rest.length ? codec.parse(rest.toString("utf8")) : null,
  };
}

/**
 * Bring one file's entry up to date, reading only what changed. Throws on an
 * unreadable file; the caller decides whether a previous entry stands in.
 *
 * @param {string} path
 * @param {{ ino: number, size: number, mtimeMs: number }} st  from the listing
 * @param {object|undefined} prev  the index entry from the last scan
 * @param {{ parse: (text: string) => object, merge: (a: object, b: object) => object }} codec
 * @returns {{ entry: object, mode: "hit"|"append"|"full" }}
 */
export function updateEntry(path, st, prev, codec) {
  const mode = planRead(prev, st);
  if (mode === "hit") return { entry: prev, mode };

  if (mode === "append") {
    const seam = Buffer.from(prev.seam, "base64");
    const from = prev.offset - seam.length;
    const buf = readRange(path, from, st.size);
    // Short read (truncated since the stat) or different seam bytes (rewritten
    // in place): the stored parse no longer describes this file's prefix.
    if (from >= 0 && buf.length === st.size - from && buf.subarray(0, seam.length).equals(seam)) {
      const { complete, rest } = splitAtLastNewline(buf.subarray(seam.length));
      const done = complete.length ? codec.merge(prev.done, codec.parse(complete.toString("utf8"))) : prev.done;
      const end = seam.length + complete.length; // new offset, relative to `from`
      const seamBuf = buf.subarray(Math.max(0, end - SEAM_BYTES), end);
      return { entry: makeEntry(st, prev.offset + complete.length, seamBuf, done, rest, codec), mode };
    }
  }

  // Only the bytes the stat saw: a write landing between stat and read is
  // picked up by the next scan's append instead of being half-recorded here.
  const all = readFileSync(path);
  readBytes += all.length;
  readCalls += 1;
  const buf = all.length > st.size ? all.subarray(0, st.size) : all;
  const { complete, rest } = splitAtLastNewline(buf);
  const seamBuf = complete.subarray(Math.max(0, complete.length - SEAM_BYTES));
  const entry = makeEntry({ ...st, size: buf.length }, complete.length, seamBuf, codec.parse(complete.toString("utf8")), rest, codec);
  return { entry, mode: "full" };
}

/** The file's full parse, as the scanners consume it. */
export function effective(entry, codec) {
  return entry.tail ? codec.merge(entry.done, entry.tail) : entry.done;
}
