// A hand-written reader for the subset of OpenCode's Markdown command header that Paseo uses: the
// top-level `description` key. Everything else in the header is kept as written.

import { collapseWhitespace } from "../shared/commands";

export interface ParsedFile {
  /** Whitespace collapsed to single spaces and trimmed; empty when missing. */
  description: string;
  descriptionEditable: boolean;
  /** The template, trimmed, with LF line endings. */
  body: string;
  warnings: string[];
}

interface Split {
  /** Header lines between the `---` fences, or null when the file has no header. */
  header: string[] | null;
  bodyLines: string[];
  unclosed: boolean;
  crlf: boolean;
}

const FENCE = "---";

function splitFile(text: string): Split {
  const source = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const crlf = source.includes("\r\n");
  const lines = source.split(/\r?\n/);
  if (lines[0] !== FENCE) return { header: null, bodyLines: lines, unclosed: false, crlf };
  const end = lines.indexOf(FENCE, 1);
  if (end === -1) return { header: null, bodyLines: lines, unclosed: true, crlf };
  return { header: lines.slice(1, end), bodyLines: lines.slice(end + 1), unclosed: false, crlf };
}

const KEY = /^description[ \t]*:(.*)$/;
const BLOCK = /^[|>][+-]?([1-9])?[+-]?(?:[ \t]+#.*)?[ \t]*$/;

interface Entry {
  start: number;
  /** Exclusive. Ends after the key and its value, if present. */
  end: number;
  value: string;
}

/** Stops at comments less indented than the scalar. Undefined infers block indentation. */
function continuationEnd(
  lines: string[],
  start: number,
  commentIndent: number | undefined,
): number {
  let end = start + 1;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    const content = line.trimStart();
    if (content === "") continue;
    if (!/^[ \t]/.test(line)) break;
    const indent = line.length - content.length;
    commentIndent ??= indent;
    if (content.startsWith("#") && indent < commentIndent) break;
    end = i + 1;
  }
  return end;
}

function stripComment(plain: string): string {
  if (plain.startsWith("#")) return "";
  const match = /[ \t]#/.exec(plain);
  return match ? plain.slice(0, match.index) : plain;
}

const ESCAPES: Record<string, string> = {
  '"': '"',
  "\\": "\\",
  "/": "/",
  b: "\b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  "0": "\0",
};

/** Reads through the closing delimiter, honoring each quote style's escapes. */
function readQuoted(raw: string, quote: string): { value: string; close: number } | null {
  let value = "";
  for (let i = 1; i < raw.length; i++) {
    const char = raw[i]!;
    if (char === quote) {
      if (quote !== "'" || raw[i + 1] !== "'") return { value, close: i };
      value += "'";
      i += 1;
      continue;
    }
    if (quote !== '"' || char !== "\\") {
      value += char;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) return null;
    if (next === "u" && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
      value += String.fromCharCode(parseInt(raw.slice(i + 2, i + 6), 16));
      i += 5;
      continue;
    }
    if (next !== "\n") value += ESCAPES[next] ?? next;
    i += 1;
  }
  return null;
}

function readScalar(lines: string[], start: number, raw: string): Pick<Entry, "end" | "value"> {
  const quote = raw[0];
  if (quote === '"' || quote === "'") {
    const end = continuationEnd(lines, start, 0);
    const source = [raw, ...lines.slice(start + 1, end).map((line) => line.trimStart())].join("\n");
    const quoted = readQuoted(source, quote);
    if (!quoted) return { end, value: stripComment(raw) };
    const lineCount = source.slice(0, quoted.close).split("\n").length;
    return { end: start + lineCount, value: quoted.value };
  }

  const block = BLOCK.exec(raw.trimEnd());
  const blockIndent = block?.[1];
  const commentIndent = blockIndent ? Number(blockIndent) : undefined;
  const end = continuationEnd(lines, start, block ? commentIndent : Infinity);
  const continuation = lines.slice(start + 1, end).map((line) => line.trimStart());
  const value = block
    ? continuation.join("\n")
    : [raw, ...continuation].map(stripComment).join(" ");
  return { end, value };
}

function readEntry(lines: string[], start: number, rest: string): Entry {
  const raw = rest.trimStart();
  if (raw && !raw.startsWith("#")) return { start, ...readScalar(lines, start, raw) };

  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    const candidate = line.trimStart();
    if (!candidate || candidate.startsWith("#")) continue;
    if (!/^[ \t]/.test(line)) break;
    return { start, ...readScalar(lines, i, candidate) };
  }
  return { start, end: start + 1, value: "" };
}

