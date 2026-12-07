// File helpers for E2E tests: the throwaway daemon's commands folder and host settings, resolved
// strictly inside the run's canonical temp root. Kept free of Playwright so Vitest can check the path
// rules (sandbox-files.test.ts); never name files under e2e/ *.test.* or *.spec.*.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

export interface SandboxPaths {
  root: string;
  commandsDir: string;
  pluginSettingsDir: string;
}

/** Throws unless `rel` is a non-empty relative path with no `..` segment. */
function assertInside(rel: string, what: string): void {
  if (!rel || path.isAbsolute(rel) || rel.split(/[\\/]/).includes("..")) {
    throw new Error(`${what} is not strictly inside the run's temp root`);
  }
}

/**
 * Canonicalises `tmp` (macOS /var → /private/var) and re-derives the commands and plugin settings
 * folders from it, checking each is strictly inside.
 */
export function sandboxPaths(state: { tmp: string; commandsDir: string; pluginSettingsDir: string }): SandboxPaths {
  const root = fs.realpathSync(state.tmp);
  const derive = (dir: string, what: string) => {
    const rel = path.relative(state.tmp, dir);
    assertInside(rel, what);
    const resolved = path.join(root, rel);
    assertInside(path.relative(root, resolved), what);
    return resolved;
  };
  return {
    root,
    commandsDir: derive(state.commandsDir, "commandsDir"),
    pluginSettingsDir: derive(state.pluginSettingsDir, "pluginSettingsDir"),
  };
}

/** Throws unless `name` is a bare file name: no separator, not `.` or `..`, no NUL. */
export function assertBareName(name: string): void {
  if (!name || name === "." || name === ".." || /[\\/\0]/.test(name)) {
    throw new Error(`Not a bare file name: ${JSON.stringify(name)}`);
  }
}

async function refuseSymlink(file: string): Promise<void> {
  const stat = await fsp.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (stat?.isSymbolicLink()) throw new Error(`Refusing to modify a symlink: ${file}`);
}

export interface CommandFiles {
  readonly dir: string;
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
  // Never realpath a leaf: creating a new file has to work, and a symlink leaf must be seen as one.
  const file = (name: string) => {
    assertBareName(name);
    return path.join(dir, name);
  };
  return {
    dir,
    async write(name, contents) {
      const target = file(name);
      await refuseSymlink(target);
      await fsp.writeFile(target, contents);
    },
    read: (name) => fsp.readFile(file(name), "utf8"),
    async exists(name) {
      return fsp.lstat(file(name)).then(
        () => true,
        () => false,
      );
    },
    async remove(name) {
      const target = file(name);
      await refuseSymlink(target);
      await fsp.unlink(target);
    },
    list: async () => (await fsp.readdir(dir)).sort(),
    async chmod(mode) {
      await refuseSymlink(dir);
      await fsp.chmod(dir, mode);
    },
    async reset() {
      await refuseSymlink(dir);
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
