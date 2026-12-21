import { isHighSurrogate, isLowSurrogate } from "../picker";

/** A match's range in the template, in UTF-16 code units as TextInput selections use. */
export interface Match {
  start: number;
  end: number;
}

/** Context shown around a match, at most this many characters on each side. */
const CONTEXT_BEFORE = 16;
/** Shorter leading context in compact layouts so the highlighted match isn't pushed past the ellipsis. */
const CONTEXT_BEFORE_COMPACT = 8;
const CONTEXT_AFTER = 48;

/** Case-folds `text` with Greek final sigma (`ς`) normalized to `σ` so all forms match. */
function foldSimple(text: string): string {
  return text.toLowerCase().replaceAll("ς", "σ");
}

/**
 * Lowercases code point by code point so each folded code unit maps back to the original when
 * whole-string lowercasing changes length (like `İ` -> `i̇`). `starts[k]`/`ends[k]` are the
 * original range of the character folded code unit `k` came from.
 */
function foldMapped(text: string): { folded: string; starts: number[]; ends: number[] } {
  let folded = "";
  const starts: number[] = [];
  const ends: number[] = [];
  let index = 0;
  for (const char of text) {
    const lower = char === "ς" ? "σ" : char.toLowerCase();
    for (let k = 0; k < lower.length; k++) {
      starts.push(index);
      ends.push(index + char.length);
    }
    folded += lower;
    index += char.length;
  }
  return { folded, starts, ends };
}

/** Every non-overlapping, case-insensitive occurrence of `query` in `text`, in order. */
export function findMatches(text: string, query: string): Match[] {
  if (!query) return [];
  const needle = foldSimple(query);
  const simple = foldSimple(text);
  const matches: Match[] = [];
  let from = 0;
  if (simple.length === text.length) {
    for (;;) {
      const at = simple.indexOf(needle, from);
      if (at === -1) return matches;
      matches.push({ start: at, end: at + needle.length });
      from = at + needle.length;
    }
  }
  const { folded, starts, ends } = foldMapped(text);
  for (;;) {
    const at = folded.indexOf(needle, from);
    if (at === -1) return matches;
    const end = ends[at + needle.length - 1]!;
    matches.push({ start: starts[at]!, end });
    // Advance past the rest of any expanded character already covered by `end` so matches can't
    // overlap in the original string.
    from = at + needle.length;
    while (from < folded.length && starts[from]! < end) from++;
  }
}

/** The current match: the first one starting at or after `at`, wrapping to the first. -1 for none. */
export function matchIndexAt(matches: readonly Match[], at: number): number {
  if (matches.length === 0) return -1;
  const index = matches.findIndex((match) => match.start >= at);
  return index === -1 ? 0 : index;
}

/** Repeated text can hide where an edit happened. Trust the selection only if both sides still fit. */
function editRange(before: string, after: string, selection?: Match): Match {
  if (selection) {
    const { start, end } = selection;
    const remaining = before.length - end;
    if (
      remaining >= 0 &&
      start + remaining <= after.length &&
      after.startsWith(before.slice(0, start)) &&
      after.endsWith(before.slice(end))
    )
      return selection;
  }
  const limit = Math.min(before.length, after.length);
  let prefix = 0;
  while (prefix < limit && before.charCodeAt(prefix) === after.charCodeAt(prefix)) prefix++;
  let suffix = 0;
  while (
    suffix < limit - prefix &&
    before.charCodeAt(before.length - 1 - suffix) === after.charCodeAt(after.length - 1 - suffix)
  )
    suffix++;
  return { start: prefix, end: before.length - suffix };
}

/** Offsets after the edit (including at an insertion point) shift; those inside move to its start. */
export function adjustOffset(before: string, after: string, at: number, selection?: Match): number {
  if (before === after) return at;
  const { start, end } = editRange(before, after, selection);
  if (at < start) return at;
  if (at >= end) return at + after.length - before.length;
  return start;
}

/** The match's 1-based line and its surroundings on that line, trimmed to a short excerpt. */
export function matchContext(
  text: string,
  match: Match,
  compact = false,
): { line: number; before: string; match: string; after: string } {
  // A lone CR is a line break in the textarea too. Same length, so the match's offsets still hold.
  text = text.replace(/\r(?!\n)/g, "\n");
  let line = 1;
  for (let at = text.indexOf("\n"); at !== -1 && at < match.start; at = text.indexOf("\n", at + 1))
    line++;
  const lineStart = match.start === 0 ? 0 : text.lastIndexOf("\n", match.start - 1) + 1;
  const newline = text.indexOf("\n", match.end);
  let lineEnd = newline === -1 ? text.length : newline;
  // A CRLF's return belongs to the line break, unless the match itself ends on it.
  if (newline > match.end && text.charCodeAt(newline - 1) === 13) lineEnd--;
  const lead = compact ? CONTEXT_BEFORE_COMPACT : CONTEXT_BEFORE;
  let beforeStart = Math.max(lineStart, match.start - lead);
  let afterEnd = Math.min(lineEnd, match.end + CONTEXT_AFTER);
  // Never cut a surrogate pair: keep the excerpt inside it rather than show half a character.
  if (beforeStart > lineStart && isLowSurrogate(text.charCodeAt(beforeStart))) beforeStart++;
  if (afterEnd < lineEnd && isHighSurrogate(text.charCodeAt(afterEnd - 1))) afterEnd--;
  return {
    line,
    before: (beforeStart > lineStart ? "…" : "") + oneLine(text.slice(beforeStart, match.start)),
    match: oneLine(text.slice(match.start, match.end)),
    after: oneLine(text.slice(match.end, afterEnd)) + (afterEnd < lineEnd ? "…" : ""),
  };
}

/** Line breaks inside a match (a pasted multi-line query's) as spaces, for one-line excerpts. */
function oneLine(text: string): string {
  return text.replace(/[\r\n]/g, " ");
}
