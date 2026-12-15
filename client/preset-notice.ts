// The warning shown above a running agent's composer while its prompt invokes a command whose
// preset the agent doesn't match. Sending is never blocked: a typed `/cmd` runs with the agent's
// own settings unless the user applies the preset first.
import type { PluginComposer } from "@getpaseo/plugin/client";
import { validPreset, type Command, type PresetValues } from "../shared/commands";
import { presetMismatch, type PresetDifference, type ProviderCatalog } from "./preset";

export type PresetWarning =
  | { kind: "errors"; command: Command }
  | {
      kind: "mismatch";
      command: Command;
      preset: PresetValues;
      differences: readonly PresetDifference[];
    };

/** The catalog a warning still needs: none, one that is loading, or the loaded one. */
export type CatalogState = ProviderCatalog | "loading" | null;

/** An agent's settings as a composer reports them; a null provider means Paseo hasn't loaded it. */
export type AgentControls = Pick<
  PluginComposer["agent"],
  "provider" | "model" | "mode" | "thinking"
>;

/** `command`'s valid preset compared with a loaded `agent`, resolving `catalog`'s defaults. */
function compare(
  command: Command | null,
  agent: AgentControls | null,
  catalog: ProviderCatalog | null,
) {
  const preset = command ? validPreset(command) : null;
  if (!preset || !agent?.provider) return null;
  return { preset, ...presetMismatch(preset, { ...agent, provider: agent.provider }, catalog) };
}

/**
 * Whether `command` needs the host catalog to compare with `agent`: only a default (null) setting
 * does. Null when there's nothing to check.
 */
export function catalogNeeded(command: Command | null, agent: AgentControls | null): string | null {
  const known = compare(command, agent, null);
  return known?.unresolved.length ? known.preset.provider : null;
}

/**
 * What to warn about `command` in a composer whose agent runs with `agent`, or null when the agent
 * matches its preset (or it has none). Settings Paseo hasn't loaded yet aren't warned about. While
 * the catalog loads, only settings that already differ are reported; a default it can't confirm
 * is reported once it has loaded.
 */
export function presetWarning(
  command: Command | null,
  agent: AgentControls | null,
  catalog: CatalogState,
): PresetWarning | null {
  if (!command?.preset) return null;
  if (!validPreset(command)) return { kind: "errors", command };
  const compared = compare(command, agent, catalog === "loading" ? null : catalog);
  if (!compared) return null;
  const { preset, mismatches, unresolved } = compared;
  const differences = [
    ...mismatches,
    ...(catalog === "loading" ? [] : unresolved.map((field) => ({ field, actual: null }))),
  ];
  return differences.length ? { kind: "mismatch", command, preset, differences } : null;
}

/** The agent's side of a difference; null when its default couldn't be confirmed. */
export const agentValue = (actual: string | null): string => actual ?? "default (unknown)";

/** `thinking low (agent: high), mode plan (agent: default (unknown))`. */
export function describeDifferences(
  preset: PresetValues,
  differences: readonly PresetDifference[],
): string {
  return differences
    .map(({ field, actual }) => `${field} ${preset[field]} (agent: ${agentValue(actual)})`)
    .join(", ");
}

/** Whether any difference is confirmed, not just a default Paseo couldn't verify. */
export const hasConfirmedDifference = (differences: readonly PresetDifference[]) =>
  differences.some(({ actual }) => actual !== null);

export function warningLabel(warning: PresetWarning): string {
  if (warning.kind === "errors") return "Preset has errors";
  return hasConfirmedDifference(warning.differences) ? "Preset differs" : "Preset unverified";
}

/** What is wrong with the warning's preset, after a lead-in sentence. */
function presetProblem(warning: PresetWarning): string {
  if (warning.kind === "errors") return "Its preset has errors.";
  const problem = hasConfirmedDifference(warning.differences)
    ? "Its preset differs"
    : "Couldn't verify the agent's defaults";
  return `${problem}: ${describeDifferences(warning.preset, warning.differences)}.`;
}

/** The warning's one-line summary: the pill's accessible label and tooltip. */
export const warningSummary = (warning: PresetWarning): string =>
  `/${warning.command.name} will use this agent's settings. ${presetProblem(warning)}`;

/** A dismissal covers the fields shown, not differences discovered as defaults load. */
export function warningKey(warning: PresetWarning, agent: AgentControls | null): string {
  const { name, revision } = warning.command;
  return JSON.stringify([
    name,
    revision,
    agent?.provider,
    agent?.model,
    agent?.mode,
    agent?.thinking,
    warning.kind === "mismatch" ? warning.differences.map(({ field }) => field).sort() : null,
  ]);
}

/** The toast after a typed command ran with the agent's settings instead of its preset. */
export const sentSummary = (warning: PresetWarning): string =>
  `/${warning.command.name} ran with this agent's settings. ${presetProblem(warning)}`;

/** A typed command with a preset that was sent, as the registrar read it for that send. */
export interface PresetSend {
  hostId: string;
  agentId: string;
  /** The file that was expanded and sent, with its preset and revision. */
  command: Command;
  /** The agent's settings when it was submitted. */
  agent: AgentControls;
  /** The agent's working directory, for resolving its default settings. */
  cwd: string;
}

/** Listeners return true when they handled a send; later ones don't see it. */
export interface PresetSends {
  emit(send: PresetSend): void;
  subscribe(listener: (send: PresetSend) => boolean): () => void;
}

export function createPresetSends(): PresetSends {
  const listeners = new Set<(send: PresetSend) => boolean>();
  return {
    // Never throws: it runs after a successful send, which must not be reported as failed.
    emit(send) {
      for (const listener of listeners) {
        try {
          if (listener(send)) return;
        } catch (error) {
          console.warn(`[slash-commands] couldn't report /${send.command.name}'s preset:`, error);
        }
      }
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
