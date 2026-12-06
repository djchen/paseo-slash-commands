// Slash-command expansion for composer items: new-agent drafts, the New workspace screen, and
// (when enabled in settings) existing agent composers. Expanding into the prompt lets the user
// review, edit, or keep attachments before sending.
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
 * this command. An explicit pick otherwise uses the whole prompt; Quick Expand leaves it alone.
 * Throws a user-facing message when the command can't run.
 */
export function expandPrompt(command: Command, prompt: string, onlyIfInvoked = false): string | null {
  const invoked = parseInvocation(prompt, [command]);
  if (onlyIfInvoked && !invoked) return null;
  return expand(command.name, command.template, invoked ? invoked.args : prompt.trim());
}
