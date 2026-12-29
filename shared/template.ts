// Template expansion, following OpenCode's evaluateTemplate() (packages/core/src/config/plugin/command.ts)
// and parseArguments() (packages/core/src/command.ts), minus shell execution. Reject shell blocks
// before expanding, then replace `$ARGUMENTS` and `$N` in one callback pass; the highest `$N` takes
// the rest. Never rescan inserted arguments.

import { collapseWhitespace, type Command } from "./commands";

/** OpenCode's shell interpolation pattern: `!` + backtick, non-empty content, backtick. */
const SHELL_BLOCK = /!`([^`]+)`/;
const ARGUMENT_TOKEN = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi;
const QUOTE_TRIM = /^["']|["']$/g;
const ARGUMENT = /\$(?:ARGUMENTS|([1-9]\d*))/g;
const PLACEHOLDER = /\$([1-9]\d*)/g;

/** The row and editor warning for a template with a shell block. */
export const SHELL_BLOCK_WARNING =
  "Has a shell block (!`cmd`), which Paseo doesn't run, so this command won't run";

export function usesShellBlocks(template: string): boolean {
  return SHELL_BLOCK.test(template);
}

/** The template as saved and sent: trimmed, with LF line endings. */
export function normalizeTemplate(template: string): string {
  return template.trim().replace(/\r\n/g, "\n");
}

/**
 * An upper bound, in UTF-16 units, on what `expand()` returns for these arguments, without
 * building it. Each placeholder becomes at most `args`, and a template without any appends it.
 */
export function expansionBound(template: string, args: string): number {
  const placeholders = template.match(ARGUMENT)?.length ?? 0;
  return template.length + Math.max(placeholders, 1) * args.length + 2;
}

/** Splits arguments into words and quoted phrases (quotes removed), as OpenCode does. */
export function parseArguments(input: string): string[] {
  return (input.match(ARGUMENT_TOKEN) ?? []).map((argument) => argument.replace(QUOTE_TRIM, ""));
}

/** The highest `$N` in a template, or 0. */
function highestPlaceholder(template: string): number {
  // A loop, not Math.max(...spread): a 256 KB template can hold 131,072 `$1` placeholders, which
  // overflows the call stack.
  let last = 0;
  for (const match of template.matchAll(PLACEHOLDER)) last = Math.max(last, Number(match[1]));
  return last;
}

/**
 * A hint for templates whose highest placeholder is `$2` or `$3`, in Claude Code's square-bracket
 * style; `…` marks the placeholder that takes the rest. Empty otherwise: every command accepts
 * typed text, so `$ARGUMENTS` or `$1` alone needs no hint, and longer `argN` lists say little.
 */
export function deriveArgumentHint(template: string): string {
  const last = highestPlaceholder(template);
  if (last === 2) return "[arg1] [arg2…]";
  if (last === 3) return "[arg1] [arg2] [arg3…]";
  return "";
}

/** The hint autocomplete, the picker, and Settings show: the file's `argument-hint`, else derived. */
export function effectiveArgumentHint(command: Pick<Command, "argumentHint" | "template">): string {
  return collapseWhitespace(command.argumentHint ?? "") || deriveArgumentHint(command.template);
}

/**
 * Expands a command template with the text typed after the command name. Throws a user-facing
 * message when the command can't run.
 */
export function expand(name: string, template: string, args: string): string {
  if (usesShellBlocks(template)) {
    throw new Error(
      `/${name} has a shell block (!\`cmd\`), which Paseo doesn't run. Remove it in Settings → Plugins → Installed → Slash Commands.`,
    );
  }
  const last = highestPlaceholder(template);
  let text: string;
  if (last || template.includes("$ARGUMENTS")) {
    const tokens = last ? parseArguments(args) : [];
    // The highest placeholder takes its token and everything after it.
    const rest = last && last <= tokens.length ? tokens.slice(last - 1).join(" ") : "";
    // One pass with a callback: argument text is never re-scanned, and `$&`, `$$`, etc. stay literal.
    text = template.replaceAll(ARGUMENT, (_match, index: string | undefined) => {
      if (index === undefined) return args; // $ARGUMENTS
      const position = Number(index);
      if (position === last) return rest;
      return tokens[position - 1] ?? "";
    });
  } else if (args.trim()) {
    text = `${template}\n\n${args}`;
  } else {
    text = template;
  }
  text = text.trim();
  if (!text) {
    throw new Error(
      args.trim()
        ? `/${name} expanded to an empty prompt.`
        : `/${name} needs arguments: its template is empty without them.`,
    );
  }
  return text;
}
