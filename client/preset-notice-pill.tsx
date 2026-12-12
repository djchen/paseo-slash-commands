import {
  getPaseoClient,
  useComposers,
  usePaseo,
  type PluginComposer,
  type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps,
  type PluginPaseoApi,
} from "@getpaseo/plugin/client";
import { ComposerPill, useToast, type ToastApi } from "@getpaseo/plugin/client/ui";
import {
  type ComponentType,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Text, View } from "react-native";
import type { Command } from "../shared/commands";
import { requireCommand, routedCommands, type CommandStore } from "./command-store";
import { afterTypingPublishes, parseInvocation, PRESET_SKIPPED_MS } from "./composer";
import {
  AGENT_TIMEOUT_MS,
  applyPreset,
  disposeHostClient,
  loadHostCatalog,
  openHostClient,
  OwnershipLost,
  withTimeout,
  type ProviderCatalog,
} from "./preset";
import {
  agentValue,
  catalogNeeded,
  presetWarning,
  sentSummary,
  warningKey,
  warningSummary,
  warningTitle,
  type CatalogState,
  type PresetSend,
  type PresetSends,
  type PresetWarning,
} from "./preset-notice";
import { errorText } from "./settings/names";
import { PRESET_FIELD_TITLES } from "./settings/preset-model";
import { Button, Row, useStyles } from "./settings/ui";

/** How long a catalog loaded for an agent's own cwd is reused before it is read again. */
const CATALOG_TTL_MS = 30_000;
/** How soon a catalog that couldn't be read for the agent's cwd is tried again. */
const CATALOG_RETRY_MS = 5_000;
const APPLY_BUSY = "This agent's preset settings are still being applied. Wait for it to finish.";

/** The agent's working directory, read through its host; undefined if it can't be read in time. */
async function agentCwd(hostId: string, agentId: string): Promise<string | undefined> {
  try {
    // The host's own API: a bare id through `paseo` would resolve on the default host.
    const read = getPaseoClient(hostId).agents.ref(agentId).refresh();
    return (await withTimeout(read, AGENT_TIMEOUT_MS, "timed out"))?.agent.cwd;
  } catch {
    return undefined;
  }
}

/** One side of a difference: a muted label beside its value, which wraps on its own line. */
function valueRow(styles: ReturnType<typeof useStyles>, label: string, value: string) {
  return (
    <View style={{ flexDirection: "row", gap: 8 }}>
      <Text style={[styles.muted, { width: 48 }]}>{label}</Text>
      <Text style={[styles.text, { flex: 1 }]}>{value}</Text>
    </View>
  );
}

