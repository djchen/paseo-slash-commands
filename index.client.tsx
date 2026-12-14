import type { PluginClientContext, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { createAgentCatalogs } from "./client/agent-catalog";
import { createCommandStore } from "./client/command-store";
import { createComposerItem } from "./client/composer-item";
import { PICKER_ACTION } from "./client/picker";
import { createPresetNoticePill } from "./client/preset-notice-pill";
import { createPresetSends } from "./client/preset-notice";
import { createRegistrar } from "./client/register";
import { SlashCommandsSettings } from "./client/settings/command-list";

const SETTINGS_SCREEN_ID = "commands";

export default function contribute(client: PluginClientContext) {
  const store = createCommandStore(client);
  const agentCatalogs = createAgentCatalogs();
  const presetSends = createPresetSends();
  const removeAgentCommands = createRegistrar(client, store, presetSends.emit);
  const removePickerAction = client.addAction({
    id: PICKER_ACTION,
    title: "Insert slash command",
    icon: "SquareSlash",
    context: "global",
  });
  const removePickerKeybinding = client.addKeybinding({
    action: PICKER_ACTION,
    combo: "Mod+Alt+/",
  });
  const removePickerCommandCenterItem = client.addCommandCenterItem({
    id: "insert-command",
    action: PICKER_ACTION,
    keywords: ["slash", "command", "prompt", "template", "arguments"],
  });

  function Settings(props: PluginSurfaceProps) {
    return <SlashCommandsSettings {...props} store={store} />;
  }
  const removeComposerItem = client.addComposerItem({
    id: "command-picker",
    Component: createComposerItem(store, agentCatalogs, () =>
      client.openSettings(SETTINGS_SCREEN_ID),
    ),
  });

  const removeNoticePill = client.addComposerPillItem({
    id: "preset-notice",
    title: "Preset not used",
    Component: createPresetNoticePill(store, presetSends, agentCatalogs, client, () =>
      client.openSettings(SETTINGS_SCREEN_ID),
    ),
  });

  const removeSettings = client.addSettingsScreen({
    id: SETTINGS_SCREEN_ID,
    title: "Slash Commands",
    icon: "SquareSlash",
    Component: Settings,
  });

  return () => {
    removeAgentCommands();
    store.dispose();
    void removeNoticePill();
    void removeComposerItem();
    void removeSettings();
    void removePickerCommandCenterItem();
    void removePickerKeybinding();
    void removePickerAction();
  };
}
