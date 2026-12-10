import type { PluginClientContext } from "@getpaseo/plugin/client";
import { displayDescription, getCommand } from "../shared/commands";
import { expand } from "../shared/template";
import {
  lastGoodSnapshot,
  requireCommand,
  runnableCommands,
  type CommandStore,
} from "./command-store";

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
        if (disposed) throw new Error(`/${name} was removed`);
        const agentId = agent.id;
        async function submit(): Promise<void> {
          if (disposed) throw new Error(`/${name} was removed`);
          requireCommand(store, name);
          const { command } = await rpc(getCommand, { name });
          if (disposed) throw new Error(`/${name} was removed`);
          requireCommand(store, name);
          if (!command)
            throw new Error(
              `/${name} was removed or can't be read. See Slash Commands in Settings.`,
            );
          const text = expand(name, command.template, args);
          await paseo.agents.ref(agentId).send(text, { activeTurnBehavior: "steer" });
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
