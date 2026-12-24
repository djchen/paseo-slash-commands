import {
  collapseWhitespace,
  displayDescription,
  presetSummary,
  type Command,
} from "../shared/commands";

export const PICKER_ACTION = "picker.open";

/** A template with whitespace collapsed, as searched and excerpted, and its lowercase form. */
interface TemplateText {
  collapsed: string;
  lower: string;
}

// Snapshots replace Command objects, so entries for old ones are collected with them.
const templateTexts = new WeakMap<Command, TemplateText>();

function templateText(command: Command): TemplateText {
  let text = templateTexts.get(command);
  if (!text) {
    const collapsed = collapseWhitespace(command.template);
    text = { collapsed, lower: collapsed.toLowerCase() };
    templateTexts.set(command, text);
  }
  return text;
}

/** The search text: whitespace collapsed, so `fix  the` matches `fix the` across lines. */
export function searchText(query: string): string {
  return collapseWhitespace(query).toLowerCase();
}

/** Matching commands, best first, and the ones that match only in their template. */
interface CommandSearch {
  matches: readonly Command[];
  /** Matches found only in their template, whose rows show an excerpt. */
  templateOnly: ReadonlySet<Command>;
  /** With an empty query, how many pinned commands lead the list; omitted when none do. */
  pinnedCount?: number;
}

const TEMPLATE_RANK = 4;

/**
 * Matches names as displayed (`/name`, so a leading slash is allowed), displayed descriptions, and
 * templates. Exact names come first, then name prefixes, other name matches, description matches,
 * and template-only matches, keeping catalog order within each group, so typing a name highlights
 * that command. An empty query lists pinned commands first; searching ignores pins.
 */
function searchCommands(commands: readonly Command[], query: string): CommandSearch {
  const search = searchText(query);
  if (!search) return pinnedFirst(commands);
  // One list per rank, each in catalog order; rank -1 (no match) has none.
  const ranks: Command[][] = [[], [], [], [], []];
  for (const command of commands) ranks[matchRank(command, search)]?.push(command);
  return { matches: ranks.flat(), templateOnly: new Set(ranks[TEMPLATE_RANK]) };
}

/** Pinned commands, then the rest, each in catalog order. */
function pinnedFirst(commands: readonly Command[]): CommandSearch {
  const pinned = commands.filter((command) => command.pinned === true);
  if (pinned.length === 0) return { matches: commands, templateOnly: new Set() };
  return {
    matches: [...pinned, ...commands.filter((command) => command.pinned !== true)],
    templateOnly: new Set(),
    pinnedCount: pinned.length,
  };
}

/**
 * 0 for an exact name, 1 for a name prefix, 2 for another name match, 3 for a description match,
 * 4 (`TEMPLATE_RANK`) for a template match, -1 for none.
 */
function matchRank(command: Command, search: string): number {
  const { name, description } = command;
  const lower = name.toLowerCase();
  const shown = `/${lower}`;
  if (shown === search || lower === search) return 0;
  if (shown.startsWith(search) || lower.startsWith(search)) return 1;
  if (shown.includes(search)) return 2;
  if (displayDescription(name, description).toLowerCase().includes(search)) return 3;
  if (templateText(command).lower.includes(search)) return TEMPLATE_RANK;
  return -1;
}

/** UTF-16 units in a template excerpt; the row shows one or two lines of it. */
const EXCERPT_UNITS = 180;
/**
 * Most units kept before the match in a two-line row, so it shows near the start of the row. A
 * one-line row (a preset takes the other line) keeps less, so a narrow row still reaches the match.
 */
const EXCERPT_LEAD = { 1: 12, 2: 30 } as const;

export function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

export function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/**
 * A short, whitespace-collapsed window of the template around the first match of `query`, with
 * `…` at cut ends, for a row showing `lines` lines of it. The context before the match starts at a
 * word, and the window always reaches the end of the match, so a long query is never cut off.
 * Otherwise constant work per row, whatever the template's size. When lowercasing changed the
 * text's length (e.g. `İ`), match positions don't map back, so it starts at the beginning.
 */
