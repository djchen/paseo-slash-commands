import { createHash, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  isUsableName,
  type Command,
  type ExampleResult,
  type Problem,
  type SaveInput,
  type Snapshot,
} from "../shared/commands";
import { usesShellBlocks } from "../shared/template";
import { EXAMPLES, type ExampleCommand } from "./examples";
import { parseCommandFile, writeCommandFile } from "./frontmatter";

export const MAX_FILE_BYTES = 256 * 1024;

export function defaultCommandsDir(): string {
  return path.join(os.homedir(), ".config", "paseo-commands");
}

type Entry =
  | { kind: "command"; command: Command; raw: string }
  | { kind: "problem"; problem: Problem };

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

export interface CommandStore {
  readonly dir: string;
  ensureDir(): Promise<void>;
  scan(): Promise<Snapshot>;
  save(input: SaveInput): Promise<{ revision: string }>;
  remove(input: { fileName: string; revision: string }): Promise<void>;
  addExamples(): Promise<ExampleResult[]>;
}

export interface StoreOptions {
  /** Runs after every successful mutation, inside the mutation lock. */
  onMutated?: () => void | Promise<void>;
  examples?: readonly ExampleCommand[];
}

export function createCommandStore(dir: string, options: StoreOptions = {}): CommandStore {
  const examples = options.examples ?? EXAMPLES;
  let chain: Promise<unknown> = Promise.resolve();

  /** Runs mutations one at a time, so the revision check and the write happen together. */
  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  }

  async function mutated(): Promise<void> {
    try {
      await options.onMutated?.();
    } catch {
      // A failed push doesn't undo the write; the watcher will try again.
    }
  }

  async function lstatRevision(filePath: string): Promise<string> {
    try {
      const stat = await fs.lstat(filePath);
      return "l:" + hash(`${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}`);
    } catch {
      return "l:missing";
    }
  }

  async function inspect(fileName: string): Promise<Entry | null> {
    const filePath = path.join(dir, fileName);
    const name = fileName.slice(0, -".md".length);
    const problem = async (error: string): Promise<Entry> => ({
      kind: "problem",
      problem: { fileName, name, revision: await lstatRevision(filePath), error },
    });

    let stat;
    try {
      stat = await fs.stat(filePath);
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        try {
          await fs.lstat(filePath);
        } catch {
          return null; // Gone.
        }
        return problem("Symlink target is missing");
      }
      return problem(`Unreadable: ${errorMessage(error)}`);
    }
    if (!stat.isFile()) {
      return problem(stat.isDirectory() ? "Is a folder, not a file" : "Not a regular file");
    }
    if (stat.size > MAX_FILE_BYTES) return problem("File is over 256 KB");

    let raw: string;
    try {
      raw = await fs.readFile(filePath, "utf8");
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      return problem(`Unreadable: ${errorMessage(error)}`);
    }
    const revision = hash(raw);
    if (!isUsableName(name)) {
      return {
        kind: "problem",
        problem: {
          fileName,
          name,
          revision,
          error: "Name not usable in Paseo (use lowercase letters, digits, and dashes)",
        },
      };
    }
    const parsed = parseCommandFile(raw);
    if (!parsed.body) {
      return { kind: "problem", problem: { fileName, name, revision, error: "Template is empty" } };
    }
    const usesShell = usesShellBlocks(parsed.body);
    const warnings = [...parsed.warnings];
    if (usesShell) warnings.push("Uses shell blocks (!`cmd`), which Paseo doesn't run; the command refuses to run");
    return {
      kind: "command",
      raw,
      command: {
        name,
        fileName,
        revision,
        description: parsed.description,
        template: parsed.body,
        warnings,
        usesShell,
      },
    };
  }

  async function scan(): Promise<Snapshot> {
    let names: string[];
    try {
      names = (await fs.readdir(dir)).filter((name) => name.endsWith(".md") && name !== ".md");
    } catch (error) {
      if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") {
        return { commands: [], problems: [] };
      }
      throw error;
    }
    names.sort();
    const entries = await Promise.all(names.map(inspect));
    const snapshot: Snapshot = { commands: [], problems: [] };
    for (const entry of entries) {
      if (!entry) continue;
      if (entry.kind === "command") snapshot.commands.push(entry.command);
      else snapshot.problems.push(entry.problem);
    }
    return snapshot;
  }

  function filePathFor(name: string): string {
    if (!isUsableName(name)) throw new Error(`Name not allowed: ${name}`);
    return path.join(dir, name + ".md");
  }

  async function createExclusive(filePath: string, content: string): Promise<void> {
    const handle = await fs.open(filePath, "wx");
    try {
      await handle.writeFile(content, "utf8");
    } finally {
      await handle.close();
    }
  }

  /** Replaces a file atomically, writing through a symlink so the link survives. */
  async function replaceFile(filePath: string, content: string): Promise<void> {
    const target = await fs.realpath(filePath);
    const temp = path.join(
      path.dirname(target),
      `.${path.basename(target)}.${randomBytes(6).toString("hex")}.tmp`,
    );
    const mode = (await fs.stat(target)).mode & 0o7777;
    try {
      await fs.writeFile(temp, content, { encoding: "utf8", mode, flag: "wx" });
      await fs.chmod(temp, mode);
      await fs.rename(temp, target);
    } catch (error) {
      await fs.rm(temp, { force: true });
      throw error;
    }
  }

  async function requireCurrent(fileName: string, revision: string | undefined, label: string) {
    if (revision === undefined) throw new Error("revision is required");
    const entry = await inspect(fileName);
    if (!entry) throw new Error(`${label} was deleted on disk`);
    if (entry.kind === "command" ? entry.command.revision !== revision : entry.problem.revision !== revision) {
      throw new Error(`${label} changed on disk`);
    }
    return entry;
  }

  async function save(input: SaveInput): Promise<{ revision: string }> {
    if (!input.template.trim()) throw new Error("Template required");
    const filePath = filePathFor(input.name);
    const label = `/${input.previousName ?? input.name}`;

    if (input.previousName === undefined) {
      const content = writeCommandFile(null, input.description, input.template);
      try {
        await createExclusive(filePath, content);
      } catch (error) {
        if (errorCode(error) === "EEXIST") throw new Error(`/${input.name} name exists`);
        throw error;
      }
      return { revision: hash(content) };
    }

    const previousPath = filePathFor(input.previousName);
    const entry = await requireCurrent(input.previousName + ".md", input.revision, label);
    if (entry.kind !== "command") throw new Error(`${label} can't be edited: ${entry.problem.error}`);
    const content = writeCommandFile(entry.raw, input.description, input.template);

    if (input.previousName === input.name) {
      await replaceFile(filePath, content);
      return { revision: hash(content) };
    }

    try {
      await createExclusive(filePath, content);
    } catch (error) {
      if (errorCode(error) === "EEXIST") throw new Error(`/${input.name} name exists`);
      throw error;
    }
    try {
      await fs.unlink(previousPath);
    } catch (error) {
      throw new Error(
        `Saved /${input.name}, but couldn't delete ${input.previousName}.md (${errorMessage(error)}). Both files exist.`,
      );
    }
    return { revision: hash(content) };
  }

  async function remove(input: { fileName: string; revision: string }): Promise<void> {
    const { fileName } = input;
    if (path.basename(fileName) !== fileName || !fileName.endsWith(".md")) {
      throw new Error("Invalid file name");
    }
    // Must match an entry in a fresh scan, so nothing outside the listing can be deleted.
    const snapshot = await scan();
    const listed =
      snapshot.commands.some((entry) => entry.fileName === fileName) ||
      snapshot.problems.some((entry) => entry.fileName === fileName);
    if (!listed) throw new Error(`${fileName} was deleted on disk`);
    await requireCurrent(fileName, input.revision, fileName);
    // Removes a symlink itself, not its target.
    await fs.unlink(path.join(dir, fileName));
  }

  async function addExamples(): Promise<ExampleResult[]> {
    const results: ExampleResult[] = [];
    for (const example of examples) {
      try {
        await createExclusive(filePathFor(example.name), example.content);
        results.push({ name: example.name, status: "added" });
      } catch (error) {
        if (errorCode(error) === "EEXIST") results.push({ name: example.name, status: "exists" });
        else results.push({ name: example.name, status: "failed", error: errorMessage(error) });
      }
    }
    return results;
  }

  const afterMutation =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    (...args: A) =>
      serialize(async () => {
        try {
          return await fn(...args);
        } finally {
          // Rename can leave both files even when it throws, so push in every case.
          await mutated();
        }
      });

  return {
    dir,
    ensureDir: () => fs.mkdir(dir, { recursive: true }).then(() => undefined),
    scan,
    save: afterMutation(save),
    remove: afterMutation(remove),
    addExamples: afterMutation(addExamples),
  };
}
