// A hand-written reader for the subset of OpenCode's Markdown command header that Paseo uses: the
// top-level `description` key and the `paseo-*` preset keys. Everything else in the header is kept
// as written.

import {
  PRESET_FIELDS,
  PRESET_ID,
  PRESET_KEYS,
  collapseWhitespace,
  samePreset,
  type Preset,
  type PresetError,
  type PresetField,
  type PresetValues,
} from "../shared/commands";

export interface ParsedFile {
  /** Whitespace collapsed to single spaces and trimmed; empty when missing. */
  description: string;
  descriptionEditable: boolean;
  /** The template, trimmed, with LF line endings. */
  body: string;
  warnings: string[];
  /** Present when the header sets any preset key. */
  preset?: Preset;
  presetEditable: boolean;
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

function keyPattern(key: string, quoted = false): RegExp {
  const plain = key.replace(/[.-]/g, "\\$&");
  const name = quoted ? `(?:${plain}|"${plain}"|'${plain}')` : plain;
  // `.` skips U+2028 and U+2029, which YAML reads as ordinary characters within a line.
  return new RegExp(`^${name}[ \\t]*:([^\\r\\n]*)$`);
}

const KEY = keyPattern("description");
const PRESET_PATTERNS = Object.fromEntries(
  PRESET_FIELDS.map((field) => [field, keyPattern(PRESET_KEYS[field], true)]),
) as Record<PresetField, RegExp>;
/** A block scalar header, after any anchor and tag properties (`&a !!str |`). */
const BLOCK = /^(?:[&!][^ \t]*[ \t]+){0,2}[|>][+-]?([1-9])?[+-]?(?:[ \t]+#[^\r\n]*)?[ \t]*$/;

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

function findEntries(header: string[], key = KEY): Entry[] {
  const entries: Entry[] = [];
  for (let i = 0; i < header.length; i++) {
    const match = key.exec(header[i]!);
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

type PresetEntries = Record<PresetField, Entry[]>;

function findPresetEntries(header: string[]): PresetEntries {
  return Object.fromEntries(
    PRESET_FIELDS.map((field) => [field, findEntries(header, PRESET_PATTERNS[field])]),
  ) as PresetEntries;
}

const YAML_CORE_KEYWORD = /^(?:~|null|Null|NULL|true|True|TRUE|false|False|FALSE)$/;
/** YAML 1.2 core schema ints and floats, which other readers wouldn't see as string IDs. */
const YAML_CORE_NUMBER =
  /^(?:[-+]?(?:\.[0-9]+|[0-9]+(?:\.[0-9]*)?)(?:[eE][-+]?[0-9]+)?|0o[0-7]+|0x[0-9a-fA-F]+|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/;
const YAML_INDICATOR = /^[!&*|>[\]{},%`@]|^[-:?](?:[ \t]|$)/;

/** Strips the spaces and tabs YAML treats as separation, unlike `trim()`'s Unicode whitespace. */
function trimYamlSpace(text: string): string {
  return text.replace(/^[ \t]+|[ \t]+$/g, "");
}

/** Reads a preset value: one plain or quoted ID on the key's own line, or an error message. */
function readPresetValue(
  header: string[],
  field: PresetField,
  entry: Entry,
): { value: string } | { error: string } {
  const key = PRESET_KEYS[field];
  const rest = PRESET_PATTERNS[field].exec(header[entry.start]!)![1]!;
  // YAML reads `key:value` as one plain scalar, not a key, so other readers would see no preset.
  if (/^[^ \t]/.test(rest)) return { error: `${key} needs a space after the colon` };
  // Only YAML's own padding: other whitespace is part of the value and fails PRESET_ID below.
  const raw = trimYamlSpace(rest);
  if (entry.end !== entry.start + 1) return { error: `${key} must be a value on one line` };
  if (!raw || raw.startsWith("#")) return { error: `${key} is empty` };
  let value: string;
  const quote = raw[0];
  if (quote === '"' || quote === "'") {
    const quoted = readQuoted(raw, quote);
    if (!quoted) return { error: `${key} has no closing quote` };
    if (!/^(?:[ \t]+#[^\r\n]*)?$/.test(raw.slice(quoted.close + 1)))
      return { error: `${key} must be a single ID` };
    value = quoted.value;
    if (quote === '"') {
      // The writer uses JSON escapes; the description reader tolerates unknown escapes.
      try {
        value = JSON.parse(raw.slice(0, quoted.close + 1));
      } catch {
        return { error: `${key} must use JSON escapes in double quotes` };
      }
    }
  } else {
    if (YAML_INDICATOR.test(raw))
      return { error: `${key} must be a plain ID, not a list, block, tag, or anchor` };
    value = trimYamlSpace(stripComment(raw));
    // Every YAML version reads these as null or a boolean. The writer also quotes YAML 1.1's
    // yes/no/on/off/y/n, but those stay IDs here, as YAML 1.2 reads them.
    if (YAML_CORE_KEYWORD.test(value))
      return { error: `${key} is a YAML keyword here; quote it ("${value}") to use it as an ID` };
    if (YAML_CORE_NUMBER.test(value))
      return { error: `${key} is a YAML number here; quote it ("${value}") to use it as an ID` };
    // YAML reads a plain scalar ending in a colon as a mapping key, so the file doesn't parse.
    if (value.endsWith(":"))
      return { error: `${key} ends with a colon; quote it ("${value}") to use it as an ID` };
  }
  if (!value) return { error: `${key} is empty` };
  if (!PRESET_ID.test(value)) return { error: `${key} can't contain spaces or control characters` };
  return { value };
}

function readPreset(header: string[], entries: PresetEntries): Preset | undefined {
  if (PRESET_FIELDS.every((field) => entries[field].length === 0)) return undefined;
  const values: Preset["values"] = {};
  const errors: PresetError[] = [];
  for (const field of PRESET_FIELDS) {
    const found = entries[field];
    if (found.length === 0) continue;
    if (found.length > 1) {
      errors.push({ field, message: `${PRESET_KEYS[field]} appears more than once` });
      continue;
    }
    const read = readPresetValue(header, field, found[0]!);
    if ("error" in read) errors.push({ field, message: read.error });
    else values[field] = read.value;
  }
  if (entries.provider.length === 0)
    errors.push({ field: "provider", message: "paseo-provider is required for a preset" });
  if (entries.thinking.length > 0 && entries.model.length === 0)
    errors.push({
      field: "thinking",
      message: "paseo-thinking needs paseo-model, since thinking levels depend on the model",
    });
  return { values, errors };
}

export function parseCommandFile(text: string): ParsedFile {
  const split = splitFile(text);
  const header = split.header ?? [];
  const entries = findEntries(header);
  const presetEntries = findPresetEntries(header);
  const warnings: string[] = [];
  if (split.unclosed)
    warnings.push("Header has no closing --- line, so it is read as part of the template");
  if (entries.length > 1)
    warnings.push("More than one description in the header; the last one is used");
  const preset = readPreset(header, presetEntries);
  return {
    description: collapseWhitespace(entries.at(-1)?.value ?? ""),
    descriptionEditable: editableDescriptionComment(header, entries) !== null,
    body: split.bodyLines.join("\n").trim(),
    warnings,
    ...(preset ? { preset } : {}),
    presetEditable: editablePresetComments(header, presetEntries) !== null,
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
  if (YAML_INDICATOR.test(raw)) return null;
  return raw.slice(stripComment(raw).length).trimEnd();
}

/** Whether every root line is a simple `key:` line, so single-line entries can be rewritten. */
function simpleRootMapping(header: string[]): boolean {
  // shortcut: only rewrite keys in simple root mappings; use YAML source ranges if more styles need editing.
  const keys = header.filter((line) => line.trim() && !line.trimStart().startsWith("#"));
  const rootKey = /^[\w.-]+[ \t]*:(?:[ \t]|$)/;
  return !(
    (keys.length > 0 && !rootKey.test(keys[0]!)) ||
    keys.some((line) => !/^[ \t]/.test(line) && !rootKey.test(line))
  );
}

/** The comment to preserve on edit ("" when the key is missing), or null if a change is unsafe. */
function editableComment(header: string[], entries: Entry[], key: RegExp): string | null {
  const entry = entries[0];
  if (entries.length > 1 || (entry && entry.end !== entry.start + 1)) return null;
  return entry ? inlineComment(key.exec(header[entry.start]!)![1]!.trimStart()) : "";
}

/** A comment to preserve on edit, or null if a description change is unsafe. */
function editableDescriptionComment(header: string[], entries: Entry[]): string | null {
  return simpleRootMapping(header) ? editableComment(header, entries, KEY) : null;
}

/** Each preset key's comment to preserve on edit, or null if any preset key is unsafe to change. */
function editablePresetComments(
  header: string[],
  entries: PresetEntries,
): Record<PresetField, string> | null {
  if (!simpleRootMapping(header)) return null;
  const comments: Partial<Record<PresetField, string>> = {};
  for (const field of PRESET_FIELDS) {
    const comment = editableComment(header, entries[field], PRESET_PATTERNS[field]);
    if (comment === null) return null;
    comments[field] = comment;
  }
  return comments as Record<PresetField, string>;
}

const PLAIN_ID = /^[A-Za-z_][\w./-]*$/;
const YAML_KEYWORD = /^(?:true|false|yes|no|on|off|y|n|null)$/i;

/** A preset value as YAML: plain when that's unambiguous, otherwise JSON-quoted. */
function formatPresetValue(value: string): string {
  return PLAIN_ID.test(value) && !YAML_KEYWORD.test(value) ? value : JSON.stringify(value);
}

/** Whether saving `next` (see `writeCommandFile`) would leave the `current` preset keys as they are. */
export function presetUnchanged(
  current: Preset | undefined,
  next: PresetValues | null | undefined,
): boolean {
  if (next === undefined) return true;
  if (!current) return next === null;
  return next !== null && current.errors.length === 0 && samePreset(current.values, next);
}

interface KeyEdit {
  /** The key's current entry, if any. */
  entry: Entry | undefined;
  /** The new `key: value` text, or null to remove the key. */
  text: string | null;
  /** A trailing comment to keep. */
  comment: string;
}

const PRESET_LOCKED =
  "This preset can't be safely changed in Paseo. Edit the preset in the Markdown file.";

/**
 * Replaces the template and copies the original header except for a safely editable description
 * and preset keys. `preset` undefined keeps the preset keys as written; `null` removes them all;
 * an object sets the keys it names and removes the others.
 */
// oxlint-disable-next-line complexity -- one pass preserves BOM, CRLF, comments, and unknown keys
export function writeCommandFile(
  original: string | null,
  description: string,
  template: string,
  preset?: PresetValues | null,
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
  const edits: KeyEdit[] = [];
  if (value !== collapseWhitespace(entries.at(-1)?.value ?? "")) {
    const comment = editableDescriptionComment(header, entries);
    if (comment === null) {
      throw new Error(
        "This description can't be safely changed in Paseo. Edit the description in the Markdown file.",
      );
    }
    edits.push({
      entry: entries[0],
      text: value ? `description: ${JSON.stringify(value)}` : null,
      comment,
    });
  }

  const presetEntries = findPresetEntries(header);
  const current = readPreset(header, presetEntries);
  if (!presetUnchanged(current, preset)) {
    const comments = editablePresetComments(header, presetEntries);
    if (comments === null) throw new Error(PRESET_LOCKED);
    for (const field of PRESET_FIELDS) {
      const next = preset?.[field];
      const entry = presetEntries[field][0];
      if (next === undefined && !entry) continue;
      if (next !== undefined && current?.values[field] === next) continue;
      edits.push({
        entry,
        text: next === undefined ? null : `${PRESET_KEYS[field]}: ${formatPresetValue(next)}`,
        comment: comments[field],
      });
    }
  }

  // Rows are the opening fence, the header lines, then the closing fence. New keys go after an
  // editable description, or at the top of the header for a new description, or else at the
  // header's end, since the reader may not see where a complex description ends.
  const replaced = new Map<number, string | null>();
  const inserted = new Map<number, string[]>();
  const descriptionEntry = entries.at(-1);
  let anchor = rows.length - 1;
  if (!descriptionEntry) {
    if (value) anchor = 1;
  } else if (editableDescriptionComment(header, entries) !== null) {
    anchor = descriptionEntry.end + 1;
  }
  for (const edit of edits) {
    if (!edit.entry) {
      if (edit.text === null) continue;
      const lineEnding = rows[0]!.endsWith("\r\n") ? "\r\n" : "\n";
      inserted.set(anchor, [...(inserted.get(anchor) ?? []), edit.text + lineEnding]);
      continue;
    }
    const row = edit.entry.start + 1;
    const lineEnding = rows[row]!.endsWith("\r\n") ? "\r\n" : "\n";
    const comment = edit.comment.trimStart();
    let line = edit.text === null ? comment : edit.text + (comment ? " " + comment : "");
    // Keep a root-level separator if removing the key could extend a preceding block scalar.
    const following = header[row];
    if (!line && edit.entry.start > 0 && following !== undefined && /^[ \t]|^$/.test(following))
      line = "#";
    replaced.set(row, line ? line + lineEnding : null);
  }
  const output: string[] = [];
  for (let row = 0; row <= rows.length; row++) {
    output.push(...(inserted.get(row) ?? []));
    if (row === rows.length) break;
    const replacement = replaced.has(row) ? replaced.get(row) : rows[row];
    if (replacement) output.push(replacement);
  }

  const body = normalizeTemplate(template);
  // A template that opens with `---` needs a header so it isn't read as one.
  const writeHeader =
    (edits.length === 0 && split?.header != null) ||
    output.length > 2 ||
    body.split("\n")[0] === FENCE;
  const prefix = writeHeader ? output.join("") : "";
  return (
    bom + prefix + (prefix && !prefix.endsWith("\n") ? eol : "") + body.replace(/\n/g, eol) + eol
  );
}
