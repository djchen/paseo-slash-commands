// Slash-command expansion for composer items: new-agent drafts, the New workspace screen, and
// existing agent composers. Expanding into the prompt lets the user review, edit, or keep
// attachments before sending.
import type { Command } from "../shared/commands";
import { expand } from "../shared/template";

/**
 * The command the prompt invokes, as Paseo reads a typed slash command
 * (`resolvePluginClientSlashCommand`): `/name`, then optional arguments.
 */
export function parseInvocation(
  prompt: string,
  commands: readonly Command[],
): { command: Command; args: string } | null {
  const match = /^\/([^\s]+)(?:\s+([\s\S]*))?$/.exec(prompt.trim());
  if (!match) return null;
  const command = commands.find((candidate) => candidate.name === match[1]);
  return command ? { command, args: (match[2] ?? "").trim() } : null;
}

/**
 * The prompt with `command` expanded. Arguments are what follows `/name` when the prompt invokes
 * this command. An explicit pick otherwise uses the whole trimmed prompt, so `$1` is its first word
 * and the highest placeholder gets the remaining words joined by single spaces (line breaks are not
 * kept; `$ARGUMENTS` keeps the text as typed). Quick Expand leaves an uninvoked prompt alone.
 * Throws a user-facing message when the command can't run.
 */
export function expandPrompt(
  command: Command,
  prompt: string,
  onlyIfInvoked = false,
): string | null {
  const invoked = parseInvocation(prompt, [command]);
  if (onlyIfInvoked && !invoked) return null;
  return expand(command.name, command.template, invoked ? invoked.args : prompt.trim());
}

/** Paseo's 2.2 s default is too short to read a skipped-preset warning before sending. */
export const PRESET_SKIPPED_MS = 6000;

/**
 * Runs `callback` once text typed into a draft or New workspace composer has reached its snapshot.
 * On web, Paseo publishes typed text after the next paint (an animation frame, then a timeout), so
 * a shortcut pressed right after typing opens the picker with the previous prompt. The extra timeout
 * runs after Paseo's, whose store update React has committed by then.
 */
export function afterTypingPublishes(callback: () => void): void {
  const later = () => setTimeout(() => setTimeout(callback, 0), 0);
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(later);
  else later();
}

/** Resolves once text typed so far has reached the composer's snapshot; see `afterTypingPublishes`. */
export function typingPublished(): Promise<void> {
  return new Promise((resolve) => afterTypingPublishes(resolve));
}