export function templateExcerpt(command: Command, query: string, lines: 1 | 2 = 2): string {
  const { collapsed, lower } = templateText(command);
  const search = searchText(query);
  const found = lower.length === collapsed.length ? lower.indexOf(search) : -1;
  let start = Math.max(0, found - EXCERPT_LEAD[lines]);
  let end = Math.min(collapsed.length, start + EXCERPT_UNITS);
  if (found >= 0) end = Math.max(end, found + search.length);
  if (start > 0 && collapsed[start - 1] !== " ") {
    // Skip the partial word, but never into the match.
    const space = collapsed.indexOf(" ", start);
    if (space >= 0 && space < found) start = space + 1;
  }
  // Never split a surrogate pair.
  if (start > 0 && isLowSurrogate(collapsed.charCodeAt(start))) start += 1;
  if (end < collapsed.length && isHighSurrogate(collapsed.charCodeAt(end - 1))) end -= 1;
  const text = collapsed.slice(start, end).trim();
  return `${start > 0 ? "…" : ""}${text}${end < collapsed.length ? "…" : ""}`;
}

/** Moves from `index` (`-1` for none) with wrapping; returns `-1` when there is nothing to move to. */
export function moveHighlight(index: number, direction: -1 | 1, count: number): number {
  if (count === 0) return -1;
  if (index < 0) return direction === 1 ? 0 : count - 1;
  return (index + direction + count) % count;
}

/**
 * The keyboard highlight, kept by command name so catalog updates don't move Enter to another
 * command. `lost` names a highlighted command that disappeared until the user navigates again.
 */
export interface Highlight {
  readonly name: string | null;
  readonly lost: string | null;
}

/** The highlight after a new query (or on open): its first result. */
export function firstHighlight(matches: readonly Command[]): Highlight {
  return { name: matches[0]?.name ?? null, lost: null };
}

/**
 * Clears a highlight whose command left the current matches instead of retargeting it. A query
 * that never had a highlight (it matched nothing) highlights its first result once matches appear.
 */
export function reconcileHighlight(matches: readonly Command[], highlight: Highlight): Highlight {
  if (highlight.name === null) {
    return highlight.lost === null && matches.length > 0 ? firstHighlight(matches) : highlight;
  }
  if (matches.some(({ name }) => name === highlight.name)) return highlight;
  return { name: null, lost: highlight.name };
}

/**
 * Clears the highlight when a catalog update switches the unchanged query between search and
 * arguments mode, which changes what a pick does with the composer's message; Enter then needs
 * fresh navigation. `lost` keeps a name, even without a previous highlight, so `reconcileHighlight`
 * doesn't highlight the first result again; those commands still exist, so the status doesn't
 * call them unavailable.
 */
export function disarmHighlight(matches: readonly Command[], highlight: Highlight): Highlight {
  return { name: null, lost: highlight.name ?? highlight.lost ?? matches[0]?.name ?? null };
}

export function highlightIndex(matches: readonly Command[], highlight: Highlight): number {
  return highlight.name === null ? -1 : matches.findIndex(({ name }) => name === highlight.name);
}

export function stepHighlight(
  matches: readonly Command[],
  highlight: Highlight,
  direction: -1 | 1,
): Highlight {
  const next =
    matches[moveHighlight(highlightIndex(matches, highlight), direction, matches.length)];
  return next ? { name: next.name, lost: null } : highlight;
}

/**
 * The search field's text, read as either a search or `/name arguments`. Only a leading `/` selects
 * a command, so bare text always searches and `review the diff` can find another command's
 * template. Names match case-sensitively, like a typed `/name` in Paseo (`parseInvocation`).
 */
export type PickerQuery =
  | (CommandSearch & {
      mode: "search";
      hasWhitespace: boolean;
      /** The name in a `/name arguments` query when no command has it. */
      unknownName?: string;
    })
  | { mode: "args"; command: Command; args: string };

type SearchQuery = Extract<PickerQuery, { mode: "search" }>;

export function parsePickerQuery(commands: readonly Command[], query: string): PickerQuery {
  const split = /^\/(\S+)\s+([\s\S]*)$/.exec(query.trimStart());
  const name = split?.[1];
  if (split) {
    const command = commands.find((candidate) => candidate.name === name);
    if (command) return { mode: "args", command, args: (split[2] ?? "").trim() };
  }
  return {
    mode: "search",
    ...searchCommands(commands, query),
    hasWhitespace: /\s/.test(query.trim()),
    ...(name === undefined ? {} : { unknownName: name }),
  };
}

/** The rows a parsed query shows: the chosen command in arguments mode. */
export function parsedMatches(parsed: PickerQuery): readonly Command[] {
  return parsed.mode === "args" ? [parsed.command] : parsed.matches;
}

export const NO_MATCHES = "No matching commands.";

/**
 * The empty list's text. A `/name arguments` query names a missing command; another query with a
 * space may have been meant as one.
 */
export function emptyCommandsMessage({
  hasWhitespace,
  unknownName,
}: Pick<SearchQuery, "hasWhitespace" | "unknownName">): string {
  if (unknownName !== undefined)
    return `${NO_MATCHES} No command is named /${unknownName}. Names are case-sensitive.`;
  return hasWhitespace
    ? `${NO_MATCHES} To add arguments, start with /name, like /review src.`
    : NO_MATCHES;
}

