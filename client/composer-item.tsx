import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import { useActionHandler, useComposer, useSettings, type PluginComposer, type PluginComposerItemProps } from "@getpaseo/plugin/client";
import { Action, Select, useToast } from "@getpaseo/plugin/client/ui";
import { displayDescription } from "../shared/commands";
import { composerSettings } from "../shared/settings";
import { CommandPickerModal } from "./command-picker-modal";
import { requireCommand, runnableCommands, type CommandStore } from "./command-store";
import { expandPrompt, parseInvocation } from "./composer";
import { PICKER_ACTION } from "./picker";
import { errorText } from "./settings/names";

type ActiveComposer = { scope: object; composer: PluginComposer };

/**
 * Commands picker for drafts, the New workspace screen, and (when enabled in settings) existing
 * agent composers. In existing agents, only the Commands picker is shown so users can expand a
 * template into the composer without duplicating typed `/name` submission.
 */
export function createComposerItem(store: CommandStore): ComponentType<PluginComposerItemProps> {
  return function SlashCommandPicker({ host, theme }) {
    const composer = useComposer();
    const settings = useSettings(composerSettings);
    const toast = useToast();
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
    const active = useRef<ActiveComposer | null>(null);
    const [opened, setOpened] = useState<ActiveComposer | null>(null);
    const pickerEnabled = enabledForContext && commands.length > 0;
    useLayoutEffect(() => {
      active.current = enabledForContext ? { scope, composer } : null;
      return () => {
        active.current = null;
      };
    }, [scope, composer, enabledForContext]);
    useActionHandler(
      PICKER_ACTION,
      () => {
        const current = active.current;
        // An obsolete scope leaves the action to another handler (or nothing) rather than taking it.
        if (current?.scope !== scope) return { handled: false };
        setOpened(current);
      },
      { enabled: pickerEnabled },
    );
    if (opened && (opened.scope !== scope || !pickerEnabled)) setOpened(null);
    if (!pickerEnabled) return null;

    // Expand synchronously from the watched store snapshot rather than calling commands.get:
    // the snapshot already carries each command's template, and avoiding an RPC round-trip
    // prevents newer typing or draft switches from racing with expansion. Errors propagate on
    // purpose: Paseo reports a rejected Select/Action handler promise to the user.
    //
    // A modal pick passes the composer snapshot that opened the picker; see `unchangedSince`.
    const apply = async (name: string, onlyIfInvoked: boolean, opener?: ActiveComposer) => {
      const current = active.current;
      if (!current || current.scope !== scope || (opener && opener.scope !== current.scope)) return;
      if (opener && !unchangedSince(opener.composer, current.composer)) {
        toast.show("The composer changed while the command picker was open. Reopen the picker to insert a command.", {
          variant: "warning",
        });
        return;
      }
      const target = current.composer;
      const command = requireCommand(store, name);
      const text = expandPrompt(command, target.prompt, onlyIfInvoked);
      if (text === null) return;
      target.setPrompt(text);
      // The prompt is already replaced; a composer that can't take focus isn't an error.
      await target.focus({ selection: { start: text.length, end: text.length } }).catch(() => {});
    };

    const close = () => setOpened((current) => (current === opened ? null : current));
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
        {opened ? (
          <CommandPickerModal
            open
            theme={theme}
            commands={commands}
            onOpenChange={(open, { restoreFocus }) => {
              if (open) return;
              close();
              // Paseo restores focus to whatever had it when the picker opened, but when the
              // Command Center opened it, that input is gone; send focus back to the composer.
              // Not when Paseo closed the picker by hiding its panel: focusing an agent's composer
              // reopens its tab, undoing the user's navigation.
              if (!restoreFocus) return;
              const current = active.current;
              if (current?.scope === scope) void current.composer.focus().catch(() => {});
            }}
            onPick={(name) => {
              close();
              void apply(name, false, opened).catch((error: unknown) => toast.error(errorText(error)));
            }}
          />
        ) : null}
      </>
    );
  };
}

/**
 * Whether a modal pick may still expand into the composer that opened the picker. The SDK has no
 * stable composer id, and Paseo hands out a new snapshot whenever anything in it changes: the
 * prompt, the agent's model, mode, options, or metadata, or the command catalog (names and
 * descriptions; template-only edits keep the snapshot, and the pick uses the latest template).
 *
 * Paseo mounts an agent's composer items under that agent's tab, so an unchanged scope already
 * pins the agent, and only a prompt edit should cancel the pick there; otherwise a running agent's
 * metadata updates would keep cancelling it. Drafts and New workspace keep the strict check: two
 * drafts can share a prompt, often an empty one.
 */
function unchangedSince(opener: PluginComposer, current: PluginComposer): boolean {
  if (opener === current) return true;
  return opener.context === "agent" && current.context === "agent" && opener.prompt === current.prompt;
}
