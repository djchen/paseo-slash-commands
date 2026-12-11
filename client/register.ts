import type { PluginAgentSnapshot } from "@getpaseo/plugin";
import {
  getPaseoClient,
  type PluginClientContext,
  type PluginPaseoApi,
} from "@getpaseo/plugin/client";
import { displayDescription, getCommand, validPreset, type Command } from "../shared/commands";
import { errorMessage } from "../shared/errors";
import { expand } from "../shared/template";
import {
  lastGoodSnapshot,
  missingCommandError,
  requireCommand,
  runnableCommands,
  type CommandStore,
} from "./command-store";
import { isConnectionError, isUnsentError } from "./connection";
import {
  AGENT_TIMEOUT_MS,
  disposeHostClient,
  listFields,
  loadProviderCatalog,
  mismatchMessage,
  openHostClient,
  presetMismatch,
  withTimeout,
  type ProviderCatalog,
} from "./preset";

function disposedError(name: string): Error {
  // Dispose also runs when the plugin is turned off or removed, not only on reload.
  return new Error(
    `/${name} didn't run because Slash Commands was reloaded or turned off. If Slash Commands is on, try again.`,
  );
}

function unreachableError(name: string): Error {
  return new Error(
    `/${name} didn't run because the host couldn't be reached. Try again once it reconnects.`,
  );
}

function timedOutError(name: string): Error {
  return new Error(
    `/${name} didn't run because the host didn't answer in time. Try again in a moment.`,
  );
}

/**
 * Paseo holds a request for up to 60 s while the host reconnects. The lookup only reads the file,
 * so a stalled one is safe to abandon; sends never are.
 */
export const LOOKUP_TIMEOUT_MS = 10_000;

function unconfirmedError(name: string): Error {
  // The daemon may have accepted the message before the connection dropped, so never retry.
  return new Error(
    `Couldn't confirm whether /${name} ran. Check the agent conversation before trying again.`,
  );
}

interface Registration {
  description: string;
  remove: () => void | Promise<void>;
}

/** Keeps agent command names registered while stale so a known command still reaches onSubmit. */
export function createRegistrar(
  client: Pick<PluginClientContext, "addSlashCommand">,
  store: CommandStore,
) {
  const registered = new Map<string, Registration>();
  const submitTails = new Map<string, Promise<void>>();
  let disposed = false;

  function unregister(name: string) {
    const entry = registered.get(name);
    registered.delete(name);
    try {
      void Promise.resolve(entry?.remove()).catch(() => {});
    } catch {
      // Already gone.
    }
  }

  function register(name: string, description: string) {
    const remove = client.addSlashCommand({
      name,
      description,
      argumentHint: "",
      context: "agent",
      async onSubmit({ args, agent, workspace, paseo, rpc }) {
        if (disposed) throw disposedError(name);
        const agentId = agent.id;
        const hostId = workspace.hostId;
        // Unlike `rpc` and `paseo`, the host's own API refuses calls while it isn't online instead
        // of holding them until it reconnects.
        const onlineHost = () => getPaseoClient(hostId);
        /** Why the command didn't run when the host failed it: disposal, then the catalog, wins. */
        function unavailable(error: Error): Error {
          if (disposed) return disposedError(name);
          // If the subscription closed meanwhile (e.g. a graceful stop), the store's catalog
          // error wins.
          requireCommand(store, name);
          return error;
        }
        function requireOnline(): void {
          try {
            onlineHost();
          } catch (error) {
            // Not every refusal is an outage (e.g. an unknown host); those pass through.
            throw isUnsentError(error) ? unavailable(unreachableError(name)) : error;
          }
        }
        async function lookup(): Promise<Command | null> {
          const request = rpc(getCommand, { name }).catch((error: unknown) => {
            throw isConnectionError(error) ? unavailable(unreachableError(name)) : error;
          });
          let timer: ReturnType<typeof setTimeout> | undefined;
          const deadline = new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              try {
                // The host can drop after `requireOnline()`; `rpc` then waits for it to reconnect.
                requireOnline();
                reject(unavailable(timedOutError(name)));
              } catch (error) {
                reject(error);
              }
            }, LOOKUP_TIMEOUT_MS);
          });
          try {
            return (await Promise.race([request, deadline])).command;
          } finally {
            clearTimeout(timer);
          }
        }
        async function submit(): Promise<void> {
          if (disposed) throw disposedError(name);
          requireCommand(store, name);
          // Again here: the host can drop while this waits behind an earlier send.
          requireOnline();
          const command = await lookup();
          if (disposed) throw disposedError(name);
          const watched = requireCommand(store, name);
          if (!command) throw missingCommandError(name);
          const text = expand(name, command.template, args);
          if (command.preset) {
            const requireSameRevision = (revision: string) => {
              if (revision !== command.revision)
                throw new Error(
                  `/${name} changed while its preset was checked, so nothing was sent.`,
                );
            };
            await requireMatchingPreset(name, command, agent, paseo, async () => {
              // The watched store can lag a save, so compare the file itself after loading defaults.
              const latest = await lookup();
              if (disposed) throw disposedError(name);
              if (!latest) throw missingCommandError(name);
              requireSameRevision(latest.revision);
              requireCommand(store, name);
            });
            if (disposed) throw disposedError(name);
            const latest = requireCommand(store, name);
            // The watch may still lag the checked file, but don't send if it saw another revision.
            if (latest.revision !== watched.revision) requireSameRevision(latest.revision);
          }
          try {
            await onlineHost().agents.ref(agentId).send(text, { activeTurnBehavior: "steer" });
          } catch (error) {
            if (isUnsentError(error)) throw unavailable(unreachableError(name));
            throw isConnectionError(error) ? unconfirmedError(name) : error;
          }
        }
        // Before queueing, so a command sent during an outage fails at once instead of waiting
        // behind a stalled one.
        requireOnline();
        const run = (submitTails.get(agentId) ?? Promise.resolve()).then(submit);
        const tail = run
          .catch(() => {})
          .finally(() => {
            if (submitTails.get(agentId) === tail) submitTails.delete(agentId);
          });
        submitTails.set(agentId, tail);
        return run;
      },
    });
    registered.set(name, { description, remove });
  }

  function sync() {
    const snapshot = lastGoodSnapshot(store.getState());
    const commands = snapshot ? runnableCommands(snapshot) : [];
    const next = new Map(
      commands.map(({ name, description }) => [name, displayDescription(name, description)]),
    );
    for (const name of registered.keys()) {
      if (!next.has(name)) unregister(name);
    }
    for (const [name, description] of next) {
      const existing = registered.get(name);
      if (existing?.description === description) continue;
      if (existing) unregister(name);
      try {
        register(name, description);
      } catch (error) {
        console.warn(`[slash-commands] couldn't register /${name}:`, error);
      }
    }
  }

  const stopListening = store.listen(sync);
  sync();
  return () => {
    disposed = true;
    submitTails.clear();
    stopListening();
    for (const name of registered.keys()) unregister(name);
  };
}

