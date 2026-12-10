import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, promises as fs, type Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  collapseWhitespace,
  FileNameSchema,
  isUsableName,
  type Command,
  type ExampleResult,
  type Problem,
  type SaveInput,
  type Snapshot,
} from "../shared/commands";
import { errorMessage } from "../shared/errors";
import { usesShellBlocks } from "../shared/template";
import { EXAMPLES } from "./examples";
import { normalizeTemplate, parseCommandFile, writeCommandFile } from "./frontmatter";

export const MAX_FILE_BYTES = 256 * 1024;

export function defaultCommandsDir(): string {
  return path.join(os.homedir(), ".config", "paseo-commands");
}

/** The folder for messages, with the home directory shown as `~`. */
export function displayDir(dir: string): string {
  const home = os.homedir();
  const relative = path.relative(home, dir);
  if (!home || relative.startsWith("..") || path.isAbsolute(relative)) return dir;
  return relative ? path.join("~", relative) : "~";
}

type Entry =
  | {
      kind: "command";
      command: Command;
      raw: string;
      validUtf8: boolean;
      source: Stats;
      symlinkTarget?: Buffer;
      stat: Stats;
    }
  | { kind: "problem"; problem: Problem; source?: Stats; symlinkTarget?: Buffer; stat?: Stats };

function sameMetadata(before: Stats, after: Stats): boolean {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.mode === after.mode &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs
  );
}

async function checkMetadata(file: string, checked: Entry, label: string): Promise<void> {
  const { source, symlinkTarget, stat } = checked;
  if (
    !source ||
    !sameMetadata(source, await fs.lstat(file)) ||
    (symlinkTarget !== undefined &&
      stat !== undefined &&
      (!(await fs.realpath(file, { encoding: "buffer" })).equals(symlinkTarget) ||
        !sameMetadata(stat, await fs.stat(symlinkTarget))))
  ) {
    throw new Error(`${label} changed on disk`);
  }
}

function hash(content: string | Buffer, symlinkTarget?: Buffer): string {
  const digest = createHash("sha256");
  // A NUL cannot occur in a path, so the target and contents can't be confused.
  if (symlinkTarget !== undefined) digest.update(symlinkTarget).update("\0");
  const revision = digest.update(content).digest("hex").slice(0, 16);
  return symlinkTarget === undefined ? revision : `s:${revision}`;
}

async function readBounded(handle: FileHandle, initialSize: number): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  let nextSize = Math.min(Math.max(initialSize, 0) + 1, MAX_FILE_BYTES + 1);
  while (total <= MAX_FILE_BYTES) {
    const buffer = Buffer.allocUnsafe(Math.min(nextSize, MAX_FILE_BYTES + 1 - total));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (bytesRead === 0) break;
    chunks.push(bytesRead === buffer.length ? buffer : buffer.subarray(0, bytesRead));
    total += bytesRead;
    nextSize = Math.min(16 * 1024, MAX_FILE_BYTES + 1 - total);
  }
  if (total > MAX_FILE_BYTES) return null;
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

function decodeSavePath(bytes: Buffer, label: string): string {
  const text = bytes.toString("utf8");
  // shortcut: saves need UTF-8 paths, use byte-safe path construction to support other filenames.
  if (!bytes.equals(Buffer.from(text)))
    throw new Error(`${label} can't be saved: symlink path is not valid UTF-8`);
  return text;
}

export interface CommandStore {
  ensureDir(): Promise<void>;
  scan(): Promise<Snapshot>;
  get(name: string): Promise<Command | null>;
  save(input: SaveInput): Promise<{ revision: string }>;
  remove(input: { fileName: string; revision: string }): Promise<void>;
  addExamples(): Promise<ExampleResult[]>;
}

export interface StoreOptions {
  /** Runs after every mutation attempt, once scans can read the result. */
  onMutated?: () => void | Promise<void>;
  log?: (message: string) => void;
}

