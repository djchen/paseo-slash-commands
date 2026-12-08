import { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType } from "react";
import { useActionHandler, useComposer, type PluginComposer, type PluginComposerItemProps } from "@getpaseo/plugin/client";
import { Action, useToast } from "@getpaseo/plugin/client/ui";
import { expand } from "../shared/template";
import { CommandPickerModal } from "./command-picker-modal";
import { requireCommand, runnableCommands, type CommandStore } from "./command-store";
import { expandPrompt, parseInvocation } from "./composer";
import { PICKER_ACTION } from "./picker";
import { errorText } from "./settings/names";

type ActiveComposer = { scope: object; composer: PluginComposer };
type CurrentComposer = ActiveComposer & { enabled: boolean };

/**
 * The Commands button and slash command picker for drafts, the New workspace screen, and existing
 * agent composers, shown whenever runnable commands are loaded. The button must render: Paseo only
 * activates plugin composer items (and so the picker's action handler) while the plugin toolbar
 * slot has a non-zero width.
 */
export function createComposerItem(store: CommandStore): ComponentType<PluginComposerItemProps> {
  return function SlashCommandPicker({ host, theme }) {
    const composer = useComposer();
    const toast = useToast();
    const state = useSyncExternalStore(store.listen, store.getState, store.getState);
    const isAgent = composer.context === "agent";
    const commands = useMemo(
      () =>
        state.status === "ready"
          ? runnableCommands(state.snapshot).sort((a, b) => a.name.localeCompare(b.name))
          : [],
      [state],
    );
    const enabled = commands.length > 0;
    const scope = useMemo(() => ({}), [composer.context, host.id]);
    const active = useRef<CurrentComposer | null>(null);
    const [opened, setOpened] = useState<ActiveComposer | null>(null);
    useLayoutEffect(() => {
      active.current = { scope, composer, enabled };
      return () => {
        active.current = null;
      };
    }, [scope, composer, enabled]);
    // Late events (a press from a previous render, after the catalog emptied or the scope changed)
    // do nothing.
    const openPicker = () => {
      const current = active.current;
      if (current?.scope !== scope || !current.enabled) return false;
      setOpened({ scope: current.scope, composer: current.composer });
      return true;
    };
    useActionHandler(
      PICKER_ACTION,
      // An obsolete scope leaves the action to another handler (or nothing) rather than taking it.
      () => (openPicker() ? undefined : { handled: false }),
      { enabled },
    );
    if (opened && (opened.scope !== scope || !enabled)) setOpened(null);
    if (!enabled) return null;

    // Expand synchronously from the watched store snapshot rather than calling commands.get:
    // the snapshot already carries each command's template, and avoiding an RPC round-trip
    // prevents newer typing or draft switches from racing with expansion. Errors propagate on
    // purpose: Paseo reports a rejected Action handler promise (Expand /name) to the user.
    //
    // `args` comes from the picker's arguments mode and is used as typed; going through
    // `expandPrompt` could reinterpret arguments that start with `/name`.
    const apply = async (name: string, onlyIfInvoked: boolean, args?: string) => {
      const current = active.current;
      if (!current || current.scope !== scope) return;
      const target = current.composer;
      const command = requireCommand(store, name);
      const text = args === undefined ? expandPrompt(command, target.prompt, onlyIfInvoked) : expand(command.name, command.template, args);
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
        <Action
          title="Commands"
          icon="SquareSlash"
          onPress={() => {
            openPicker();
          }}
        />
        {opened ? (
          <CommandPickerModal
            open
            theme={theme}
            commands={commands}
            message={composer.prompt}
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
            onPick={(name, args) => {
              const current = active.current;
              if (!current || current.scope !== scope || opened.scope !== current.scope) return;
              if (!unchangedSince(opened.composer, current.composer)) {
                // Keep the picker and its query open against the new composer, so picking again inserts.
                toast.show("Nothing was inserted because the composer changed. Pick again to insert.", {
                  variant: "warning",
                });
                setOpened((prev) => (prev === opened ? { scope: current.scope, composer: current.composer } : prev));
                return;
              }
              close();
              void apply(name, false, args).catch((error: unknown) => toast.error(errorText(error)));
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
