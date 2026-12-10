import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentType,
} from "react";
import {
  useActionHandler,
  useComposer,
  type PluginComposer,
  type PluginComposerItemProps,
} from "@getpaseo/plugin/client";
import { Action, useToast } from "@getpaseo/plugin/client/ui";
import { expand } from "../shared/template";
import { CommandPickerModal } from "./command-picker-modal";
import { requireCommand, runnableCommands, type CommandStore } from "./command-store";
import { expandPrompt, parseInvocation } from "./composer";
import { PICKER_ACTION } from "./picker";
import { errorText } from "./settings/names";

type ActiveComposer = { scope: object; composer: PluginComposer };
type CurrentComposer = ActiveComposer & { enabled: boolean };
/** `settled` turns true once text typed before opening has reached the composer snapshot. */
type OpenedPicker = ActiveComposer & { settled: boolean };

/**
 * The Commands button and slash command picker for drafts, the New workspace screen, and existing
 * agent composers, shown whenever the store is ready, including an empty catalog (the picker then
 * only offers Manage commands). The button must render: Paseo only activates plugin composer items
 * (and so the picker's action handler) while the plugin toolbar slot has a non-zero width.
 * `openSettings` opens the plugin's settings screen and throws if Paseo can't.
 */
export function createComposerItem(
  store: CommandStore,
  openSettings: () => void,
): ComponentType<PluginComposerItemProps> {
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
    const enabled = state.status === "ready";
    const scope = useMemo(() => ({}), [composer.context, host.id]);
    const active = useRef<CurrentComposer | null>(null);
    const [opened, setOpened] = useState<OpenedPicker | null>(null);
    useLayoutEffect(() => {
      active.current = { scope, composer, enabled };
      return () => {
        active.current = null;
      };
    }, [scope, composer, enabled]);
    // Late events (a press from a previous render, after the store became unavailable or the scope
    // changed) do nothing.
    const openPicker = () => {
      const current = active.current;
      if (current?.scope !== scope || !current.enabled) return false;
      const entry: OpenedPicker = {
        scope: current.scope,
        composer: current.composer,
        settled: false,
      };
      setOpened(entry);
      // Focus is in the picker from here on, so a composer change before this fires is the late
      // publication of text typed just before opening; adopt it as the composer that opened the picker.
      afterTypingPublishes(() =>
        setOpened((prev) => {
          if (prev !== entry) return prev;
          const latest = active.current;
          return {
            ...entry,
            composer: latest?.scope === entry.scope ? latest.composer : entry.composer,
            settled: true,
          };
        }),
      );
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
      const text =
        args === undefined
          ? expandPrompt(command, target.prompt, onlyIfInvoked)
          : expand(command.name, command.template, args);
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
            theme={theme}
            commands={commands}
            catalogEmpty={
              state.snapshot.commands.length === 0 && state.snapshot.problems.length === 0
            }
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
              if (opened.settled && !unchangedSince(opened.composer, current.composer)) {
                // Keep the picker and its query open against the new composer, so picking again inserts.
                toast.show(
                  "Nothing was inserted because the composer changed. Pick again to insert.",
                  {
                    variant: "warning",
                  },
                );
                setOpened((prev) =>
                  prev === opened
                    ? { scope: current.scope, composer: current.composer, settled: true }
                    : prev,
                );
                return;
              }
              close();
              void apply(name, false, args).catch((error: unknown) =>
                toast.error(errorText(error)),
              );
            }}
            onManageCommands={() => {
              if (active.current?.scope !== scope) return;
              try {
                openSettings();
              } catch (error) {
                toast.error(errorText(error));
                return;
              }
              // Not focusing the composer: for an agent, that reopens its tab and undoes the navigation.
              close();
            }}
          />
        ) : null}
      </>
    );
  };
}

/**
 * Runs `callback` once text typed into a draft or New workspace composer has reached its snapshot.
 * On web, Paseo publishes typed text after the next paint (an animation frame, then a timeout), so
 * a shortcut pressed right after typing opens the picker with the previous prompt. The extra timeout
 * runs after Paseo's, whose store update React has committed by then.
 */
function afterTypingPublishes(callback: () => void): void {
  const later = () => setTimeout(() => setTimeout(callback, 0), 0);
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(later);
  else later();
}

/**
 * Whether a modal pick may still expand into the composer that opened the picker. The SDK has no
 * stable composer id, and Paseo hands out a new snapshot on re-renders unrelated to the prompt:
 * the agent's model, mode, options, or metadata, the command catalog (names and descriptions), and
 * for drafts and New workspace also window-width breakpoints and post-load settling.
 *
 * Each mounted composer item stays pinned to one composer: workspace tabs are keyed by id and only
 * retargeted across contexts (draft to agent and back), New workspace is keyed by its draft, and
 * `scope` resets on a context or host change. So only a prompt edit cancels the pick. Such an edit
 * can still arrive while the picker is open, e.g. from another browser tab sharing the draft. If
 * Paseo ever retargets a mounted composer to another draft, switch to an SDK composer id.
 */
function unchangedSince(opener: PluginComposer, current: PluginComposer): boolean {
  return opener.prompt === current.prompt;
}
