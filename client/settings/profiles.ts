// Agent profiles from the daemon config, as presets the editor can copy once. `config.get()` returns
// the whole daemon config, including provider env and keys: only `agentProfiles` is read, the rest
// is dropped as soon as the read settles, and neither the result nor its errors are ever logged.
import { PRESET_ID, collapseWhitespace, presetSummary } from "../../shared/commands";
import { withTimeout, type HostClient } from "../preset";
import type { PresetDraft } from "./preset-model";

const PROFILES_TIMEOUT_MS = 10_000;

/** A profile mapped to preset values, with what can't be copied. */
export interface ProfilePreset {
  /** Unique within one read, for list keys. */
  key: string;
  name: string;
  values: PresetDraft & { provider: string };
  /** `presetSummary` of the values. */
  summary: string;
  /** What the preset leaves out, e.g. a system prompt or a thinking level without a model. */
  notes: string[];
}

export type ProfilesResult = { status: "ready"; profiles: ProfilePreset[] } | { status: "error" };

const asId = (value: unknown): string | undefined =>
  typeof value === "string" && PRESET_ID.test(value) ? value : undefined;

/** Set to something, as opposed to missing or empty. */
const given = (value: unknown): boolean => value !== undefined && value !== null && value !== "";

const nonEmpty = (value: unknown): boolean =>
  typeof value === "object" && value !== null && Object.keys(value).length > 0;

/** `a`, `a and b`, `a, b and c` */
function joinList(items: readonly string[]): string {
  if (items.length < 2) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/** What a profile sets that the preset leaves out. `kept` holds the valid IDs. */
function droppedNotes(
  fields: Record<string, unknown>,
  kept: { model?: string; mode?: string; thinking?: string },
): string[] {
  const notes: string[] = [];
  // Invalid IDs aren't echoed: they may hold control characters or run long.
  const invalidModel = given(fields.model) && !kept.model;
  if (invalidModel) notes.push("Its model isn't copied: the ID isn't valid.");
  if (given(fields.modeId) && !kept.mode) notes.push("Its mode isn't copied: the ID isn't valid.");
  if (given(fields.thinkingOptionId) && !kept.thinking)
    notes.push("Its thinking level isn't copied: the ID isn't valid.");
  else if (kept.thinking && !kept.model)
    notes.push(
      invalidModel
        ? `Thinking ${kept.thinking} isn't copied, since it depends on the model.`
        : `Thinking ${kept.thinking} isn't copied: a preset needs a model to set thinking.`,
    );
  const extras: string[] = [];
  if (typeof fields.systemPrompt === "string" && fields.systemPrompt.trim())
    extras.push("system prompt");
  if (nonEmpty(fields.options)) extras.push("options");
  if (nonEmpty(fields.featureValues)) extras.push("feature values");
  if (extras.length > 0)
    notes.push(
      `Its ${joinList(extras)} ${extras.join() === "system prompt" ? "isn't" : "aren't"} copied.`,
    );
  return notes;
}

/**
 * Maps the config's `agentProfiles` (loose objects) to presets, skipping profiles without a usable
 * provider ID. Invalid model, mode and thinking IDs are dropped with a note; thinking needs a
 * model, so without a valid one it's dropped too. IDs the host doesn't list are kept: the editor flags them.
 */
export function profilePresets(profiles: unknown): ProfilePreset[] {
  if (!Array.isArray(profiles)) return [];
  const result: ProfilePreset[] = [];
  profiles.forEach((profile: unknown, index) => {
    if (typeof profile !== "object" || profile === null) return;
    const fields = profile as Record<string, unknown>;
    const provider = asId(fields.provider);
    if (!provider) return;
    const model = asId(fields.model);
    const mode = asId(fields.modeId);
    const thinking = asId(fields.thinkingOptionId);
    const values = {
      provider,
      ...(model ? { model } : {}),
      ...(mode ? { mode } : {}),
      ...(model && thinking ? { thinking } : {}),
    };
    const notes = droppedNotes(fields, { model, mode, thinking });
    const name =
      (typeof fields.name === "string" && collapseWhitespace(fields.name)) ||
      (typeof fields.id === "string" && collapseWhitespace(fields.id)) ||
      provider;
    result.push({ key: String(index), name, values, summary: presetSummary(values), notes });
  });
  return result;
}

/**
 * Reads the host's agent profiles. A missing `config.get`, a rejection or a timeout is an error
 * with no detail: the raw error could carry config values.
 */
export async function readAgentProfiles(api: HostClient): Promise<ProfilesResult> {
  try {
    const profiles = await withTimeout(
      api.config.get().then((read) => profilePresets(read.config.agentProfiles)),
      PROFILES_TIMEOUT_MS,
      "the host didn't respond in time",
    );
    return { status: "ready", profiles };
  } catch {
    return { status: "error" };
  }
}
