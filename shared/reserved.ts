// Paseo's built-in composer commands and aliases. Paseo drops a plugin command with one of these
// names silently. Copied from packages/app/src/client-slash-commands/index.ts; plugins can't read
// it at runtime. The E2E test `reserved names › match Paseo's built-in commands` checks this
// against the served web bundle.
export const RESERVED_NAMES: ReadonlySet<string> = new Set(["exit", "quit", "q", "clear", "new"]);

export function isReserved(name: string): boolean {
  return RESERVED_NAMES.has(name);
}
