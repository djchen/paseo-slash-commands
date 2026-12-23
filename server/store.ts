// Command files in the daemon user's commands folder. Invariants:
// - Revision checks and writes run serialized in one queue. Overlapping reads retry. Refresh outside
//   the queue (it can request a scan, which would deadlock), even on failure: a rename may publish
//   before its unlink fails.
// - In-place saves atomically replace the resolved symlink target; delete unlinks only the entry.
//   Create and rename never overwrite: publish staged files with `fs.link`, links with `fs.symlink`.
// - Revisions hash raw bytes and resolved link targets (see `server/watch.ts`).
// - `ParsedFile`s (warnings included) are cached by revision per store. Only a scan accepted by
//   `readAfterMutations` and started since the last `releaseCaches` (the watcher's `onIdle`)
//   publishes its map; standalone reads use the cache without growing it. Copy warnings and preset
//   values/errors out of the cache.
// - EMFILE/ENFILE fail the whole read, never become a single entry's problem. A scan that hits them
//   reruns serially once, and `mapLimit` settles in-flight reads before it rejects.
// - `commands.set-pinned` reuses the in-place save transaction (`sourceChecks` + `replaceInPlace`)
//   and returns the current revision for a no-op.
import { isUtf8 } from "node:buffer";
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
  type SetPinnedInput,
  type Snapshot,
  UNQUOTED_HINT_WARNING,
} from "../shared/commands";
import { errorMessage } from "../shared/errors";
import { isReserved } from "../shared/reserved";
import { normalizeTemplate } from "../shared/template";
import { EXAMPLES } from "./examples";
import {
  describeFsError,
  errorCode,
  FsFailure,
  fsFailureReason,
  isFdLimitError,
} from "./fs-errors";
import {
  parseCommandFile,
  presetUnchanged,
  setPinnedInFile,
  writeCommandFile,
  type ParsedFile,
} from "./frontmatter";

export const MAX_FILE_BYTES = 256 * 1024;

export function defaultCommandsDir(): string {
  return path.join(os.homedir(), ".config", "paseo-commands");
}

/** The folder for messages, with the home directory shown as `~`. */
export function displayDir(dir: string): string {
  const home = os.homedir();
  const relative = path.relative(home, dir);
  const outside = relative === ".." || relative.startsWith(`..${path.sep}`);
  if (!home || outside || path.isAbsolute(relative)) return dir;
  return relative ? path.join("~", relative) : "~";
}

interface CommandEntry {
  kind: "command";
  command: Command;
  /** The bytes read, decoded only by the mutations that rewrite them. */
  content: Buffer;
  source: Stats;
  symlinkTarget?: Buffer;
  stat: Stats;
}

type Entry =
  | CommandEntry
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

/** A file changed under a mutation. `reason` is a fragment for use inside other messages. */
class ConflictError extends Error {
  readonly reason: string;
  readonly advice?: string;
  constructor(reason: string, advice?: string, options?: ErrorOptions) {
    super(advice ? `${reason}. ${advice}` : `${reason}.`, options);
    this.reason = reason;
    this.advice = advice;
  }
}

/** A fragment for use inside another message: no advice and no final period. */
function shortReason(error: unknown): string {
  if (error instanceof ConflictError) return error.reason;
  return (fsFailureReason(error) ?? errorMessage(error)).trim().replace(/(?<!\.)\.$/, "");
}

function changedError(label: string): ConflictError {
  return new ConflictError(`${label} changed since you opened it`, "Reload and try again.");
}

function deletedError(label: string): ConflictError {
  return new ConflictError(`${label} was deleted since you opened it`);
}

/** Delete starts from the list's confirmation, which keeps the revision it opened with. */
function deleteChangedError(label: string): ConflictError {
  return new ConflictError(
    `${label} changed before it could be deleted`,
    "Cancel, check the updated list, and delete again.",
  );
}

function deleteDeletedError(label: string): ConflictError {
  return new ConflictError(`${label} was already deleted`);
}

/** The destination of a rename, which the user never opened. */
function renameTargetError(label: string): ConflictError {
  return new ConflictError(`${label} changed while renaming`, "Check both names before retrying.");
}

