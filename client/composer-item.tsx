// The Commands button, picker and Expand actions. Invariants:
// - A pick belongs to the active scope and its prompt text. Compare the prompt after
//   `afterTypingPublishes`, never handle equality: non-prompt state changes can replace composer
//   handles. A stale pick keeps the prompt and the picker open against the latest snapshot.
// - Drafts apply a command's preset before inserting it. Lock by host + composer context, not by
//   mounted item (the toolbar and compact sheet can coexist), and recheck scope, prompt and command
//   revision before each step and before inserting.
// - A draft's preset pick keeps its picker open until the preset settles: in compact layouts the
//   picker holds open the settings sheet this item is mounted in. Dismissing the picker aborts its
//   opening's controller, which stops the remaining steps but never a setter in progress or changes
//   already made; only the run's own `finally` releases the lock. Other picks close and insert at once.
// - Keep the button rendered for an empty ready catalog: a zero-width slot loses the shortcut.
// - Don't focus the composer after Manage commands: for an agent, that reopens its tab.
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
import type { AgentCatalogs } from "./agent-catalog";
import { CommandPickerModal } from "./command-picker-modal";
import { requireCommand, runnableCommands, type CommandStore } from "./command-store";
import {
  afterTypingPublishes,
  expandPrompt,
  parseInvocation,
  PRESET_SKIPPED_MS,
  typingPublished,
} from "./composer";
import { applyingLabel, PICKER_ACTION } from "./picker";
import {
  applyPreset,
  disposeHostClient,
  isOwnershipLost,
  openHostClient,
  ownedCommand,
  ownershipLost,
  presetMismatch,
} from "./preset";
import { errorText } from "./settings/names";

type ActiveComposer = { scope: object; composer: PluginComposer };
type CurrentComposer = ActiveComposer & { enabled: boolean };
/**
 * `settled` turns true once text typed before opening has reached the composer snapshot. The
 * controller identifies one opening across those updates, and aborts when the user dismisses it.
 */
type OpenedPicker = ActiveComposer & { settled: boolean; controller: AbortController };
/** A preset being applied to a draft; `picker` is the opening it was picked from, if any. */
type PresetRun = { scope: object; name: string; picker: AbortController | undefined };

/**
 * The Commands button and slash command picker for drafts, the New workspace screen, and existing
 * agent composers, shown whenever the store is ready, including an empty catalog (the picker then
 * only offers Manage commands). The button must render: Paseo only activates plugin composer items
 * (and so the picker's action handler) while the plugin toolbar slot has a non-zero width.
 * `openSettings` opens the plugin's settings screen and throws if Paseo can't.
 */
