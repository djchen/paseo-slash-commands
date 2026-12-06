import { useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ComponentType } from "react";
import { useComposer, useSettings, type PluginComposer, type PluginComposerItemProps } from "@getpaseo/plugin/client";
import { Action, Select } from "@getpaseo/plugin/client/ui";
import { displayDescription } from "../shared/commands";
import { composerSettings } from "../shared/settings";
import { requireCommand, runnableCommands, type CommandStore } from "./command-store";
import { expandPrompt, parseInvocation } from "./composer";

/**
 * Commands picker for drafts, the New workspace screen, and (when enabled in settings) existing
 * agent composers. In existing agents, only the Commands picker is shown so users can expand a
 * template into the composer without duplicating typed `/name` submission.
 */
export function createComposerItem(store: CommandStore): ComponentType<PluginComposerItemProps> {
  return function SlashCommandPicker({ host }) {
    const composer = useComposer();
    const settings = useSettings(composerSettings);
    const state = useSyncExternalStore(store.listen, store.getState, store.getState);
    const isAgent = composer.context === "agent";
    const enabledForContext = !isAgent || (settings.status === "ready" && settings.values.alwaysShowPicker);
    const commands = useMemo(
      () =>
        state.status === "ready"
          ? runnableCommands(state.snapshot).sort((a, b) => a.name.localeCompare(b.name))
          : [],
      [state],
    );
    const options = useMemo(
      () =>
        commands.map(({ name, description }) => ({
          value: name,
          label: `/${name}`,
          description: displayDescription(name, description),
        })),
      [commands],
    );
    const scope = useMemo(() => ({}), [composer.context, host.id, enabledForContext]);
    const active = useRef<{ scope: object; composer: PluginComposer } | null>(null);
    useLayoutEffect(() => {
      active.current = enabledForContext ? { scope, composer } : null;
      return () => {
        active.current = null;
      };
    }, [scope, composer, enabledForContext]);
    if (!enabledForContext || commands.length === 0) return null;

    // Expand synchronously from the watched store snapshot rather than calling commands.get:
    // the snapshot already carries each command's template, and avoiding an RPC round-trip
    // prevents newer typing or draft switches from racing with expansion. Errors propagate on
    // purpose: Paseo reports a rejected Select/Action handler promise to the user.
    const apply = async (name: string, onlyIfInvoked: boolean) => {
      const current = active.current;
      if (!current || current.scope !== scope) return;
      const command = requireCommand(store, name);
      const text = expandPrompt(command, current.composer.prompt, onlyIfInvoked);
      if (text === null) return;
      current.composer.setPrompt(text);
      // The prompt is already replaced; a composer that can't take focus isn't an error.
      await current.composer.focus({ selection: { start: text.length, end: text.length } }).catch(() => {});
    };

    const invoked = isAgent ? null : parseInvocation(composer.prompt, commands);
    return (
      <>
        {invoked ? (
          <Action
            title={`Expand /${invoked.command.name}`}
            icon="WandSparkles"
            onPress={() => apply(invoked.command.name, true)}
          />
        ) : null}
        <Select
          title="Commands"
          icon="SquareSlash"
          value={invoked?.command.name ?? ""}
          options={options}
          onValueChange={({ value }) => apply(value, false)}
        />
      </>
    );
  };
}
