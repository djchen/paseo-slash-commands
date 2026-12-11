import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  addExamples,
  deleteCommand,
  getCommand,
  saveCommand,
  watchCommands,
} from "./shared/commands";
import { errorMessage } from "./shared/errors";
import { errorCode } from "./server/fs-errors";
import { createCommandStore, defaultCommandsDir } from "./server/store";
import { createCommandsWatcher } from "./server/watch";

export default function contribute(server: PluginServerContext) {
  const dir = defaultCommandsDir();
  const log = (message: string) => console.error(`[slash-commands] ${message}`);
  const store = createCommandStore(dir, {
    log,
    onMutated: () => {
      // shortcut: fire-and-forget keeps saves responsive when a slow scan is running; new/renamed commands register once it finishes.
      void watcher.refresh().catch((error) => log(`refresh failed: ${errorMessage(error)}`));
    },
  });
  const watcher = createCommandsWatcher({ dir, scan: () => store.scan(), log });

  // Created empty if missing. Nothing is written automatically; the watcher polls until it exists.
  store.ensureDir().catch((error) => {
    // ensureDir logs the raw errors it rewrites; those rewritten errors have no code.
    if (errorCode(error) !== undefined) log(`couldn't create ${dir}: ${errorMessage(error)}`);
  });

  server.handle(watchCommands, (_input, { push, signal }) => {
    if (signal.aborted) return;
    const release = watcher.subscribe((snapshot) => push(snapshot));
    // Returning without a promise keeps the subscription open until `signal` aborts.
    signal.addEventListener("abort", release, { once: true });
  });
  server.handle(getCommand, async ({ name }) => ({ command: await store.get(name) }));
  server.handle(saveCommand, (input) => store.save(input));
  server.handle(deleteCommand, async (input) => {
    await store.remove(input);
    return { ok: true as const };
  });
  server.handle(addExamples, async () => ({ results: await store.addExamples() }));

  return () => watcher.close();
}
