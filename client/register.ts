import { getPaseoClient, type PluginClientContext } from "@getpaseo/plugin/client";
import { displayDescription, getCommand, type Command } from "../shared/commands";
import { effectiveArgumentHint, expand } from "../shared/template";
import {
  missingCommandError,
  requireCommand,
  routedCommands,
  type CommandStore,
} from "./command-store";
import { isConnectionError, isUnsentError } from "./connection";
import type { PresetSend } from "./preset-notice";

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
  revision: string;
  description: string;
  argumentHint: string;
  remove: () => void | Promise<void>;
}

/** Keeps agent command names registered while stale so a known command still reaches onSubmit. */
export function createRegistrar(
  client: Pick<PluginClientContext, "addSlashCommand">,
  store: CommandStore,
  /** Told after a command with a preset is sent, so the preset pill can say it wasn't used. Must not throw. */
  onPresetSent: (send: PresetSend) => void = () => {},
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

  function register(name: string, revision: string, description: string, argumentHint: string) {
    const remove = client.addSlashCommand({
      name,
      description,
      argumentHint,
      context: "agent",
      async onSubmit({ args, agent, workspace, rpc }) {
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
          requireCommand(store, name);
          if (!command) throw missingCommandError(name);
          const text = expand(name, command.template, args);
          try {
            await onlineHost().agents.ref(agentId).send(text, { activeTurnBehavior: "steer" });
          } catch (error) {
            if (isUnsentError(error)) throw unavailable(unreachableError(name));
            throw isConnectionError(error) ? unconfirmedError(name) : error;
          }
          if (command.preset && !disposed) {
            onPresetSent({
              hostId,
              agentId,
              command,
              agent: {
                provider: agent.provider,
                model: agent.model,
                mode: agent.currentModeId,
                thinking: agent.thinkingOptionId,
              },
              cwd: agent.cwd,
            });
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
    registered.set(name, { revision, description, argumentHint, remove });
  }

  function sync() {
    const commands = routedCommands(store.getState());
    const next = new Map(commands.map((command) => [command.name, command]));
    for (const name of registered.keys()) {
      if (!next.has(name)) unregister(name);
    }
    for (const [name, command] of next) {
      const existing = registered.get(name);
      // A command's revision covers its description, argument hint, and template.
      if (existing?.revision === command.revision) continue;
      const description = displayDescription(name, command.description);
      const argumentHint = effectiveArgumentHint(command);
      if (existing?.description === description && existing.argumentHint === argumentHint) {
        existing.revision = command.revision;
        continue;
      }
      if (existing) unregister(name);
      try {
        register(name, command.revision, description, argumentHint);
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
