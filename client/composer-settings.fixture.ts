import type { SettingsState } from "@getpaseo/plugin/client";
import { vi } from "vitest";
import type { composerSettings } from "../shared/settings";

export type ComposerSettingsState = SettingsState<typeof composerSettings.schema>;

type Overrides = Partial<Pick<ComposerSettingsState, "saving" | "saveError" | "save" | "reset" | "reload">> & (
  | { status?: "ready"; values?: { alwaysShowPicker: boolean }; revision?: string }
  | { status: "loading" }
  | { status: "error"; error: string }
  | { status: "invalid"; error: string; revision: string }
);

export function makeSettings(overrides: Overrides = {}): ComposerSettingsState {
  const actions = {
    saving: overrides.saving ?? false,
    saveError: overrides.saveError ?? null,
    save: overrides.save ?? vi.fn(async () => true),
    reset: overrides.reset ?? vi.fn(async () => true),
    reload: overrides.reload ?? vi.fn(async () => {}),
  };
  if (overrides.status === "loading") return { status: "loading", ...actions };
  if (overrides.status === "error") return { status: "error", error: overrides.error, ...actions };
  if (overrides.status === "invalid") return { ...overrides, ...actions };
  return {
    status: "ready",
    values: overrides.values ?? { alwaysShowPicker: false },
    revision: overrides.revision ?? "s1",
    ...actions,
  };
}
