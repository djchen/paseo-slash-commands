import { expand, expansionBound, normalizeTemplate, usesShellBlocks } from "../../shared/template";
import { isHighSurrogate } from "../picker";

/** The longest preview shown, in UTF-16 units, before a trailing `…`. */
export const PREVIEW_UNITS = 4000;

/**
 * The largest expansion built for a preview, in UTF-16 units. Many placeholders and long sample
 * arguments could otherwise build hundreds of megabytes on each edit, only to show 4,000 units.
 */
export const MAX_PREVIEW_EXPANSION = 1_000_000;

export type SamplePreview =
  | { kind: "prompt"; text: string }
  | { kind: "note"; tone: "muted" | "warning"; text: string };

/**
 * What the template expands to with `args`, or why it can't run. Messages are decided here rather
 * than read from `expand()`'s errors, which are worded for a typed command.
 */
export function samplePreview(template: string, args: string): SamplePreview {
  // Previews what saving sends: the server trims the template and normalizes its line endings.
  const body = normalizeTemplate(template);
  if (!body) return { kind: "note", tone: "muted", text: "Write a template first." };
  if (usesShellBlocks(body)) {
    return {
      kind: "note",
      tone: "warning",
      text: "This template has a shell block, so it won't run.",
    };
  }
  // Typed and picked invocations both trim their arguments before expanding.
  const trimmed = args.trim();
  if (expansionBound(body, trimmed) > MAX_PREVIEW_EXPANSION) {
    return {
      kind: "note",
      tone: "warning",
      text: "Too long to preview with these arguments.",
    };
  }
  let text: string;
  try {
    // The name only words `expand()`'s errors, which are replaced below.
    text = expand("command", body, trimmed);
  } catch {
    // With shell blocks and oversized results ruled out, the only failure is an empty result.
    return {
      kind: "note",
      tone: "warning",
      text: trimmed
        ? "Expands to an empty prompt."
        : "Needs arguments: the template is empty without them.",
    };
  }
  if (text.length <= PREVIEW_UNITS) return { kind: "prompt", text };
  // Never split a surrogate pair.
  const end = isHighSurrogate(text.charCodeAt(PREVIEW_UNITS - 1))
    ? PREVIEW_UNITS - 1
    : PREVIEW_UNITS;
  return { kind: "prompt", text: `${text.slice(0, end)}…` };
}
