import type { PluginClientContext } from "@getpaseo/plugin/client";
import { displayDescription, getCommand } from "../shared/commands";
import { expand } from "../shared/template";
import {
  lastGoodSnapshot,
  missingCommandError,
  requireCommand,
  runnableCommands,
  type CommandStore,
} from "./command-store";
import { isConnectionError, isUnsentError } from "./connection";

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
      async onSubmit({ args, agent, paseo, rpc }) {
        if (disposed) throw disposedError(name);
        const agentId = agent.id;
        async function submit(): Promise<void> {
          if (disposed) throw disposedError(name);
          requireCommand(store, name);
          const { command } = await rpc(getCommand, { name }).catch((error: unknown) => {
            if (!isConnectionError(error)) throw error;
            if (disposed) throw disposedError(name);
            // If the subscription closed during the lookup (e.g. a graceful stop), the store's
            // catalog error wins.
            requireCommand(store, name);
            throw unreachableError(name);
          });
          if (disposed) throw disposedError(name);
          requireCommand(store, name);
          if (!command) throw missingCommandError(name);
          const text = expand(name, command.template, args);
          try {
            await paseo.agents.ref(agentId).send(text, { activeTurnBehavior: "steer" });
          } catch (error) {
            if (isUnsentError(error)) throw unreachableError(name);
            throw isConnectionError(error) ? unconfirmedError(name) : error;
          }
        }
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
