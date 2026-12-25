// The warning shown above a running agent's composer while its prompt invokes a command whose
// preset the agent doesn't match. Sending is never blocked: a typed `/cmd` runs with the agent's
// own settings unless the user applies the preset first.
import type { PluginComposer } from "@getpaseo/plugin/client";
import { validPreset, type Command, type PresetValues } from "../shared/commands";
import { presetDifferences, type PresetDifference } from "./preset";

export type PresetWarning =
  | { kind: "errors"; command: Command }
  | {
      kind: "mismatch";
      command: Command;
      preset: PresetValues;
      differences: readonly PresetDifference[];
    };

/** An agent's settings as a composer reports them; a null provider means Paseo hasn't loaded it. */
export type AgentControls = Pick<
  PluginComposer["agent"],
  "provider" | "model" | "mode" | "thinking"
>;

/**
 * What to warn about `command` in a composer whose agent runs with `agent`, or null when the agent
 * matches its preset (or it has none). An agent Paseo hasn't loaded isn't warned about. A default
 * it can't confirm is, even while Paseo is still loading it: the command would run with it.
 */
export function presetWarning(
  command: Command | null,
  agent: AgentControls | null,
): PresetWarning | null {
  if (!command?.preset) return null;
  const preset = validPreset(command);
  if (!preset) return { kind: "errors", command };
  if (!agent?.provider) return null;
  const differences = presetDifferences(preset, { ...agent, provider: agent.provider });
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
