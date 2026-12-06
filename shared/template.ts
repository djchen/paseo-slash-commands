// Template expansion, following OpenCode's evaluateTemplate()
// (packages/core/src/config/plugin/command.ts) minus positional arguments and shell execution.

/** OpenCode's shell interpolation pattern: `!` + backtick, non-empty content, backtick. */
const SHELL_BLOCK = /!`([^`]+)`/;

export function usesShellBlocks(template: string): boolean {
  return SHELL_BLOCK.test(template);
}

/**
 * Expands a command template with the text typed after the command name. Throws a user-facing
 * message when the command can't run.
 */
export function expand(name: string, template: string, args: string): string {
  if (usesShellBlocks(template)) {
    throw new Error(`/${name} uses shell blocks, which Paseo doesn't run yet.`);
  }
  let text: string;
  if (template.includes("$ARGUMENTS")) {
    // A callback keeps `$&`, `$$`, etc. in the arguments literal.
    text = template.replaceAll("$ARGUMENTS", () => args);
  } else if (args.trim()) {
    text = `${template}\n\n${args}`;
  } else {
    text = template;
  }
  text = text.trim();
  if (!text) throw new Error(`/${name} has no prompt`);
  return text;
}