interface CatalogEntry {
  cwd: string | undefined;
  /** Infinity while loading. */
  expires: number;
  promise: Promise<ProviderCatalog>;
  catalog?: ProviderCatalog;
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
  openSettings: () => void,
): ComponentType<PluginComposerPillItemProps> {
  // Shared by the pill and its popover, which Paseo mounts separately, keyed by `host\nagent`.
  const dismissed = new Map<string, string>();
  /** Agents with a preset application in flight: one at a time, whichever popover started it. */
  const applying = new Set<string>();
  /**
   * Each mounted pill's and popover's latest composer, so an application outlives the popover that
   * started it (closing the popover unmounts it) and stops when the agent's tab goes away.
   */
  const live = new Map<string, Set<{ composer: PluginComposer }>>();
  const listeners = new Set<() => void>();
  const catalogs = new Map<string, CatalogEntry>();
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
  /** The most recently published composer for an agent, or null when none is mounted. */
  const liveComposer = (agentKey: string): PluginComposer | null => {
    let latest: PluginComposer | null = null;
    for (const entry of live.get(agentKey) ?? []) latest = entry.composer;
    return latest;
  };

  /** A cached catalog that hasn't expired; expired entries are dropped on the way. */
  const freshCatalog = (key: string) => {
    const cached = catalogs.get(key);
    if (cached && Date.now() < cached.expires) return cached;
    catalogs.delete(key);
    return undefined;
  };

  /**
   * Share reads for this agent, but a send with a known cwd must not inherit a failed or
   * still pending directory lookup.
   */
  function loadCatalog(
    paseo: Pick<PluginPaseoApi, "hosts">,
    key: string,
    hostId: string,
    agentId: string,
    provider: string,
    cwd?: string,
  ): CatalogEntry {
    const cached = freshCatalog(key);
    if (cached && (cwd === undefined || cached.cwd === cwd)) return cached;
    const now = Date.now();
    for (const [other, entry] of catalogs) if (entry.expires <= now) catalogs.delete(other);
    const entry: CatalogEntry = {
      cwd,
      expires: Infinity,
      promise: loadHostCatalog(paseo, hostId, provider, {
        cwd: cwd ?? agentCwd(hostId, agentId).then((value) => (entry.cwd = value)),
      }).then((catalog) => {
        const kept = catalog.status === "ready" && entry.cwd !== undefined;
        entry.catalog = catalog;
        entry.expires = Date.now() + (kept ? CATALOG_TTL_MS : CATALOG_RETRY_MS);
        return catalog;
      }),
    };
    catalogs.set(key, entry);
    return entry;
  }

  /**
   * Toasts that a typed command ran with the agent's settings, judged by the file that was sent and
   * the agent's settings now (or at submit, if no composer is mounted). Waits for the catalog when a
   * default needs resolving; the send has already gone out.
   */
  async function announceSent(
    paseo: Pick<PluginPaseoApi, "hosts">,
    send: PresetSend,
    toast: ToastApi,
  ): Promise<void> {
    const agentKey = `${send.hostId}\n${send.agentId}`;
    const current = liveComposer(agentKey)?.agent;
    const agent = current?.provider ? current : send.agent;
    const provider = catalogNeeded(send.command, agent);
    let catalog: ProviderCatalog | null = null;
    if (provider) {
      const key = `${agentKey}\n${provider}`;
      catalog = await loadCatalog(paseo, key, send.hostId, send.agentId, provider, send.cwd)
        .promise;
    }
    const warning = presetWarning(send.command, agent, catalog);
    if (!warning || dismissed.get(agentKey) === warningKey(warning, agent)) return;
    toast.show(sentSummary(warning), { variant: "warning", durationMs: PRESET_SKIPPED_MS });
  }

  /**
   * Applies `warning`'s preset to the agent. It stops with `OwnershipLost` once no pill or popover
   * for the agent is mounted, the prompt no longer invokes the command (including after a send),
   * or the command's file changed.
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
      const current = liveComposer(agentKey);
      if (!current) throw new OwnershipLost("the agent's tab closed");
      let command: Command;
      try {
        command = requireCommand(store, name);
      } catch (error) {
        // Say why it's unavailable (e.g. reconnecting); callers add their own punctuation.
        throw new OwnershipLost(errorText(error).replace(/\.$/, ""));
      }
      if (command.revision !== revision) throw new OwnershipLost(`/${name} changed`);
      // Editing the arguments is fine; sending, clearing, or switching commands isn't.
      if (!parseInvocation(current.prompt, [command]))
        throw new OwnershipLost("the message no longer invokes it");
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
      const settle = () => new Promise<void>((resolve) => afterTypingPublishes(resolve));
      await applyPreset(name, warning.preset, api.providers, owned, start.agent, settle, cwd);
    } catch (error) {
      // `applyPreset` reports a loss after a setter ran; one that escapes it came before any did.
      if (error instanceof OwnershipLost)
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

  function useWarning(hostId: string, agentId: string) {
    const paseo = usePaseo();
    const state = useSyncExternalStore(store.listen, store.getState, store.getState);
    const commands = useMemo(() => routedCommands(state), [state]);
    const composer: PluginComposer | null = useComposers({ agentId })[0] ?? null;
    const agentKey = `${hostId}\n${agentId}`;
    useLayoutEffect(() => {
      if (!composer) return;
      const entry = { composer };
      const entries = live.get(agentKey) ?? new Set();
      live.set(agentKey, entries.add(entry));
      return () => {
        entries.delete(entry);
        if (!entries.size && live.get(agentKey) === entries) live.delete(agentKey);
      };
    }, [agentKey, composer]);
    const agent = composer?.agent ?? null;
    const command = composer ? (parseInvocation(composer.prompt, commands)?.command ?? null) : null;
    const provider = catalogNeeded(command, agent);
    const catalogKey = provider ? `${agentKey}\n${provider}` : null;
    const [loaded, setLoaded] = useState<{ key: string; catalog: ProviderCatalog } | null>(null);
    useEffect(() => {
      if (!provider || !catalogKey) return;
      let active = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const refresh = async () => {
        const entry = loadCatalog(paseo, catalogKey, hostId, agentId, provider);
        const catalog = await entry.promise;
        if (!active) return;
        setLoaded({ key: catalogKey, catalog });
        timer = setTimeout(() => void refresh(), Math.max(0, entry.expires - Date.now()));
      };
      void refresh();
      return () => {
        active = false;
        clearTimeout(timer);
      };
    }, [paseo, hostId, agentId, provider, catalogKey]);
    let catalog: CatalogState = null;
    if (catalogKey) {
      // A cached catalog is used at once, so a retyped command doesn't flash its loading state;
      // an expired one stays up while it is read again.
      catalog =
        loaded?.key === catalogKey
          ? loaded.catalog
          : (freshCatalog(catalogKey)?.catalog ?? "loading");
    }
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

  function Details({ host, theme, agentId, close }: PluginComposerPillPopoverProps) {
    const {
      paseo,
      warning,
      composer,
      busy,
      dismiss: dismissWarning,
    } = useWarning(host.id, agentId);
    const styles = useStyles(theme);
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
      body = `Its preset has errors. Fix it in Settings or the Markdown file.`;
    } else if (warning.differences.some(({ field }) => field === "provider")) {
      body = `This preset can't switch providers. Sending /${name} uses the agent's current provider. To use the preset, pick /${name} in a new agent.`;
    } else {
      body = `Its preset is different. Send to run it anyway.`;
      canApply = true;
    }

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
      if (!mounted.current) return;
      close();
      // Back to the prompt, ready to send.
      await liveComposer(`${host.id}\n${agentId}`)
        ?.focus()
        .catch(() => {});
    };

    return (
      <View style={[styles.stack, { padding: 12, maxWidth: 420 }]}>
        <Text style={styles.title} accessibilityRole="header">
          {warningTitle(warning)}
        </Text>
        <Text style={styles.text}>{body}</Text>
        {warning.kind === "mismatch" ? (
          <View style={{ gap: 8, marginVertical: 4 }}>
            {warning.differences.map(({ field, actual }) => (
              <View key={field} style={{ flexDirection: "row", gap: 12 }}>
                <Text style={[styles.title, { width: 72 }]}>{PRESET_FIELD_TITLES[field]}</Text>
                <View style={{ flex: 1, gap: 2 }}>
                  {valueRow(styles, "Preset", warning.preset[field] ?? "")}
                  {valueRow(styles, "Agent", agentValue(actual))}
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
              label={busy ? "Applying…" : "Use preset settings"}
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
            label="Dismiss"
            disabled={busy}
            onPress={() => {
              dismissWarning();
              close();
            }}
          />
        </Row>
      </View>
    );
  }

  return function PresetNoticePill({ host, agentId, openPopover }: PluginComposerPillItemProps) {
    const { paseo, warning } = useWarning(host.id, agentId);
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
    if (!warning) return null;
    return (
      <ComposerPill
        icon="TriangleAlert"
        label="Preset not used"
        title={warningSummary(warning)}
        onPress={() => openPopover(Details)}
      />
    );
  };
}
