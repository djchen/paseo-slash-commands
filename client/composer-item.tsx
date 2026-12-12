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
  usePaseo,
  type PluginComposer,
  type PluginComposerItemProps,
} from "@getpaseo/plugin/client";
import { Action, useToast } from "@getpaseo/plugin/client/ui";
import { presetSummary, validPreset, type Command } from "../shared/commands";
import { expand } from "../shared/template";
import { CommandPickerModal } from "./command-picker-modal";
import { requireCommand, runnableCommands, type CommandStore } from "./command-store";
import { expandPrompt, parseInvocation } from "./composer";
import { PICKER_ACTION } from "./picker";
import {
  OwnershipLost,
  applyPreset,
  disposeHostClient,
  loadHostCatalog,
  openHostClient,
  presetMismatch,
} from "./preset";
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
    const paseo = usePaseo();
    const toast = useToast();
    const state = useSyncExternalStore(store.listen, store.getState, store.getState);
    const commands = useMemo(
      () =>
        state.status === "ready"
          ? runnableCommands(state.snapshot).sort((a, b) => a.name.localeCompare(b.name))
          : [],
      [state],
    );
    const enabled = state.status === "ready";
    // A token that changes when this mounted item moves to another host or composer context, so
    // callbacks from the old one are refused. Depending on the whole snapshot would also refuse
    // valid picks after unrelated re-renders.
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the deps are the invalidation keys
    const scope = useMemo(() => ({}), [composer.context, host.id]);
    const active = useRef<CurrentComposer | null>(null);
    const [opened, setOpened] = useState<OpenedPicker | null>(null);
    // The scope with a preset application in flight from this mounted item.
    const [applying, setApplying] = useState<object | null>(null);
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

    const lock = `${host.id}\n${composer.context}`;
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
      if (inFlight.has(lock)) {
        toast.show(PRESET_BUSY, { variant: "warning" });
        return;
      }
      const target = current.composer;
      const command = requireCommand(store, name);
      const text =
        args === undefined
          ? expandPrompt(command, target.prompt, onlyIfInvoked)
          : expand(command.name, command.template, args);
      if (text === null) return;
      if (command.preset && target.context === "agent") warnPresetSkipped(command, target);
      else if (command.preset) {
        // Quick Expand read the prompt at the press; picker picks already waited for typing.
        await applyPresetToDraft(command, target, text, onlyIfInvoked);
        return;
      }
      await insert(target, text);
    };

    const insert = async (target: PluginComposer, text: string) => {
      target.setPrompt(text);
      // The prompt is already replaced; a composer that can't take focus isn't an error.
      await target.focus({ selection: { start: text.length, end: text.length } }).catch(() => {});
    };

    /**
     * Warns that the agent keeps settings that differ from the preset. Null (default) settings are
     * resolved from the host catalog first, so an agent already on the preset's defaults isn't
     * warned; the expansion doesn't wait for that check. The composer exposes no agent id or cwd,
     * so this uses the host default catalog and can disagree with a typed `/cmd`'s check.
     */
    const warnPresetSkipped = (command: Command, target: PluginComposer) => {
      const preset = validPreset(command);
      if (!preset) {
        toast.show(
          `Inserted /${command.name} without its preset, which has errors. Fix it in Settings or the Markdown file.`,
          { variant: "warning", durationMs: PRESET_SKIPPED_MS },
        );
        return;
      }
      // A null provider means Paseo hasn't loaded the agent yet (every field is null then). Nothing
      // can be confirmed, so it warns, as an unresolved default does; the text holds either way.
      const agent = { ...target.agent, provider: target.agent.provider ?? "" };
      const warn = () =>
        toast.show(
          `Inserted /${command.name} without its preset. This agent keeps its own settings; start a new agent to use the preset.`,
          { variant: "warning", durationMs: PRESET_SKIPPED_MS },
        );
      // A setting that already differs needs no catalog; only defaults are resolved from it.
      const known = presetMismatch(preset, agent, null);
      if (known.mismatches.length || !known.unresolved.length) {
        if (known.mismatches.length) warn();
        return;
      }
      const pickScope = active.current?.scope;
      void (async () => {
        const catalog = await loadHostCatalog(paseo, host.id, preset.provider);
        // The item unmounted or moved to another host or context; the warning would be out of place.
        if (!pickScope || active.current?.scope !== pickScope) return;
        const { mismatches, unresolved } = presetMismatch(preset, agent, catalog);
        if (mismatches.length || unresolved.length) warn();
      })();
    };

    /**
     * Sets the draft's agent controls, then expands. The draft must stay this pick's: the same
     * mounted scope, the prompt as it was, and the command unchanged in the store. The plugin can't
     * lock Send, so a send mid-way launches with whatever is set by then. With `waitForTyping`,
     * text typed just before the press must publish first: unlike the synchronous plain Expand,
     * this path awaits the host, and a late publication could otherwise be overwritten.
     */
    const applyPresetToDraft = async (
      command: Command,
      target: PluginComposer,
      text: string,
      waitForTyping: boolean,
    ) => {
      const name = command.name;
      const preset = validPreset(command);
      if (!preset) {
        const errors = command.preset!.errors.map((error) => error.message).join("; ");
        throw new Error(
          `/${name} wasn't expanded because its preset has errors (${errors}). Fix it in Settings or the Markdown file.`,
        );
      }
      const prompt = target.prompt;
      // Read at the pick, like `prompt`: `applyPreset` compares against it after the host loads.
      const start = target.agent;
      const owned = () => {
        const latest = active.current;
        if (latest?.scope !== scope)
          throw new OwnershipLost("the original composer is no longer active");
        if (latest.composer.prompt !== prompt) throw new OwnershipLost("the message changed");
        let current: Command;
        try {
          current = requireCommand(store, name);
        } catch (error) {
          // Say why it's unavailable (e.g. reconnecting); callers add their own punctuation.
          throw new OwnershipLost(errorText(error).replace(/\.$/, ""));
        }
        if (current.revision !== command.revision) throw new OwnershipLost(`/${name} changed`);
        return latest.composer;
      };
      inFlight.add(lock);
      setApplying(scope);
      let api: Awaited<ReturnType<typeof openHostClient>> | undefined;
      // Text typed just before the lookup or a setter finishes hasn't published yet, so wait for
      // it before each ownership check that guards a change. The plugin can't lock the
      // input, so keystrokes in the final frame can still be replaced.
      const typing = () => new Promise<void>((resolve) => afterTypingPublishes(resolve));
      try {
        if (waitForTyping) {
          await typing();
          owned();
        }
        try {
          api = await openHostClient(paseo, host.id);
        } catch (error) {
          throw new Error(
            `/${name} wasn't applied because this host's providers couldn't be reached: ${errorText(error)}`,
            { cause: error },
          );
        }
        owned();
        await applyPreset(name, preset, api.providers, owned, start, typing);
        await typing();
        let latest: PluginComposer;
        try {
          latest = owned();
        } catch (error) {
          throw new Error(
            `/${name}'s preset was applied, but the prompt wasn't expanded because ${errorText(error)}.`,
            { cause: error },
          );
        }
        await insert(latest, text);
      } catch (error) {
        // `applyPreset` reports a loss after a setter ran; one that escapes it came before any did.
        if (error instanceof OwnershipLost)
          throw new Error(`/${name} wasn't applied because ${error.message}.`, { cause: error });
        throw error;
      } finally {
        if (api) disposeHostClient(api);
        inFlight.delete(lock);
        setApplying((value) => (value === scope ? null : value));
      }
    };

    const close = () => setOpened((current) => (current === opened ? null : current));
    // Also in agent composers: Paseo refuses to run a command with attachments, and expanding first
    // leaves the template text, which Paseo sends with them unless it starts with a /command.
    const invoked = parseInvocation(composer.prompt, commands);
    return (
      <>
        {invoked ? (
          <Action
            title={expandTitle(invoked.command, composer.context)}
            icon="WandSparkles"
            disabled={applying === scope}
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
            appliesPresets={composer.context !== "agent"}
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
              // The SDK has no stable composer id, and Paseo hands out new snapshots on unrelated
              // re-renders. Each mounted item stays pinned to one composer and `scope` resets on a
              // context or host change, so only a prompt edit cancels the pick; one can still arrive
              // from another browser tab sharing the draft. If Paseo ever retargets a mounted
              // composer to another draft, switch to an SDK composer id.
              if (opened.settled && opened.composer.prompt !== current.composer.prompt) {
                // Keep the picker and its query open against the new composer, so picking again inserts.
                toast.show("Your message changed, so nothing was inserted. Pick again to insert.", {
                  variant: "warning",
                });
                setOpened((prev) =>
                  prev === opened
                    ? { scope: current.scope, composer: current.composer, settled: true }
                    : prev,
                );
                return;
              }
              // Any insert would change the prompt under the preset being applied; keep the query.
              if (inFlight.has(lock)) {
                toast.show(PRESET_BUSY, { variant: "warning" });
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

/** Quick Expand's label: a valid preset's IDs are part of it, since pressing it applies them. */
function expandTitle(command: Command, context: PluginComposer["context"]): string {
  const preset = validPreset(command);
  if (preset)
    return context === "agent"
      ? `Expand /${command.name}`
      : `Apply preset and expand /${command.name} (save defaults: ${presetSummary(preset)})`;
  return command.preset ? `Expand /${command.name} (preset has errors)` : `Expand /${command.name}`;
}

/** Paseo's 2.2 s default is too short to read a skipped-preset warning before sending. */
const PRESET_SKIPPED_MS = 6000;
const PRESET_BUSY = "A preset is still being applied. Wait for it to finish.";

/**
 * Host and composer context pairs with a preset application in flight, so a second pick can't
 * interleave its setters. Not keyed by `scope`: Paseo can mount two items for one draft (a hidden
 * toolbar slot beside the composer settings sheet), and the SDK exposes no draft id. Another draft
 * on the same host and context waits too.
 */
const inFlight = new Set<string>();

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