function findEntries(header: string[]): Entry[] {
  const entries: Entry[] = [];
  for (let i = 0; i < header.length; i++) {
    const match = KEY.exec(header[i]!);
    if (!match) continue;
    const entry = readEntry(header, i, match[1]!);
    entries.push(entry);
    i = entry.end - 1;
  }
  return entries;
}

export function normalizeTemplate(template: string): string {
  return template.trim().replace(/\r\n/g, "\n");
}

export function parseCommandFile(text: string): ParsedFile {
  const split = splitFile(text);
  const header = split.header ?? [];
  const entries = findEntries(header);
  const warnings: string[] = [];
  if (split.unclosed)
    warnings.push("Header has no closing --- line, so it is read as part of the template");
  if (entries.length > 1)
    warnings.push("More than one description in the header; the last one is used");
  return {
    description: collapseWhitespace(entries.at(-1)?.value ?? ""),
    descriptionEditable: editableDescriptionComment(header, entries) !== null,
    body: split.bodyLines.join("\n").trim(),
    warnings,
  };
}

/** Returns any trailing comment on a simple inline scalar, or null if it can't be safely edited. */
function inlineComment(raw: string): string | null {
  const quote = raw[0];
  if (quote === '"' || quote === "'") {
    const quoted = readQuoted(raw, quote);
    if (!quoted) return null;
    const tail = raw.slice(quoted.close + 1);
    return /^[ \t]*$|^[ \t]+#/.test(tail) ? tail.trimEnd() : null;
  }
  if (/^[!&*|>[\]{},%`@]|^[-:?](?:[ \t]|$)/.test(raw)) return null;
  return raw.slice(stripComment(raw).length).trimEnd();
}

/** A comment to preserve on edit, or null if a description change is unsafe. */
function editableDescriptionComment(header: string[], entries: Entry[]): string | null {
  // shortcut: only rewrite descriptions in simple root mappings; use YAML source ranges if more styles need editing.
  const keys = header.filter((line) => line.trim() && !line.trimStart().startsWith("#"));
  const rootKey = /^[\w.-]+[ \t]*:(?:[ \t]|$)/;
  const entry = entries[0];
  if (
    (keys.length > 0 && !rootKey.test(keys[0]!)) ||
    keys.some((line) => !/^[ \t]/.test(line) && !rootKey.test(line)) ||
    entries.length > 1 ||
    (entry && entry.end !== entry.start + 1)
  ) {
    return null;
  }
  return entry ? inlineComment(KEY.exec(header[entry.start]!)![1]!.trimStart()) : "";
}

/** Replaces the template and copies the original header except for a safely editable description. */
// oxlint-disable-next-line complexity -- one pass preserves BOM, CRLF, comments, and unknown keys
export function writeCommandFile(
  original: string | null,
  description: string,
  template: string,
): string {
  const split = original === null ? null : splitFile(original);
  const eol = split?.crlf ? "\r\n" : "\n";
  const bom = original?.startsWith("\uFEFF") ? "\uFEFF" : "";
  const header = split?.header ?? [];
  const rows =
    original !== null && split?.header
      ? original.slice(bom.length).split(/(?<=\n)/, header.length + 2)
      : [FENCE + eol, FENCE + eol];
  const entries = findEntries(header);
  const value = collapseWhitespace(description);
  const unchanged = value === collapseWhitespace(entries.at(-1)?.value ?? "");
  if (!unchanged) {
    const comment = editableDescriptionComment(header, entries);
    if (comment === null) {
      throw new Error(
        "This description can't be safely changed in Paseo. Edit the description in the Markdown file.",
      );
    }

    const entry = entries[0];
    const row = (entry?.start ?? 0) + 1;
    const lineEnding = rows[entry ? row : 0]!.endsWith("\r\n") ? "\r\n" : "\n";
    let line = value
      ? `description: ${JSON.stringify(value)}${comment ? " " + comment.trimStart() : ""}`
      : comment.trimStart();
    // Keep a root-level separator if removing the key could extend a preceding block scalar.
    const following = header[row];
    if (!line && entry && entry.start > 0 && following !== undefined && /^[ \t]|^$/.test(following))
      line = "#";
    rows.splice(row, entry ? 1 : 0, ...(line ? [line + lineEnding] : []));
  }

  const body = normalizeTemplate(template);
  // A template that opens with `---` needs a header so it isn't read as one.
  const writeHeader =
    (unchanged && split?.header != null) || rows.length > 2 || body.split("\n")[0] === FENCE;
  const prefix = writeHeader ? rows.join("") : "";
  return (
    bom + prefix + (prefix && !prefix.endsWith("\n") ? eol : "") + body.replace(/\n/g, eol) + eol
  );
}
