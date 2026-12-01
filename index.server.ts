import type { PluginServerContext } from "@getpaseo/plugin/server";
import { addExamples, deleteCommand, saveCommand, watchCommands } from "./shared/commands";
import { createCommandStore, defaultCommandsDir } from "./server/store";
import { createCommandsWatcher } from "./server/watch";

export default function contribute(server: PluginServerContext) {
  const dir = defaultCommandsDir();
  const log = (message: string) => console.error(`[slash-commands] ${message}`);
  const store = createCommandStore(dir, { onMutated: () => watcher.refresh() });
  const watcher = createCommandsWatcher({ dir, scan: () => store.scan(), log });

  // Created empty if missing. Nothing is written automatically; the watcher polls until it exists.
  store.ensureDir().catch((error) => log(`couldn't create ${dir}: ${error}`));

  server.handle(watchCommands, (_input, { push, signal }) => {
    if (signal.aborted) return;
    const release = watcher.subscribe((snapshot) => push(snapshot).catch(() => {}));
    // Returning without a promise keeps the subscription open until `signal` aborts.
    signal.addEventListener("abort", release, { once: true });
  });
  server.handle(saveCommand, (input) => store.save(input));
  server.handle(deleteCommand, async (input) => {
    await store.remove(input);
    return { ok: true as const };
  });
  server.handle(addExamples, async () => ({ results: await store.addExamples() }));

  return () => watcher.close();
}
