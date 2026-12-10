import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

/** Paseo's slash command name rule (`evaluate.ts` CONTRIBUTION_ID). */
export const COMMAND_NAME = /^[a-z][a-z0-9-]*$/;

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

export const CommandSchema = z.object({
  name: z.string(),
  fileName: z.string(),
  revision: z.string(),
  /** As written in the header; empty when missing. */
  description: z.string(),
  /** Whether the writer can safely change the description in this file. */
  descriptionEditable: z.boolean().optional(),
  /** The template, trimmed. */
  template: z.string(),
  warnings: z.array(z.string()),
});
export type Command = z.infer<typeof CommandSchema>;

export const ProblemSchema = z.object({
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

export const SaveInputSchema = z.object({
  name: NameSchema,
  previousName: NameSchema.optional(),
  revision: z.string().optional(),
  description: z.string(),
  template: z.string(),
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

export const ExampleResultSchema = z.object({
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

/** Whitespace collapsed to single spaces and trimmed. */
export function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** What autocomplete shows: whitespace collapsed, falling back to the name. */
export function displayDescription(name: string, description: string): string {
  return collapseWhitespace(description) || name;
}

const LABEL_PREVIEW_CHARS = 80;

/** Caps text for a spoken label, by code point so emoji and surrogate pairs aren't split. */
export function previewLabel(text: string): string {
  const chars = Array.from(text);
  return chars.length <= LABEL_PREVIEW_CHARS
    ? text
    : `${chars
        .slice(0, LABEL_PREVIEW_CHARS - 1)
        .join("")
        .trimEnd()}…`;
}
