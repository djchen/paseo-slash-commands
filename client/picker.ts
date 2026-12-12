import { displayDescription, type Command } from "../shared/commands";
import { presetNote } from "./preset";

export const PICKER_ACTION = "picker.open";

/**
 * Matches names as displayed (`/name`, so a leading slash is allowed) and displayed descriptions.
 * Exact names come first, then name prefixes, other name matches, and description-only matches,
 * keeping catalog order within each group, so typing a name highlights that command.
 */
export function filterCommands(commands: readonly Command[], query: string): readonly Command[] {
  const search = query.trim().toLowerCase();
  if (!search) return commands;
  const ranked: { command: Command; rank: number }[] = [];
  for (const command of commands) {
    const rank = matchRank(command, search);
    if (rank >= 0) ranked.push({ command, rank });
  }
  // Array.prototype.sort is stable, which keeps catalog order within a rank.
  return ranked.sort((a, b) => a.rank - b.rank).map(({ command }) => command);
}

/** 0 for an exact name, 1 for a name prefix, 2 for another name match, 3 for a description match, -1 for none. */
function matchRank({ name, description }: Command, search: string): number {
  const lower = name.toLowerCase();
  const shown = `/${lower}`;
  if (shown === search || lower === search) return 0;
  if (shown.startsWith(search) || lower.startsWith(search)) return 1;
  if (shown.includes(search)) return 2;
  if (displayDescription(name, description).toLowerCase().includes(search)) return 3;
  return -1;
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
 * The search field's text, read as either a search or `/name arguments`. A leading `/` always
 * selects the named command; a bare name does only when no other command's name contains it, so
 * `review bugs` stays a search while `ponytail-review` exists. Names match case-sensitively, like
 * a typed `/name` in Paseo (`parseInvocation`).
 */
export type PickerQuery =
  | { mode: "search"; matches: readonly Command[]; hasWhitespace: boolean }
  | { mode: "args"; command: Command; args: string };

export function parsePickerQuery(commands: readonly Command[], query: string): PickerQuery {
  const split = /^(\S+)\s+([\s\S]*)$/.exec(query.trimStart());
  if (split) {
    const [, head = "", rest = ""] = split;
    const name = head.startsWith("/") ? head.slice(1) : head;
    const command = commands.find((candidate) => candidate.name === name);
    const lower = head.toLowerCase();
    const unique =
      head.startsWith("/") ||
      !commands.some((other) => other !== command && other.name.toLowerCase().includes(lower));
    if (command && unique) return { mode: "args", command, args: rest.trim() };
  }
  return {
    mode: "search",
    matches: filterCommands(commands, query),
    hasWhitespace: /\s/.test(query.trim()),
  };
}

/** The rows a parsed query shows: the chosen command in arguments mode. */
export function parsedMatches(parsed: PickerQuery): readonly Command[] {
  return parsed.mode === "args" ? [parsed.command] : parsed.matches;
}

export const NO_MATCHES = "No matching commands.";

/** The empty list's text; a query with a space may have been meant as `/name arguments`. */
export function emptyCommandsMessage(hasWhitespace: boolean): string {
  return hasWhitespace
    ? `${NO_MATCHES} To add arguments, type the full name first, like /review src.`
    : NO_MATCHES;
}

/**
 * The spoken preset part of a command's picker row and announcement: a summary's IDs need
 * context, but an error note already says "Preset". Empty when the command has no preset. Without
 * `applies` (a running agent's composer), a valid preset is named as not applied: the pick only
 * warns about it.
 */
export function presetLabel(command: Pick<Command, "preset">, applies = true): string {
  const note = presetNote(command);
  if (!note) return "";
  if (command.preset?.errors.length) return `, ${note}`;
  return applies ? `, preset: ${note}` : `, preset not applied to this agent: ${note}`;
}

/**
 * A short status message for assistive tech: the highlighted command, or why there is none.
 * `arrowKeys` says whether the search field reports arrow keys and Enter (only on web; React
 * Native's `onKeyPress` doesn't report them on iOS or Android). `hasMessage` says whether a pick
 * replaces text in the composer. The highlighted command's preset is included, as in its row
 * label: in a draft, picking it changes the agent settings; without `appliesPresets` (a running
 * agent), it's named as not applied. In arguments mode the message never includes the arguments,
 * since the live region would re-announce it on every keystroke.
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
    return `/${command.name}${detail}${presetLabel(command, appliesPresets)}, ${index + 1} of ${matches.length}`;
  }
  const lost = highlight.lost;
  const removed =
    lost !== null && !commands.some(({ name }) => name === lost)
      ? `/${lost} is no longer available. `
      : "";
  if (matches.length === 0) {
    if (removed) return `${removed}${NO_MATCHES}`;
    return emptyCommandsMessage(parsed.mode === "search" && parsed.hasWhitespace);
  }
  const count = matches.length === 1 ? "1 command" : `${matches.length} commands`;
  return `${removed}${count}. ${arrowKeys ? "Use the arrow keys to choose one." : "Tap one to choose it."}`;
}

/**
 * Picker row geometry for an Interface size `scale` (`theme.fontSize.base / 14`) and the OS font
 * scale: explicit line heights, so a name and a two-line description fit the fixed row on every
 * font. Rendering, `getItemLayout`, scroll offsets, and the footer fit all use `row`.
 */
export function rowMetrics(
  scale: number,
  fontScale: number,
): { title: number; detail: number; row: number } {
  const title = Math.round(18 * scale);
  const detail = Math.round(16 * scale);
  return { title, detail, row: Math.ceil((7 + title + 2 * detail + 7) * Math.max(1, fontScale)) };
}
