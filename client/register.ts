import type { PluginClientContext } from "@getpaseo/plugin/client";
import { displayDescription, isUsableName, type Command, type Snapshot } from "../shared/commands";
import { isReserved } from "../shared/reserved";
import { expand } from "../shared/template";

interface Registration {
  command: Command;
  description: string;
  remove: () => void | Promise<void>;
}

/** Keeps one agent-context slash command registered per usable command in the snapshot. */
export function createRegistrar(client: Pick<PluginClientContext, "addSlashCommand">) {
  const registered = new Map<string, Registration>();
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

  function register(command: Command) {
    const { name } = command;
    const description = displayDescription(name, command.description);
    const remove = client.addSlashCommand({
      name,
      description,
      argumentHint: "",
      context: "agent",
      async onSubmit({ args, agent, paseo }) {
        const current = registered.get(name)?.command;
        if (!current) throw new Error(`/${name} was removed`);
        const text = expand(name, current.template, args);
        await paseo.agents.ref(agent.id).send(text, { activeTurnBehavior: "steer" });
      },
    });
    registered.set(name, { command, description, remove });
  }

  function apply(snapshot: Snapshot) {
    if (disposed) return;
    const next = new Map<string, Command>();
    for (const command of snapshot.commands) {
      if (!isUsableName(command.name) || isReserved(command.name)) continue;
      next.set(command.name, command);
    }
    for (const name of [...registered.keys()]) {
      if (!next.has(name)) unregister(name);
    }
    for (const [name, command] of next) {
      const existing = registered.get(name);
      const description = displayDescription(name, command.description);
      if (existing && existing.description === description) {
        // Template-only change: onSubmit reads the latest command.
        existing.command = command;
        continue;
      }
      if (existing) unregister(name);
      try {
        register(command);
      } catch (error) {
        console.warn(`[slash-commands] couldn't register /${name}:`, error);
      }
    }
  }

  function dispose() {
    disposed = true;
    for (const name of [...registered.keys()]) unregister(name);
  }

  return { apply, dispose, has: (name: string) => registered.has(name) };
}