export function createComposerItem(
  store: CommandStore,
  agentCatalogs: AgentCatalogs,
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
    // callbacks from the old one are refused. Deliberately not the handle: see `onPick`.
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the deps are the invalidation keys
    const scope = useMemo(() => ({}), [composer.context, host.id]);
    const active = useRef<CurrentComposer | null>(null);
    const [opened, setOpened] = useState<OpenedPicker | null>(null);
    // The open picker as events see it, ahead of React's render: cleared before it closes, so late,
    // repeated or programmatic close events and picks are ignored.
    const live = useRef<OpenedPicker | null>(null);
    const [applying, setApplying] = useState<PresetRun | null>(null);
    useLayoutEffect(() => {
      active.current = { scope, composer, enabled };
      // The render below also drops the picker then.
      if (live.current?.scope !== scope || !enabled) live.current = null;
      return () => {
        active.current = null;
      };
    }, [scope, composer, enabled]);
    // Late events (a press from a previous render, after the store became unavailable or the scope
    // changed) do nothing.
    const openPicker = () => {
      const current = active.current;
      if (current?.scope !== scope || !current.enabled) return false;
      if (live.current) return true;
      const entry: OpenedPicker = {
        scope: current.scope,
        composer: current.composer,
        settled: false,
        controller: new AbortController(),
      };
      live.current = entry;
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

    /** Closes only the picker opened with `controller`, without canceling its preset. */
    const close = (controller: AbortController) => {
      if (live.current?.controller === controller) live.current = null;
      setOpened((current) => (current?.controller === controller ? null : current));
    };

    /**
     * Focuses the composer after its picker closes without inserting. Paseo restores focus to
     * whatever had it when the picker opened, but when the Command Center opened it, that input is
     * gone.
     */
    const refocus = () => {
      const current = active.current;
      if (current?.scope === scope) void current.composer.focus().catch(() => {});
    };

    const lock = `${host.id}\n${composer.context}`;
    // Expand synchronously from the watched store snapshot rather than calling commands.get:
    // the snapshot already carries each command's template, and avoiding an RPC round-trip
    // prevents newer typing or draft switches from racing with expansion. Errors propagate on
    // purpose: Paseo reports a rejected Action handler promise (Expand /name) to the user.
    //
    // `picker` is the opening the command was picked from; Quick Expand has none, and only expands
    // a command the prompt still invokes. `args` comes from the picker's arguments mode and is used
    // as typed; going through `expandPrompt` could reinterpret arguments that start with `/name`.
    const apply = async (name: string, picker?: AbortController, args?: string) => {
      const current = active.current;
      if (!current || current.scope !== scope) return;
      // Check before closing the picker so a blocked pick keeps its search query.
      if (inFlight.has(lock)) {
        toast.show(PRESET_BUSY, { variant: "warning" });
        return;
      }
      const target = current.composer;
      const command = requireCommand(store, name);
      const text =
        args === undefined
          ? expandPrompt(command, target.prompt, !picker)
          : expand(command.name, command.template, args);
      if (text === null) return;
      if (command.preset && target.context !== "agent") {
        await applyPresetToDraft(command, target, text, picker);
        return;
      }
      if (picker) close(picker);
      if (command.preset) warnPresetSkipped(command, target);
      await insert(target, text);
    };

    const insert = async (target: PluginComposer, text: string) => {
      target.setPrompt(text);
      // The prompt is already replaced; a composer that can't take focus isn't an error.
      await target.focus({ selection: { start: text.length, end: text.length } }).catch(() => {});
    };

    /**
     * Warns that the agent keeps settings that differ from the preset. Null (default) settings are
     * resolved from the agent's cwd catalog when the pill tracked this handle on the same host (or
     * host defaults otherwise), so an agent already on the preset's defaults isn't warned; the
     * expansion doesn't wait for that check.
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
      void (async () => {
        const catalog = await agentCatalogs.loadForComposer(
          paseo,
          host.id,
          target,
          preset.provider,
        );
        // The item unmounted or moved to another host or context; the warning would be out of place.
        if (active.current?.scope !== scope) return;
        const { mismatches, unresolved } = presetMismatch(preset, agent, catalog);
        if (mismatches.length || unresolved.length) warn();
      })();
    };

    /**
     * Sets the draft's agent controls, then expands. The draft must stay this pick's: the same
     * mounted scope, the prompt as it was, and the command unchanged in the store, with the picker
     * it came from, if any, not dismissed. The plugin can't lock Send, so a send mid-way launches
     * with whatever is set by then. For Quick Expand (no `picker`), text typed just before the press
     * must publish first: unlike the synchronous plain Expand, this path awaits the host, and a late
     * publication could otherwise be overwritten. A pick made before its picker settles doesn't wait:
     * a late publication then stops it with "the message changed" rather than being overwritten.
     * Paseo saves draft settings as defaults for future drafts, even if this one is never sent.
     * That's intended: presets behave like manual changes, so neither this path nor the picker warns.
     */
    const applyPresetToDraft = async (
      command: Command,
      target: PluginComposer,
      text: string,
      picker: AbortController | undefined,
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
      const signal = picker?.signal;
      const owned = () => {
        if (signal?.aborted) throw ownershipLost("the picker was closed");
        const latest = active.current;
        if (latest?.scope !== scope) throw ownershipLost(COMPOSER_LOST);
        if (latest.composer.prompt !== prompt) throw ownershipLost("the message changed");
        ownedCommand(store, name, command.revision);
        // An outage drops the picker without a dismissal. Once the list is back, no picker shows
        // this run's progress or can cancel it.
        if (picker && live.current?.controller !== picker)
          throw ownershipLost("the command list was briefly unavailable");
        return latest.composer;
      };
      const run: PresetRun = { scope, name, picker };
      inFlight.add(lock);
      setApplying(run);
      let api: Awaited<ReturnType<typeof openHostClient>> | undefined;
      // Text typed just before the lookup or a setter finishes hasn't published yet, so wait for
      // it before each ownership check that guards a change. The plugin can't lock the
      // input, so keystrokes in the final frame can still be replaced.
      try {
        if (!picker) {
          await typingPublished();
          owned();
        }
        try {
          api = await openHostClient(paseo, host.id, signal);
        } catch (error) {
          if (signal?.aborted) owned(); // Throws the dismissal rather than a host error.
          throw new Error(
            `/${name} wasn't applied because this host's providers couldn't be reached: ${errorText(error)}`,
            { cause: error },
          );
        }
        owned();
        await applyPreset(
          name,
          preset,
          api.providers,
          owned,
          start,
          typingPublished,
          undefined,
          signal,
        );
        await typingPublished();
        let latest: PluginComposer;
        try {
          latest = owned();
        } catch (error) {
          throw new Error(
            `/${name}'s preset was applied, but the prompt wasn't expanded because ${errorText(error)}.`,
            { cause: error },
          );
        }
        if (picker) close(picker);
        await insert(latest, text);
      } catch (error) {
        // `applyPreset` reports a loss after a setter ran; one that escapes it came before any did.
        if (isOwnershipLost(error)) {
          const retry = error.message === COMPOSER_LOST ? " Try again to apply it." : "";
          throw new Error(`/${name} wasn't applied because ${error.message}.${retry}`, {
            cause: error,
          });
        }
        throw error;
      } finally {
        if (api) disposeHostClient(api);
        inFlight.delete(lock);
        setApplying((current) => (current === run ? null : current));
      }
    };

    const running = applying?.scope === scope ? applying : null;
    // Dismissal or an outage can drop the picker before its run releases the lock.
    const progress =
      running && (!running.picker || opened?.controller === running.picker) ? running : null;
    // Also in agent composers: Paseo refuses to run a command with attachments, and expanding first
    // leaves the template text, which Paseo sends with them unless it starts with a /command.
    const invoked = parseInvocation(composer.prompt, commands);
    return (
      <>
        {invoked ? (
          <Action
            title={
              progress
                ? applyingLabel(progress.name)
                : expandTitle(invoked.command, composer.context)
            }
            icon="WandSparkles"
            disabled={running !== null}
            onPress={() => apply(invoked.command.name)}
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
            applyingName={progress?.picker === opened.controller ? progress.name : undefined}
            onOpenChange={(open, { restoreFocus }) => {
              if (open || live.current?.controller !== opened.controller) return;
              // Before closing and refocusing, so the preset can't take another step.
              opened.controller.abort();
              close(opened.controller);
              // Not when Paseo closed the picker by hiding its panel: focusing an agent's composer
              // reopens its tab, undoing the user's navigation.
              if (restoreFocus) refocus();
            }}
            onPick={(name, args) => {
              const current = active.current;
              if (!current || current.scope !== scope || opened.scope !== current.scope) return;
              // Already closed. A picker dropped because the store became unavailable was never
              // closed, so its queued pick goes on to say why the command can't run.
              const { controller } = opened;
              if (controller.signal.aborted) return;
              if (current.enabled && live.current?.controller !== controller) return;
              // A non-prompt state change can replace the composer handle, so never use handle
              // equality to reject a pick or establish continued ownership. Each mounted item stays
              // pinned to one composer and `scope` resets on a context or host change, so only a
              // prompt edit cancels the pick; one can still arrive from another browser tab sharing
              // the draft. If Paseo ever retargets a mounted composer to another draft, switch to
              // an SDK composer id.
              if (opened.settled && opened.composer.prompt !== current.composer.prompt) {
                // Keep the picker and its query open against the new composer, so picking again inserts.
                toast.show("Your message changed, so nothing was inserted. Pick again to insert.", {
                  variant: "warning",
                });
                setOpened((prev) =>
                  prev === opened ? { ...opened, composer: current.composer, settled: true } : prev,
                );
                return;
              }
              void apply(name, controller, args).catch((error: unknown) => {
                // Read before closing. A picker already dismissed, dropped or replaced by a newer
                // opening must not move focus.
                const wasOpen = live.current?.controller === controller;
                close(controller);
                toast.error(errorText(error));
                if (wasOpen) refocus();
              });
            }}
            onManageCommands={() => {
              if (active.current?.scope !== scope) return;
              if (live.current?.controller !== opened.controller) return;
              try {
                openSettings();
              } catch (error) {
                toast.error(errorText(error));
                return;
              }
              // A press can still land after a preset pick; leaving stops it, like a dismissal.
              opened.controller.abort();
              // Not focusing the composer: for an agent, that reopens its tab and undoes the navigation.
              close(opened.controller);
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
      : `Apply preset and expand /${command.name} (${presetSummary(preset)})`;
  return command.preset ? `Expand /${command.name} (preset has errors)` : `Expand /${command.name}`;
}

/** Why a preset stopped when its composer unmounted or moved to another host or context. */
const COMPOSER_LOST = "the composer changed or closed";

const PRESET_BUSY = "A preset is still being applied. Wait for it to finish.";

/**
 * Host and composer context pairs with a preset application in flight, so a second pick can't
 * interleave its setters. Not keyed by `scope`: Paseo can mount two items for one draft (a hidden
 * toolbar slot beside the composer settings sheet), and the SDK exposes no draft id. Another draft
 * on the same host and context waits too.
 */
const inFlight = new Set<string>();
