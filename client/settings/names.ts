import { isUsableName, type Snapshot } from "../../shared/commands";
import { errorMessage } from "../../shared/errors";
import { isReserved } from "../../shared/reserved";

/** Lowercases and turns spaces into dashes as the name is typed. */
export function normalizeNameInput(text: string): string {
  return text.toLowerCase().replace(/\s/g, "-");
}

/** Why a name can't be saved, or null. `self` is the name being edited. */
export function nameError(name: string, snapshot: Snapshot | null, self?: string): string | null {
  if (!name) return "Name required";
  if (isReserved(name)) return "Name not allowed: reserved by Paseo";
  if (!isUsableName(name)) {
    return "Name not allowed: use lowercase letters, digits, and dashes, starting with a letter";
  }
  if (!snapshot || name === self) return null;
  const fileName = name + ".md";
  const taken =
    snapshot.commands.some((command) => command.fileName === fileName) ||
    snapshot.problems.some((problem) => problem.fileName === fileName);
  return taken ? "Name already in use" : null;
}

/** `<name>-copy`, then `-copy-2`, … */
export function copyName(name: string, snapshot: Snapshot): string {
  const taken = new Set([
    ...snapshot.commands.map((command) => command.fileName),
    ...snapshot.problems.map((problem) => problem.fileName),
  ]);
  let candidate = `${name}-copy`;
  for (let i = 2; taken.has(candidate + ".md"); i++) candidate = `${name}-copy-${i}`;
  return candidate;
}

/** The server's message without the transport's `Request failed: … requestType=… code=…` wrapper. */
export function errorText(error: unknown): string {
  const text = errorMessage(error);
  return text
    .replace(/^Request failed:\s*/, "")
    .replace(/\s+requestType=\S+(\s+code=\S+)?\s*$/, "")
    .trim();
}

/** Error text for inline display: trims whitespace and drops a single trailing period, keeping ellipses. */
export function inlineReason(text?: string): string {
  const trimmed = text?.trim() ?? "";
  const cleaned = trimmed.endsWith(".") && !trimmed.endsWith("..") ? trimmed.slice(0, -1) : trimmed;
  return cleaned || "unknown error";
}

/** `a`, `a and b`, `a, b and c` */
export function joinList(items: readonly string[]): string {
  return items.length <= 1
    ? (items[0] ?? "")
    : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** `/a, /b, /c` */
export function formatCommandNames(names: readonly string[]): string {
  return names.map((name) => `/${name}`).join(", ");
}
