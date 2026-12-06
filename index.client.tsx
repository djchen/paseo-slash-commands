import type { PluginClientContext, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { createCommandStore } from "./client/command-store";
import { createComposerItem } from "./client/composer-item";
import { createRegistrar } from "./client/register";
import { SlashCommandsSettings } from "./client/settings/command-list";

export default function contribute(client: PluginClientContext) {
  const store = createCommandStore(client);
  const removeAgentCommands = createRegistrar(client, store);

  function Settings(props: PluginSurfaceProps) {
    return <SlashCommandsSettings {...props} store={store} />;
  }
  const removeComposerItem = client.addComposerItem({
    id: "command-picker",
    Component: createComposerItem(store),
  });

  const removeSettings = client.addSettingsScreen({
    id: "commands",
    title: "Slash Commands",
    icon: "SquareSlash",
    Component: Settings,
  });

  return () => {
    removeAgentCommands();
    store.dispose();
    void removeComposerItem();
    void removeSettings();
  };
}
