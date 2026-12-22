import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/** Paseo's slash command name rule (`evaluate.ts` CONTRIBUTION_ID). */
const COMMAND_NAME = /^[a-z][a-z0-9-]*$/;

export function isUsableName(name: string): boolean {
  return COMMAND_NAME.test(name);
}

const NameSchema = z.string().regex(COMMAND_NAME, "Name not allowed");

/** A bare `*.md` file name inside the commands folder. */
export const FileNameSchema = z
  .string()
  .refine((value) => value.endsWith(".md"), "Must end in .md")
  .refine(
    (value) => !value.includes("/") && !value.includes("\\") && !value.includes("\0"),
    "Must be a bare file name",
  )
  .refine((value) => !value.startsWith("."), "Must not start with a dot");

/** The agent settings a preset can name, in the order they are applied. */
export const PRESET_FIELDS = ["provider", "model", "mode", "thinking"] as const;
export type PresetField = (typeof PRESET_FIELDS)[number];

/** The frontmatter key for each preset field. */
export const PRESET_KEYS: Readonly<Record<PresetField, string>> = {
  provider: "paseo-provider",
  model: "paseo-model",
  mode: "paseo-mode",
  thinking: "paseo-thinking",
};

/** A Paseo ID as written in a preset: nonempty, with no whitespace or control characters. */
// oxlint-disable-next-line no-control-regex -- Rejects Unicode Cc (same set as \p{Cc}).
export const PRESET_ID = /^[^\s\x00-\x1f\x7f-\x9f]+$/;

const PresetIdSchema = z.string().regex(PRESET_ID, "must be an ID without spaces");

/** A valid preset: a provider, plus the optional fields that depend on it. */
const PresetValuesSchema = z
  .object({
    provider: PresetIdSchema,
    model: PresetIdSchema.optional(),
    mode: PresetIdSchema.optional(),
    thinking: PresetIdSchema.optional(),
  })
  .refine((value) => value.thinking === undefined || value.model !== undefined, {
    message: "paseo-thinking needs paseo-model",
    path: ["thinking"],
  });
export type PresetValues = z.infer<typeof PresetValuesSchema>;

const PresetErrorSchema = z.object({
  field: z.enum(PRESET_FIELDS),
  message: z.string(),
});
export type PresetError = z.infer<typeof PresetErrorSchema>;

/** The `paseo-*` keys a file sets. */
const PresetSchema = z.object({
  /** The values that could be read, including ones beside errors. */
  values: z.object({
    provider: z.string().optional(),
    model: z.string().optional(),
    mode: z.string().optional(),
    thinking: z.string().optional(),
  }),
  /** Syntax and dependency errors; a preset with any is applied nowhere. */
  errors: z.array(PresetErrorSchema),
});
export type Preset = z.infer<typeof PresetSchema>;

const CommandSchema = z.object({
  name: z.string(),
  fileName: z.string(),
  revision: z.string(),
  /** As written in the header; empty when missing. */
  description: z.string(),
  /** Whether the writer can safely change the description in this file. */
  descriptionEditable: z.boolean().optional(),
  /** The `argument-hint` as written, whitespace collapsed; omitted when missing or empty. */
  argumentHint: z.string().optional(),
  /** Whether the writer can safely change the argument hint in this file. */
  argumentHintEditable: z.boolean().optional(),
  /** The template, trimmed. */
  template: z.string(),
  warnings: z.array(z.string()),
  /** Present when the header sets any `paseo-*` preset key. */
  preset: PresetSchema.optional(),
  /** Whether the writer can safely change the preset keys in this file. */
  presetEditable: z.boolean().optional(),
  /** `paseo-pinned: true`, which lists the command first in the Commands picker; omitted otherwise. */
  pinned: z.literal(true).optional(),
  /** Whether the writer can safely change `paseo-pinned` in this file. */
  pinnedEditable: z.boolean().optional(),
});
export type Command = z.infer<typeof CommandSchema>;

const ProblemSchema = z.object({
  fileName: z.string(),
  revision: z.string(),
  /** File name without `.md`; may not be a usable command name. */
  name: z.string(),
  error: z.string(),
  /** Whether the filename and directory entry permit deletion. */
  deletable: z.boolean().optional(),
});
export type Problem = z.infer<typeof ProblemSchema>;