export function createCommandStore(dir: string, options: StoreOptions = {}): CommandStore {
  let mutationTail: Promise<unknown> = Promise.resolve();

  /** Keeps mutation revision checks and writes together. */
  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = mutationTail.then(fn);
    mutationTail = run.catch(() => {});
    return run;
  }

  async function mutated(): Promise<void> {
    try {
      await options.onMutated?.();
    } catch {
      // A failed push doesn't undo the write; the watcher will try again.
    }
  }

  async function ensureDir(): Promise<void> {
    try {
      await fs.mkdir(dir, { recursive: true });
    } catch (error) {
      const shown = displayDir(dir);
      const code = errorCode(error);
      let message: string | undefined;
      if (code === "EEXIST") {
        message = `The commands folder ${shown} is a file, not a folder. Move or remove it.`;
      } else if (code === "ENOTDIR") {
        message = `A parent of the commands folder ${shown} is a file, not a folder.`;
      } else if (code === "EACCES" || code === "EPERM") {
        message = `Couldn't create the commands folder ${shown}: permission denied.`;
      }
      if (message === undefined) throw error;
      options.log?.(`couldn't create ${dir}: ${errorMessage(error)}`);
      throw new Error(message, { cause: error });
    }
  }

  // oxlint-disable-next-line complexity -- one lstat/stat/read pass classifies each entry
  async function inspect(fileName: string): Promise<Entry | null> {
    const filePath = path.join(dir, fileName);
    const name = fileName.slice(0, -".md".length);
    let entryStat: Stats | undefined;
    let symlinkTarget: Buffer | undefined;
    let stat: Stats | undefined;
    function problem(error: string, revision?: string): Entry {
      return {
        kind: "problem",
        source: entryStat,
        symlinkTarget,
        stat,
        problem: {
          fileName,
          name,
          revision:
            revision ??
            (entryStat
              ? "l:" +
                hash(`${entryStat.dev}:${entryStat.ino}:${entryStat.size}:${entryStat.mtimeMs}`)
              : "l:missing"),
          error,
          deletable:
            !!entryStat && !entryStat.isDirectory() && FileNameSchema.safeParse(fileName).success,
        },
      };
    }

    try {
      entryStat = await fs.lstat(filePath);
      if (entryStat.isSymbolicLink()) {
        symlinkTarget = await fs.realpath(filePath, { encoding: "buffer" });
        stat = await fs.stat(symlinkTarget);
      } else {
        stat = entryStat;
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        return entryStat ? problem("Symlink target is missing") : null;
      }
      return problem(`Unreadable: ${errorMessage(error)}`);
    }
    if (!stat.isFile()) {
      return problem(stat.isDirectory() ? "Is a folder, not a file" : "Not a regular file");
    }
    if (stat.size > MAX_FILE_BYTES) return problem("File is over 256 KB");

    const openFlags =
      process.platform === "win32"
        ? "r"
        : fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK ?? 0) | (fsConstants.O_NOFOLLOW ?? 0);

    let content: Buffer | null;
    try {
      const handle = await fs.open(symlinkTarget ?? filePath, openFlags);
      try {
        stat = await handle.stat();
        if (!stat.isFile()) {
          return problem(stat.isDirectory() ? "Is a folder, not a file" : "Not a regular file");
        }
        if (stat.size > MAX_FILE_BYTES) return problem("File is over 256 KB");
        content = await readBounded(handle, stat.size);
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (errorCode(error) === "ENOENT") {
        if (!entryStat.isSymbolicLink()) return null;
        symlinkTarget = undefined;
        stat = undefined;
        return problem("Symlink target is missing");
      }
      return problem(`Unreadable: ${errorMessage(error)}`);
    }
    if (content === null) return problem("File is over 256 KB");
    const raw = content.toString("utf8");
    const revision = hash(content, symlinkTarget);
    if (!isUsableName(name)) {
      return problem(
        "Name not allowed: rename the file using lowercase letters, digits, and dashes, starting with a letter",
        revision,
      );
    }
    const parsed = parseCommandFile(raw);
    if (!parsed.body) {
      return problem("Template is empty", revision);
    }
    const warnings = [...parsed.warnings];
    if (usesShellBlocks(parsed.body)) {
      warnings.push(
        "Uses shell blocks (!`cmd`), which Paseo doesn't run; the command refuses to run",
      );
    }
    return {
      kind: "command",
      raw,
      validUtf8: content.equals(Buffer.from(raw)),
      source: entryStat,
      symlinkTarget,
      stat,
      command: {
        name,
        fileName,
        revision,
        description: parsed.description,
        descriptionEditable: parsed.descriptionEditable,
        template: parsed.body,
        warnings,
      },
    };
  }

  async function listNames(): Promise<string[]> {
    try {
      // On POSIX, the literal /. requires search permission; readdir(dir) can succeed at mode 0600.
      const entries = await fs.readdir(process.platform === "win32" ? dir : `${dir}/.`, {
        encoding: "buffer",
      });
      const names: string[] = [];
      for (const bytes of entries) {
        const name = bytes.toString("utf8");
        if (name.endsWith(".md") && name !== ".md" && bytes.equals(Buffer.from(name)))
          names.push(name);
      }
      return names;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    }
  }

  async function readSnapshot(): Promise<Snapshot> {
    const names = await listNames();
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

  async function readAfterMutations<T>(read: () => Promise<T>): Promise<T> {
    for (;;) {
      const tail = mutationTail;
      await tail;
      if (tail !== mutationTail) continue;
      // Read outside the queue so a slow file read cannot block a mutation.
      try {
        const result = await read();
        if (tail === mutationTail) return result;
      } catch (error) {
        if (tail === mutationTail) throw error;
      }
    }
  }

  async function get(name: string): Promise<Command | null> {
    return readAfterMutations(async () => {
      const fileName = name + ".md";
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!(await listNames()).includes(fileName)) return null;
        const entry = await inspect(fileName);
        if (entry?.kind !== "command") return null;
        try {
          await checkMetadata(path.join(dir, fileName), entry, `/${name}`);
          return entry.command;
        } catch {
          // Retry once if an external edit raced with the read.
        }
      }
      throw new Error(`Couldn't verify /${name} on disk after retrying. Try again.`);
    });
  }

  function filePathFor(name: string): string {
    if (!isUsableName(name)) throw new Error(`Name not allowed: ${name}`);
    return path.join(dir, name + ".md");
  }

  function requireFits(content: string): void {
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES) throw new Error("File is over 256 KB");
  }

  async function pathExists(filePath: string): Promise<boolean> {
    try {
      await fs.lstat(filePath);
      return true;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return false;
      throw error;
    }
  }

  async function discardStage(
    file: string,
    created: Stats | undefined,
    cause?: unknown,
  ): Promise<void> {
    try {
      const current = await fs.lstat(file);
      if (!created) throw new Error("Couldn't identify the staging file");
      if (current.dev === created.dev && current.ino === created.ino) await fs.unlink(file);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return;
      const message = `Couldn't clean up ${file}: ${errorMessage(error)}`;
      // The original failure stays the cause; the cleanup failure is in the message.
      // oxlint-disable-next-line preserve-caught-error -- cause is set, to `cause ?? error`
      throw new Error(cause === undefined ? message : `${errorMessage(cause)}; ${message}`, {
        cause: cause ?? error,
      });
    }
  }

  async function stageFile(target: string, content: string, mode?: number) {
    const file = path.join(path.dirname(target), `.paseo-${randomBytes(12).toString("hex")}.tmp`);
    const handle = await fs.open(file, "wx", mode).catch((error) => {
      if (errorCode(error) === "EEXIST")
        throw new Error(`Temporary file already exists: ${file}`, { cause: error });
      throw error;
    });
    let created: Stats | undefined;
    try {
      try {
        created = await handle.stat();
        await handle.writeFile(content, "utf8");
        if (mode !== undefined) await handle.chmod(mode);
      } finally {
        await handle.close();
      }
    } catch (error) {
      await discardStage(file, created, error);
      throw error;
    }
    return { file, created };
  }

  async function createExclusive(
    filePath: string,
    content: string,
    mode?: number,
    beforePublish?: () => Promise<void>,
  ): Promise<"added" | "exists"> {
    if (await pathExists(filePath)) return "exists";
    const windows = os.platform() === "win32";
    // Windows can clear the shared read-only bit when unlinking a hard link.
    if (windows && mode !== undefined && (mode & 0o200) === 0) {
      throw new Error(
        "Can't safely rename a read-only command on Windows. Rename the Markdown file directly.",
      );
    }
    const { file, created } = await stageFile(filePath, content, mode);
    try {
      await beforePublish?.();
    } catch (error) {
      await discardStage(file, created, error);
      throw error;
    }
    try {
      await fs.link(file, filePath);
    } catch (error) {
      await discardStage(file, created, error);
      const code = errorCode(error);
      if (code === "EEXIST") return "exists";
      // libuv maps Windows ERROR_INVALID_FUNCTION from CreateHardLinkW to EISDIR.
      if (
        code === "EPERM" ||
        code === "ENOTSUP" ||
        code === "EOPNOTSUPP" ||
        code === "ENOSYS" ||
        (windows && code === "EISDIR")
      ) {
        throw new Error(
          `Can't safely publish ${path.basename(filePath)}: hard link failed (${errorMessage(error)}). ` +
            "Create or rename the Markdown file directly.",
          { cause: error },
        );
      }
      throw error;
    }
    try {
      await discardStage(file, created);
    } catch (error) {
      // A successful publication remains successful even if the hidden stage can't be removed.
      options.log?.(errorMessage(error));
    }
    return "added";
  }

  async function replaceFile(
    target: string,
    content: string,
    mode: number,
    beforeReplace: () => Promise<unknown>,
  ): Promise<void> {
    const { file, created } = await stageFile(target, content, mode);
    try {
      await beforeReplace();
      await fs.rename(file, target);
    } catch (error) {
      await discardStage(file, created, error);
      throw error;
    }
  }

  async function requireCurrent(fileName: string, revision: string | undefined, label: string) {
    if (revision === undefined) throw new Error("revision is required");
    if (!(await listNames()).includes(fileName)) throw new Error(`${label} was deleted on disk`);
    const entry = await inspect(fileName);
    if (!entry) throw new Error(`${label} was deleted on disk`);
    if (
      entry.kind === "command"
        ? entry.command.revision !== revision
        : entry.problem.revision !== revision
    ) {
      throw new Error(`${label} changed on disk`);
    }
    return entry;
  }

  // oxlint-disable-next-line complexity -- revision checks and writes stay in one serialized transaction
  async function save(input: SaveInput): Promise<{ revision: string }> {
    if (!input.template.trim()) throw new Error("Template required");
    const filePath = filePathFor(input.name);
    const label = `/${input.previousName ?? input.name}`;

    if (input.previousName === undefined) {
      const content = writeCommandFile(null, input.description, input.template);
      requireFits(content);
      await ensureDir();
      if ((await createExclusive(filePath, content)) === "exists")
        throw new Error(`/${input.name} name exists`);
      return { revision: hash(content) };
    }

    const previousPath = filePathFor(input.previousName);
    const previousFile = input.previousName + ".md";
    const entry = await requireCurrent(previousFile, input.revision, label);
    if (entry.kind !== "command")
      throw new Error(`${label} can't be edited: ${entry.problem.error}`);
    const renamed = previousPath !== filePath;
    const { source, symlinkTarget } = entry;
    const mode = entry.stat.mode & 0o7777;
    const symlink = symlinkTarget !== undefined;
    const target = symlink ? decodeSavePath(symlinkTarget, label) : previousPath;
    const keepContents =
      renamed &&
      collapseWhitespace(input.description) === entry.command.description &&
      (input.template === entry.command.template ||
        normalizeTemplate(input.template) === entry.command.template);
    const content = keepContents
      ? entry.raw
      : writeCommandFile(entry.raw, input.description, input.template);
    const unchangedLinkRename = renamed && symlink && content === entry.raw;
    if (!unchangedLinkRename && !entry.validUtf8)
      throw new Error(`${label} can't be saved: file contents are not valid UTF-8`);
    if (!keepContents) requireFits(content);
    const revision = unchangedLinkRename ? entry.command.revision : hash(content, symlinkTarget);

    async function checkSource(expected = input.revision, expectedMode?: number) {
      const checked = await requireCurrent(previousFile, expected, label);
      if (
        checked.kind !== "command" ||
        checked.source.ino !== source.ino ||
        checked.source.dev !== source.dev ||
        checked.source.mode !== source.mode ||
        (expectedMode !== undefined && (checked.stat.mode & 0o7777) !== expectedMode) ||
        (symlink && !checked.symlinkTarget?.equals(symlinkTarget))
      ) {
        throw new Error(`${label} changed on disk`);
      }
      return checked;
    }

    async function checkSourceBeforeWrite(expectedMode?: number) {
      const checked = await checkSource(input.revision, expectedMode);
      await checkMetadata(previousPath, checked, label);
    }

    async function checkRename(
      sourceRevision: string | undefined,
      destinationRevision: string | undefined,
      expectedMode?: number,
    ) {
      const old = await checkSource(sourceRevision, expectedMode);
      const name = `/${input.name}`;
      const destination = await requireCurrent(input.name + ".md", destinationRevision, name);
      if (destination.kind !== "command") throw new Error(`${name} changed on disk`);
      // The destination read can race with changes to either name or their shared target.
      await checkMetadata(previousPath, old, label);
      await checkMetadata(filePath, destination, name);
      return old;
    }

    let published = false;
    async function publishLink(link: string, expectedMode?: number): Promise<void> {
      await checkSourceBeforeWrite(expectedMode);
      try {
        await fs.symlink(link, filePath);
      } catch (error) {
        const code = errorCode(error);
        if (code === "EEXIST") throw new Error(`/${input.name} name exists`, { cause: error });
        if (code === "EPERM" && os.platform() === "win32") {
          throw new Error(
            `Can't rename ${label} to /${input.name}: Windows refused to create the new symlink (EPERM). ` +
              "Try enabling Developer Mode on the daemon host, running the Paseo daemon with permission to create symlinks, " +
              "or renaming the symlink manually.",
            { cause: error },
          );
        }
        throw error;
      }
      published = true;
    }

    try {
      if (!renamed) {
        await replaceFile(target, content, mode, () => checkSourceBeforeWrite(mode));
      } else if (!symlink) {
        if (
          (await createExclusive(filePath, content, mode, () => checkSourceBeforeWrite(mode))) ===
          "exists"
        ) {
          throw new Error(`/${input.name} name exists`);
        }
        published = true;
      } else {
        const link = decodeSavePath(await fs.readlink(previousPath, { encoding: "buffer" }), label);
        if (unchangedLinkRename) {
          await publishLink(link);
        } else {
          await replaceFile(target, content, mode, async () => {
            // Claim the new name before changing the shared target.
            await publishLink(link, mode);
            await checkRename(input.revision, input.revision, mode);
          });
        }
      }

      if (renamed) {
        const old = await checkRename(symlink ? revision : input.revision, revision);
        // shortcut: lstat and unlink aren't atomic, revisit if conditional unlink becomes available.
        if (!sameMetadata(old.source, await fs.lstat(previousPath)))
          throw new Error(`${label} changed on disk`);
        await fs.unlink(previousPath);
      }
    } catch (error) {
      if (!published) throw error;
      throw new Error(
        `Created /${input.name}, but couldn't finish renaming /${input.previousName} (${errorMessage(error)}). Check both names before retrying.`,
        { cause: error },
      );
    }
    return { revision };
  }

  async function remove(input: { fileName: string; revision: string }): Promise<void> {
    const { fileName } = input;
    if (path.basename(fileName) !== fileName || !FileNameSchema.safeParse(fileName).success) {
      throw new Error("Invalid file name");
    }
    const entry = await requireCurrent(fileName, input.revision, fileName);
    if (entry.kind === "problem" && !entry.problem.deletable)
      throw new Error(`${fileName} can't be deleted`);
    const filePath = path.join(dir, fileName);
    await checkMetadata(filePath, entry, fileName);
    // Removes a symlink itself, not its target.
    await fs.unlink(filePath);
  }

  async function addExamples(): Promise<ExampleResult[]> {
    const results: ExampleResult[] = [];
    for (const example of EXAMPLES) {
      try {
        const filePath = filePathFor(example.name);
        await ensureDir();
        const status = await createExclusive(filePath, example.content);
        results.push({ name: example.name, status });
      } catch (error) {
        results.push({ name: example.name, status: "failed", error: errorMessage(error) });
      }
    }
    return results;
  }

  const afterMutation =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A) => {
      try {
        return await serialize(() => fn(...args));
      } finally {
        // Refresh outside the queue since it can request a scan.
        await mutated();
      }
    };

  return {
    ensureDir,
    scan: () => readAfterMutations(readSnapshot),
    get,
    save: afterMutation(save),
    remove: afterMutation(remove),
    addExamples: afterMutation(addExamples),
  };
}
