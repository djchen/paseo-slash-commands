// Reads the subset of OpenCode's Markdown command header that Paseo uses, with the `yaml` document
// parser: the root `description` and `argument-hint` keys, the four preset keys (`paseo-provider`,
// `paseo-model`, `paseo-mode`, `paseo-thinking`) and `paseo-pinned`, which isn't part of the preset.
// The writers edit single header rows in place, so everything else in the header is kept as written.
// A header that isn't valid YAML yields no fields: only its template is used, and its bytes are kept.
//
// Reading: `parseDocument` with `uniqueKeys: false`; parse and write share one `readHeader`.
// `readOnly` covers valid but unsafe headers (indented root, root props, markers, row-leading BOMs,
// merge or non-scalar keys); `malformed` covers any document error or a plain scalar such as
// `description:foo` for a known key. Never repair malformed YAML or let it authorize edits or
// presets. Use physical ranges up to `valueEnd`, never `toJS()`.
//
// Writing replaces only single rows: a plain column-zero key whose value is empty, a plain or quoted
// scalar, or (for `argument-hint`) a one-line flow list without anchors, aliases or tagged
// collections. It keeps unknown keys, comments, BOM and CRLF. One unsafe preset field locks the
// whole preset. On save, an omitted `preset` keeps its bytes, `null` removes it, an object replaces it.
//
// `paseo-pinned` is a known key but not a preset key: keep it out of `PRESET_*` and the preset
// lock. Only one untagged, unanchored boolean `true` pins. `setPinnedInFile` writes the literal row
// `paseo-pinned: true` (never `keyEdit`, which JSON-quotes), removes the row to unpin, and keeps
// every byte after the closing fence verbatim (no `normalizeTemplate`). Both `writeCommandFile` and
// `setPinnedInFile` go through `headerRows`/`editHeader` (never `editRows` directly): `editHeader`
// re-reads the edited header to verify it stays editable with every edit applied and untouched
// known keys intact, retries insertions at the top, and otherwise throws `HEADER_LOCKED`. Because
// `parseCommandFile` computes `*Editable` flags per row without trial edits, rare valid headers
// whose edit still can't be parsed back cleanly are refused at write time.

import {
  LineCounter,
  isAlias,
  isMap,
  isScalar,
  isSeq,
  parseDocument,
  visit,
  type Node,
  type Pair,
  type ParsedNode,
} from "yaml";
import {
  PRESET_FIELDS,
  PRESET_ID,
  PRESET_KEYS,
  UNQUOTED_HINT_WARNING,
  collapseWhitespace,
  samePreset,
  type Preset,
  type PresetError,
  type PresetField,
  type PresetValues,
} from "../shared/commands";
import { normalizeTemplate, SHELL_BLOCK_WARNING, usesShellBlocks } from "../shared/template";

