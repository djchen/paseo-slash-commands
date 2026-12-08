// File helpers for E2E tests: the throwaway daemon's commands folder and host settings. Kept free of
// Playwright so Vitest can check them (sandbox-files.test.ts); never name files under e2e/ *.test.* or *.spec.*.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

/** realpath of the deepest existing ancestor, with the missing tail re-appended. */
function resolveExisting(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch (error) {
    const parent = path.dirname(p);
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === p) throw error;
    return path.join(resolveExisting(parent), path.basename(p));
  }
}

/**
 * Throws unless `tmp` is an E2E run folder (`paseo-e2e-*`) and both folders resolve, after symlinks,
 * strictly inside it. Tests empty these folders, so a wrong PASEO_E2E_STATE must not reach them.
 */
export function assertSandbox(state: { tmp: string; commandsDir: string; pluginSettingsDir: string }): void {
  const root = fs.realpathSync(state.tmp);
  if (!path.basename(root).startsWith("paseo-e2e-")) throw new Error(`Not an E2E run folder: ${root}`);
  for (const dir of [state.commandsDir, state.pluginSettingsDir]) {
    const rel = path.relative(root, resolveExisting(dir));
    if (!rel || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error(`${dir} is not strictly inside ${root}`);
    }
  }
}

export interface CommandFiles {
  write(name: string, contents: string): Promise<void>;
  read(name: string): Promise<string>;
  exists(name: string): Promise<boolean>;
  remove(name: string): Promise<void>;
  list(): Promise<string[]>;
  /** chmod the commands folder itself. */
  chmod(mode: number): Promise<void>;
  /** Restores 0o755 and empties the folder. */
  reset(): Promise<void>;
}

export function commandFiles(dir: string): CommandFiles {
  const file = (name: string) => path.join(dir, name);
  return {
    write: (name, contents) => fsp.writeFile(file(name), contents),
    read: (name) => fsp.readFile(file(name), "utf8"),
    exists: (name) =>
      fsp.lstat(file(name)).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return false;
          throw error;
        },
      ),
    remove: (name) => fsp.unlink(file(name)),
    list: async () => (await fsp.readdir(dir)).sort(),
    chmod: (mode) => fsp.chmod(dir, mode),
    async reset() {
      await fsp.mkdir(dir, { recursive: true });
      await fsp.chmod(dir, 0o755);
      for (const entry of await fsp.readdir(dir)) {
        await fsp.rm(path.join(dir, entry), { recursive: true, force: true });
      }
    },
  };
}

/**
 * Sets the plugin's `composer` host settings for pages loaded afterwards: writes
 * `composer.json` as `{"version":1,"values":...}`, or deletes it for `{}` (absent = defaults).
 */
export async function writeComposerSettings(pluginSettingsDir: string, values: Record<string, unknown>): Promise<void> {
  const target = path.join(pluginSettingsDir, "composer.json");
  if (Object.keys(values).length === 0) {
    await fsp.rm(target, { force: true });
    return;
  }
  // Paseo creates the folder only on the first settings save from the UI.
  await fsp.mkdir(pluginSettingsDir, { recursive: true });
  await fsp.writeFile(target, JSON.stringify({ version: 1, values }) + "\n");
}