/**
 * Whether the row at `index` is the first unpinned one after pinned rows in the unfiltered list,
 * which draws a divider above it.
 */
export function startsUnpinned(parsed: PickerQuery, index: number): boolean {
  if (parsed.mode !== "search" || parsed.pinnedCount === undefined) return false;
  return index === parsed.pinnedCount && index < parsed.matches.length;
}

/** The spoken note for a pinned command's row and announcement. */
export function pinnedLabel(command: Pick<Command, "pinned">): string {
  return command.pinned === true ? ", pinned" : "";
}

/** The spoken note for a row listed because its template matches. */
export function templateMatchLabel(parsed: PickerQuery, command: Command): string {
  return parsed.mode === "search" && parsed.templateOnly.has(command) ? ", matches template" : "";
}

/**
 * The spoken preset part of a command's picker row and announcement: a summary's IDs need
 * context, but an error note already says "Preset". Empty when the command has no preset or when
 * `applies` is false (running-agent pickers omit presets).
 */
export function presetLabel(command: Pick<Command, "preset">, applies = true): string {
  if (!applies || !command.preset) return "";
  if (command.preset.errors.length) return ", Preset has errors";
  return `, preset: ${presetSummary(command.preset.values)}`;
}

/**
 * A short status message for assistive tech: the highlighted command, or why there is none.
 * `arrowKeys` says whether the search field reports arrow keys and Enter (only on web; React
 * Native's `onKeyPress` doesn't report them on iOS or Android). `hasMessage` says whether a pick
 * replaces text in the composer. In a draft (`appliesPresets`), the highlighted command's preset
 * is included, as in its row label, because picking it changes the agent settings; running-agent
 * pickers omit presets. In arguments mode the message never includes the arguments, since the
 * live region would re-announce it on every keystroke.
 */
export function pickerAnnouncement(
  parsed: PickerQuery,
  highlight: Highlight,
  commands: readonly Command[],
  {
    arrowKeys = true,
    hasMessage = false,
    appliesPresets = true,
  }: { arrowKeys?: boolean; hasMessage?: boolean; appliesPresets?: boolean } = {},
): string {
  const matches = parsedMatches(parsed);
  const index = highlightIndex(matches, highlight);
  const command = matches[index];
  if (command && parsed.mode === "args") {
    const submit = arrowKeys ? "press Enter" : `tap /${command.name}`;
    return `/${command.name} selected${presetLabel(command, appliesPresets)}. Type arguments, then ${submit}.${hasMessage ? " Your message will be replaced." : ""}`;
  }
  if (command) {
    const description = displayDescription(command.name, command.description);
    const detail = description === command.name ? "" : `, ${description}`;
    return `/${command.name}${detail}${templateMatchLabel(parsed, command)}${pinnedLabel(command)}${presetLabel(command, appliesPresets)}, ${index + 1} of ${matches.length}`;
  }
  const lost = highlight.lost;
  const removed =
    lost !== null && !commands.some(({ name }) => name === lost)
      ? `/${lost} is no longer available. `
      : "";
  if (matches.length === 0) {
    if (removed) return `${removed}${NO_MATCHES}`;
    return emptyCommandsMessage(parsed.mode === "search" ? parsed : { hasWhitespace: false });
  }
  const count = matches.length === 1 ? "1 command" : `${matches.length} commands`;
  return `${removed}${count}. ${arrowKeys ? "Use the arrow keys to choose one." : "Tap one to choose it."}`;
}

/**
 * Picker row geometry for an Interface size `scale` (`theme.fontSize.base / 14`) and the OS font
 * scale: explicit line heights, so a name and a two-line description (or a one-line description
 * and a preset line) fit the fixed row on every font. Rendering, `getItemLayout`, scroll offsets,
 * and the footer fit all use `row`. The Settings Model picker's rows have one detail line and a
 * minimum height.
 */
export function rowMetrics(
  scale: number,
  fontScale: number,
  detailLines = 2,
  minHeight = 0,
): { title: number; detail: number; row: number } {
  const title = Math.round(18 * scale);
  const detail = Math.round(16 * scale);
  const content = Math.ceil((7 + title + detailLines * detail + 7) * Math.max(1, fontScale));
  return { title, detail, row: Math.max(minHeight, content) };
}

/** Progress while a picked or expanded command's preset is being applied to a draft. */
export const applyingLabel = (name: string) => `Applying /${name}…`;
