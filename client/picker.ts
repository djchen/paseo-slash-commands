import { displayDescription, type Command } from "../shared/commands";

export const PICKER_ACTION = "picker.open";

/** Matches names as displayed (`/name`, so a leading slash is allowed) and displayed descriptions. */
export function filterCommands(commands: readonly Command[], query: string): readonly Command[] {
  const search = query.trim().toLowerCase();
  if (!search) return commands;
  return commands.filter(({ name, description }) =>
    `/${name.toLowerCase()}`.includes(search) || displayDescription(name, description).toLowerCase().includes(search),
  );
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

/** Clears a highlight whose command left the current matches instead of retargeting it. */
export function reconcileHighlight(matches: readonly Command[], highlight: Highlight): Highlight {
  if (highlight.name === null || matches.some(({ name }) => name === highlight.name)) return highlight;
  return { name: null, lost: highlight.name };
}

export function highlightIndex(matches: readonly Command[], highlight: Highlight): number {
  return highlight.name === null ? -1 : matches.findIndex(({ name }) => name === highlight.name);
}

export function stepHighlight(matches: readonly Command[], highlight: Highlight, direction: -1 | 1): Highlight {
  const next = matches[moveHighlight(highlightIndex(matches, highlight), direction, matches.length)];
  return next ? { name: next.name, lost: null } : highlight;
}

/**
 * A short status message for assistive tech: the highlighted command, or why there is none.
 * `arrowKeys` says whether the search field reports arrow keys (only on web; React Native's
 * `onKeyPress` doesn't report them on iOS or Android).
 */
export function pickerAnnouncement(matches: readonly Command[], highlight: Highlight, arrowKeys = true): string {
  const index = highlightIndex(matches, highlight);
  const command = matches[index];
  if (command) {
    const description = displayDescription(command.name, command.description);
    const detail = description === command.name ? "" : `, ${description}`;
    return `/${command.name}${detail}, ${index + 1} of ${matches.length}`;
  }
  const removed = highlight.lost === null ? "" : `/${highlight.lost} is no longer available. `;
  if (matches.length === 0) return `${removed}No matching commands`;
  const count = matches.length === 1 ? "1 command" : `${matches.length} commands`;
  return `${removed}${count}. ${arrowKeys ? "Use the arrow keys to choose one." : "Tap one to choose it."}`;
}
