import type { PluginClientContext, PluginSurfaceProps } from "@getpaseo/plugin/client";
import { createCommandStore } from "./client/command-store";
import { createRegistrar } from "./client/register";
import { SlashCommandsSettings } from "./client/settings/command-list";

export default function contribute(client: PluginClientContext) {
  const store = createCommandStore(client);
  const registrar = createRegistrar(client);
  const sync = () => {
    const state = store.getState();
    if (state.status === "ready") registrar.apply(state.snapshot);
  };
  const stopListening = store.listen(sync);
  sync();

  function Settings(props: PluginSurfaceProps) {
    return <SlashCommandsSettings {...props} store={store} />;
  }
  const removeSettings = client.addSettingsScreen({
    id: "commands",
    title: "Slash Commands",
    icon: "SquareSlash",
    Component: Settings,
  });

  return () => {
    stopListening();
    store.dispose();
    registrar.dispose();
    void removeSettings();
  };
}
