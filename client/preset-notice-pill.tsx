// The preset notice for running agents, whose settings change only through **Apply preset**.
// Invariants:
// - Lock Apply by host + agent in the factory, since the popover can unmount mid-apply.
// - Count mounted pills/popovers (`owners`) separately from live SDK reads
//   (`client.composers({ agentId })[0]`; never select by focus). Apply needs both a mounted owner
//   and a live handle still invoking the same command revision (argument edits are fine).
// - Post-send warnings arrive through `sends` (wired from `onPresetSent` in `client/register.ts`)
//   and read live settings from `client.composers({ agentId })[0]` (falling back to the submitted
//   settings), not the pill's last render: Enter can beat it.
import {
  useComposers,
  usePaseo,
  type PluginClientContext,
  type PluginComposer,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginPaseoApi,
} from "@getpaseo/plugin/client";
import {
  ComposerPill,
  Icon,
  ScrollView,
  useToast,
  type ToastApi,
} from "@getpaseo/plugin/client/ui";
import {
  type ComponentType,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from "react";
import { Text, View } from "react-native";
import { agentCwd, CATALOG_RETRY_MS, type AgentCatalogs } from "./agent-catalog";
import { routedCommands, type CommandStore } from "./command-store";
import { parseInvocation, PRESET_SKIPPED_MS, typingPublished } from "./composer";
import {
  applyPreset,
  disposeHostClient,
  isOwnershipLost,
  openHostClient,
  ownedCommand,
  ownershipLost,
  type ProviderCatalog,
} from "./preset";
import {
  agentValue,
  catalogNeeded,
  hasConfirmedDifference,
  presetWarning,
  sentSummary,
  warningKey,
  warningLabel,
  warningSummary,
  type CatalogState,
  type PresetSend,
  type PresetSends,
  type PresetWarning,
} from "./preset-notice";
import { errorText } from "./settings/names";
import { PRESET_FIELD_TITLES } from "./settings/preset-model";
import { Button, interfaceScale, Row, useStyles } from "./settings/ui";

/** The longest wait between the pill's reads of a catalog that couldn't be loaded. */
const MAX_RETRY_MS = 5 * 60_000;
const APPLY_BUSY = "This agent's preset settings are still being applied. Wait for it to finish.";

// Ignores the host's icon color on purpose: the pill stays warning-colored in every state.
function createWarningIcon(color: string) {
  return function WarningIcon({ size }: { size: number }) {
    return <Icon name="TriangleAlert" size={size} color={color} />;
  };
}

/**
 * A label column's style. Its minimum width follows the Interface size so labels line up, and it
 * never shrinks, so a label too wide for it (e.g. at a large OS font scale) can't break mid-word.
 */
const labelColumn = (width: number, scale: number) => ({
  minWidth: Math.round(width * scale),
  flexShrink: 0,
});

/** One side of a difference: a muted label beside its value, which wraps on its own line. */
function valueRow(
  styles: ReturnType<typeof useStyles>,
  scale: number,
  label: string,
  value: string,
) {
  return (
    <View style={{ flexDirection: "row", gap: 8 }}>
      <Text style={[styles.muted, labelColumn(56, scale)]}>{label}</Text>
      <Text style={[styles.text, { flex: 1 }]}>{value}</Text>
    </View>
  );
}

/**
 * A warning pill above a running agent's composer while its prompt invokes a command whose preset
 * the agent doesn't match. Sending isn't blocked: the command runs with the agent's settings. The
 * popover explains the difference and can switch the agent to the preset's model, mode, and
 * thinking first. Sending without applying it shows a toast too. `openSettings` opens the plugin's
 * settings screen.
 */
export function createPresetNoticePill(
  store: CommandStore,
  sends: PresetSends,
  agentCatalogs: AgentCatalogs,
  client: Pick<PluginClientContext, "composers">,
  openSettings: () => void,
): ComponentType<PluginComposerPillItemProps> {
  // Shared by the pill and its popover, which Paseo mounts separately, keyed by `host\nagent`.
  const dismissed = new Map<string, string>();
  /** Agents with a preset application in flight: one at a time, whichever popover started it. */
  const applying = new Set<string>();
  /**
   * Mounted pill/popover counts per `host\nagent`. Kept separate from `client.composers`: a handle
   * can resolve without an open tab, while an application outlives its popover and stops once no
   * pill or popover for that agent remains mounted.
   */
  const owners = new Map<string, number>();
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const dismiss = (agentKey: string, key: string) => {
    dismissed.set(agentKey, key);
    notify();
  };
  /** The agent's current composer while at least one pill or popover is mounted, or null. */
  const liveComposer = (hostId: string, agentId: string): PluginComposer | null =>
    owners.has(`${hostId}\n${agentId}`) ? (client.composers({ agentId })[0] ?? null) : null;

  /**
   * Toasts that a typed command ran with the agent's settings, judged by the file that was sent and
   * the agent's current live settings (or at submit, if unavailable). Waits for the catalog when a
   * default needs resolving; the send has already gone out.
   */
  async function announceSent(
    paseo: Pick<PluginPaseoApi, "hosts">,
    send: PresetSend,
    toast: ToastApi,
  ): Promise<void> {
    const agentKey = `${send.hostId}\n${send.agentId}`;
    const current = client.composers({ agentId: send.agentId })[0]?.agent;
    const agent = current?.provider ? current : send.agent;
    const provider = catalogNeeded(send.command, agent);
    let catalog: ProviderCatalog | null = null;
    if (provider) {
      catalog = (await agentCatalogs.load(paseo, send.hostId, send.agentId, provider, send.cwd))
        .catalog;
    }
    const warning = presetWarning(send.command, agent, catalog);
    if (!warning || dismissed.get(agentKey) === warningKey(warning, agent)) return;
    toast.show(sentSummary(warning), { variant: "warning", durationMs: PRESET_SKIPPED_MS });
  }

  /**
   * Applies `warning`'s preset to the agent. It stops with an `ownershipLost()` error once no pill or popover
   * for the agent is mounted or its live handle is gone, the prompt no longer invokes the command
   * (including after a send), or the command's file changed.
   */
  async function applyToAgent(
    paseo: Pick<PluginPaseoApi, "hosts">,
    hostId: string,
    agentId: string,
    warning: Extract<PresetWarning, { kind: "mismatch" }>,
    start: PluginComposer,
  ): Promise<void> {
    const agentKey = `${hostId}\n${agentId}`;
    const { name, revision } = warning.command;
    const owned = () => {
      const current = liveComposer(hostId, agentId);
      if (!current) throw ownershipLost("the agent's tab closed");
      const command = ownedCommand(store, name, revision);
      // Editing the arguments is fine; sending, clearing, or switching commands isn't.
      if (!parseInvocation(current.prompt, [command]))
        throw ownershipLost("the message no longer invokes it");
      return current;
    };
    applying.add(agentKey);
    notify();
    let api: Awaited<ReturnType<typeof openHostClient>> | undefined;
    try {
      let cwd: string | undefined;
      [api, cwd] = await Promise.all([openHostClient(paseo, hostId), agentCwd(hostId, agentId)]);
      if (!cwd)
        throw new Error(
          `/${name} wasn't applied because the agent's working directory couldn't be read. Try again.`,
        );
      // Lets each setter's update reach the published composer before its value is read back.
      await applyPreset(
        name,
        warning.preset,
        api.providers,
        owned,
        start.agent,
        typingPublished,
        cwd,
      );
    } catch (error) {
      // `applyPreset` reports a loss after a setter ran; one that escapes it came before any did.
      if (isOwnershipLost(error))
        throw new Error(`/${name}'s preset wasn't applied because ${error.message}.`, {
          cause: error,
        });
      throw error;
    } finally {
      if (api) disposeHostClient(api);
      applying.delete(agentKey);
      notify();
    }
  }

  /** `retry` is false for the details: they read once and leave retries to the pill. */
  function useWarning(hostId: string, agentId: string, retry: boolean) {
    const paseo = usePaseo();
    const state = useSyncExternalStore(store.listen, store.getState, store.getState);
    const commands = useMemo(() => routedCommands(state), [state]);
    const composer: PluginComposer | null = useComposers({ agentId })[0] ?? null;
    const agentKey = `${hostId}\n${agentId}`;
    useLayoutEffect(() => {
      if (!composer) return;
      agentCatalogs.trackComposer(hostId, agentId, composer);
      owners.set(agentKey, (owners.get(agentKey) ?? 0) + 1);
      return () => {
        const remaining = (owners.get(agentKey) ?? 0) - 1;
        if (remaining > 0) owners.set(agentKey, remaining);
        else owners.delete(agentKey);
      };
    }, [hostId, agentId, agentKey, composer]);
    const agent = composer?.agent ?? null;
    const command = composer ? (parseInvocation(composer.prompt, commands)?.command ?? null) : null;
    const provider = catalogNeeded(command, agent);
    const commandName = command?.name;
    useEffect(() => {
      if (!provider) return;
      let active = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let attempt = 0;
      const ready = () => agentCatalogs.latest(hostId, agentId, provider)?.status === "ready";
      // A ready catalog is read once per effect run and not polled: defaults that change on the
      // host show after a send, an expansion, a command or provider change, or when the details
      // open. Anything else, `unavailable` included (a provider can be installed or enabled while
      // the prompt stays typed), is read again with exponential backoff.
      const refresh = async () => {
        // Another reader may have settled a ready catalog during the backoff.
        if (attempt > 0 && ready()) return;
        const { expires } = await agentCatalogs.load(paseo, hostId, agentId, provider);
        if (!active || !retry || ready()) return;
        const backoff = Math.min(CATALOG_RETRY_MS * 2 ** attempt++, MAX_RETRY_MS);
        timer = setTimeout(() => void refresh(), Math.max(expires - Date.now(), backoff));
      };
      void refresh();
      return () => {
        active = false;
        clearTimeout(timer);
      };
      // The command is a dependency so that switching commands reads again, as retyping does.
    }, [paseo, hostId, agentId, provider, commandName, retry]);
    // The latest settled catalog shows at once, whatever its age, in the pill and its details
    // alike, so a retyped command doesn't flash its loading state and both build the same
    // dismissal key.
    const readLatest = () =>
      provider ? agentCatalogs.latest(hostId, agentId, provider) : undefined;
    const latest = useSyncExternalStore(agentCatalogs.subscribe, readLatest, readLatest);
    const catalog: CatalogState = provider ? (latest ?? "loading") : null;
    const warning = presetWarning(command, agent, catalog);
    const readDismissed = () => dismissed.get(agentKey);
    const dismissedKey = useSyncExternalStore(subscribe, readDismissed, readDismissed);
    const readApplying = () => applying.has(agentKey);
    const busy = useSyncExternalStore(subscribe, readApplying, readApplying);
    const key = warning ? warningKey(warning, agent) : null;
    return {
      paseo,
      warning: warning && key !== dismissedKey ? warning : null,
      composer,
      busy,
      dismiss: () => {
        if (key) dismiss(agentKey, key);
      },
    };
  }

  function Details({ host, theme, layout, agentId, close }: PluginComposerPillPopoverProps) {
    const {
      paseo,
      warning,
      composer,
      busy,
      dismiss: dismissWarning,
    } = useWarning(host.id, agentId, false);
    const styles = useStyles(theme);
    const scale = interfaceScale(theme);
    const toast = useToast();
    const mounted = useRef(true);
    useEffect(() => {
      mounted.current = true;
      return () => {
        mounted.current = false;
      };
    }, []);
    // The agent now matches, the prompt changed, or the warning was dismissed: nothing to explain.
    useEffect(() => {
      if (!warning && !busy) close();
    }, [warning, busy, close]);
    if (!warning) return null;
    const name = warning.command.name;

    let body: string;
    let canApply = false;
    if (warning.kind === "errors") {
      body = "Sending uses current settings. Fix the preset in Settings or the Markdown file.";
    } else if (warning.differences.some(({ field }) => field === "provider")) {
      body = `This preset can't switch providers. Sending /${name} uses the agent's current provider. To use the preset, pick /${name} in a new agent.`;
    } else {
      // Apply stays available when nothing is confirmed: it re-reads the catalog before any setter.
      body = hasConfirmedDifference(warning.differences)
        ? "Sending uses current settings. Apply the preset to update this agent."
        : "Sending uses current settings. Paseo couldn't verify this agent's defaults. Apply the preset to set them explicitly.";
      canApply = true;
    }

    const returnToComposer = () => {
      close();
      void liveComposer(host.id, agentId)
        ?.focus()
        .catch(() => {});
    };

    const apply = async () => {
      if (warning.kind !== "mismatch" || !composer) return;
      if (applying.has(`${host.id}\n${agentId}`)) {
        toast.show(APPLY_BUSY, { variant: "warning" });
        return;
      }
      try {
        await applyToAgent(paseo, host.id, agentId, warning, composer);
      } catch (caught) {
        toast.error(errorText(caught));
        return;
      }
      if (mounted.current) returnToComposer();
    };

    return (
      <ScrollView
        style={layout.compact ? undefined : { width: 420, maxWidth: "100%" }}
        contentContainerStyle={[styles.stack, { padding: 12 }]}
      >
        <Text style={styles.title} accessibilityRole="header">
          {`/${name} · ${warningLabel(warning)}`}
        </Text>
        <Text style={styles.muted}>{body}</Text>
        {warning.kind === "mismatch" ? (
          <View style={{ gap: 8, marginVertical: 4 }}>
            {warning.differences.map(({ field, actual }) => (
              <View key={field} style={{ flexDirection: "row", gap: 12 }}>
                <Text style={[styles.title, labelColumn(72, scale)]}>
                  {PRESET_FIELD_TITLES[field]}
                </Text>
                <View style={{ flex: 1, gap: 2 }}>
                  {valueRow(styles, scale, "Current", agentValue(actual))}
                  {valueRow(styles, scale, "Preset", warning.preset[field] ?? "")}
                </View>
              </View>
            ))}
          </View>
        ) : null}
        <Row>
          {canApply ? (
            <Button
              theme={theme}
              primary
              label={busy ? "Applying…" : "Apply preset"}
              disabled={busy}
              onPress={() => void apply()}
            />
          ) : null}
          {warning.kind === "errors" ? (
            <Button
              theme={theme}
              primary
              label="Manage commands"
              onPress={() => {
                close();
                openSettings();
              }}
            />
          ) : null}
          <Button
            theme={theme}
            label="Keep current"
            disabled={busy}
            onPress={() => {
              dismissWarning();
              returnToComposer();
            }}
          />
        </Row>
      </ScrollView>
    );
  }

  return function PresetNoticePill({
    host,
    theme,
    agentId,
    openPopover,
  }: PluginComposerPillItemProps) {
    const { paseo, warning } = useWarning(host.id, agentId, true);
    const toast = useToast();
    useEffect(
      () =>
        sends.subscribe((send) => {
          if (send.hostId !== host.id || send.agentId !== agentId) return false;
          void announceSent(paseo, send, toast).catch((error: unknown) =>
            console.warn(`[slash-commands] couldn't report /${send.command.name}'s preset:`, error),
          );
          return true;
        }),
      [paseo, host.id, agentId, toast],
    );
    const warningColor = theme.colors.statusWarning;
    const warningIcon = useMemo(() => createWarningIcon(warningColor), [warningColor]);
    if (!warning) return null;
    return (
      <ComposerPill
        icon={warningIcon}
        label={warningLabel(warning)}
        title={warningSummary(warning)}
        onPress={() => openPopover(Details)}
      />
    );
  };
}