async function checkMetadata(
  file: string,
  checked: Entry,
  conflict: () => ConflictError,
): Promise<void> {
  const { source, symlinkTarget, stat } = checked;
  if (
    !source ||
    !sameMetadata(source, await fs.lstat(file)) ||
    (symlinkTarget !== undefined &&
      stat !== undefined &&
      (!(await fs.realpath(file, { encoding: "buffer" })).equals(symlinkTarget) ||
        !sameMetadata(stat, await fs.stat(symlinkTarget))))
  ) {
    throw conflict();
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
    // Probe for EOF with one byte once the stat size is read; a file that grew gets larger reads.
    nextSize = total === initialSize ? 1 : 16 * 1024;
  }
  if (total > MAX_FILE_BYTES) return null;
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
}

/** Files a scan reads at once, so large folders stay well under the process's open-file limit. */
const SCAN_CONCURRENCY = 16;

/**
 * Like `Promise.all(items.map(fn))`, but with at most `limit` calls in flight. Keeps item order. On
 * failure it rejects with the first error once in-flight calls settle, so none outlive it.
 */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  let failed = false;
  let firstError: unknown;
  async function work(): Promise<void> {
    while (!failed && next < items.length) {
      const index = next++;
      try {
        results[index] = await fn(items[index]!);
      } catch (error) {
        // Stop handing out work, and let the other workers finish their current call.
        if (!failed) firstError = error;
        failed = true;
      }
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, work);
  await Promise.all(workers);
  if (failed) throw firstError;
  return results;
}

function decodeSavePath(bytes: Buffer, label: string): string {
  const text = bytes.toString("utf8");
  // shortcut: saves need UTF-8 paths, use byte-safe path construction to support other filenames.
  if (!isUtf8(bytes))
    throw new Error(
      `${label} can't be saved: symlink path is not valid UTF-8. Edit the file in a text editor.`,
    );
  return text;
}

export interface CommandStore {
  ensureDir(): Promise<void>;
  scan(): Promise<Snapshot>;
  get(name: string): Promise<Command | null>;
  save(input: SaveInput): Promise<{ revision: string }>;
  remove(input: { fileName: string; revision: string }): Promise<void>;
  setPinned(input: SetPinnedInput): Promise<{ revision: string }>;
  addExamples(): Promise<ExampleResult[]>;
  /** Drops cached parses, for when nothing is watching. Scans already running don't refill it. */
  releaseCaches(): void;
}

export interface StoreOptions {
  /** Runs after every mutation attempt, once scans can read the result. */
  onMutated?: () => void | Promise<void>;
  log?: (message: string) => void;
}

/** Parsed headers by revision. Only pure parse results: never paths, metadata, handles or ASTs. */
type ParseCache = Map<string, ParsedFile>;

function decodeContent(content: Buffer): { raw: string; validUtf8: boolean } {
  return { raw: content.toString("utf8"), validUtf8: isUtf8(content) };
}

