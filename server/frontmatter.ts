// A hand-written reader for the subset of OpenCode's Markdown command header that Paseo uses: the
// top-level `description` key. Everything else in the header is kept as written.

export interface ParsedFile {
  /** Whitespace collapsed to single spaces and trimmed; empty when missing. */
  description: string;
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
const BLOCK = /^[|>][+-]?[1-9]?[+-]?(?:[ \t]+#.*)?[ \t]*$/;

interface Entry {
  start: number;
  /** Exclusive. Covers the key line and its indented continuation lines. */
  end: number;
  value: string;
}

function isIndented(line: string): boolean {
  return /^[ \t]/.test(line);
}

/** Continuation lines: indented lines after the key, plus blank lines between them. */
function continuationEnd(lines: string[], start: number): number {
  let end = start + 1;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") continue;
    if (!isIndented(line)) break;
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

/** Reads a double-quoted value. Returns null when the closing quote is missing. */
function readDoubleQuoted(raw: string): string | null {
  let out = "";
  for (let i = 1; i < raw.length; i++) {
    const char = raw[i]!;
    if (char === '"') return out;
    if (char !== "\\") {
      out += char;
      continue;
    }
    const next = raw[i + 1];
    if (next === undefined) return null;
    if (next === "u" && /^[0-9a-fA-F]{4}$/.test(raw.slice(i + 2, i + 6))) {
      out += String.fromCharCode(parseInt(raw.slice(i + 2, i + 6), 16));
      i += 5;
      continue;
    }
    out += ESCAPES[next] ?? next;
    i += 1;
  }
  return null;
}

/** Reads a single-quoted value, where `''` is a literal quote. */
function readSingleQuoted(raw: string): string | null {
  let out = "";
  for (let i = 1; i < raw.length; i++) {
    const char = raw[i]!;
    if (char !== "'") {
      out += char;
      continue;
    }
    if (raw[i + 1] === "'") {
      out += "'";
      i += 1;
      continue;
    }
    return out;
  }
  return null;
}

function readEntry(lines: string[], start: number, rest: string): Entry {
  const end = continuationEnd(lines, start);
  const continuation = lines.slice(start + 1, end).map((line) => line.trim());
  const raw = rest.trim();
  let value: string;
  if (BLOCK.test(raw)) {
    value = continuation.join("\n");
  } else if (raw.startsWith('"')) {
    value = readDoubleQuoted(raw) ?? stripComment(raw);
  } else if (raw.startsWith("'")) {
    value = readSingleQuoted(raw) ?? stripComment(raw);
  } else {
    // A plain value may continue on indented lines, as in YAML.
    value = [stripComment(raw), ...continuation].join(" ");
  }
  return { start, end, value };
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

export function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function parseCommandFile(text: string): ParsedFile {
  const split = splitFile(text);
  const warnings: string[] = [];
  if (split.unclosed) warnings.push("Header has no closing --- line, so it is read as template");
  let description = "";
  if (split.header) {
    const entries = findEntries(split.header);
    if (entries.length > 1) warnings.push("Duplicate description; the last one is used");
    const last = entries.at(-1);
    if (last) description = collapse(last.value);
  }
  return { description, body: split.bodyLines.join("\n").trim(), warnings };
}

/**
 * Writes a command file: replaces every top-level `description` entry with one JSON-quoted line
 * where the first one was, keeps every other header line, and replaces the template.
 */
export function writeCommandFile(original: string | null, description: string, template: string): string {
  const split = original === null ? null : splitFile(original);
  const crlf = split?.crlf ?? false;
  const header = split?.header ? [...split.header] : [];
  const entries = findEntries(header);
  const value = collapse(description);
  const line = value ? `description: ${JSON.stringify(value)}` : null;
  for (const entry of [...entries].reverse()) header.splice(entry.start, entry.end - entry.start);
  if (line) header.splice(entries[0]?.start ?? 0, 0, line);

  const body = template.trim().replace(/\r\n/g, "\n");
  // A template that opens with `---` always gets a header, so it isn't read as one. An empty
  // header is otherwise dropped.
  const writeHeader = header.length > 0 || body.split("\n")[0] === FENCE;
  const lines = writeHeader ? [FENCE, ...header, FENCE, body] : [body];
  const out = lines.join("\n") + "\n";
  return crlf ? out.replace(/\n/g, "\r\n") : out;
}