export interface ParsedFile {
  /** Whitespace collapsed to single spaces and trimmed; empty when missing. */
  description: string;
  descriptionEditable: boolean;
  /** Whitespace collapsed to single spaces and trimmed; omitted when missing or empty. */
  argumentHint?: string;
  argumentHintEditable: boolean;
  /** The template, trimmed, with LF line endings. */
  body: string;
  warnings: string[];
  /** Present when the header sets any preset key. */
  preset?: Preset;
  presetEditable: boolean;
  /** `paseo-pinned: true`, set once. */
  pinned: boolean;
  pinnedEditable: boolean;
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

// ---------------------------------------------------------------------------
// Reading the header

const DESCRIPTION = "description";
const ARGUMENT_HINT = "argument-hint";
const PRESET_FIELD_BY_KEY: ReadonlyMap<string, PresetField> = new Map(
  PRESET_FIELDS.map((field) => [PRESET_KEYS[field], field]),
);
/** Pins the command in the Commands picker. Not a preset key: it never locks or unlocks the preset. */
const PINNED = "paseo-pinned";
const KNOWN_KEYS: ReadonlySet<string> = new Set([
  DESCRIPTION,
  ARGUMENT_HINT,
  PINNED,
  ...PRESET_FIELD_BY_KEY.keys(),
]);

const DESCRIPTION_DUPLICATE = "More than one description in the header; the last one is used";
const ARGUMENT_HINT_DUPLICATE =
  "More than one argument-hint in the header; the last one is used. Other tools may skip this file.";
const DESCRIPTION_LOCKED =
  "This description can't be safely changed in Paseo. Edit the description in the Markdown file.";
const ARGUMENT_HINT_LOCKED =
  "This argument hint can't be safely changed in Paseo. Edit the argument-hint in the Markdown file.";
const PINNED_INVALID = "paseo-pinned must be true or false";
const PINNED_DUPLICATE = "More than one paseo-pinned in the header; the command isn't pinned";
const PINNED_LOCKED =
  "This pin can't be safely changed in Paseo. Edit paseo-pinned in the Markdown file.";
const HEADER_LOCKED =
  "This header can't be safely changed in Paseo. Edit the header in the Markdown file.";
const PRESET_LOCKED =
  "This preset can't be safely changed in Paseo. Edit the preset in the Markdown file.";
const MALFORMED_WARNING =
  "Header isn't valid YAML. Edit the Markdown file to change its metadata or preset.";

/**
 * `editable`: a plain root mapping whose simple rows can be rewritten. `readOnly`: valid YAML the
 * reader understands but can't safely rewrite. `malformed`: not valid YAML; no fields are read and
 * nothing in it is written.
 */
type HeaderState = "editable" | "readOnly" | "malformed";

type PresetRead = { value: string } | { error: string };

/** A known root key, in source order. */
interface Entry {
  /** The exact, decoded key. */
  key: string;
  /** The header row the key starts on. */
  row: number;
  /** The value as shown, whitespace not yet collapsed. */
  display: string;
  /** The hint is an unquoted `[…]` that other tools read as a list or reject. */
  brackets: boolean;
  /** For preset keys: the ID, or why it isn't one. */
  preset?: PresetRead;
  /** For `paseo-pinned`: the decoded boolean, or `invalid` for anything else. */
  flag?: boolean | "invalid";
  /** The trailing comment to keep when rewriting the row ("" for none), or null when locked. */
  comment: string | null;
}

interface Header {
  state: HeaderState;
  entries: Entry[];
}

/** The header text joined with LF, and where each row starts in it. */
interface Source {
  text: string;
  lines: string[];
  lineCounter: LineCounter;
}

function rowAt(source: Source, offset: number): number {
  return source.lineCounter.linePos(offset).line - 1;
}

/** A known key with no space after the colon, which YAML reads as one plain scalar. */
function missingKeySpace(node: Node | null): boolean {
  if (!isScalar(node) || node.type !== "PLAIN") return false;
  const match = /^([^:]+):[^ \t]/.exec(node.source ?? "");
  return match !== null && KNOWN_KEYS.has(match[1]!);
}

function readHeader(lines: string[] | null): Header {
  if (!lines || lines.length === 0) return { state: "editable", entries: [] };
  const lineCounter = new LineCounter();
  const source = { text: lines.join("\n"), lines, lineCounter };
  try {
    const doc = parseDocument(source.text, { uniqueKeys: false, prettyErrors: false, lineCounter });
    const root = doc.contents;
    if (doc.errors.length > 0 || missingKeySpace(root)) return { state: "malformed", entries: [] };
    // Adding or removing a row can turn a leading BOM into part of a key, or vice versa.
    const bomRow = lines.some((line) => line.startsWith("\uFEFF"));
    if (root === null) return { state: bomRow ? "readOnly" : "editable", entries: [] };
    if (!isMap(root) || root.flow) return { state: "readOnly", entries: [] };
    const firstKey = root.items[0]?.key as ParsedNode | null | undefined;
    const locked =
      Boolean(doc.directives?.docStart || doc.directives?.docEnd || root.tag || root.anchor) ||
      bomRow ||
      !firstKey ||
      /^[ \t]/.test(source.lines[rowAt(source, firstKey.range[0])]!) ||
      root.items.some((pair) => !isScalar(pair.key) || isMerge(pair));
    return readMap(root.items as Pair<ParsedNode, ParsedNode | null>[], source, !locked);
  } catch {
    // Resource limits, or anything else the parser or traversal throws: show the template only.
    return { state: "malformed", entries: [] };
  }
}

/** A `<<` merge key: never evaluated, so the header can't be safely rewritten. */
function isMerge(pair: Pair): boolean {
  const { key, value } = pair;
  return (
    isScalar(key) &&
    (key.tag === "tag:yaml.org,2002:merge" || (key.type === "PLAIN" && key.value === "<<")) &&
    (isAlias(value) || isMap(value) || isSeq(value))
  );
}

function readMap(
  pairs: Pair<ParsedNode, ParsedNode | null>[],
  source: Source,
  editable: boolean,
): Header {
  const entries: Entry[] = [];
  for (const pair of pairs) {
    // A later ": " makes YAML read "description:Review" as the mapping key.
    if (missingKeySpace(pair.key)) return { state: "malformed", entries: [] };
    const entry = readPair(pair, source, editable);
    if (entry) entries.push(entry);
  }
  return { state: editable ? "editable" : "readOnly", entries };
}

function readPair(
  pair: Pair<ParsedNode, ParsedNode | null>,
  source: Source,
  editable: boolean,
): Entry | null {
  const { key, value } = pair;
  if (!isScalar(key) || typeof key.value !== "string" || !KNOWN_KEYS.has(key.value)) return null;
  const name = key.value;
  const field = PRESET_FIELD_BY_KEY.get(name);
  const row = rowAt(source, key.range[0]);
  return {
    key: name,
    row,
    display: displayValue(value, source),
    brackets:
      name === ARGUMENT_HINT && isSeq(value) && value.flow === true && !value.tag && !value.anchor,
    ...(field ? { preset: readPresetValue(field, key, value, source) } : {}),
    ...(name === PINNED ? { flag: readFlag(value) } : {}),
    comment: editable ? rewriteComment(name, key, value, source, row) : null,
  };
}

/** The value as shown: plain scalars as spelled, quoted and block scalars decoded, others as written. */
function displayValue(value: ParsedNode | null, source: Source): string {
  if (!value) return "";
  if (isScalar(value)) {
    if (value.type === "PLAIN") return value.source ?? "";
    const decoded = value.value;
    if (decoded === null || decoded === undefined) return "";
    if (typeof decoded !== "object") return String(decoded);
  }
  return source.text.slice(value.range[0], value.range[1]);
}

/** Tagged collections such as !!pairs can hide anchors when the parser unwraps their items. */
function hasUnsafeHintNode(node: Node): boolean {
  let found = false;
  visit(node, {
    Node(_, child) {
      if (!isAlias(child) && !child.anchor && (!child.tag || isScalar(child))) return undefined;
      found = true;
      return visit.BREAK;
    },
  });
  return found;
}

/** A value the writer may replace: an untagged, unanchored plain or quoted scalar, or a hint list. */
function rewritableValue(name: string, value: ParsedNode): boolean {
  if (value.tag || value.anchor) return false;
  if (isScalar(value)) return value.type === "PLAIN" || value.type?.startsWith("QUOTE_") === true;
  return name === ARGUMENT_HINT && isSeq(value) && value.flow === true && !hasUnsafeHintNode(value);
}

/** A row's trailing space, tabs and optional comment. `[^]` keeps U+2028 and U+2029. */
const ROW_SUFFIX = /^[ \t]*(#[^]*)?$/;

/**
 * The trailing comment to keep ("" for none) when the key's whole entry is one row the writer can
 * replace: a plain key at column zero, its colon, an optional simple value and comment. Else null.
 */
function rewriteComment(
  name: string,
  key: ParsedNode,
  value: ParsedNode | null,
  source: Source,
  row: number,
): string | null {
  if (!isScalar(key) || key.type !== "PLAIN" || key.tag || key.anchor) return null;
  const line = source.lines[row]!;
  if (source.lineCounter.lineStarts[row] !== key.range[0] || line.includes("\r")) return null;
  const end = key.range[0] + line.length;
  const colon = /^[ \t]*:/.exec(source.text.slice(key.range[1], end));
  if (!colon) return null;
  let valueEnd = key.range[1] + colon[0].length;
  if (value && value.range[0] !== value.range[1]) {
    if (!rewritableValue(name, value) || value.range[0] < valueEnd || value.range[1] > end)
      return null;
    valueEnd = value.range[1];
  } else if (value && (value.tag || value.anchor)) {
    return null;
  }
  const suffix = ROW_SUFFIX.exec(source.text.slice(valueEnd, end));
  return suffix ? (suffix[1] ?? "") : null;
}

const notOneLine = (key: string) => `${key} and its value must be on the same line`;

/** Reads a preset value: one plain or quoted ID on the key's own line, or an error message. */
function readPresetValue(
  field: PresetField,
  key: ParsedNode,
  value: ParsedNode | null,
  source: Source,
): PresetRead {
  const name = PRESET_KEYS[field];
  const empty = !value || value.range[0] === value.range[1];
  if (isScalar(value) && (value.type === "BLOCK_LITERAL" || value.type === "BLOCK_FOLDED"))
    return { error: notOneLine(name) };
  // Physical rows, so an escaped or folded line break that decodes to one ID still counts.
  if (value && !empty && /[\r\n]/.test(source.text.slice(key.range[0], value.range[1])))
    return { error: notOneLine(name) };
  if (value && (!isScalar(value) || value.tag || value.anchor))
    return { error: `${name} must be a plain ID, not a list, block, tag, or anchor` };
  if (!value || empty) return { error: `${name} is empty` };
  const decoded = value.value;
  if (typeof decoded !== "string") {
    const spelled = value.source ?? String(decoded);
    // YAML 1.2 reads these as numbers, null or booleans. The writer also quotes YAML 1.1's
    // yes/no/on/off/y/n, but those stay IDs here.
    const kind = typeof decoded === "number" ? "number" : "keyword";
    return { error: `${name} is a YAML ${kind} here; quote it ("${spelled}") to use it as an ID` };
  }
  if (decoded === "") return { error: `${name} is empty` };
  if (!PRESET_ID.test(decoded))
    return { error: `${name} can't contain spaces or control characters` };
  return { value: decoded };
}

/** A YAML 1.2 core boolean (`true`, `True`, `TRUE`, …) in an untagged, unanchored scalar. */
function readFlag(value: ParsedNode | null): boolean | "invalid" {
  if (!isScalar(value) || value.tag || value.anchor) return "invalid";
  return typeof value.value === "boolean" ? value.value : "invalid";
}

// ---------------------------------------------------------------------------
// Fields

interface KeyRead {
  entries: Entry[];
  /** The last entry's value, whitespace collapsed; empty when missing. */
  value: string;
  /** The comment to keep on edit ("" when the key is missing), or null if a change is unsafe. */
  comment: string | null;
}

function editableComment(header: Header, entries: Entry[]): string | null {
  if (header.state !== "editable" || entries.length > 1) return null;
  return entries.length === 0 ? "" : entries[0]!.comment;
}

function readKey(header: Header, key: string): KeyRead {
  const entries = header.entries.filter((entry) => entry.key === key);
  return {
    entries,
    value: collapseWhitespace(entries.at(-1)?.display ?? ""),
    comment: editableComment(header, entries),
  };
}

type PresetEntries = Record<PresetField, Entry[]>;

function presetEntries(header: Header): PresetEntries {
  return Object.fromEntries(
    PRESET_FIELDS.map((field) => [
      field,
      header.entries.filter((entry) => entry.key === PRESET_KEYS[field]),
    ]),
  ) as PresetEntries;
}

function readPreset(entries: PresetEntries): Preset | undefined {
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
    const read = found[0]!.preset!;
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

/** Each preset key's comment to preserve on edit, or null if any preset key is unsafe to change. */
function editablePresetComments(
  header: Header,
  entries: PresetEntries,
): Record<PresetField, string> | null {
  const comments: Partial<Record<PresetField, string>> = {};
  for (const field of PRESET_FIELDS) {
    const comment = editableComment(header, entries[field]);
    if (comment === null) return null;
    comments[field] = comment;
  }
  return comments as Record<PresetField, string>;
}

/** Pinned only by exactly one `paseo-pinned: true`; a warning for any other value or a duplicate. */
function readPinned(read: KeyRead): { pinned: boolean; warning?: string } {
  if (read.entries.length > 1) return { pinned: false, warning: PINNED_DUPLICATE };
  const flag = read.entries[0]?.flag;
  if (flag === "invalid") return { pinned: false, warning: PINNED_INVALID };
  return { pinned: flag === true };
}

export function parseCommandFile(text: string): ParsedFile {
  const split = splitFile(text);
  const header = readHeader(split.header);
  const description = readKey(header, DESCRIPTION);
  const argumentHint = readKey(header, ARGUMENT_HINT);
  const entries = presetEntries(header);
  const preset = readPreset(entries);
  const pinnedRead = readKey(header, PINNED);
  const pin = readPinned(pinnedRead);
  const warnings: string[] = [];
  if (split.unclosed)
    warnings.push("Header has no closing --- line, so it is read as part of the template");
  if (description.entries.length > 1) warnings.push(DESCRIPTION_DUPLICATE);
  if (argumentHint.entries.length > 1) warnings.push(ARGUMENT_HINT_DUPLICATE);
  if (argumentHint.entries.some((entry) => entry.brackets)) warnings.push(UNQUOTED_HINT_WARNING);
  if (pin.warning) warnings.push(pin.warning);
  if (header.state === "malformed") warnings.push(MALFORMED_WARNING);
  const body = split.bodyLines.join("\n").trim();
  if (usesShellBlocks(body)) warnings.push(SHELL_BLOCK_WARNING);
  return {
    description: description.value,
    descriptionEditable: description.comment !== null,
    ...(argumentHint.value ? { argumentHint: argumentHint.value } : {}),
    argumentHintEditable: argumentHint.comment !== null,
    body,
    warnings,
    ...(preset ? { preset } : {}),
    presetEditable: editablePresetComments(header, entries) !== null,
    pinned: pin.pinned,
    pinnedEditable: pinnedRead.comment !== null,
  };
}

// ---------------------------------------------------------------------------
// Writing

/**
 * The edit that sets a key to `next` (whitespace collapsed; empty removes it), or null when the
 * value is unchanged. `rewrite` rewrites an unchanged value too, when that's safe. Throws when a
 * change isn't safe to write.
 */
function keyEdit(
  key: string,
  locked: string,
  read: KeyRead,
  next: string,
  rewrite = false,
): KeyEdit | null {
  const value = collapseWhitespace(next);
  if (value === read.value && !(rewrite && read.comment !== null)) return null;
  if (read.comment === null) throw new Error(locked);
  return {
    key,
    entry: read.entries[0],
    text: value ? `${key}: ${JSON.stringify(value)}` : null,
    comment: read.comment,
    expected: value || null,
  };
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
  key: string;
  /** The key's current entry, if any. */
  entry: Entry | undefined;
  /** The new `key: value` text, or null to remove the key. */
  text: string | null;
  /** A trailing comment to keep. */
  comment: string;
  /** Expected value after re-reading: collapsed text, preset ID, `true` for pin, or null if removed. */
  expected: string | true | null;
}

export interface CommandFields {
  description: string;
  template: string;
  /**
   * Undefined keeps the line as written. Otherwise it's written quoted, which also requotes an
   * unchanged `[…]` hint so other tools can read the file; empty removes it.
   */
  argumentHint?: string;
  /**
   * Undefined keeps the preset keys as written; `null` removes them all; an object sets the keys it
   * names and removes the others.
   */
  preset?: PresetValues | null;
}

/** A file's header as rows the writers edit, each keeping its line ending. */
interface HeaderRows {
  split: Split | null;
  read: Header;
  bom: string;
  eol: string;
  /** The opening fence, the header lines, then the closing fence; two new fences without a header. */
  rows: string[];
  /** The original after the closing fence (or all of it after a BOM, without a header). */
  rest: string;
}

function headerRows(original: string | null): HeaderRows {
  const split = original === null ? null : splitFile(original);
  const eol = split?.crlf ? "\r\n" : "\n";
  const bom = original?.startsWith("\uFEFF") ? "\uFEFF" : "";
  const source = original?.slice(bom.length) ?? "";
  const rows =
    split?.header != null
      ? source.split(/(?<=\n)/, split.header.length + 2)
      : [FENCE + eol, FENCE + eol];
  const rest = split?.header != null ? source.slice(rows.join("").length) : source;
  return { split, read: readHeader(split?.header ?? null), bom, eol, rows, rest };
}

/**
 * Where new keys go: after an editable description, or at the top of the header for a new
 * description, or else at the header's end, since the reader may not see where a complex
 * description ends.
 */
function insertAnchor(rows: string[], description: KeyRead, newDescription: boolean): number {
  const entry = description.entries.at(-1);
  if (!entry) return newDescription ? 1 : rows.length - 1;
  return description.comment !== null ? entry.row + 2 : rows.length - 1;
}

/** Applies `edits` to `rows`, inserting new keys at `anchor` and dropping removed rows. */
function editRows(rows: string[], header: string[], edits: KeyEdit[], anchor: number): string[] {
  const output: (string | null)[] = [...rows];
  const inserted: string[] = [];
  // Prefer an adjacent header row over the opening fence in mixed-ending files.
  const neighbor = anchor === 1 && header.length > 0 ? rows[1]! : rows[anchor - 1]!;
  const insertEol = neighbor.endsWith("\r\n") ? "\r\n" : "\n";
  for (const edit of edits) {
    if (!edit.entry) {
      if (edit.text === null) continue;
      inserted.push(edit.text + insertEol);
      continue;
    }
    const row = edit.entry.row + 1;
    const lineEnding = rows[row]!.endsWith("\r\n") ? "\r\n" : "\n";
    const comment = edit.comment.trimStart();
    let line = edit.text === null ? comment : edit.text + (comment ? " " + comment : "");
    // Keep a root-level separator if removing the key could extend a preceding block scalar.
    const following = header[row];
    if (!line && edit.entry.row > 0 && following !== undefined && /^[ \t]|^$/.test(following))
      line = "#";
    output[row] = line ? line + lineEnding : null;
  }
  // Splice before filtering, so removed rows don't shift the anchor.
  output.splice(anchor, 0, ...inserted);
  return output.filter((line): line is string => Boolean(line));
}

function samePresetRead(a: PresetRead | undefined, b: PresetRead | undefined): boolean {
  if (!a || !b) return a === b;
  if ("value" in a && "value" in b) return a.value === b.value;
  if ("error" in a && "error" in b) return a.error === b.error;
  return false;
}

function sameEntry(a: Entry, b: Entry): boolean {
  return (
    a.key === b.key &&
    collapseWhitespace(a.display) === collapseWhitespace(b.display) &&
    a.brackets === b.brackets &&
    a.flag === b.flag &&
    a.comment === b.comment &&
    samePresetRead(a.preset, b.preset)
  );
}

function editMatches(after: Header, edit: KeyEdit): boolean {
  const entries = after.entries.filter((entry) => entry.key === edit.key);
  if (edit.expected === null) return entries.length === 0;
  if (entries.length !== 1) return false;
  const entry = entries[0]!;
  if (entry.comment === null) return false;
  if (edit.key === PINNED) return entry.flag === true;
  if (PRESET_FIELD_BY_KEY.has(edit.key))
    return (
      entry.preset !== undefined && "value" in entry.preset && entry.preset.value === edit.expected
    );
  return !entry.brackets && collapseWhitespace(entry.display) === edit.expected;
}

function editApplied(before: Header, after: Header, edits: KeyEdit[]): boolean {
  if (after.state !== "editable") return false;
  if (!edits.every((edit) => editMatches(after, edit))) return false;
  const editedKeys = new Set(edits.map((edit) => edit.key));
  const unchangedBefore = before.entries.filter((entry) => !editedKeys.has(entry.key));
  const unchangedAfter = after.entries.filter((entry) => !editedKeys.has(entry.key));
  return (
    unchangedBefore.length === unchangedAfter.length &&
    unchangedBefore.every((entry, index) => sameEntry(entry, unchangedAfter[index]!))
  );
}

/**
 * `editRows`, but never turns a readable header into a malformed one or drops an edit. After some
 * rows (such as a value below an unindented `#comment`, or an explicit `? key`), the parser
 * rejects an added key or absorbs it into the scalar above, so it goes at the top instead.
 */
function editHeader({ split, read, rows }: HeaderRows, edits: KeyEdit[], anchor: number): string[] {
  const header = split?.header ?? [];
  if (edits.length === 0) return rows;
  for (const at of anchor === 1 ? [1] : [anchor, 1]) {
    const lines = editRows(rows, header, edits, at);
    const edited = lines.slice(1, -1).map((line) => line.replace(/\r?\n$/, ""));
    if (editApplied(read, readHeader(edited), edits)) return lines;
  }
  throw new Error(HEADER_LOCKED);
}

/**
 * Whether `body` needs an empty header before it so dropping the header won't turn a leading `---`
 * into a header or promote a body-leading BOM into the file's BOM.
 */
function needsHeader(body: string): boolean {
  return body.startsWith("\uFEFF") || /^---(?:\r?\n|$)/.test(body);
}

/**
 * Replaces the template and copies the original header except for a safely editable description,
 * argument hint, and preset keys.
 */
export function writeCommandFile(
  original: string | null,
  { description, template, argumentHint, preset }: CommandFields,
): string {
  const source = headerRows(original);
  const { split, read, bom, eol, rows } = source;
  const descriptionRead = readKey(read, DESCRIPTION);
  const edits: KeyEdit[] = [];
  const descriptionEdit = keyEdit(DESCRIPTION, DESCRIPTION_LOCKED, descriptionRead, description);
  if (descriptionEdit) edits.push(descriptionEdit);
  if (argumentHint !== undefined) {
    const hintRead = readKey(read, ARGUMENT_HINT);
    const edit = keyEdit(
      ARGUMENT_HINT,
      ARGUMENT_HINT_LOCKED,
      hintRead,
      argumentHint,
      hintRead.entries.some((entry) => entry.brackets),
    );
    if (edit) edits.push(edit);
  }
  edits.push(...presetEdits(read, preset));

  const anchor = insertAnchor(rows, descriptionRead, Boolean(descriptionEdit?.text));
  const lines = editHeader(source, edits, anchor);
  const body = normalizeTemplate(template);
  const writeHeader =
    (edits.length === 0 && split?.header != null) || lines.length > 2 || needsHeader(body);
  const prefix = writeHeader ? lines.join("") : "";
  return (
    bom + prefix + (prefix && !prefix.endsWith("\n") ? eol : "") + body.replace(/\n/g, eol) + eol
  );
}

/** The edits that save `preset` (see `CommandFields`); none when it leaves the keys as they are. */
function presetEdits(read: Header, preset: PresetValues | null | undefined): KeyEdit[] {
  const entries = presetEntries(read);
  const current = readPreset(entries);
  if (presetUnchanged(current, preset)) return [];
  const comments = editablePresetComments(read, entries);
  if (comments === null) throw new Error(PRESET_LOCKED);
  const edits: KeyEdit[] = [];
  for (const field of PRESET_FIELDS) {
    const next = preset?.[field];
    const entry = entries[field][0];
    if (next === undefined && !entry) continue;
    if (next !== undefined && current?.values[field] === next) continue;
    const key = PRESET_KEYS[field];
    edits.push({
      key,
      entry,
      text: next === undefined ? null : `${key}: ${formatPresetValue(next)}`,
      comment: comments[field],
      expected: next ?? null,
    });
  }
  return edits;
}

/**
 * Pins (`paseo-pinned: true`) or unpins (removes the row) a command, changing only that header row:
 * the rest of the file, template included, is kept byte for byte. A file without a header (or with
 * an unclosed one) gets a new header; one left empty by unpinning is dropped. Throws when the row
 * can't be safely changed.
 */
export function setPinnedInFile(original: string, pinned: boolean): string {
  const source = headerRows(original);
  const { read, bom, eol, rows, rest } = source;
  const pin = readKey(read, PINNED);
  const entry = pin.entries[0];
  if (pinned ? pin.entries.length === 1 && entry?.flag === true : pin.entries.length === 0)
    return original;
  if (pin.comment === null) throw new Error(PINNED_LOCKED);
  const edit: KeyEdit = {
    key: PINNED,
    entry,
    text: pinned ? `${PINNED}: true` : null,
    comment: pin.comment,
    expected: pinned ? true : null,
  };
  const anchor = insertAnchor(rows, readKey(read, DESCRIPTION), false);
  const lines = editHeader(source, [edit], anchor);
  const keepHeader = lines.length > 2 || needsHeader(rest);
  // A closing fence at the very end has no line ending; it only needs one before more text.
  const prefix = keepHeader ? lines.join("") : "";
  return bom + prefix + (prefix && rest && !prefix.endsWith("\n") ? eol : "") + rest;
}