export function createCommandStore(dir: string, options: StoreOptions = {}): CommandStore {
  let mutationTail: Promise<unknown> = Promise.resolve();
  let loggedSerialRecovery = false;
  /** The last accepted scan's parses, so unchanged files aren't parsed again on every poll. */
  let parseCache: ParseCache = new Map();
  /** Bumped by `releaseCaches`, so a scan that started before it doesn't publish its parses. */
  let cacheGeneration = 0;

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
        // An unsearchable ancestor blocks mkdir and lstat alike, so we can't tell which applies.
        message = `Couldn't create or access the commands folder ${shown}: permission denied.`;
      }
      if (message === undefined) throw error;
      options.log?.(`couldn't create or access ${dir}: ${errorMessage(error)}`);
      throw new Error(message, { cause: error });
    }
  }

  /**
   * The parse for `revision`, from the last accepted scan or this one. `next` is the cache a scan is
   * building; standalone inspections read the cache without growing it.
   */
  function parsedFor(revision: string, content: Buffer, next: ParseCache | undefined): ParsedFile {
    const parsed =
      parseCache.get(revision) ?? next?.get(revision) ?? parseCommandFile(content.toString("utf8"));
    next?.set(revision, parsed);
    return parsed;
  }

  // oxlint-disable-next-line complexity -- one lstat/stat/read pass classifies each entry
  async function inspect(fileName: string, next?: ParseCache): Promise<Entry | null> {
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
      if (isFdLimitError(error)) throw error;
      if (errorCode(error) === "ENOENT") {
        return entryStat ? problem("Symlink target is missing") : null;
      }
      return problem(`Can't read the file: ${describeFsError(error)}`);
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
      if (isFdLimitError(error)) throw error;
      if (errorCode(error) === "ENOENT") {
        if (!entryStat.isSymbolicLink()) return null;
        symlinkTarget = undefined;
        stat = undefined;
        return problem("Symlink target is missing");
      }
      return problem(`Can't read the file: ${describeFsError(error)}`);
    }
    if (content === null) return problem("File is over 256 KB");
    const revision = hash(content, symlinkTarget);
    if (!isUsableName(name)) {
      return problem(
        "Name not allowed: rename the file using lowercase letters, digits, and dashes, starting with a letter",
        revision,
      );
    }
    const parsed = parsedFor(revision, content, next);
    if (!parsed.body) {
      return problem("Template is empty", revision);
    }
    return {
      kind: "command",
      content,
      source: entryStat,
      symlinkTarget,
      stat,
      command: {
        name,
        fileName,
        revision,
        description: parsed.description,
        descriptionEditable: parsed.descriptionEditable,
        ...(parsed.argumentHint ? { argumentHint: parsed.argumentHint } : {}),
        argumentHintEditable: parsed.argumentHintEditable,
        template: parsed.body,
        warnings: [...parsed.warnings],
        // Copies, so a caller mutating the command can't change the cached parse.
        ...(parsed.preset
          ? {
              preset: {
                values: { ...parsed.preset.values },
                errors: parsed.preset.errors.map((error) => ({ ...error })),
              },
            }
          : {}),
        presetEditable: parsed.presetEditable,
        ...(parsed.pinned ? { pinned: true as const } : {}),
        pinnedEditable: parsed.pinnedEditable,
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
        if (name.endsWith(".md") && name !== ".md" && isUtf8(bytes)) names.push(name);
      }
      return names;
    } catch (error) {
      if (errorCode(error) === "ENOENT") return [];
      throw error;
    }
  }

  /** Reads every file, returning the parses it used for `scan` to keep if the result is accepted. */
  async function readSnapshot(): Promise<{ snapshot: Snapshot; cache: ParseCache }> {
    const names = await listNames();
    names.sort();
    // A fresh map per attempt, shared by the serial rerun so it doesn't parse files again.
    const cache: ParseCache = new Map();
    // Keep only what the snapshot needs, so finished reads don't hold their bytes and metadata.
    async function read(name: string) {
      const entry = await inspect(name, cache);
      if (!entry) return null;
      return entry.kind === "command"
        ? { kind: entry.kind, command: entry.command }
        : { kind: entry.kind, problem: entry.problem };
    }
    let results;
    try {
      results = await mapLimit(names, SCAN_CONCURRENCY, read);
      loggedSerialRecovery = false;
    } catch (error) {
      // Out of descriptors: one file at a time still works with a single free descriptor.
      if (!isFdLimitError(error) || names.length <= 1) throw error;
      results = await mapLimit(names, 1, read);
      if (!loggedSerialRecovery) {
        options.log?.(`scan recovered by reading one file at a time after ${errorCode(error)}`);
        loggedSerialRecovery = true;
      }
    }
    const snapshot: Snapshot = { commands: [], problems: [] };
    for (const result of results) {
      if (!result) continue;
      if (result.kind === "command") snapshot.commands.push(result.command);
      else snapshot.problems.push(result.problem);
    }
    return { snapshot, cache };
  }

  async function scan(): Promise<Snapshot> {
    const generation = cacheGeneration;
    const { snapshot, cache } = await readAfterMutations(readSnapshot);
    // Only an accepted scan replaces the cache, which also drops parses of removed revisions.
    if (generation === cacheGeneration) parseCache = cache;
    return snapshot;
  }

  function releaseCaches(): void {
    parseCache = new Map();
    cacheGeneration++;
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

  function get(name: string): Promise<Command | null> {
    return explainFsErrors(
      "read",
      () => `/${name}`,
      () => readCommand(name),
    );
  }

  async function readCommand(name: string): Promise<Command | null> {
    return readAfterMutations(async () => {
      const fileName = name + ".md";
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!(await listNames()).includes(fileName)) return null;
        const entry = await inspect(fileName);
        if (entry?.kind !== "command") return null;
        try {
          await checkMetadata(path.join(dir, fileName), entry, () => changedError(`/${name}`));
          return entry.command;
        } catch (error) {
          // Retry once if an external edit raced with the read; report other failures.
          if (!(error instanceof ConflictError) && errorCode(error) !== "ENOENT") throw error;
        }
      }
      throw new Error(`/${name} kept changing while it was being read. Try again.`);
    });
  }

  function filePathFor(name: string): string {
    if (!isUsableName(name)) throw new Error(`Name not allowed: ${name}`);
    return path.join(dir, name + ".md");
  }

  function requireFits(content: string): void {
    if (Buffer.byteLength(content, "utf8") > MAX_FILE_BYTES)
      throw new Error("Too large to save: over 256 KB");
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
      if (cause === undefined) throw error;
      options.log?.(`couldn't remove temporary file ${file}: ${errorMessage(error)}`);
      // The original failure stays the cause; the cleanup failure is in the message, without the path.
      // Our own code-less errors (e.g. an unidentified stage) are internal detail; the log has them.
      const detail = errorCode(error) === undefined ? "" : `: ${describeFsError(error)}`;
      const message = `${shortReason(cause)}; also couldn't clean up a temporary file${detail}`;
      // Keep a conflict's advice (e.g. "Reload and try again.") after the cleanup clause.
      // oxlint-disable-next-line preserve-caught-error -- the original failure is the cause
      if (cause instanceof ConflictError) throw new ConflictError(message, cause.advice, { cause });
      // oxlint-disable-next-line preserve-caught-error -- the original failure is the cause
      throw fsFailureReason(cause) === undefined
        ? new Error(message, { cause })
        : new FsFailure(message, { cause });
    }
  }

  async function stageFile(target: string, content: string, mode?: number) {
    const file = path.join(path.dirname(target), `.paseo-${randomBytes(12).toString("hex")}.tmp`);
    const handle = await fs.open(file, "wx", mode).catch((error) => {
      if (errorCode(error) === "EEXIST")
        throw new FsFailure("a leftover temporary file is in the way. Try again.", {
          cause: error,
        });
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
      const code = errorCode(error);
      if (code === "EEXIST") {
        // Another writer won the name; a leftover stage doesn't change that.
        await discardStage(file, created).catch((cleanup) =>
          options.log?.(`couldn't remove temporary file: ${errorMessage(cleanup)}`),
        );
        return "exists";
      }
      let failure = error;
      // Linux reports a file system without hard links (e.g. vfat, exFAT) as EPERM; on Windows
      // EPERM is access denied. libuv maps Windows ERROR_INVALID_FUNCTION from CreateHardLinkW
      // to EISDIR.
      if (
        (code === "EPERM" && os.platform() === "linux") ||
        code === "ENOTSUP" ||
        code === "EOPNOTSUPP" ||
        code === "ENOSYS" ||
        (windows && code === "EISDIR")
      ) {
        options.log?.(`hard link failed for ${filePath}: ${errorMessage(error)}`);
        // EPERM has rarer causes too, so the message keeps the code as a clue.
        const detail = code === "EPERM" ? " (EPERM)" : "";
        failure = new FsFailure(
          `this file system doesn't support the hard links used to avoid overwriting files${detail}. ` +
            `Create or rename the file in ${displayDir(dir)} instead.`,
          { cause: error },
        );
      }
      // Build the hard-link advice first so a cleanup failure keeps it.
      await discardStage(file, created, failure);
      throw failure;
    }
    try {
      await discardStage(file, created);
    } catch (error) {
      // A successful publication remains successful even if the hidden stage can't be removed.
      options.log?.(`couldn't remove temporary file after saving: ${errorMessage(error)}`);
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

  /** `label` names an entry that still exists; a missing one is named by `fileName`'s label. */
  async function requireCurrent(
    fileName: string,
    revision: string | undefined,
    label: string | ((entry: Entry) => string),
    conflict: {
      changed: (label: string) => ConflictError;
      deleted: (label: string) => ConflictError;
    } = {
      changed: changedError,
      deleted: deletedError,
    },
  ) {
    if (revision === undefined) throw new Error("revision is required");
    const missingLabel = typeof label === "string" ? label : fileName;
    if (!(await listNames()).includes(fileName)) throw conflict.deleted(missingLabel);
    const entry = await inspect(fileName);
    if (!entry) throw conflict.deleted(missingLabel);
    if (
      entry.kind === "command"
        ? entry.command.revision !== revision
        : entry.problem.revision !== revision
    ) {
      throw conflict.changed(typeof label === "string" ? label : label(entry));
    }
    return entry;
  }

  /** Reports file-system failures as `Couldn't <verb> <label>: <reason>`, logging the raw error. */
  async function explainFsErrors<T>(
    verb: string,
    label: () => string,
    run: () => Promise<T>,
  ): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const reason = fsFailureReason(error);
      if (reason === undefined) throw error;
      options.log?.(`couldn't ${verb} ${label()}: ${errorMessage(error)}`);
      throw new Error(`Couldn't ${verb} ${label()}: ${reason}`, { cause: error });
    }
  }

  /**
   * Checks that `fileName` is still the entry `entry` read: the same revision, directory entry,
   * mode, and symlink target. `checkBeforeWrite` also compares metadata just before a write.
   */
  function sourceChecks(fileName: string, label: string, entry: CommandEntry) {
    const filePath = path.join(dir, fileName);
    const { source, symlinkTarget } = entry;
    async function checkSource(expected: string | undefined, expectedMode?: number) {
      const checked = await requireCurrent(fileName, expected, label);
      if (
        checked.kind !== "command" ||
        checked.source.ino !== source.ino ||
        checked.source.dev !== source.dev ||
        checked.source.mode !== source.mode ||
        (expectedMode !== undefined && (checked.stat.mode & 0o7777) !== expectedMode) ||
        (symlinkTarget !== undefined && !checked.symlinkTarget?.equals(symlinkTarget))
      ) {
        throw changedError(label);
      }
      return checked;
    }
    async function checkBeforeWrite(expected: string | undefined, expectedMode?: number) {
      const checked = await checkSource(expected, expectedMode);
      await checkMetadata(filePath, checked, () => changedError(label));
    }
    return { checkSource, checkBeforeWrite };
  }

  /**
   * Atomically replaces a command's file, or a symlink's resolved target (the link stays), keeping
   * its mode, after checking that it's still at `revision`.
   */
  async function replaceInPlace(
    fileName: string,
    revision: string | undefined,
    label: string,
    entry: CommandEntry,
    content: string,
  ): Promise<void> {
    const mode = entry.stat.mode & 0o7777;
    const target =
      entry.symlinkTarget !== undefined
        ? decodeSavePath(entry.symlinkTarget, label)
        : path.join(dir, fileName);
    const { checkBeforeWrite } = sourceChecks(fileName, label, entry);
    await replaceFile(target, content, mode, () => checkBeforeWrite(revision, mode));
  }

  function save(input: SaveInput): Promise<{ revision: string }> {
    const label = `/${input.previousName ?? input.name}`;
    return explainFsErrors(
      "save",
      () => label,
      () => saveFile(input, label),
    );
  }

  // oxlint-disable-next-line complexity -- revision checks and writes stay in one serialized transaction
  async function saveFile(input: SaveInput, label: string): Promise<{ revision: string }> {
    if (!input.template.trim()) throw new Error("Template required");
    // Paseo drops a plugin command with a built-in name; renaming away from one still works.
    if (isReserved(input.name)) {
      throw new Error(`/${input.name} is reserved by Paseo. Choose another name.`);
    }
    const filePath = filePathFor(input.name);

    if (input.previousName === undefined) {
      const content = writeCommandFile(null, input);
      requireFits(content);
      await ensureDir();
      if ((await createExclusive(filePath, content)) === "exists")
        throw new Error(`/${input.name} already exists. Choose another name.`);
      return { revision: hash(content) };
    }

    const previousPath = filePathFor(input.previousName);
    const previousFile = input.previousName + ".md";
    const entry = await requireCurrent(previousFile, input.revision, label);
    if (entry.kind !== "command")
      throw new Error(`${label} can't be edited: ${entry.problem.error}`);
    const renamed = previousPath !== filePath;
    const { symlinkTarget } = entry;
    const symlink = symlinkTarget !== undefined;
    // A supplied hint rewrites an editable unquoted `[…]` hint so the saved file gets its quotes.
    // Renaming a link otherwise unchanged stays a new link: never rewrite its shared target for this.
    const requotesHint =
      !(renamed && symlink) &&
      input.argumentHint !== undefined &&
      entry.command.argumentHintEditable !== false &&
      entry.command.warnings.includes(UNQUOTED_HINT_WARNING);
    const keepContents =
      renamed &&
      !requotesHint &&
      collapseWhitespace(input.description) === entry.command.description &&
      (input.argumentHint === undefined ||
        collapseWhitespace(input.argumentHint) === (entry.command.argumentHint ?? "")) &&
      (input.template === entry.command.template ||
        normalizeTemplate(input.template) === entry.command.template) &&
      presetUnchanged(entry.command.preset, input.preset);
    const { raw, validUtf8 } = decodeContent(entry.content);
    const content = keepContents ? raw : writeCommandFile(raw, input);
    const unchangedLinkRename = renamed && symlink && content === raw;
    if (!unchangedLinkRename && !validUtf8)
      throw new Error(
        `${label} can't be saved: file contents are not valid UTF-8. Edit the file in a text editor.`,
      );
    if (!keepContents) requireFits(content);
    const revision = unchangedLinkRename ? entry.command.revision : hash(content, symlinkTarget);

    if (!renamed) {
      await replaceInPlace(previousFile, input.revision, label, entry, content);
      return { revision };
    }

    const mode = entry.stat.mode & 0o7777;
    const { checkSource, checkBeforeWrite } = sourceChecks(previousFile, label, entry);
    const checkSourceBeforeWrite = (expectedMode?: number) =>
      checkBeforeWrite(input.revision, expectedMode);

    async function checkRename(
      sourceRevision: string | undefined,
      destinationRevision: string | undefined,
      expectedMode?: number,
    ) {
      const old = await checkSource(sourceRevision, expectedMode);
      const name = `/${input.name}`;
      const destination = await requireCurrent(input.name + ".md", destinationRevision, name, {
        changed: renameTargetError,
        deleted: renameTargetError,
      });
      if (destination.kind !== "command") throw renameTargetError(name);
      // The destination read can race with changes to either name or their shared target.
      await checkMetadata(previousPath, old, () => changedError(label));
      await checkMetadata(filePath, destination, () => renameTargetError(name));
      return old;
    }

    let published = false;
    async function publishLink(link: string, expectedMode?: number): Promise<void> {
      await checkSourceBeforeWrite(expectedMode);
      try {
        await fs.symlink(link, filePath);
      } catch (error) {
        const code = errorCode(error);
        if (code === "EEXIST")
          throw new Error(`/${input.name} already exists. Choose another name.`, { cause: error });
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
      if (!symlink) {
        if (
          (await createExclusive(filePath, content, mode, () => checkSourceBeforeWrite(mode))) ===
          "exists"
        ) {
          throw new Error(`/${input.name} already exists. Choose another name.`);
        }
        published = true;
      } else {
        const link = decodeSavePath(await fs.readlink(previousPath, { encoding: "buffer" }), label);
        if (unchangedLinkRename) {
          await publishLink(link);
        } else {
          const target = decodeSavePath(symlinkTarget, label);
          await replaceFile(target, content, mode, async () => {
            // Claim the new name before changing the shared target.
            await publishLink(link, mode);
            await checkRename(input.revision, input.revision, mode);
          });
        }
      }

      const old = await checkRename(symlink ? revision : input.revision, revision);
      // shortcut: lstat and unlink aren't atomic, revisit if conditional unlink becomes available.
      if (!sameMetadata(old.source, await fs.lstat(previousPath))) throw changedError(label);
      await fs.unlink(previousPath);
    } catch (error) {
      if (!published) throw error;
      options.log?.(`couldn't finish renaming ${previousPath}: ${errorMessage(error)}`);
      throw new Error(
        `Created /${input.name}, but couldn't finish renaming /${input.previousName} (${shortReason(error)}). Check both names before retrying.`,
        { cause: error },
      );
    }
    return { revision };
  }

  function remove(input: { fileName: string; revision: string }): Promise<void> {
    const { fileName } = input;
    // Commands are `/name`, invalid files `name.md`; known once the entry is read.
    let label = fileName;
    const labelFor = (entry: Entry) =>
      (label = entry.kind === "command" ? `/${entry.command.name}` : fileName);
    return explainFsErrors(
      "delete",
      () => label,
      async () => {
        if (path.basename(fileName) !== fileName || !FileNameSchema.safeParse(fileName).success) {
          throw new Error("Invalid file name");
        }
        const entry = await requireCurrent(fileName, input.revision, labelFor, {
          changed: deleteChangedError,
          deleted: deleteDeletedError,
        });
        labelFor(entry);
        if (entry.kind === "problem" && !entry.problem.deletable)
          throw new Error(`${fileName} can't be deleted: ${entry.problem.error}`);
        const filePath = path.join(dir, fileName);
        await checkMetadata(filePath, entry, () => deleteChangedError(label));
        // Removes a symlink itself, not its target.
        await fs.unlink(filePath);
      },
    );
  }

  function setPinned(input: SetPinnedInput): Promise<{ revision: string }> {
    const label = `/${input.name}`;
    const verb = input.pinned ? "pin" : "unpin";
    return explainFsErrors(
      verb,
      () => label,
      async () => {
        const fileName = path.basename(filePathFor(input.name));
        const entry = await requireCurrent(fileName, input.revision, label);
        if (entry.kind !== "command")
          throw new Error(`${label} can't be ${verb}ned: ${entry.problem.error}`);
        if ((entry.command.pinned === true) === input.pinned) return { revision: input.revision };
        const { raw, validUtf8 } = decodeContent(entry.content);
        if (!validUtf8)
          throw new Error(
            `${label} can't be ${verb}ned: file contents are not valid UTF-8. Edit the file in a text editor.`,
          );
        // Throws when the pin can't be safely changed (pinnedEditable is false).
        const content = setPinnedInFile(raw, input.pinned);
        requireFits(content);
        await replaceInPlace(fileName, input.revision, label, entry, content);
        return { revision: hash(content, entry.symlinkTarget) };
      },
    );
  }

  async function addExamples(): Promise<ExampleResult[]> {
    await explainFsErrors("create", () => `the commands folder ${displayDir(dir)}`, ensureDir);
    const results: ExampleResult[] = [];
    for (const example of EXAMPLES) {
      try {
        const filePath = filePathFor(example.name);
        const status = await createExclusive(filePath, example.content);
        results.push({ name: example.name, status });
      } catch (error) {
        const reason = fsFailureReason(error);
        if (reason !== undefined) {
          options.log?.(`couldn't add /${example.name}: ${errorMessage(error)}`);
        }
        results.push({
          name: example.name,
          status: "failed",
          error: reason ?? errorMessage(error),
        });
      }
    }
    return results;
  }

  const afterMutation =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A) => {
      // Keep mutation revision checks and writes together.
      const run = mutationTail.then(() => fn(...args));
      mutationTail = run.catch(() => {});
      try {
        return await run;
      } finally {
        // Refresh outside the queue since it can request a scan.
        try {
          await options.onMutated?.();
        } catch {
          // A failed push doesn't undo the write; the watcher will try again.
        }
      }
    };

  return {
    ensureDir,
    scan,
    get,
    save: afterMutation(save),
    remove: afterMutation(remove),
    setPinned: afterMutation(setPinned),
    addExamples: afterMutation(addExamples),
    releaseCaches,
  };
}