export const SnapshotSchema = z.object({
  /** Readable files with a usable name. */
  commands: z.array(CommandSchema),
  /** Broken files and unusable names. */
  problems: z.array(ProblemSchema),
  /** The folder couldn't be read; commands and problems are empty. */
  error: z.string().optional(),
});
export type Snapshot = z.infer<typeof SnapshotSchema>;

export const watchCommands = defineSubscription({
  name: "commands.watch",
  input: z.object({}),
  event: SnapshotSchema,
});

export const getCommand = defineRpc({
  name: "commands.get",
  input: z.object({ name: NameSchema }),
  output: z.object({ command: CommandSchema.nullable() }),
});

const SaveInputSchema = z.object({
  name: NameSchema,
  previousName: NameSchema.optional(),
  revision: z.string().optional(),
  description: z.string(),
  /** Omit to keep the file's `argument-hint` as written; empty removes it. */
  argumentHint: z.string().optional(),
  template: z.string(),
  /** Omit to keep the file's preset keys as written; `null` removes them all. */
  preset: PresetValuesSchema.nullable().optional(),
});
export type SaveInput = z.infer<typeof SaveInputSchema>;

export const saveCommand = defineRpc({
  name: "commands.save",
  input: SaveInputSchema,
  output: z.object({ revision: z.string() }),
});

export const deleteCommand = defineRpc({
  name: "commands.delete",
  input: z.object({ fileName: FileNameSchema, revision: z.string() }),
  output: z.object({ ok: z.literal(true) }),
});

const SetPinnedInputSchema = z.object({
  name: NameSchema,
  revision: z.string(),
  pinned: z.boolean(),
});
export type SetPinnedInput = z.infer<typeof SetPinnedInputSchema>;

/** Sets or removes `paseo-pinned: true`, changing nothing else in the file. */
export const setPinnedCommand = defineRpc({
  name: "commands.set-pinned",
  input: SetPinnedInputSchema,
  output: z.object({ revision: z.string() }),
});

const ExampleResultSchema = z.object({
  name: z.string(),
  status: z.enum(["added", "exists", "failed"]),
  error: z.string().optional(),
});
export type ExampleResult = z.infer<typeof ExampleResultSchema>;

export const addExamples = defineRpc({
  name: "commands.add-examples",
  input: z.object({}),
  output: z.object({ results: z.array(ExampleResultSchema) }),
});

/** The preset to apply, or null when the command has none or it has errors. */
export function validPreset(command: Pick<Command, "preset">): PresetValues | null {
  const preset = command.preset;
  if (!preset || preset.errors.length > 0 || preset.values.provider === undefined) return null;
  return { ...preset.values, provider: preset.values.provider };
}

/** Whether two presets set the same fields to the same values. */
export function samePreset(
  a: Partial<Record<PresetField, string>> | null | undefined,
  b: Partial<Record<PresetField, string>> | null | undefined,
): boolean {
  return PRESET_FIELDS.every((field) => a?.[field] === b?.[field]);
}

/**
 * The values a preset sets, as Paseo names a model: `mock/ten-second-stream, mode approval-test,
 * thinking high`.
 */
export function presetSummary(values: Partial<Record<PresetField, string>>): string {
  const { provider, model, mode, thinking } = values;
  const parts: string[] = [];
  if (provider !== undefined) parts.push(model === undefined ? provider : `${provider}/${model}`);
  else if (model !== undefined) parts.push(`model ${model}`);
  if (mode !== undefined) parts.push(`mode ${mode}`);
  if (thinking !== undefined) parts.push(`thinking ${thinking}`);
  return parts.join(", ");
}

/** The warning for an unquoted `argument-hint: [file]`, which other YAML readers misread or reject. */
export const UNQUOTED_HINT_WARNING =
  "Quote the argument-hint so other tools (like OpenCode) can read this file";

/** Whitespace collapsed to single spaces and trimmed. */
export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** What autocomplete shows: whitespace collapsed, falling back to the name. */
export function displayDescription(name: string, description: string): string {
  return collapseWhitespace(description) || name;
}

const LABEL_PREVIEW_CHARS = 80;

/** Caps text for a label or hint, by code point so emoji and surrogate pairs aren't split. */
export function previewLabel(text: string): string {
  const chars = Array.from(text);
  return chars.length <= LABEL_PREVIEW_CHARS
    ? text
    : `${chars
        .slice(0, LABEL_PREVIEW_CHARS - 1)
        .join("")
        .trimEnd()}…`;
}