/**
 * Throws unless `agent` already runs with `command`'s preset. Running agents keep their settings,
 * so a typed command with a preset only runs where it would behave as configured. Re-reads the
 * agent's settings, since a queued submit can run seconds after `agent` was captured.
 */
async function requireMatchingPreset(
  name: string,
  command: Command,
  agent: PluginAgentSnapshot,
  paseo: Pick<PluginPaseoApi, "agents" | "hosts">,
  verifyFile: () => Promise<void>,
): Promise<void> {
  if (!command.preset) return;
  const preset = validPreset(command);
  if (!preset) {
    const errors = command.preset.errors.map((error) => error.message).join("; ");
    throw new Error(
      `/${name} has preset errors (${errors}), so it doesn't run as a typed command. Fix it in Settings or the Markdown file.`,
    );
  }
  async function readSettings() {
    let current;
    try {
      current = (
        await withTimeout(
          paseo.agents.ref(agent.id).refresh(),
          AGENT_TIMEOUT_MS,
          "Paseo didn't return them in time",
        )
      )?.agent;
    } catch (error) {
      throw new Error(
        `/${name} couldn't read this agent's settings to check its preset, so nothing was sent: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    if (!current) throw new Error(`/${name} couldn't find this agent, so nothing was sent.`);
    return {
      provider: current.provider,
      model: current.model ?? null,
      mode: current.currentModeId ?? null,
      thinking: current.thinkingOptionId ?? null,
    };
  }
  let catalog: ProviderCatalog | null = null;
  // Only a default (null) setting needs the catalog to compare.
  if (presetMismatch(preset, await readSettings(), null).unresolved.length) {
    try {
      const api = await openHostClient(paseo, agent.hostId);
      try {
        catalog = await loadProviderCatalog(api.providers, preset.provider, { cwd: agent.cwd });
      } finally {
        disposeHostClient(api);
      }
    } catch (error) {
      catalog = { status: "unverifiable", message: errorMessage(error) };
    }
  }
  // shortcut: the file or settings can change after their checks; upgrade when both can be checked on send.
  await verifyFile();
  const { mismatches, unresolved } = presetMismatch(preset, await readSettings(), catalog);
  if (mismatches.length) throw new Error(mismatchMessage(name, preset, mismatches));
  if (unresolved.length) {
    if (!catalog)
      throw new Error(
        `/${name} didn't run because this agent's settings changed during the preset check. Try again.`,
      );
    const reason =
      catalog.status !== "ready"
        ? ` ${catalog.message}.`
        : ` The provider catalog couldn't confirm the default. Set the agent's ${listFields(unresolved)} to match, or start a new agent and pick /${name}.`;
    const verb = unresolved.length === 1 ? "matches" : "match";
    throw new Error(
      `/${name} couldn't confirm that this agent's default ${listFields(unresolved)} ${verb} its preset, so nothing was sent.${reason}`,
    );
  }
}
