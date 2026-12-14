import type { PluginClientContext } from "@getpaseo/plugin/client";
import { describe, expect, it, vi } from "vitest";
import { createComposerItem } from "./client/composer-item";
import { createPresetNoticePill } from "./client/preset-notice-pill";
import contribute from "./index.client";

vi.mock("@getpaseo/plugin/client", () => ({ getPaseoClient: vi.fn() }));
vi.mock("./client/command-store", () => ({ createCommandStore: () => ({ dispose: vi.fn() }) }));
vi.mock("./client/composer-item", () => ({ createComposerItem: vi.fn(() => () => null) }));
vi.mock("./client/preset-notice-pill", () => ({ createPresetNoticePill: vi.fn(() => () => null) }));
vi.mock("./client/register", () => ({ createRegistrar: () => vi.fn() }));
vi.mock("./client/settings/command-list", () => ({ SlashCommandsSettings: () => null }));

describe("index.client", () => {
  it("registers the picker action before its keybinding and Command Center row, and removes all three", () => {
    const calls: string[] = [];
    const cleanups: string[] = [];
    const add = (name: string) =>
      vi.fn((_contribution: unknown) => {
        calls.push(name);
        return () => {
          cleanups.push(name);
        };
      });
    const client = {
      addAction: add("action"),
      addKeybinding: add("keybinding"),
      addCommandCenterItem: add("commandCenter"),
      addComposerItem: add("composerItem"),
      addComposerPillItem: add("composerPillItem"),
      addSettingsScreen: add("settings"),
    };

    const dispose = contribute(client as unknown as PluginClientContext);

    expect(client.addAction).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        id: "picker.open",
        title: "Insert slash command",
        context: "global",
      }),
    );
    expect(client.addAction.mock.calls[0]![0]).not.toHaveProperty("run");
    expect(client.addKeybinding).toHaveBeenCalledExactlyOnceWith({
      action: "picker.open",
      combo: "Mod+Alt+/",
    });
    expect(client.addCommandCenterItem).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: "insert-command", action: "picker.open" }),
    );
    expect(calls.indexOf("action")).toBeLessThan(calls.indexOf("keybinding"));
    expect(calls.indexOf("action")).toBeLessThan(calls.indexOf("commandCenter"));

    dispose();
    expect(cleanups).toEqual(
      expect.arrayContaining(["action", "keybinding", "commandCenter", "composerPillItem"]),
    );
  });

  it("opens the registered settings screen from the composer item and the preset notice", () => {
    const client = {
      addAction: vi.fn(() => () => {}),
      addKeybinding: vi.fn(() => () => {}),
      addCommandCenterItem: vi.fn(() => () => {}),
      addComposerItem: vi.fn(() => () => {}),
      addComposerPillItem: vi.fn(() => () => {}),
      addSettingsScreen: vi.fn((_screen: { id: string }) => () => {}),
      openSettings: vi.fn(),
    };
    vi.mocked(createComposerItem).mockClear();
    vi.mocked(createPresetNoticePill).mockClear();

    contribute(client as unknown as PluginClientContext);

    const { id } = client.addSettingsScreen.mock.calls[0]![0];
    expect(id).toBe("commands");
    const [, composerCatalogs, composerOpenSettings] = vi.mocked(createComposerItem).mock.calls[0]!;
    const [, , pillCatalogs, pillClient, pillOpenSettings] =
      vi.mocked(createPresetNoticePill).mock.calls[0]!;
    expect(pillCatalogs).toBe(composerCatalogs);
    expect(pillClient).toBe(client);
    for (const openSettings of [composerOpenSettings, pillOpenSettings]) {
      client.openSettings.mockClear();
      openSettings();
      expect(client.openSettings).toHaveBeenCalledExactlyOnceWith(id);
    }
  });
});
