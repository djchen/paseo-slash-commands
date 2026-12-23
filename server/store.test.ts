import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCommandStore, displayDir, MAX_FILE_BYTES, type CommandStore } from "./store";
import { parseCommandFile } from "./frontmatter";
import { UNQUOTED_HINT_WARNING } from "../shared/commands";
import { SHELL_BLOCK_WARNING } from "../shared/template";
import { deferred } from "../test/deferred";

// Spies on the real parser, so tests can count parses.
vi.mock("./frontmatter", { spy: true });

let root: string;
let dir: string;
let store: CommandStore;
let mutations: number;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "slash-commands-"));
  dir = path.join(root, "commands");
  mutations = 0;
  store = createCommandStore(dir, { onMutated: () => void mutations++ });
  await store.ensureDir();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

const write = (name: string, content: string) => fs.writeFile(path.join(dir, name), content);
const read = (name: string) => fs.readFile(path.join(dir, name), "utf8");
const readLink = async (file: string) => (await fs.readlink(file)).split(path.sep).join("/");
const errno = (code: string, message = code) => Object.assign(new Error(message), { code });
/** Saves `template` over `/from` at `revision`, renaming it to `/to` when given. */
const edit = (from: string, revision: string, template: string, to = from) =>
  store.save({ name: to, previousName: from, revision, description: "", template });

function stageCalls(openSpy: { mock: { calls: readonly unknown[][] } }) {
  return openSpy.mock.calls.filter(([, flags]) => flags === "wx");
}

function onNextStageOpen(
  hook: (
    file: Parameters<typeof fs.open>[0],
    openStage: () => ReturnType<typeof fs.open>,
  ) => ReturnType<typeof fs.open>,
) {
  const open = fs.open.bind(fs);
  let handled = false;
  return vi.spyOn(fs, "open").mockImplementation(async (file, flags, ...rest) => {
    if (!handled && flags === "wx") {
      handled = true;
      return hook(file, () => open(file, flags, ...rest));
    }
    return open(file, flags, ...rest);
  });
}

function spyOnRead(
  hook?: (
    file: Parameters<typeof fs.open>[0],
    openHandle: () => ReturnType<typeof fs.open>,
  ) => ReturnType<typeof fs.open>,
) {
  const open = fs.open.bind(fs);
  const reads: { file: Parameters<typeof fs.open>[0]; order: number }[] = [];
  const spy = vi.spyOn(fs, "open").mockImplementation(async (file, flags, ...rest) => {
    if (flags === "wx") return open(file, flags, ...rest);
    reads.push({ file, order: spy.mock.invocationCallOrder.at(-1)! });
    if (hook) return hook(file, () => open(file, flags, ...rest));
    return open(file, flags, ...rest);
  });
  return { spy, reads };
}

/** Runs `hook` once the next `readdir` has listed the folder. */
function afterNextReaddir(hook: () => void) {
  const readdir = fs.readdir.bind(fs);
  vi.spyOn(fs, "readdir").mockImplementationOnce(async (...args) => {
    const result = await readdir(...(args as Parameters<typeof readdir>));
    hook();
    return result as never;
  });
}

function afterClose(handle: FileHandle, hook: () => Promise<void> | void): FileHandle {
  const close = handle.close.bind(handle);
  vi.spyOn(handle, "close").mockImplementationOnce(async () => {
    await close();
    await hook();
  });
  return handle;
}

async function command(name: string) {
  const found = (await store.scan()).commands.find((entry) => entry.name === name);
  if (!found) throw new Error(`no command ${name}`);
  return found;
}

async function problem(fileName: string) {
  const found = (await store.scan()).problems.find((entry) => entry.fileName === fileName);
  if (!found) throw new Error(`no problem ${fileName}`);
  return found;
}

describe("ensureDir", () => {
  it("shows the home directory as ~", () => {
    expect(displayDir(path.join(os.homedir(), ".config", "paseo-commands"))).toBe(
      path.join("~", ".config", "paseo-commands"),
    );
    expect(displayDir(os.homedir())).toBe("~");
    const sibling = os.homedir() + "x";
    expect(displayDir(sibling)).toBe(sibling);
    expect(displayDir(path.join(os.homedir(), "..cmds"))).toBe(path.join("~", "..cmds"));
    const parent = path.dirname(os.homedir());
    expect(displayDir(parent)).toBe(parent);
  });

  it("explains a file where the folder should be", async () => {
    const file = path.join(root, "file");
    await fs.writeFile(file, "");
    const log = vi.fn();
    await expect(createCommandStore(file, { log }).ensureDir()).rejects.toThrow(
      `The commands folder ${displayDir(file)} is a file, not a folder. Move or remove it.`,
    );
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("EEXIST"));
    await expect(
      createCommandStore(file, { log }).save({ name: "a", description: "", template: "A" }),
    ).rejects.toThrow("is a file, not a folder");
  });

  it("explains a file in place of a parent folder", async () => {
    const file = path.join(root, "file");
    await fs.writeFile(file, "");
    const nested = path.join(file, "commands");
    await expect(createCommandStore(nested).ensureDir()).rejects.toThrow(
      `A parent of the commands folder ${displayDir(nested)} is a file, not a folder.`,
    );
  });
});

describe("scan", () => {
  it("returns an empty list when the folder is missing", async () => {
    await fs.rm(dir, { recursive: true });
    expect(await store.scan()).toEqual({ commands: [], problems: [] });
  });

  it("waits for a mutation queued before the scan starts reading", async () => {
    const readdir = vi.spyOn(fs, "readdir");
    const scan = store.scan();
    const save = store.save({ name: "one", description: "", template: "One" });
    const [snapshot] = await Promise.all([scan, save]);

    expect(snapshot.commands.map(({ name }) => name)).toEqual(["one"]);
    expect(readdir).toHaveBeenCalledTimes(1);
  });

  it("retries a scan error if a mutation was queued during the read", async () => {
    let save: ReturnType<CommandStore["save"]> | undefined;
    const readdir = vi.spyOn(fs, "readdir").mockImplementationOnce(async () => {
      save = store.save({ name: "one", description: "", template: "One" });
      throw new Error("stale readdir failure");
    });
    try {
      expect((await store.scan()).commands.map(({ name }) => name)).toEqual(["one"]);
      expect(readdir).toHaveBeenCalledTimes(2);
    } finally {
      await save;
    }
  });

  it("reads commands, ignoring other files and subfolders", async () => {
    await write("review.md", "---\ndescription: Review it\n---\nReview $ARGUMENTS\n");
    await write("notes.txt", "x");
    await fs.mkdir(path.join(dir, "team"));
    await fs.writeFile(path.join(dir, "team", "deep.md"), "Deep");
    const snapshot = await store.scan();
    expect(snapshot.problems).toEqual([]);
    expect(snapshot.commands).toEqual([
      expect.objectContaining({
        name: "review",
        fileName: "review.md",
        description: "Review it",
        descriptionEditable: true,
        template: "Review $ARGUMENTS",
        warnings: [],
      }),
    ]);
  });

  it("reports an empty body", async () => {
    await write("empty.md", "---\ndescription: x\n---\n\n");
    expect((await problem("empty.md")).error).toBe("Template is empty");
  });

  it("reports an oversized file", async () => {
    await write("big.md", "x".repeat(MAX_FILE_BYTES + 1));
    expect((await problem("big.md")).error).toBe("File is over 256 KB");
  });

  /**
   * Arms `arm`'s read hooks before a scan, then again before a get: both reject `/name` as over
   * 256 KB. The check `arm` returns runs after each read.
   */
  async function expectOversizeOnRead(name: string, arm: () => () => void) {
    const fileName = `${name}.md`;
    await write(fileName, "Small");
    let check = arm();
    const snapshot = await store.scan();
    expect(snapshot.commands).toEqual([]);
    expect(snapshot.problems).toEqual([
      expect.objectContaining({ fileName, error: "File is over 256 KB" }),
    ]);
    check();

    vi.restoreAllMocks();
    await write(fileName, "Small");
    check = arm();
    await expect(store.get(name)).resolves.toBeNull();
    check();
  }

  it("rejects a file that grows past 256 KB between stat and open without reading it", async () => {
    const file = path.join(dir, "small.md");
    await expectOversizeOnRead("small", () => {
      let readsAttempted = 0;
      let swapped = false;
      spyOnRead(async (target, openHandle) => {
        if (!swapped && target === file) {
          swapped = true;
          await write("small.md", "x".repeat(MAX_FILE_BYTES + 1));
        }
        const handle = await openHandle();
        const readHandle = handle.read.bind(handle);
        vi.spyOn(handle, "read").mockImplementation((...args: Parameters<typeof handle.read>) => {
          readsAttempted++;
          return readHandle(...args);
        });
        return handle;
      });
      return () => expect(readsAttempted).toBe(0);
    });
  });

  it("rejects a file that grows past 256 KB during the read without reading past the cap", async () => {
    const file = path.join(dir, "growing.md");
    const extra = "x".repeat(MAX_FILE_BYTES + 32 * 1024);
    await expectOversizeOnRead("growing", () => {
      const reads = recordReads(file, () => fs.appendFile(file, extra));
      return () => expect(totalRead(reads)).toBeLessThanOrEqual(MAX_FILE_BYTES + 1);
    });
  });

  /** Records each read's buffer size and bytes read for `file`, running `onRead` before the first. */
  function recordReads(file: string, onRead?: () => Promise<void>) {
    const reads: { size: number; bytesRead: number }[] = [];
    spyOnRead(async (target, openHandle) => {
      const handle = await openHandle();
      if (target !== file) return handle;
      const readHandle = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementation(
        async (...args: Parameters<typeof handle.read>) => {
          if (reads.length === 0) await onRead?.();
          const result = await readHandle(...args);
          reads.push({ size: result.buffer.byteLength, bytesRead: result.bytesRead });
          return result;
        },
      );
      return handle;
    });
    return reads;
  }

  function totalRead(reads: { bytesRead: number }[]) {
    return reads.reduce((total, { bytesRead }) => total + bytesRead, 0);
  }

  it("reads a file in one read and probes for the end with one byte", async () => {
    const body = "x".repeat(20 * 1024);
    await write("exact.md", body);
    const reads = recordReads(path.join(dir, "exact.md"));
    expect((await command("exact")).template).toBe(body);
    expect(reads).toEqual([
      { size: body.length + 1, bytesRead: body.length },
      { size: 1, bytesRead: 0 },
    ]);
  });

  it("reads all of a file that grows between stat and read", async () => {
    const file = path.join(dir, "grows.md");
    const extra = " more".repeat(8 * 1024);
    await write("grows.md", "Small");
    const reads = recordReads(file, () => fs.appendFile(file, extra));
    expect((await command("grows")).template).toBe(`Small${extra}`);
    // The first read filled its buffer, so the rest came in larger chunks with no one-byte probe.
    expect(reads[0]).toEqual({ size: 6, bytesRead: 6 });
    expect(reads.slice(1).every(({ size }) => size === 16 * 1024)).toBe(true);
    expect(totalRead(reads)).toBe(5 + extra.length);
  });

  it("reads the full file after a short read before EOF", async () => {
    const file = path.join(dir, "short.md");
    const body = "First part and the rest";
    await write("short.md", body);
    const expected = await command("short");
    // A short read isn't EOF: network and FUSE filesystems may return fewer bytes than asked.
    spyOnRead(async (target, openHandle) => {
      const handle = await openHandle();
      if (target !== file) return handle;
      const readHandle = handle.read.bind(handle);
      vi.spyOn(handle, "read").mockImplementationOnce(
        async (...args: Parameters<typeof handle.read>) => {
          const buffer = args[0];
          if (!Buffer.isBuffer(buffer)) throw new Error("Expected a buffer");
          return readHandle(buffer, 0, 5, null);
        },
      );
      return handle;
    });
    const actual = await command("short");
    expect(actual.template).toBe(body);
    expect(actual.revision).toBe(expected.revision);
  });

  it("reports unusable names", async () => {
    await write("Review_Thing.md", "Body");
    expect((await problem("Review_Thing.md")).error).toBe(
      "Name not allowed: rename the file using lowercase letters, digits, and dashes, starting with a letter",
    );
  });

  it.skipIf(process.platform !== "linux")(
    "ignores a raw-byte name without hiding its UTF-8 lookalike",
    async () => {
      const invalid = Buffer.concat([
        Buffer.from(`${dir}/bad-`),
        Buffer.from([0xff]),
        Buffer.from(".md"),
      ]);
      const fileName = "bad-\uFFFD.md";
      await fs.writeFile(invalid, "Raw name");
      await write(fileName, "Valid UTF-8 name");

      const snapshot = await store.scan();
      expect(snapshot.commands).toEqual([]);
      expect(snapshot.problems).toEqual([expect.objectContaining({ fileName, deletable: true })]);
      await store.remove(snapshot.problems[0]!);
      await expect(read(fileName)).rejects.toMatchObject({ code: "ENOENT" });
      expect(await fs.readFile(invalid, "utf8")).toBe("Raw name");
      expect(await store.scan()).toEqual({ commands: [], problems: [] });
    },
  );

  it("reports a folder named like a command", async () => {
    await fs.mkdir(path.join(dir, "folder.md"));
    expect((await problem("folder.md")).error).toMatch(/folder/);
  });

  it("follows a symlink to a file", async () => {
    await fs.writeFile(path.join(root, "target.md"), "Linked body");
    await fs.symlink(path.join(root, "target.md"), path.join(dir, "linked.md"));
    expect((await command("linked")).template).toBe("Linked body");
  });

  it("reports a dangling symlink", async () => {
    await fs.symlink(path.join(root, "nowhere.md"), path.join(dir, "dangling.md"));
    const found = await problem("dangling.md");
    expect(found.error).toBe("Symlink target is missing");
    expect(found.revision).toMatch(/^l:/);
  });

  it("reports a symlink whose target vanishes between stat and open", async () => {
    const target = path.join(root, "target.md");
    await fs.writeFile(target, "Linked body");
    await fs.symlink(target, path.join(dir, "linked.md"));
    const targetPath = await fs.realpath(target);
    let removed = false;
    spyOnRead(async (file, openHandle) => {
      if (!removed && String(file) === targetPath) {
        removed = true;
        await fs.unlink(target);
      }
      return openHandle();
    });

    const snapshot = await store.scan();
    expect(snapshot.commands).toEqual([]);
    expect(snapshot.problems).toEqual([
      expect.objectContaining({
        fileName: "linked.md",
        error: "Symlink target is missing",
        deletable: true,
      }),
    ]);
    expect(snapshot.problems[0]!.revision).toMatch(/^l:/);
  });

  it.skipIf(process.platform === "win32")(
    "refuses to follow a symlink target swapped to a symlink before open",
    async () => {
      const target = path.join(root, "target.md");
      const other = path.join(root, "other.md");
      await fs.writeFile(target, "Original");
      await fs.writeFile(other, "Swapped");
      await fs.symlink(target, path.join(dir, "linked.md"));
      const targetPath = await fs.realpath(target);
      let swapped = false;
      spyOnRead(async (file, openHandle) => {
        if (!swapped && String(file) === targetPath) {
          swapped = true;
          await fs.unlink(target);
          await fs.symlink(other, target);
        }
        return openHandle();
      });

      const snapshot = await store.scan();
      expect(snapshot.commands).toEqual([]);
      expect(snapshot.problems).toEqual([
        expect.objectContaining({
          fileName: "linked.md",
          error: "Can't read the file: too many symlinks",
        }),
      ]);
    },
  );

  it("keeps sorted order when scanning more files than it reads at once", async () => {
    const names = Array.from({ length: 40 }, (_, i) => `cmd-${String(i).padStart(2, "0")}`);
    for (const [i, name] of names.entries()) {
      // Every third file is empty (a problem); every fifth vanishes after the listing.
      await write(`${name}.md`, i % 3 === 0 ? "" : `Run ${name}`);
    }
    // cmd-00 (a problem) and cmd-01 (a command) finish only after the next file of the same kind
    // closes, so results collected in completion order would come out of order.
    const closed = new Map<string, () => void>();
    const waitForClose = (name: string) =>
      new Promise<void>((resolve) => void closed.set(`${name}.md`, resolve));
    const gates = new Map([
      ["cmd-00", waitForClose("cmd-03")],
      ["cmd-01", waitForClose("cmd-02")],
    ]);
    spyOnRead(async (file, openHandle) => {
      const handle = await openHandle();
      const release = closed.get(path.basename(String(file)));
      return release ? afterClose(handle, release) : handle;
    });
    const lstat = fs.lstat.bind(fs);
    vi.spyOn(fs, "lstat").mockImplementation(async (file, ...rest) => {
      const index = names.findIndex((name) => String(file).endsWith(`${name}.md`));
      if (index % 5 === 4) throw errno("ENOENT");
      await gates.get(names[index]!);
      return lstat(file, ...(rest as []));
    });
    const snapshot = await store.scan();
    const kept = names.filter((_, i) => i % 5 !== 4);
    expect(snapshot.commands.map((entry) => entry.name)).toEqual(
      kept.filter((name) => Number(name.slice(-2)) % 3 !== 0),
    );
    expect(snapshot.problems.map((entry) => entry.name)).toEqual(
      kept.filter((name) => Number(name.slice(-2)) % 3 === 0),
    );
  });

  it("keeps at most 16 files open at once", async () => {
    for (let i = 0; i < 100; i++) await write(`cmd-${i}.md`, `Run ${i}`);
    let open = 0;
    let peak = 0;
    spyOnRead(async (_file, openHandle) => {
      open++;
      peak = Math.max(peak, open);
      await new Promise((resolve) => setTimeout(resolve, 1));
      return afterClose(await openHandle(), () => void open--);
    });
    expect((await store.scan()).commands).toHaveLength(100);
    expect(open).toBe(0);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(16);
  });

  it.each(["EMFILE", "ENFILE"])(
    "rereads one file at a time after %s and recovers every command",
    async (code) => {
      const names = Array.from({ length: 40 }, (_, i) => `cmd-${String(i).padStart(2, "0")}`);
      for (const name of names) await write(`${name}.md`, `Run ${name}`);
      let open = 0;
      let firstOpens = 0;
      const rejected = deferred();
      // Read handles already open when each open of the serial rerun starts.
      const serialOpens: number[] = [];
      spyOnRead(async (file, openHandle) => {
        if (path.basename(String(file)) === "cmd-00.md") firstOpens++;
        // The rerun starts again from the first file, which the parallel pass also opened.
        if (firstOpens > 1) serialOpens.push(open);
        if (open >= 2) {
          rejected.resolve();
          throw errno(code, `${code}: too many open files, open '${String(file)}'`);
        }
        open++;
        const handle = afterClose(await openHandle(), () => void open--);
        // The parallel pass's first two reads stay open until a sibling runs out of descriptors.
        if (firstOpens <= 1) await rejected.promise;
        return handle;
      });

      const snapshot = await store.scan();
      expect(snapshot.commands.map((entry) => entry.name)).toEqual(names);
      expect(snapshot.problems).toEqual([]);
      // The parallel pass's reads all closed before the rerun, which opened one file at a time.
      expect(serialOpens).toEqual(names.map(() => 0));
      expect(open).toBe(0);
    },
  );

  it("logs serial recovery once until a parallel scan succeeds", async () => {
    const log = vi.fn();
    store = createCommandStore(dir, { log });
    await write("a.md", "A");
    await write("b.md", "B");
    const { spy } = spyOnRead();
    for (const code of ["EMFILE", "ENFILE"]) {
      spy.mockRejectedValueOnce(errno(code));
      await store.scan();
    }
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("EMFILE"));

    await store.scan();
    spy.mockRejectedValueOnce(errno("ENFILE"));
    await store.scan();
    expect(log).toHaveBeenCalledTimes(2);
    expect(log).toHaveBeenLastCalledWith(expect.stringContaining("ENFILE"));
  });

  it.each([
    ["every read open rejects EMFILE", "EMFILE", "open"],
    ["lstat of the command files rejects ENFILE", "ENFILE", "lstat"],
  ] as const)("rejects when %s", async (_case, code, call) => {
    for (const name of ["a", "b", "c"]) await write(`${name}.md`, name.toUpperCase());
    let open = 0;
    spyOnRead(async (file, openHandle) => {
      if (call === "open")
        throw errno(code, `${code}: too many open files, open '${String(file)}'`);
      open++;
      return afterClose(await openHandle(), () => void open--);
    });
    if (call === "lstat") {
      const lstat = fs.lstat.bind(fs);
      vi.spyOn(fs, "lstat").mockImplementation(async (file, ...rest) => {
        if (String(file).endsWith(".md")) throw errno(code, `${code}: lstat '${String(file)}'`);
        return lstat(file, ...(rest as []));
      });
    }
    await expect(store.scan()).rejects.toMatchObject({ code });
    expect(open).toBe(0);
  });

  it("doesn't rerun a single file that runs out of descriptors", async () => {
    await write("one.md", "One");
    const { reads } = spyOnRead(() => Promise.reject(errno("EMFILE")));
    await expect(store.scan()).rejects.toMatchObject({ code: "EMFILE" });
    expect(reads).toHaveLength(1);
  });

  it.each([
    ["EACCES", "permission denied"],
    ["EIO", "I/O error"],
  ])("still reports a read failing with %s as the file's problem", async (code, reason) => {
    await write("one.md", "One");
    await write("two.md", "Two");
    spyOnRead((file, openHandle) =>
      path.basename(String(file)) === "one.md" ? Promise.reject(errno(code)) : openHandle(),
    );
    const snapshot = await store.scan();
    expect(snapshot.commands.map((entry) => entry.name)).toEqual(["two"]);
    expect(snapshot.problems).toEqual([
      expect.objectContaining({ fileName: "one.md", error: `Can't read the file: ${reason}` }),
    ]);
  });

  it("lets in-flight reads settle before rejecting", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `cmd-${String(i).padStart(2, "0")}`);
    for (const name of names) await write(`${name}.md`, `Run ${name}`);
    let open = 0;
    const gates: (() => void)[] = [];
    const { reads } = spyOnRead(async (_file, openHandle) => {
      const handle = afterClose(await openHandle(), () => void open--);
      open++;
      const gate = deferred();
      gates.push(gate.resolve);
      await gate.promise;
      return handle;
    });
    vi.mocked(parseCommandFile).mockImplementationOnce(() => {
      throw new Error("boom");
    });

    let settled = false;
    let openAtSettle: number | undefined;
    const scan = store.scan().finally(() => {
      settled = true;
      openAtSettle = open;
    });
    await vi.waitFor(() => expect(gates).toHaveLength(16));
    gates[0]!();
    await vi.waitFor(() => expect(parseCommandFile).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(reads).toHaveLength(16);

    for (const release of gates.slice(1)) release();
    await expect(scan).rejects.toThrow("boom");
    expect(openAtSettle).toBe(0);
    expect(reads).toHaveLength(16);
  });

  it("warns about shell blocks", async () => {
    await write("sh.md", "Status: !`git status`");
    const found = await command("sh");
    expect(found.warnings).toEqual([
      "Has a shell block (!`cmd`), which Paseo doesn't run, so this command won't run",
    ]);
  });
});

describe("parse cache", () => {
  const parses = vi.mocked(parseCommandFile);
  const PRESET_MD = "---\nagent: x\npaseo-provider: mock\npaseo-model: a b\n---\nRun $1\n";
  const names = (snapshot: Awaited<ReturnType<CommandStore["scan"]>>) =>
    snapshot.commands.map(({ name }) => name);

  beforeEach(() => {
    parses.mockClear();
  });

  it("parses identical files once and skips unchanged files on later scans", async () => {
    await write("one.md", PRESET_MD);
    await write("two.md", PRESET_MD);
    expect(names(await store.scan())).toEqual(["one", "two"]);
    expect(parses).toHaveBeenCalledTimes(1);
    await store.scan();
    await store.scan();
    expect(parses).toHaveBeenCalledTimes(1);
  });

  it("lets get read the cache without growing it", async () => {
    await write("one.md", PRESET_MD);
    await store.get("one");
    await store.get("one");
    expect(parses).toHaveBeenCalledTimes(2);
    await store.scan();
    expect(parses).toHaveBeenCalledTimes(3);
    await store.get("one");
    expect(parses).toHaveBeenCalledTimes(3);
  });

  it("parses an edit on the next read, and drops revisions that are gone", async () => {
    await write("one.md", "One\n");
    const { revision } = (await store.scan()).commands[0]!;
    await edit("one", revision, "Edited");
    parses.mockClear();
    expect((await store.scan()).commands[0]!.template).toBe("Edited");
    expect(parses).toHaveBeenCalledTimes(1);

    // Reverting parses again: the previous scan no longer held the old revision.
    await write("one.md", "One\n");
    expect((await store.scan()).commands[0]!.template).toBe("One");
    expect(parses).toHaveBeenCalledTimes(2);

    await fs.unlink(path.join(dir, "one.md"));
    expect(names(await store.scan())).toEqual([]);
    await write("one.md", "One\n");
    expect(names(await store.scan())).toEqual(["one"]);
    expect(parses).toHaveBeenCalledTimes(3);
  });

  it("reports the shell-block warning on cache hits", async () => {
    await write("shell.md", "Run !`ls`\n");
    const first = (await store.scan()).commands[0]!;
    expect(first.warnings).toEqual([SHELL_BLOCK_WARNING]);
    const again = (await store.scan()).commands[0]!;
    expect(again.warnings).toEqual([SHELL_BLOCK_WARNING]);
    expect(parses).toHaveBeenCalledTimes(1);
  });

  it("drops cached parses when releaseCaches runs", async () => {
    await write("one.md", "One\n");
    await store.scan();
    expect(parses).toHaveBeenCalledTimes(1);
    store.releaseCaches();
    await store.get("one");
    expect(parses).toHaveBeenCalledTimes(2);
  });

  it("doesn't let a scan running during releaseCaches refill the cache", async () => {
    await write("one.md", "One\n");
    afterNextReaddir(() => store.releaseCaches());
    expect(names(await store.scan())).toEqual(["one"]);
    expect(parses).toHaveBeenCalledTimes(1);
    await store.get("one");
    expect(parses).toHaveBeenCalledTimes(2);
    // The next scan publishes again.
    await store.scan();
    await store.get("one");
    expect(parses).toHaveBeenCalledTimes(3);
  });

  it("caches a file with an empty template", async () => {
    await write("empty.md", "---\ndescription: x\n---\n");
    expect((await store.scan()).problems[0]!.error).toBe("Template is empty");
    await store.scan();
    expect(parses).toHaveBeenCalledTimes(1);
  });

  it("parses again when a symlink is retargeted to identical bytes", async () => {
    await fs.writeFile(path.join(root, "a.md"), PRESET_MD);
    await fs.writeFile(path.join(root, "b.md"), PRESET_MD);
    const link = path.join(dir, "linked.md");
    await fs.symlink(path.join(root, "a.md"), link);
    const before = (await store.scan()).commands[0]!.revision;
    await fs.unlink(link);
    await fs.symlink(path.join(root, "b.md"), link);
    const after = (await store.scan()).commands[0]!.revision;
    expect(after).not.toBe(before);
    expect(parses).toHaveBeenCalledTimes(2);
  });

  it("returns copies that callers can't use to change the cache", async () => {
    await write(
      "one.md",
      "---\nargument-hint: [file]\npaseo-provider: mock\npaseo-model: a b\n---\nRun\n",
    );
    const first = (await store.scan()).commands[0]!;
    first.warnings.push("extra");
    first.preset!.values.provider = "changed";
    first.preset!.errors[0]!.message = "changed";
    first.preset!.errors.push({ field: "mode", message: "extra" });
    const again = (await store.scan()).commands[0]!;
    const fetched = (await store.get("one"))!;
    for (const loaded of [again, fetched]) {
      expect(loaded.warnings).toEqual([UNQUOTED_HINT_WARNING]);
      expect(loaded.preset).toEqual({
        values: { provider: "mock" },
        errors: [
          { field: "model", message: "paseo-model can't contain spaces or control characters" },
        ],
      });
    }
    expect(parses).toHaveBeenCalledTimes(1);
  });

  it("keeps the cache after a failed scan", async () => {
    await write("one.md", "One\n");
    await store.scan();
    vi.spyOn(fs, "readdir").mockRejectedValueOnce(errno("EIO"));
    await expect(store.scan()).rejects.toThrow();
    expect(names(await store.scan())).toEqual(["one"]);
    expect(parses).toHaveBeenCalledTimes(1);
  });

  it("keeps the cache after a scan runs out of file descriptors", async () => {
    await write("one.md", "One\n");
    await store.scan();
    const { spy } = spyOnRead(() => Promise.reject(errno("EMFILE")));
    await expect(store.scan()).rejects.toMatchObject({ code: "EMFILE" });
    spy.mockRestore();
    expect(names(await store.scan())).toEqual(["one"]);
    expect(parses).toHaveBeenCalledTimes(1);
  });

  it("publishes only the accepted attempt of an overlapping scan", async () => {
    await write("one.md", "One\n");
    let save: ReturnType<CommandStore["save"]> | undefined;
    const { revision } = (await store.get("one"))!;
    parses.mockClear();
    afterNextReaddir(() => {
      // A mutation queued mid-read makes the scan retry; the first attempt is discarded.
      save = edit("one", revision, "Edited");
    });
    try {
      expect((await store.scan()).commands[0]!.template).toBe("Edited");
    } finally {
      await save;
    }
    // The accepted attempt parsed only the edited file, and holds it.
    const attempts = parses.mock.calls.length;
    await store.scan();
    expect(parses).toHaveBeenCalledTimes(attempts);
    // The discarded attempt's parse of the old revision wasn't kept.
    await write("one.md", "One\n");
    await store.scan();
    expect(parses).toHaveBeenCalledTimes(attempts + 1);
  });

  it("loads healthy commands beside a pathological header", async () => {
    const deep = "[".repeat(MAX_FILE_BYTES / 2 - 64);
    await write("deep.md", `---\ndescription: ${deep}\nx: "unclosed\n---\nDeep\n`);
    await write(
      "aliases.md",
      `---\na: &a [x]\n${"b: [*a, *a, *a]\n".repeat(10_000)}---\nAliases\n`,
    );
    await write("ok.md", "---\ndescription: Fine\n---\nOK\n");
    const snapshot = await store.scan();
    expect(names(snapshot)).toEqual(["aliases", "deep", "ok"]);
    expect(snapshot.commands.find(({ name }) => name === "ok")).toMatchObject({
      description: "Fine",
      descriptionEditable: true,
    });
    expect(snapshot.commands.find(({ name }) => name === "deep")).toMatchObject({
      description: "",
      descriptionEditable: false,
      warnings: [
        "Header isn't valid YAML. Edit the Markdown file to change its metadata or preset.",
      ],
    });
  });
});

describe("get", () => {
  it("reads only the exact requested name, returning null for a missing or broken command", async () => {
    await write("wanted.md", "Wanted");
    await write("Wrong.md", "Wrong case");
    await write("empty.md", "");
    const { reads } = spyOnRead();

    expect(await store.get("wanted")).toMatchObject({ template: "Wanted" });
    expect(reads.map(({ file }) => file)).toEqual([path.join(dir, "wanted.md")]);
    await expect(store.get("wrong")).resolves.toBeNull();
    expect(reads).toHaveLength(1);
    await expect(store.get("empty")).resolves.toBeNull();
  });

  it.each(["removed", "retargeted"])(
    "doesn't return the old template when a link is %s during lookup",
    async (change) => {
      const link = path.join(dir, "review.md");
      await fs.writeFile(path.join(root, "old.md"), "Old");
      await fs.writeFile(path.join(root, "renamed.md"), "New");
      await fs.symlink("../old.md", link);
      let mutated = false;
      spyOnRead(async (_file, openHandle) => {
        if (!mutated) {
          mutated = true;
          await fs.unlink(link);
          if (change === "retargeted") await fs.symlink("../renamed.md", link);
        }
        return openHandle();
      });

      const result = await store.get("review");
      if (change === "retargeted") expect(result).toMatchObject({ template: "New" });
      else expect(result).toBeNull();
    },
  );

  it("reports a retryable error if the file changes during both reads", async () => {
    await write("fix.md", "Old");
    const { reads } = spyOnRead(async (_file, openHandle) => {
      const handle = await openHandle();
      return afterClose(handle, async () => {
        await write("fix.md", `${await read("fix.md")} again`);
      });
    });

    await expect(store.get("fix")).rejects.toThrow(
      "/fix kept changing while it was being read. Try again.",
    );
    expect(reads).toHaveLength(2);
  });

  it("reports a file-system error from the read check instead of retrying", async () => {
    await write("fix.md", "Old");
    const lstat = fs.lstat.bind(fs);
    let readDone = false;
    spyOnRead(async (_file, openHandle) =>
      afterClose(await openHandle(), () => void (readDone = true)),
    );
    // Fail the metadata check that follows the read, as if access was lost in between.
    vi.spyOn(fs, "lstat").mockImplementation(async (file, ...rest) => {
      if (readDone && String(file).endsWith("fix.md")) throw errno("EACCES");
      return lstat(file, ...rest);
    });

    await expect(store.get("fix")).rejects.toThrow("Couldn't read /fix: permission denied");
  });

  it("retries a lookup overtaken by a queued mutation", async () => {
    await write("fix.md", "Old");
    const { revision } = await command("fix");
    let save: ReturnType<CommandStore["save"]> | undefined;
    let triggered = false;
    spyOnRead(async (_file, openHandle) => {
      const handle = await openHandle();
      if (triggered) return handle;
      triggered = true;
      return afterClose(handle, () => {
        save = edit("fix", revision, "New");
      });
    });

    try {
      expect(await store.get("fix")).toMatchObject({ template: "New" });
    } finally {
      await save;
    }
  });
});

describe("save", () => {
  it("rejects a reserved destination before writing, but renames away from one", async () => {
    await expect(store.save({ name: "new", description: "", template: "Body" })).rejects.toThrow(
      "/new is reserved by Paseo. Choose another name.",
    );
    await write("clear.md", "Clear");
    const { revision } = await command("clear");
    await expect(edit("clear", revision, "Edited")).rejects.toThrow(
      "/clear is reserved by Paseo. Choose another name.",
    );
    await write("tidy-old.md", "Old");
    const old = await command("tidy-old");
    await expect(edit("tidy-old", old.revision, "Old", "exit")).rejects.toThrow(
      "/exit is reserved by Paseo. Choose another name.",
    );
    expect((await fs.readdir(dir)).sort()).toEqual(["clear.md", "tidy-old.md"]);

    await edit("clear", revision, "Clear", "tidy");
    expect((await fs.readdir(dir)).sort()).toEqual(["tidy-old.md", "tidy.md"]);
    expect(await read("tidy.md")).toBe("Clear");
  });

  it("creates a new command", async () => {
    await fs.rmdir(dir);
    const { revision } = await store.save({
      name: "fix",
      description: "Fix it",
      template: "Fix $ARGUMENTS",
    });
    expect(await read("fix.md")).toBe('---\ndescription: "Fix it"\n---\nFix $ARGUMENTS\n');
    expect((await command("fix")).revision).toBe(revision);
    expect(mutations).toBe(1);
  });

  it.each(["file", "dangling symlink"])(
    "rejects creating a name already occupied by a %s",
    async (kind) => {
      const file = path.join(dir, "fix.md");
      if (kind === "file") await write("fix.md", "Old");
      else await fs.symlink("../missing.md", file);
      const open = vi.spyOn(fs, "open");
      await expect(store.save({ name: "fix", description: "", template: "New" })).rejects.toThrow(
        "/fix already exists. Choose another name.",
      );
      expect(open).not.toHaveBeenCalled();
      if (kind === "file") expect(await read("fix.md")).toBe("Old");
      else expect(await readLink(file)).toBe("../missing.md");
    },
  );

  it("preserves a name claimed by someone else during publication", async () => {
    vi.spyOn(fs, "link").mockImplementationOnce(async () => {
      await write("fix.md", "External");
      throw errno("EEXIST");
    });

    await expect(store.save({ name: "fix", description: "", template: "New" })).rejects.toThrow(
      "/fix already exists. Choose another name.",
    );
    expect(await read("fix.md")).toBe("External");
    expect(await fs.readdir(dir)).toEqual(["fix.md"]);
  });

  it("reports a successful publication even if stage cleanup fails", async () => {
    const log = vi.fn();
    store = createCommandStore(dir, { log });
    const unlink = vi.spyOn(fs, "unlink").mockRejectedValueOnce(errno("EPERM"));
    const { revision } = await store.save({ name: "fix", description: "", template: "New" });

    const stage = String(unlink.mock.calls[0]![0]);
    expect(path.basename(stage)).toMatch(/^\.paseo-.*\.tmp$/);
    expect(await fs.readFile(stage, "utf8")).toBe("New\n");
    expect(await command("fix")).toMatchObject({ revision, template: "New" });
    expect(log).toHaveBeenCalledExactlyOnceWith(
      "couldn't remove temporary file after saving: EPERM",
    );
  });

  it("leaves a staging file it could not open exclusively alone", async () => {
    await write("fix.md", "Old");
    const { revision } = await command("fix");
    let temp = "";
    onNextStageOpen(async (file, openStage) => {
      temp = String(file);
      await fs.writeFile(temp, "Someone else's temp");
      return openStage();
    });
    await expect(edit("fix", revision, "New")).rejects.toThrow(
      "Couldn't save /fix: a leftover temporary file is in the way. Try again.",
    );
    expect(await read("fix.md")).toBe("Old");
    expect(await fs.readFile(temp, "utf8")).toBe("Someone else's temp");
    expect((await fs.readdir(dir)).sort()).toEqual([path.basename(temp), "fix.md"]);
  });

  it.each([
    { code: "EPERM", platform: "linux", detail: " (EPERM)" },
    { code: "ENOTSUP", platform: "linux", detail: "" },
    { code: "EOPNOTSUPP", platform: "linux", detail: "" },
    { code: "ENOSYS", platform: "linux", detail: "" },
    { code: "EISDIR", platform: "win32", detail: "" },
  ] as const)(
    "leaves the destination free when linking gives $code on $platform",
    async ({ code, platform, detail }) => {
      vi.spyOn(os, "platform").mockReturnValue(platform);
      vi.spyOn(fs, "link").mockRejectedValueOnce(errno(code));
      const open = vi.spyOn(fs, "open");

      await expect(store.save({ name: "fix", description: "", template: "New" })).rejects.toThrow(
        "Couldn't save /fix: this file system doesn't support the hard links used to avoid " +
          `overwriting files${detail}. Create or rename the file in ${displayDir(dir)} instead.`,
      );
      expect(open).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/\.paseo-.*\.tmp$/),
        "wx",
        undefined,
      );
      expect(await store.get("fix")).toBeNull();
      expect(await fs.readdir(dir)).toEqual([]);
    },
  );

  it.each([
    ["EACCES", "linux", "permission denied"],
    ["EIO", "linux", "I/O error"],
    ["ENOSPC", "linux", "disk full"],
    ["EISDIR", "linux", "is a folder"],
    ["EPERM", "win32", "permission denied"],
  ] as const)(
    "describes the original link error %s on %s and logs it",
    async (code, platform, reason) => {
      const log = vi.fn();
      store = createCommandStore(dir, { log });
      vi.spyOn(os, "platform").mockReturnValue(platform);
      const failure = errno(code, `${code}: raw, link '${dir}/.paseo-x.tmp'`);
      vi.spyOn(fs, "link").mockRejectedValueOnce(failure);
      const open = vi.spyOn(fs, "open");

      await expect(
        store.save({ name: "fix", description: "", template: "New" }),
      ).rejects.toMatchObject({ message: `Couldn't save /fix: ${reason}`, cause: failure });
      expect(log).toHaveBeenCalledExactlyOnceWith(`couldn't save /fix: ${failure.message}`);
      expect(open).toHaveBeenCalledTimes(1);
      expect(await fs.readdir(dir)).toEqual([]);
    },
  );

  it("reports stage cleanup failure without publishing the destination", async () => {
    vi.spyOn(fs, "link").mockRejectedValueOnce(errno("ENOTSUP"));
    vi.spyOn(fs, "unlink").mockRejectedValueOnce(errno("EPERM"));
    const open = vi.spyOn(fs, "open");

    await expect(store.save({ name: "fix", description: "", template: "New" })).rejects.toThrow(
      "Couldn't save /fix: this file system doesn't support the hard links used to avoid " +
        `overwriting files. Create or rename the file in ${displayDir(dir)} instead; also ` +
        "couldn't clean up a temporary file: permission denied",
    );
    expect(open).toHaveBeenCalledTimes(1);
    await expect(read("fix.md")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps internal detail out of the message when it can't identify the stage to clean up", async () => {
    onNextStageOpen(async (_file, openStage) => {
      const handle = await openStage();
      vi.spyOn(handle, "stat").mockRejectedValueOnce(errno("EIO"));
      return handle;
    });

    await expect(store.save({ name: "fix", description: "", template: "New" })).rejects.toThrow(
      /^Couldn't save \/fix: I\/O error; also couldn't clean up a temporary file$/,
    );
  });

  it("rejects an empty template", async () => {
    await expect(store.save({ name: "fix", description: "", template: "  " })).rejects.toThrow(
      "Template required",
    );
  });

  it("rejects names that escape the folder", async () => {
    await expect(store.save({ name: "../evil", description: "", template: "x" })).rejects.toThrow(
      "Name not allowed",
    );
  });

  it.each(["create", "edit", "rename"] as const)(
    "checks the serialized UTF-8 size on %s",
    async (operation) => {
      const previous = operation === "create" ? {} : { previousName: "old", revision: "" };
      if (previous.previousName) {
        await write("old.md", "Old");
        previous.revision = (await command("old")).revision;
      }
      const name = operation === "edit" ? "old" : "renamed";
      const header = '---\ndescription: "a\\"b"\n---\n';
      const bodyBytes = MAX_FILE_BYTES - Buffer.byteLength(header) - 1;
      const template = "é".repeat(Math.floor(bodyBytes / 2)) + "x".repeat(bodyBytes % 2);
      const input = { ...previous, name, description: 'a"b', template };
      await expect(store.save({ ...input, template: template + "x" })).rejects.toThrow(
        "Too large to save: over 256 KB",
      );
      expect(await fs.readdir(dir)).toEqual(previous.previousName ? ["old.md"] : []);
      if (previous.previousName) expect(await read("old.md")).toBe("Old");

      const { revision } = await store.save(input);
      expect(await read(`${name}.md`)).toBe(header + template + "\n");
      expect((await command(name)).revision).toBe(revision);
    },
  );

  it("preserves the bytes and revision on a name-only rename at the size limit", async () => {
    const source = path.join(dir, "old.md");
    const destination = path.join(dir, "renamed.md");
    const original = Buffer.from("é".repeat(MAX_FILE_BYTES / 2));
    await fs.writeFile(source, original);
    await fs.chmod(source, 0o640);
    const { mode } = await fs.stat(source);
    const { revision, description, template } = await command("old");

    const saved = await store.save({
      name: "renamed",
      previousName: "old",
      revision,
      description,
      template,
    });

    expect(await fs.readdir(dir)).toEqual(["renamed.md"]);
    expect((await fs.readFile(destination)).equals(original)).toBe(true);
    expect(saved.revision).toBe(revision);
    expect((await command("renamed")).revision).toBe(revision);
    expect((await fs.stat(destination)).mode).toBe(mode);
  });

  it("creates, edits and renames commands with 255-byte filenames", async () => {
    const old = "a".repeat(252);
    const name = "b".repeat(252);
    const created = await store.save({ name: old, description: "", template: "Old" });
    const edited = await store.save({
      ...created,
      name: old,
      previousName: old,
      description: "",
      template: "Edited",
    });
    await store.save({ ...edited, name, previousName: old, description: "", template: "Renamed" });
    expect(await fs.readdir(dir)).toEqual([`${name}.md`]);
    expect(await read(`${name}.md`)).toBe("Renamed\n");
  });

  it("edits a command, keeping other header lines", async () => {
    await write("fix.md", "---\nagent: build\ndescription: Old\n---\nOld body\n");
    const { revision } = await command("fix");
    await store.save({
      name: "fix",
      previousName: "fix",
      revision,
      description: "New",
      template: "New body",
    });
    expect(await read("fix.md")).toBe('---\nagent: build\ndescription: "New"\n---\nNew body\n');
  });

  it("reads, writes, and requotes the argument hint", async () => {
    await write("fix.md", "---\nargument-hint: [file,  focus]\n---\nFix $1 $2\n");
    const before = await command("fix");
    expect(before).toMatchObject({ argumentHint: "[file, focus]", argumentHintEditable: true });
    expect(before.warnings).toEqual([
      "Quote the argument-hint so other tools (like OpenCode) can read this file",
    ]);
    const { revision } = await store.save({
      name: "fix",
      previousName: "fix",
      revision: before.revision,
      description: "",
      argumentHint: "[file, focus]",
      template: "Fix $1, then $2",
    });
    expect(await read("fix.md")).toBe(
      '---\nargument-hint: "[file, focus]"\n---\nFix $1, then $2\n',
    );
    await store.save({
      name: "fix",
      previousName: "fix",
      revision,
      description: "",
      argumentHint: "",
      template: "Fix $1, then $2",
    });
    expect(await read("fix.md")).toBe("Fix $1, then $2\n");
    const after = await command("fix");
    expect(after).not.toHaveProperty("argumentHint");
    expect(after.argumentHintEditable).toBe(true);
  });

  it("keeps the bytes on a rename with the argument hint omitted", async () => {
    const original = "---\nargument-hint: [file] [focus]\n---\nFix $1 $2\n";
    await write("fix.md", original);
    const { revision, description, template } = await command("fix");
    await store.save({ name: "mend", previousName: "fix", revision, description, template });
    expect(await read("mend.md")).toBe(original);
  });

  it("quotes an unquoted argument hint on a rename that supplies it unchanged", async () => {
    await write("fix.md", "---\nargument-hint: [file]\n---\nFix $1 $2\n");
    const { revision, description, template } = await command("fix");
    await store.save({
      name: "mend",
      previousName: "fix",
      revision,
      description,
      argumentHint: " [file] ",
      template,
    });
    expect(await read("mend.md")).toBe('---\nargument-hint: "[file]"\n---\nFix $1 $2\n');
    expect((await command("mend")).warnings).not.toContain(UNQUOTED_HINT_WARNING);
  });

  describe("a malformed argument hint", () => {
    const header = "---\nargument-hint: [file] [focus] # note\npaseo-provider: mock\n---\n";

    it("is shown locked without its values, and a template edit keeps the header", async () => {
      await write("fix.md", header + "Fix $1 $2\n");
      const before = await command("fix");
      expect(before).toMatchObject({
        description: "",
        argumentHintEditable: false,
        descriptionEditable: false,
        presetEditable: false,
        warnings: [
          "Header isn't valid YAML. Edit the Markdown file to change its metadata or preset.",
        ],
      });
      expect(before).not.toHaveProperty("argumentHint");
      expect(before).not.toHaveProperty("preset");
      await store.save({
        name: "fix",
        previousName: "fix",
        revision: before.revision,
        description: before.description,
        argumentHint: before.argumentHint,
        template: "Fix $1, then $2",
      });
      expect(await read("fix.md")).toBe(header + "Fix $1, then $2\n");
    });

    it("keeps the bytes on a rename that supplies an empty hint", async () => {
      await write("fix.md", header + "Fix $1 $2\n");
      const { revision, description, template } = await command("fix");
      await store.save({
        name: "mend",
        previousName: "fix",
        revision,
        description,
        argumentHint: "",
        template,
      });
      expect(await read("mend.md")).toBe(header + "Fix $1 $2\n");
    });

    it("refuses a metadata change", async () => {
      await write("fix.md", header + "Fix $1 $2\n");
      const { revision, template } = await command("fix");
      await expect(
        store.save({
          name: "fix",
          previousName: "fix",
          revision,
          description: "",
          argumentHint: "[file]",
          template,
        }),
      ).rejects.toThrow("Edit the argument-hint in the Markdown file");
      await expect(
        store.save({ name: "fix", previousName: "fix", revision, description: "New", template }),
      ).rejects.toThrow("Edit the description in the Markdown file");
      expect(await read("fix.md")).toBe(header + "Fix $1 $2\n");
    });
  });

  it("keeps the bytes on a rename when the unquoted argument hint is locked", async () => {
    const original = "---\nargument-hint: [file]\nargument-hint: [other]\n---\nFix $1\n";
    await write("fix.md", original);
    const before = await command("fix");
    expect(before.argumentHintEditable).toBe(false);
    expect(before.warnings).toContain(UNQUOTED_HINT_WARNING);
    await store.save({
      name: "mend",
      previousName: "fix",
      revision: before.revision,
      description: before.description,
      argumentHint: before.argumentHint ?? "",
      template: before.template,
    });
    expect(await read("mend.md")).toBe(original);
  });

  it("renames a symlink with an unquoted argument hint without rewriting its shared target", async () => {
    // e.g. a link to a Claude Code plugin file, which may be read-only or not valid UTF-8.
    const target = path.join(root, "target.md");
    const original = Buffer.from("---\nargument-hint: [file]\n---\nFix $1 \xff\n", "latin1");
    await fs.writeFile(target, original);
    await fs.symlink("../target.md", path.join(dir, "fix.md"));
    const { revision, description, argumentHint, template } = await command("fix");
    const saved = await store.save({
      name: "mend",
      previousName: "fix",
      revision,
      description,
      argumentHint: argumentHint ?? "",
      template,
    });
    expect(await fs.readdir(dir)).toEqual(["mend.md"]);
    expect(await readLink(path.join(dir, "mend.md"))).toBe("../target.md");
    expect(await fs.readFile(target)).toEqual(original);
    expect(saved.revision).toBe(revision);
  });

  it("quotes an unquoted argument hint through a symlink saved in place", async () => {
    const target = path.join(root, "target.md");
    await fs.writeFile(target, "---\nargument-hint: [file]\n---\nFix $1\n");
    await fs.symlink("../target.md", path.join(dir, "fix.md"));
    const { revision, description, argumentHint, template } = await command("fix");
    await store.save({
      name: "fix",
      previousName: "fix",
      revision,
      description,
      argumentHint: argumentHint ?? "",
      template,
    });
    expect(await readLink(path.join(dir, "fix.md"))).toBe("../target.md");
    expect(await fs.readFile(target, "utf8")).toBe('---\nargument-hint: "[file]"\n---\nFix $1\n');
  });

  it("rejects a changed argument hint it can't edit", async () => {
    await write("fix.md", "---\nargument-hint: |\n  [file]\n---\nFix\n");
    const before = await command("fix");
    expect(before).toMatchObject({ argumentHint: "[file]", argumentHintEditable: false });
    await expect(
      store.save({
        name: "fix",
        previousName: "fix",
        revision: before.revision,
        description: "",
        argumentHint: "[other]",
        template: "Fix",
      }),
    ).rejects.toThrow("This argument hint can't be safely changed in Paseo.");
  });

  it.each([
    { operation: "in-place edit", name: "old", linked: false, template: "Edited" },
    { operation: "regular rename", name: "renamed", linked: false, template: "Body" },
    { operation: "symlink in-place edit", name: "old", linked: true, template: "Edited" },
    { operation: "symlink rename and edit", name: "renamed", linked: true, template: "Edited" },
  ])("rejects invalid UTF-8 before writing on $operation", async ({ name, linked, template }) => {
    const source = path.join(dir, "old.md");
    const target = linked ? path.join(root, "target.md") : source;
    const original = Buffer.from("---\nmodel: \xff\n---\nBody\n", "latin1");
    await fs.writeFile(target, original);
    if (linked) await fs.symlink("../target.md", source);
    const { revision } = await command("old");
    const open = vi.spyOn(fs, "open");
    const symlink = vi.spyOn(fs, "symlink");

    await expect(edit("old", revision, template, name)).rejects.toThrow(
      "/old can't be saved: file contents are not valid UTF-8",
    );

    expect(stageCalls(open)).toHaveLength(0);
    expect(symlink).not.toHaveBeenCalled();
    expect(await fs.readdir(dir)).toEqual(["old.md"]);
    expect(await fs.readFile(source)).toEqual(original);
    if (linked) expect(await readLink(source)).toBe("../target.md");
  });

  it("renames a symlink without rewriting its invalid UTF-8 target", async () => {
    const target = path.join(root, "target.md");
    const original = Buffer.from("Body \xff\n", "latin1");
    await fs.writeFile(target, original);
    await fs.symlink("../target.md", path.join(dir, "old.md"));
    const { revision, description, template } = await command("old");
    const open = vi.spyOn(fs, "open");

    const saved = await store.save({
      name: "renamed",
      previousName: "old",
      revision,
      description,
      template,
    });

    expect(stageCalls(open)).toHaveLength(0);
    expect(await fs.readdir(dir)).toEqual(["renamed.md"]);
    expect(await readLink(path.join(dir, "renamed.md"))).toBe("../target.md");
    expect(await fs.readFile(target)).toEqual(original);
    expect(saved.revision).toBe(revision);
    expect((await command("renamed")).revision).toBe(revision);
  });

  it("saves valid UTF-8 containing a literal replacement character", async () => {
    const header = "---\nmodel: \uFFFD\n---\n";
    await write("old.md", header + "Body\n");
    const { revision } = await command("old");

    const saved = await edit("old", revision, "Edited", "renamed");

    expect(await fs.readdir(dir)).toEqual(["renamed.md"]);
    expect(await fs.readFile(path.join(dir, "renamed.md"))).toEqual(
      Buffer.from(header + "Edited\n"),
    );
    expect((await command("renamed")).revision).toBe(saved.revision);
  });

  it("keeps the original header on a body-only edit", async () => {
    const header = [
      "---",
      "description: First # inline",
      " \t",
      "# Why this command exists",
      "description :  'Review",
      "  # the diff'  ",
      "  # Separate comment",
      "agent: build  ",
      "---",
      "",
    ].join("\r\n");
    await write("fix.md", "\uFEFF" + header + "Old body\r\n");
    const { revision, description, descriptionEditable } = await command("fix");
    expect(description).toBe("Review # the diff");
    expect(descriptionEditable).toBe(false);
    await expect(
      store.save({
        name: "fix",
        previousName: "fix",
        revision,
        description: "Changed",
        template: "New body",
      }),
    ).rejects.toThrow("Edit the description in the Markdown file");
    expect(await read("fix.md")).toBe("\uFEFF" + header + "Old body\r\n");
    await store.save({
      name: "fix",
      previousName: "fix",
      revision,
      description,
      template: "New body",
    });
    expect(await read("fix.md")).toBe("\uFEFF" + header + "New body\r\n");
    expect((await command("fix")).warnings).toEqual([
      "More than one description in the header; the last one is used",
    ]);
  });

  it("rejects a stale edit", async () => {
    await write("fix.md", "Old");
    const { revision } = await command("fix");
    await write("fix.md", "Changed elsewhere");
    await expect(edit("fix", revision, "Mine")).rejects.toThrow("changed since you opened it");
    expect(await read("fix.md")).toBe("Changed elsewhere");
  });

  it("does not recreate the folder for stale edits or deletes", async () => {
    await write("fix.md", "Old");
    const { revision } = await command("fix");
    await fs.unlink(path.join(dir, "fix.md"));
    await fs.rmdir(dir);

    await expect(edit("fix", revision, "Mine")).rejects.toThrow("deleted since you opened it");
    await expect(store.remove({ fileName: "fix.md", revision })).rejects.toThrow(
      "fix.md was already deleted.",
    );
    await expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(mutations).toBe(2);
  });

  it("requires a revision to edit", async () => {
    await write("fix.md", "Old");
    await expect(
      store.save({ name: "fix", previousName: "fix", description: "", template: "x" }),
    ).rejects.toThrow("revision is required");
  });

  it.each([
    { operation: "in-place edit", name: "review", linked: false },
    { operation: "rename", name: "audit", linked: false },
    { operation: "symlink in-place edit", name: "review", linked: true },
    { operation: "symlink rename", name: "audit", linked: true },
  ])(
    "rejects a stale $operation when only a differently-cased file is listed",
    async ({ name, linked }) => {
      const source = path.join(dir, "review.md");
      const target = linked ? path.join(root, "target.md") : source;
      await fs.writeFile(target, "Old");
      if (linked) await fs.symlink("../target.md", source);
      const { revision } = await command("review");
      const readdir = vi
        .spyOn(fs, "readdir")
        .mockResolvedValueOnce([Buffer.from("Review.md")] as never);
      const open = vi.spyOn(fs, "open");
      const symlink = vi.spyOn(fs, "symlink");
      const unlink = vi.spyOn(fs, "unlink");

      await expect(edit("review", revision, "New", name)).rejects.toThrow(
        "/review was deleted since you opened it.",
      );

      expect(readdir).toHaveBeenCalledTimes(1);
      expect(stageCalls(open)).toHaveLength(0);
      expect(symlink).not.toHaveBeenCalled();
      expect(unlink).not.toHaveBeenCalled();
      expect(await fs.readFile(target, "utf8")).toBe("Old");
      expect(await fs.readdir(dir)).toEqual(["review.md"]);
    },
  );

  it("rejects a stale save and delete after a symlink is retargeted to identical contents", async () => {
    const first = path.join(root, "first.md");
    const second = path.join(root, "second.md");
    const alias = path.join(root, "alias.md");
    const link = path.join(dir, "linked.md");
    await fs.writeFile(first, "Same");
    await fs.writeFile(second, "Same");
    await fs.symlink(first, alias);
    await fs.symlink(alias, link);
    const { revision } = await command("linked");

    await fs.unlink(alias);
    await fs.symlink(second, alias);

    await expect(store.remove({ fileName: "linked.md", revision })).rejects.toThrow(
      "changed before it could be deleted",
    );
    await expect(edit("linked", revision, "New")).rejects.toThrow("changed since you opened it");
    expect(await fs.realpath(link)).toBe(await fs.realpath(second));
    expect(await fs.readFile(first, "utf8")).toBe("Same");
    expect(await fs.readFile(second, "utf8")).toBe("Same");
  });

  it.skipIf(process.platform !== "linux")(
    "keeps a raw-byte symlink target distinct from its UTF-8 lookalike",
    async () => {
      const target = Buffer.concat([
        Buffer.from(`${root}/bad-`),
        Buffer.from([0xff]),
        Buffer.from(".md"),
      ]);
      const lookalike = path.join(root, "bad-\uFFFD.md");
      await fs.writeFile(target, "Raw target");
      await fs.writeFile(lookalike, "Lookalike");
      await fs.symlink(target, path.join(dir, "linked.md"));
      await fs.symlink(lookalike, path.join(dir, "lookalike.md"));
      const { revision, template } = await command("linked");
      expect(template).toBe("Raw target");

      const open = vi.spyOn(fs, "open");
      const input = { previousName: "linked", revision, description: "", template: "Edited" };
      await expect(store.save({ ...input, name: "linked" })).rejects.toThrow("not valid UTF-8");
      await expect(store.save({ ...input, name: "renamed" })).rejects.toThrow("not valid UTF-8");
      await expect(store.save({ ...input, name: "renamed", template })).rejects.toThrow(
        "not valid UTF-8",
      );
      expect(stageCalls(open)).toHaveLength(0);
      expect((await fs.readdir(dir)).sort()).toEqual(["linked.md", "lookalike.md"]);
      expect(await fs.readFile(target, "utf8")).toBe("Raw target");
      expect(await fs.readFile(lookalike, "utf8")).toBe("Lookalike");

      await fs.writeFile(lookalike, "Raw target");
      const valid = await command("lookalike");
      expect(valid.revision).not.toBe(revision);
      await store.save({
        ...input,
        name: "lookalike",
        previousName: "lookalike",
        revision: valid.revision,
      });
      expect(await fs.readFile(lookalike, "utf8")).toBe("Edited\n");

      await store.remove({ fileName: "linked.md", revision });
      expect(await fs.readdir(dir)).toEqual(["lookalike.md"]);
      expect(await fs.readFile(target, "utf8")).toBe("Raw target");
    },
  );

  it("writes through a symlink after byte-identical atomic replacement at the same target path", async () => {
    const other = path.join(root, "elsewhere");
    await fs.mkdir(other);
    const target = path.join(other, "target.md");
    await fs.writeFile(target, "Old");
    await fs.symlink(target, path.join(dir, "linked.md"));
    const { revision } = await command("linked");

    const replacement = path.join(other, "replacement.md");
    await fs.writeFile(replacement, "Old");
    await fs.rename(replacement, target);

    const rename = vi.spyOn(fs, "rename");
    const resolvedTarget = await fs.realpath(target);
    const saved = await edit("linked", revision, "New");

    expect((await fs.lstat(path.join(dir, "linked.md"))).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, "utf8")).toBe("New\n");
    expect((await command("linked")).revision).toBe(saved.revision);
    const [from, to] = rename.mock.calls[0]!;
    expect(path.dirname(String(from))).toBe(path.dirname(resolvedTarget));
    expect(to).toBe(resolvedTarget);
    expect(await fs.readdir(other)).toEqual(["target.md"]);
  });

  it("renames a command, preserving its mode", async () => {
    await write("old.md", "---\nmodel: x\n---\nBody");
    await fs.chmod(path.join(dir, "old.md"), 0o640);
    const { mode } = await fs.stat(path.join(dir, "old.md"));
    const { revision } = await command("old");
    await store.save({
      name: "renamed",
      previousName: "old",
      revision,
      description: "d",
      template: "Body",
    });
    expect(await fs.readdir(dir)).toEqual(["renamed.md"]);
    expect(await read("renamed.md")).toBe('---\ndescription: "d"\nmodel: x\n---\nBody\n');
    expect((await fs.stat(path.join(dir, "renamed.md"))).mode).toBe(mode);
  });

  it("keeps a read-only Windows command intact and asks for a manual rename", async () => {
    const source = path.join(dir, "old.md");
    await write("old.md", "Old");
    await fs.chmod(source, 0o444);
    const { mode } = await fs.stat(source);
    const { revision } = await command("old");
    vi.spyOn(os, "platform").mockReturnValue("win32");
    const link = vi.spyOn(fs, "link");
    const open = vi.spyOn(fs, "open");

    await expect(edit("old", revision, "Mine", "renamed")).rejects.toThrow(
      "Rename the Markdown file directly",
    );

    expect(link).not.toHaveBeenCalled();
    expect(stageCalls(open)).toHaveLength(0);
    expect((await fs.stat(source)).mode).toBe(mode);
    expect(await read("old.md")).toBe("Old");
    expect(await fs.readdir(dir)).toEqual(["old.md"]);
  });

  it("rejects a rename onto an existing name", async () => {
    await write("old.md", "Old");
    await write("renamed.md", "Taken");
    const { revision } = await command("old");
    await expect(edit("old", revision, "Old", "renamed")).rejects.toThrow(
      "already exists. Choose another name.",
    );
    expect(await read("renamed.md")).toBe("Taken");
    expect(await read("old.md")).toBe("Old");
  });

  it("renames a relative symlink and writes through only after claiming the new name", async () => {
    const target = path.join(root, "target.md");
    await fs.writeFile(target, "Old");
    await fs.symlink("../target.md", path.join(dir, "old.md"));
    await fs.symlink("../missing.md", path.join(dir, "renamed.md"));
    const { revision } = await command("old");
    const input = {
      name: "renamed",
      previousName: "old",
      revision,
      description: "",
      template: "Edited",
    };

    await expect(store.save(input)).rejects.toThrow("already exists. Choose another name.");
    expect(await readLink(path.join(dir, "old.md"))).toBe("../target.md");
    expect(await readLink(path.join(dir, "renamed.md"))).toBe("../missing.md");
    expect(await fs.readFile(target, "utf8")).toBe("Old");
    expect((await fs.readdir(root)).sort()).toEqual(["commands", "target.md"]);

    await fs.unlink(path.join(dir, "renamed.md"));
    const saved = await store.save(input);
    expect(await fs.readdir(dir)).toEqual(["renamed.md"]);
    expect(await readLink(path.join(dir, "renamed.md"))).toBe("../target.md");
    expect(await fs.readFile(target, "utf8")).toBe("Edited\n");
    expect((await command("renamed")).revision).toBe(saved.revision);
  });

  it.each([
    { operation: "rename only", template: "Old", staged: 0 },
    { operation: "rename and edit", template: "Edited", staged: 1 },
  ])(
    "explains Windows symlink EPERM without changing either file on $operation",
    async ({ template, staged }) => {
      const source = path.join(dir, "old.md");
      const target = path.join(root, "target.md");
      await fs.writeFile(target, "Old");
      await fs.symlink("../target.md", source);
      const link = await fs.readlink(source);
      const { revision } = await command("old");
      vi.spyOn(os, "platform").mockReturnValue("win32");
      const open = vi.spyOn(fs, "open");
      const symlink = vi
        .spyOn(fs, "symlink")
        .mockRejectedValueOnce(errno("EPERM", "operation not permitted"));

      await expect(edit("old", revision, template, "renamed")).rejects.toThrow(
        /Windows refused.*EPERM.*Developer Mode.*permission to create symlinks.*renaming the symlink manually/,
      );

      expect(symlink).toHaveBeenCalledWith(link, path.join(dir, "renamed.md"));
      expect(stageCalls(open)).toHaveLength(staged);
      expect(await fs.readlink(source)).toBe(link);
      expect(await fs.readFile(target, "utf8")).toBe("Old");
      expect(await fs.readdir(dir)).toEqual(["old.md"]);
      expect((await fs.readdir(root)).sort()).toEqual(["commands", "target.md"]);
    },
  );

  it.each([
    { platform: "linux", code: "EPERM" },
    { platform: "win32", code: "ENOSPC" },
  ] as const)(
    "passes through $code from symlink creation on $platform",
    async ({ platform, code }) => {
      await fs.writeFile(path.join(root, "target.md"), "Old");
      await fs.symlink("../target.md", path.join(dir, "old.md"));
      const { revision } = await command("old");
      vi.spyOn(os, "platform").mockReturnValue(platform);
      const error = errno(code);
      vi.spyOn(fs, "symlink").mockRejectedValueOnce(error);

      await expect(edit("old", revision, "Old", "renamed")).rejects.toMatchObject({
        message: `Couldn't save /old: ${code === "EPERM" ? "permission denied" : "disk full"}`,
        cause: error,
      });
    },
  );

  it.each([
    { description: "Some note", template: "Line 1\nLine 2" },
    { description: " Some\t note ", template: "\nLine 1\r\nLine 2\n" },
  ])(
    "renames a symlink without staging an unchanged target ($description)",
    async ({ description, template }) => {
      const target = path.join(root, "target.md");
      const original = "\uFEFF---\r\ndescription: Some  note\r\n---\r\n\r\nLine 1\r\nLine 2";
      await fs.writeFile(target, original);
      await fs.symlink("../target.md", path.join(dir, "old.md"));
      const { revision } = await command("old");
      const open = vi.spyOn(fs, "open");
      const saved = await store.save({
        name: "renamed",
        previousName: "old",
        revision,
        description,
        template,
      });
      expect(stageCalls(open)).toHaveLength(0);
      expect(await fs.readdir(dir)).toEqual(["renamed.md"]);
      expect(await readLink(path.join(dir, "renamed.md"))).toBe("../target.md");
      expect(await fs.readFile(target, "utf8")).toBe(original);
      expect(saved.revision).toBe(revision);
      expect((await command("renamed")).revision).toBe(revision);
    },
  );

  it.each([
    { change: "different text", original: "Old", replacement: Buffer.from("Changed elsewhere") },
    {
      change: "invalid bytes with the same decoded text",
      original: "Old \uFFFD",
      replacement: Buffer.from("Old \xff", "latin1"),
    },
  ])("rejects $change during staging on an in-place save", async ({ original, replacement }) => {
    await write("old.md", original);
    const { revision } = await command("old");
    onNextStageOpen(async (_file, openStage) =>
      afterClose(await openStage(), () => fs.writeFile(path.join(dir, "old.md"), replacement)),
    );

    await expect(edit("old", revision, "Mine")).rejects.toThrow("changed since you opened it");
    expect(await fs.readdir(dir)).toEqual(["old.md"]);
    expect(await fs.readFile(path.join(dir, "old.md"))).toEqual(replacement);
  });

  it("keeps the reload advice when a conflict's stage cleanup also fails", async () => {
    await write("old.md", "Old");
    const { revision } = await command("old");
    onNextStageOpen(async (_file, openStage) =>
      afterClose(await openStage(), () => fs.writeFile(path.join(dir, "old.md"), "Changed")),
    );
    vi.spyOn(fs, "unlink").mockRejectedValueOnce(errno("EACCES"));

    await expect(edit("old", revision, "Mine")).rejects.toThrow(
      "/old changed since you opened it; also couldn't clean up a temporary file: permission denied. Reload and try again.",
    );
  });

  it.each(["regular file", "symlink target"])(
    "keeps a rewrite of the %s after the last save read",
    async (kind) => {
      const source = path.join(dir, "old.md");
      const file = kind === "regular file" ? source : path.join(root, "target.md");
      await fs.writeFile(file, "Old");
      if (file !== source) await fs.symlink("../target.md", source);
      const { revision } = await command("old");
      const fileRead = file === source ? file : await fs.realpath(file);
      let reads = 0;
      spyOnRead(async (input, openHandle) => {
        const handle = await openHandle();
        if (String(input) === fileRead && ++reads === 2) {
          return afterClose(handle, () => fs.writeFile(file, "Edited elsewhere"));
        }
        return handle;
      });

      await expect(edit("old", revision, "Mine")).rejects.toThrow("changed since you opened it");
      expect(await fs.readFile(file, "utf8")).toBe("Edited elsewhere");
      expect(await fs.readdir(dir)).toEqual(["old.md"]);
    },
  );

  it.skipIf(process.platform === "win32").each([
    { operation: "in-place edit", name: "old" },
    { operation: "rename and edit", name: "renamed" },
  ])("rejects a symlink target chmod during staging on $operation", async ({ name }) => {
    const target = path.join(root, "target.md");
    const source = path.join(dir, "old.md");
    await fs.writeFile(target, "Old");
    await fs.chmod(target, 0o644);
    await fs.symlink("../target.md", source);
    const { revision } = await command("old");
    onNextStageOpen(async (_file, openStage) =>
      afterClose(await openStage(), () => fs.chmod(target, 0o600)),
    );

    await expect(edit("old", revision, "Mine", name)).rejects.toThrow(
      "changed since you opened it",
    );
    expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
    expect(await fs.readFile(target, "utf8")).toBe("Old");
    expect(await readLink(source)).toBe("../target.md");
    expect(await fs.readdir(dir)).toEqual(["old.md"]);
    expect((await fs.readdir(root)).sort()).toEqual(["commands", "target.md"]);
    expect(mutations).toBe(1);
  });

  it("keeps the old command and skips publication if it changes during staging", async () => {
    await write("old.md", "Old");
    const { revision } = await command("old");
    onNextStageOpen(async (_file, openStage) =>
      afterClose(await openStage(), () => write("old.md", "Changed elsewhere")),
    );
    const link = vi.spyOn(fs, "link");
    await expect(edit("old", revision, "Mine", "renamed")).rejects.toThrow(
      "changed since you opened it",
    );
    expect(link).not.toHaveBeenCalled();
    expect(await read("old.md")).toBe("Changed elsewhere");
    expect(await fs.readdir(dir)).toEqual(["old.md"]);
  });

  it("preserves EPERM from the pre-publish source check instead of reporting a hard-link failure", async () => {
    await write("old.md", "Old");
    const { revision } = await command("old");
    const failure = errno("EPERM", "operation not permitted");
    onNextStageOpen(async (_file, openStage) =>
      afterClose(
        await openStage(),
        () => void vi.spyOn(fs, "readdir").mockRejectedValueOnce(failure),
      ),
    );
    const link = vi.spyOn(fs, "link");

    await expect(edit("old", revision, "Mine", "renamed")).rejects.toMatchObject({
      message: "Couldn't save /old: permission denied",
      cause: failure,
    });
    expect(link).not.toHaveBeenCalled();
    expect(await read("old.md")).toBe("Old");
    expect(await fs.readdir(dir)).toEqual(["old.md"]);
  });

  it("doesn't publish a rename if the filesystem refuses the hard link", async () => {
    await write("old.md", "Old");
    const { revision } = await command("old");
    vi.spyOn(fs, "link").mockRejectedValueOnce(errno("ENOTSUP"));

    await expect(edit("old", revision, "Mine", "renamed")).rejects.toThrow(
      "Couldn't save /old: this file system doesn't support the hard links",
    );
    expect(await read("old.md")).toBe("Old");
    expect(await fs.readdir(dir)).toEqual(["old.md"]);
  });

  it("keeps the old command if it changes after publication", async () => {
    await write("old.md", "Old");
    const { revision } = await command("old");
    const link = fs.link.bind(fs);
    vi.spyOn(fs, "link").mockImplementationOnce(async (...args) => {
      await link(...args);
      await write("old.md", "Changed elsewhere");
    });
    await expect(edit("old", revision, "Mine", "renamed")).rejects.toThrow(
      /Created \/renamed.*changed (since you opened it|while renaming)\). Check both names/,
    );
    expect(await read("old.md")).toBe("Changed elsewhere");
    expect(await read("renamed.md")).toBe("Mine\n");
  });

  it.each([
    { operation: "regular rename", linked: false, template: "Mine", removed: true },
    { operation: "symlink rename", linked: true, template: "Old", removed: false },
    { operation: "symlink rename and edit", linked: true, template: "Mine", removed: true },
  ])(
    "keeps /old when /renamed changes before unlink on $operation",
    async ({ linked, template, removed }) => {
      const source = path.join(dir, "old.md");
      const destination = path.join(dir, "renamed.md");
      const target = path.join(root, "target.md");
      await fs.writeFile(linked ? target : source, "Old");
      if (linked) await fs.symlink("../target.md", source);
      const { revision } = await command("old");
      const editedLink = linked && template !== "Old";
      const lstat = fs.lstat.bind(fs);
      let changed = false;
      vi.spyOn(fs, "lstat").mockImplementation(async (file, ...args) => {
        if (
          !changed &&
          file === source &&
          (!editedLink || (await fs.readFile(target, "utf8")) === "Mine\n") &&
          (await lstat(destination).then(
            () => true,
            () => false,
          ))
        ) {
          changed = true;
          await fs.unlink(destination);
          if (!removed) await write("renamed.md", "External destination");
        }
        return lstat(file, ...args);
      });

      await expect(edit("old", revision, template, "renamed")).rejects.toThrow(
        `Created /renamed, but couldn't finish renaming /old (/renamed changed while renaming)`,
      );
      expect(await read("old.md")).toBe(editedLink ? "Mine\n" : "Old");
      if (linked) expect(await readLink(source)).toBe("../target.md");
      if (removed) await expect(read("renamed.md")).rejects.toMatchObject({ code: "ENOENT" });
      else expect(await read("renamed.md")).toBe("External destination");
    },
  );

  it("keeps both commands when /old is rewritten during the final /renamed metadata check", async () => {
    await write("old.md", "Old");
    const { revision } = await command("old");
    const destination = path.join(dir, "renamed.md");
    const lstat = fs.lstat.bind(fs);
    let destinationRead = false;
    spyOnRead(async (file, openHandle) => {
      const handle = await openHandle();
      if (file === destination) return afterClose(handle, () => void (destinationRead = true));
      return handle;
    });
    vi.spyOn(fs, "lstat").mockImplementation(async (file, ...args) => {
      if (file === destination && destinationRead) await write("old.md", "External rewrite");
      return lstat(file, ...args);
    });

    await expect(edit("old", revision, "Mine", "renamed")).rejects.toThrow(
      "Created /renamed, but couldn't finish renaming /old (/old changed since you opened it)",
    );
    expect(await read("old.md")).toBe("External rewrite");
    expect(await read("renamed.md")).toBe("Mine\n");
    expect(mutations).toBe(1);
  });

  it("leaves both symlink targets untouched if /renamed is retargeted before the shared edit", async () => {
    const source = path.join(dir, "old.md");
    const destination = path.join(dir, "renamed.md");
    const target = path.join(root, "target.md");
    const other = path.join(root, "other.md");
    await fs.writeFile(target, "Old");
    await fs.writeFile(other, "Old");
    await fs.symlink("../target.md", source);
    const { revision } = await command("old");
    const symlink = fs.symlink.bind(fs);
    vi.spyOn(fs, "symlink").mockImplementationOnce(async (...args) => {
      await symlink(...args);
      await fs.unlink(destination);
      await symlink("../other.md", destination);
    });

    await expect(edit("old", revision, "Mine", "renamed")).rejects.toThrow(
      "Created /renamed, but couldn't finish renaming /old (/renamed changed while renaming)",
    );
    expect(await readLink(source)).toBe("../target.md");
    expect(await readLink(destination)).toBe("../other.md");
    expect(await fs.readFile(target, "utf8")).toBe("Old");
    expect(await fs.readFile(other, "utf8")).toBe("Old");
    expect((await fs.readdir(root)).sort()).toEqual(["commands", "other.md", "target.md"]);
  });

  it.each([
    { change: "the regular /old entry", linked: false, rewriteTarget: false },
    { change: "the symlink /old entry", linked: true, rewriteTarget: false },
    { change: "the shared target in place", linked: true, rewriteTarget: true },
  ])(
    "preserves an external change to $change during the /renamed read",
    async ({ linked, rewriteTarget }) => {
      const source = path.join(dir, "old.md");
      const destination = path.join(dir, "renamed.md");
      const target = path.join(root, "target.md");
      const moved = path.join(dir, "moved.md");
      await fs.writeFile(linked ? target : source, "Old");
      if (linked) await fs.symlink("../target.md", source);
      if (rewriteTarget) await fs.utimes(target, 1, 1);
      const { revision } = await command("old");
      const destinationRead = linked ? await fs.realpath(target) : destination;
      const lstat = fs.lstat.bind(fs);
      let readingDestination = false;
      vi.spyOn(fs, "lstat").mockImplementation(async (file, ...args) => {
        const stats = await lstat(file, ...args);
        if (file === destination) readingDestination = true;
        return stats;
      });
      let changed = false;
      spyOnRead(async (file, openHandle) => {
        const handle = await openHandle();
        if (!changed && readingDestination && String(file) === destinationRead) {
          changed = true;
          return afterClose(handle, async () => {
            if (rewriteTarget) {
              await fs.writeFile(target, "New");
            } else {
              // Identical contents and link resolution make the entry's identity the deciding check.
              await fs.rename(source, moved);
              if (linked) await fs.symlink("../target.md", source);
              else await write("old.md", "Old");
            }
          });
        }
        return handle;
      });

      await expect(edit("old", revision, "Mine", "renamed")).rejects.toThrow(
        /Created \/renamed.*changed (since you opened it|while renaming)\). Check both names/,
      );
      expect(changed).toBe(true);
      const retained = rewriteTarget ? "New" : "Old";
      expect(await read("old.md")).toBe(retained);
      expect(await read("renamed.md")).toBe(linked ? retained : "Mine\n");
      if (!rewriteTarget)
        expect((await fs.lstat(source)).ino).not.toBe((await fs.lstat(moved)).ino);
      if (linked) expect((await fs.readdir(root)).sort()).toEqual(["commands", "target.md"]);
    },
  );

  it("does not overwrite a symlink target changed after publication", async () => {
    const target = path.join(root, "target.md");
    await fs.writeFile(target, "Old");
    await fs.symlink("../target.md", path.join(dir, "old.md"));
    const { revision } = await command("old");
    const symlink = fs.symlink.bind(fs);
    vi.spyOn(fs, "symlink").mockImplementationOnce(async (...args) => {
      await symlink(...args);
      await fs.writeFile(target, "Changed elsewhere");
    });

    await expect(edit("old", revision, "Mine", "renamed")).rejects.toThrow(
      /Created \/renamed.*changed (since you opened it|while renaming)\). Check both names/,
    );
    expect((await fs.readdir(dir)).sort()).toEqual(["old.md", "renamed.md"]);
    expect(await read("old.md")).toBe("Changed elsewhere");
    expect(await read("renamed.md")).toBe("Changed elsewhere");
    expect((await fs.readdir(root)).sort()).toEqual(["commands", "target.md"]);
  });

  it.skipIf(process.platform === "win32")(
    "does not overwrite a symlink target chmod after publication",
    async () => {
      const target = path.join(root, "target.md");
      await fs.writeFile(target, "Old");
      await fs.chmod(target, 0o644);
      await fs.symlink("../target.md", path.join(dir, "old.md"));
      const { revision } = await command("old");
      const symlink = fs.symlink.bind(fs);
      vi.spyOn(fs, "symlink").mockImplementationOnce(async (...args) => {
        await symlink(...args);
        await fs.chmod(target, 0o600);
      });

      await expect(edit("old", revision, "Mine", "renamed")).rejects.toThrow(
        /Created \/renamed.*changed (since you opened it|while renaming)\). Check both names/,
      );
      expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
      expect(await fs.readFile(target, "utf8")).toBe("Old");
      expect(await readLink(path.join(dir, "old.md"))).toBe("../target.md");
      expect(await readLink(path.join(dir, "renamed.md"))).toBe("../target.md");
      expect((await fs.readdir(dir)).sort()).toEqual(["old.md", "renamed.md"]);
      expect((await fs.readdir(root)).sort()).toEqual(["commands", "target.md"]);
      expect(mutations).toBe(1);
    },
  );

  it.skipIf(process.platform === "win32")(
    "renames an unchanged symlink even when its target's mode changes",
    async () => {
      const target = path.join(root, "target.md");
      await fs.writeFile(target, "Old");
      await fs.chmod(target, 0o644);
      await fs.symlink("../target.md", path.join(dir, "old.md"));
      const { revision, description, template } = await command("old");
      const readlink = fs.readlink.bind(fs);
      vi.spyOn(fs, "readlink").mockImplementationOnce(async (...args) => {
        const link = await readlink(...args);
        await fs.chmod(target, 0o600);
        return link;
      });

      await expect(
        store.save({ name: "renamed", previousName: "old", revision, description, template }),
      ).resolves.toEqual({ revision });
      expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
      expect(await fs.readFile(target, "utf8")).toBe("Old");
      expect(await fs.readdir(dir)).toEqual(["renamed.md"]);
      expect(await readLink(path.join(dir, "renamed.md"))).toBe("../target.md");
    },
  );

  it("reports the published destination when the old one can't be deleted", async () => {
    await write("old.md", "Old");
    const { revision } = await command("old");
    const unlink = fs.unlink.bind(fs);
    vi.spyOn(fs, "unlink").mockImplementation(async (file) => {
      if (file === path.join(dir, "old.md")) throw errno("EPERM");
      return unlink(file);
    });
    await expect(edit("old", revision, "Old", "renamed")).rejects.toThrow(
      "Created /renamed, but couldn't finish renaming /old (permission denied). Check both names before retrying.",
    );
    expect((await fs.readdir(dir)).sort()).toEqual(["old.md", "renamed.md"]);
    expect(mutations).toBe(1);
  });

  it("serializes concurrent creates of one name", async () => {
    let release!: () => void;
    let staged!: () => void;
    const held = new Promise<void>((resolve) => (staged = resolve));
    const spy = onNextStageOpen(async (_file, openStage) => {
      staged();
      await new Promise<void>((resolve) => (release = resolve));
      return openStage();
    });
    const first = store.save({ name: "race", description: "", template: "A" });
    await held;
    // The second save's first fs call is ensureDir's mkdir; queued, it can't start yet.
    const mkdir = vi.spyOn(fs, "mkdir");
    const settled = Promise.allSettled([
      first,
      store.save({ name: "race", description: "", template: "B" }),
    ]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(stageCalls(spy)).toHaveLength(1);
    expect(mkdir).not.toHaveBeenCalled();

    release();
    const [created, rejected] = await settled;
    expect(created.status).toBe("fulfilled");
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ message: "/race already exists. Choose another name." }),
    });
    expect(stageCalls(spy)).toHaveLength(1);
    expect(await read("race.md")).toBe("A\n");
  });
});

describe("write failures", () => {
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "describe a read-only folder without temporary file names and log the raw error",
    async () => {
      const log = vi.fn();
      store = createCommandStore(dir, { log });
      await write("fix.md", "Old");
      const { revision } = await command("fix");
      await fs.chmod(dir, 0o555);
      try {
        await expect(
          store.save({ name: "renamed", description: "", template: "New" }),
        ).rejects.toThrow(/^Couldn't save \/renamed: permission denied$/);
        await expect(edit("fix", revision, "Mine")).rejects.toThrow(
          /^Couldn't save \/fix: permission denied$/,
        );
        expect(log).toHaveBeenCalledTimes(2);
        expect(log).toHaveBeenNthCalledWith(
          1,
          expect.stringMatching(/^couldn't save \/renamed: EACCES.*\.paseo-/),
        );
      } finally {
        await fs.chmod(dir, 0o755);
      }
    },
  );

  it("reads with a described reason", async () => {
    vi.spyOn(fs, "readdir").mockRejectedValueOnce(errno("EACCES", "EACCES: raw, scandir"));
    await expect(store.get("fix")).rejects.toThrow("Couldn't read /fix: permission denied");
  });

  it.each([
    ["get", () => store.get("fix"), "Couldn't read /fix"],
    ["save", (revision: string) => edit("fix", revision, "Mine"), "Couldn't save /fix"],
    [
      "remove",
      (revision: string) => store.remove({ fileName: "fix.md", revision }),
      "Couldn't delete fix.md",
    ],
    [
      "setPinned",
      (revision: string) => store.setPinned({ name: "fix", revision, pinned: true }),
      "Couldn't pin /fix",
    ],
  ] as const)(
    "%s reports running out of file descriptors, not a missing or changed file",
    async (_method, run: (revision: string) => Promise<unknown>, failure) => {
      await write("fix.md", "Old");
      const { revision } = (await store.get("fix"))!;
      spyOnRead(() => Promise.reject(errno("EMFILE", "EMFILE: too many open files, open")));
      const unlink = vi.spyOn(fs, "unlink");
      await expect(run(revision)).rejects.toMatchObject({
        message: `${failure}: too many open files`,
      });
      expect(unlink).not.toHaveBeenCalled();
      expect(await fs.readdir(dir)).toEqual(["fix.md"]);
      expect(await read("fix.md")).toBe("Old");
    },
  );
});

describe("remove", () => {
  it.each([
    {
      kind: "command",
      setup: () => write("gone.md", "Body"),
      find: async () => ({ deletable: undefined, ...(await command("gone")) }),
      // Commands carry no `deletable` flag; only problems do.
      deletable: undefined,
    },
    {
      kind: "file with an empty body",
      setup: () => write("gone.md", ""),
      find: () => problem("gone.md"),
      deletable: true,
    },
    {
      kind: "unusable name",
      setup: () => write("Bad_Name.md", "Body"),
      find: () => problem("Bad_Name.md"),
      deletable: true,
    },
    {
      kind: "dangling symlink",
      setup: () => fs.symlink(path.join(root, "nowhere.md"), path.join(dir, "gone.md")),
      find: () => problem("gone.md"),
      deletable: true,
    },
  ])("deletes a $kind", async ({ setup, find, deletable }) => {
    await setup();
    const entry = await find();
    expect(entry.deletable).toBe(deletable);
    await store.remove({ fileName: entry.fileName, revision: entry.revision });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it.each([
    { kind: "regular file", linked: false, original: "Body" },
    { kind: "symlink target", linked: true, original: "Body" },
    { kind: "empty-body problem", linked: false, original: "" },
    { kind: "symlinked empty-body problem", linked: true, original: "" },
  ])("keeps a rewritten $kind after the final delete read", async ({ linked, original }) => {
    const fileName = "gone.md";
    const source = path.join(dir, fileName);
    const file = linked ? path.join(root, "target.md") : source;
    await fs.writeFile(file, original);
    if (linked) await fs.symlink("../target.md", source);
    const { revision } = original ? await command("gone") : await problem(fileName);
    let rewrote = false;
    spyOnRead(async (_file, openHandle) => {
      const handle = await openHandle();
      if (rewrote) return handle;
      rewrote = true;
      return afterClose(handle, () => fs.writeFile(file, "Repaired elsewhere"));
    });

    await expect(store.remove({ fileName, revision })).rejects.toThrow(
      "changed before it could be deleted",
    );
    expect(await read(fileName)).toBe("Repaired elsewhere");
    expect((await fs.lstat(source)).isSymbolicLink()).toBe(linked);
  });

  it("rejects a stale delete when changed bytes decode to the same text", async () => {
    const fileName = "gone.md";
    const file = path.join(dir, fileName);
    await write(fileName, "Body \uFFFD");
    const { revision } = await command("gone");
    const replacement = Buffer.from("Body \xff", "latin1");
    await fs.writeFile(file, replacement);

    await expect(store.remove({ fileName, revision })).rejects.toThrow(
      "/gone changed before it could be deleted. Cancel, check the updated list, and delete again.",
    );
    expect(await fs.readFile(file)).toEqual(replacement);

    const fresh = await command("gone");
    expect(fresh.revision).not.toBe(revision);
    await store.remove({ fileName, revision: fresh.revision });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("checks the delete revision after an earlier queued edit", async () => {
    await write("gone.md", "Body");
    const { revision } = await command("gone");
    const edited = edit("gone", revision, "Edited");
    const remove = store.remove({ fileName: "gone.md", revision });
    await Promise.all([
      edited,
      expect(remove).rejects.toThrow("changed before it could be deleted"),
    ]);
    expect(await read("gone.md")).toBe("Edited\n");
  });

  it("reads only the target once before unlinking, then refreshes", async () => {
    const gone = path.join(dir, "gone.md");
    const keep = path.join(dir, "keep.md");
    store = createCommandStore(dir, {
      onMutated: async () => {
        await store.scan();
      },
    });
    await write("gone.md", "Body");
    await write("keep.md", "Keep");
    const { revision } = await command("gone");
    const { reads } = spyOnRead();
    const unlink = vi.spyOn(fs, "unlink");

    await store.remove({ fileName: "gone.md", revision });

    expect(unlink).toHaveBeenCalledExactlyOnceWith(gone);
    expect(reads.map(({ file }) => file)).toEqual([gone, keep]);
    const [targetRead, refreshRead] = reads.map(({ order }) => order);
    expect(targetRead).toBeLessThan(unlink.mock.invocationCallOrder[0]!);
    expect(refreshRead).toBeGreaterThan(unlink.mock.invocationCallOrder[0]!);
  });

  it("refreshes after unlink fails", async () => {
    await write("gone.md", "Body");
    const { revision } = await command("gone");
    const log = vi.fn();
    store = createCommandStore(dir, { log, onMutated: () => void mutations++ });
    vi.spyOn(fs, "unlink").mockRejectedValueOnce(errno("EPERM", "EPERM: raw"));
    await expect(store.remove({ fileName: "gone.md", revision })).rejects.toThrow(
      "Couldn't delete /gone: permission denied",
    );
    expect(log).toHaveBeenCalledExactlyOnceWith("couldn't delete /gone: EPERM: raw");
    expect(await read("gone.md")).toBe("Body");
    expect(mutations).toBe(1);
  });

  it("can unlink a symlink even when its resolved target can't be statted", async () => {
    const target = path.join(root, "target.md");
    await fs.writeFile(target, "Keep");
    await fs.symlink(target, path.join(dir, "linked.md"));
    const stat = vi.spyOn(fs, "stat").mockRejectedValue(errno("EACCES"));
    const broken = await problem("linked.md");

    await store.remove(broken);
    expect(stat).toHaveBeenCalledTimes(2);
    expect(await fs.readdir(dir)).toEqual([]);
    expect(await fs.readFile(target, "utf8")).toBe("Keep");
  });

  it("removes a symlink, not its target", async () => {
    const target = path.join(root, "target.md");
    await fs.writeFile(target, "Keep me");
    await fs.symlink(target, path.join(dir, "linked.md"));
    const { revision } = await command("linked");
    await store.remove({ fileName: "linked.md", revision });
    expect(await fs.readdir(dir)).toEqual([]);
    expect(await fs.readFile(target, "utf8")).toBe("Keep me");
  });

  it("allows unlinking a directory symlink but not its directory target", async () => {
    const target = path.join(dir, "team.md");
    await fs.mkdir(target);
    await fs.symlink("team.md", path.join(dir, "linked.md"));
    const folder = await problem("team.md");
    const link = await problem("linked.md");
    expect(folder.error).toBe(link.error);
    expect(folder.deletable).toBe(false);
    expect(link.deletable).toBe(true);
    await expect(store.remove(folder)).rejects.toThrow(
      "team.md can't be deleted: Is a folder, not a file",
    );
    await store.remove(link);
    expect(await fs.readdir(dir)).toEqual(["team.md"]);
    expect((await fs.stat(target)).isDirectory()).toBe(true);
  });

  it("lists a hidden Markdown file but disallows deleting it", async () => {
    await write(".notes.md", "Keep");
    const hidden = await problem(".notes.md");
    expect(hidden.deletable).toBe(false);
    await expect(store.remove(hidden)).rejects.toThrow("Invalid file name");
    expect(await read(".notes.md")).toBe("Keep");
  });

  it("refuses files that aren't listed", async () => {
    await fs.writeFile(path.join(root, "outside.md"), "x");
    await write("Gone.md", "x");
    await write(".md", "x");
    const { revision } = await problem("Gone.md");
    await expect(store.remove({ fileName: "../outside.md", revision: "x" })).rejects.toThrow();
    await expect(store.remove({ fileName: ".md", revision })).rejects.toThrow("Invalid file name");
    await expect(store.remove({ fileName: "gone.md", revision })).rejects.toThrow(
      "gone.md was already deleted.",
    );
    expect((await fs.readdir(dir)).sort()).toEqual([".md", "Gone.md"]);
  });

  it("names an invalid file by its file name when it changed", async () => {
    await write("Bad_Name.md", "Body");
    const { revision } = await problem("Bad_Name.md");
    await write("Bad_Name.md", "Changed");
    await expect(store.remove({ fileName: "Bad_Name.md", revision })).rejects.toThrow(
      "Bad_Name.md changed before it could be deleted. Cancel, check the updated list, and delete again.",
    );
  });
});

describe("setPinned", () => {
  const pin = (name: string, revision: string, pinned = true) =>
    store.setPinned({ name, revision, pinned });

  it("pins and unpins, changing only the header row and reporting the new revision", async () => {
    const original = "---\ndescription: d # keep\nx: 1\n---\nReview  \r\n\n";
    await write("review.md", original);
    const before = await command("review");
    expect(before).not.toHaveProperty("pinned");
    expect(before.pinnedEditable).toBe(true);
    const mutationsBefore = mutations;
    const { revision } = await pin("review", before.revision);
    expect(await read("review.md")).toBe(
      "---\ndescription: d # keep\npaseo-pinned: true\nx: 1\n---\nReview  \r\n\n",
    );
    expect(mutations).toBe(mutationsBefore + 1);
    const pinned = await command("review");
    expect(pinned).toMatchObject({ pinned: true, revision });
    const unpinned = await pin("review", revision, false);
    expect(await read("review.md")).toBe(original);
    expect(unpinned.revision).toBe(before.revision);
  });

  it("returns the current revision without writing when the pin already matches", async () => {
    await write("review.md", "---\npaseo-pinned: true\n---\nB");
    await write("plain.md", "B");
    const pinned = await command("review");
    const plain = await command("plain");
    const rename = vi.spyOn(fs, "rename");
    expect(await pin("review", pinned.revision)).toEqual({ revision: pinned.revision });
    expect(await pin("plain", plain.revision, false)).toEqual({ revision: plain.revision });
    expect(rename).not.toHaveBeenCalled();
  });

  it("rejects a stale or deleted revision", async () => {
    await write("review.md", "B");
    const { revision } = await command("review");
    await write("review.md", "Changed");
    await expect(pin("review", revision)).rejects.toThrow(
      "/review changed since you opened it. Reload and try again.",
    );
    await fs.unlink(path.join(dir, "review.md"));
    await expect(pin("review", revision)).rejects.toThrow(
      "/review was deleted since you opened it",
    );
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("rewrites a symlink's target and keeps the link", async () => {
    const target = path.join(root, "target.md");
    await fs.writeFile(target, "Fix $1\n");
    await fs.symlink("../target.md", path.join(dir, "fix.md"));
    const { revision } = await command("fix");
    const result = await pin("fix", revision);
    expect(await readLink(path.join(dir, "fix.md"))).toBe("../target.md");
    expect(await fs.readFile(target, "utf8")).toBe("---\npaseo-pinned: true\n---\nFix $1\n");
    expect(await command("fix")).toMatchObject({ pinned: true, revision: result.revision });
    expect(result.revision).toMatch(/^s:/);
  });

  it.skipIf(process.platform === "win32")("keeps the file's mode", async () => {
    await write("review.md", "B");
    await fs.chmod(path.join(dir, "review.md"), 0o640);
    const { revision } = await command("review");
    await pin("review", revision);
    expect((await fs.stat(path.join(dir, "review.md"))).mode & 0o7777).toBe(0o640);
  });

  it("rejects a result over the size limit", async () => {
    const original = "x".repeat(MAX_FILE_BYTES - 5);
    await write("big.md", original);
    const { revision } = await command("big");
    await expect(pin("big", revision)).rejects.toThrow("Too large to save: over 256 KB");
    expect(await read("big.md")).toBe(original);
  });

  it("rejects a file that isn't valid UTF-8", async () => {
    const original = Buffer.from("Fix \xff\n", "latin1");
    await fs.writeFile(path.join(dir, "fix.md"), original);
    const { revision } = await command("fix");
    await expect(pin("fix", revision)).rejects.toThrow(
      "/fix can't be pinned: file contents are not valid UTF-8. Edit the file in a text editor.",
    );
    expect(await fs.readFile(path.join(dir, "fix.md"))).toEqual(original);
  });

  it("rejects a problem entry", async () => {
    await write("empty.md", "---\ndescription: d\n---\n");
    const { revision } = await problem("empty.md");
    await expect(pin("empty", revision)).rejects.toThrow(
      "/empty can't be pinned: Template is empty",
    );
  });

  it("rejects a pin it can't safely change", async () => {
    const original = "---\npaseo-pinned: true\npaseo-pinned: true\n---\nB";
    await write("review.md", original);
    const before = await command("review");
    expect(before).toMatchObject({ pinnedEditable: false });
    expect(before).not.toHaveProperty("pinned");
    await expect(pin("review", before.revision)).rejects.toThrow(
      "This pin can't be safely changed in Paseo. Edit paseo-pinned in the Markdown file.",
    );
    expect(await read("review.md")).toBe(original);
  });

  it("explains file-system failures", async () => {
    await write("review.md", "B");
    const { revision } = await command("review");
    vi.spyOn(fs, "rename").mockRejectedValueOnce(errno("EACCES"));
    await expect(pin("review", revision)).rejects.toThrow(/^Couldn't pin \/review: /);
    expect(await read("review.md")).toBe("B");
    expect((await fs.readdir(dir)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("keeps the pin across a rename", async () => {
    await write("old.md", "---\npaseo-pinned: true\n---\nBody");
    const { revision } = await command("old");
    await edit("old", revision, "Body", "renamed");
    expect(await command("renamed")).toMatchObject({ pinned: true });
    expect(await read("renamed.md")).toBe("---\npaseo-pinned: true\n---\nBody");
  });
});

describe("addExamples", () => {
  it("adds every example", async () => {
    await fs.rmdir(dir);
    const results = await store.addExamples();
    expect(results).toEqual([
      { name: "ponytail-review", status: "added" },
      { name: "ponytail-audit", status: "added" },
    ]);
    const snapshot = await store.scan();
    expect(snapshot.problems).toEqual([]);
    expect(snapshot.commands.map(({ name, description }) => [name, description])).toEqual([
      ["ponytail-audit", "Audit a whole repo for bugs, risk, scale, tests, speed, and lean code"],
      ["ponytail-review", "Review a change for bugs, risk, scale, tests, speed, and lean code"],
    ]);
    for (const entry of snapshot.commands) {
      expect(entry.warnings).toEqual([]);
      expect(entry.template).not.toContain("$ARGUMENTS");
      expect(entry.template).not.toMatch(/\$[1-9]\d*/);
    }
  });

  it("reports examples that already exist", async () => {
    await write("ponytail-review.md", "Mine");
    expect(await store.addExamples()).toEqual([
      { name: "ponytail-review", status: "exists" },
      { name: "ponytail-audit", status: "added" },
    ]);
    expect(await read("ponytail-review.md")).toBe("Mine");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports an existing example in an unwritable folder",
    async () => {
      await write("ponytail-review.md", "Mine");
      await fs.chmod(dir, 0o555);
      try {
        expect(await store.addExamples()).toEqual([
          { name: "ponytail-review", status: "exists" },
          { name: "ponytail-audit", status: "failed", error: "permission denied" },
        ]);
      } finally {
        await fs.chmod(dir, 0o755);
      }
    },
  );

  it("reports a lost race as exists even if the stage can't be removed", async () => {
    const log = vi.fn();
    store = createCommandStore(dir, { log });
    vi.spyOn(fs, "link").mockRejectedValueOnce(errno("EEXIST"));
    vi.spyOn(fs, "unlink").mockRejectedValueOnce(errno("EPERM"));

    expect(await store.addExamples()).toEqual([
      { name: "ponytail-review", status: "exists" },
      { name: "ponytail-audit", status: "added" },
    ]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("couldn't remove temporary file"));
  });

  it("states a hard-link failure once per example, without a second verb", async () => {
    vi.spyOn(fs, "link").mockRejectedValue(errno("ENOTSUP"));

    const failed = {
      name: expect.any(String),
      status: "failed",
      error: expect.stringMatching(/^this file system doesn't support the hard links/),
    };
    expect(await store.addExamples()).toEqual([failed, failed]);
  });

  it("rejects once when the commands folder can't be created", async () => {
    const log = vi.fn();
    await fs.rmdir(dir);
    await fs.writeFile(dir, "");
    store = createCommandStore(dir, { log });

    await expect(store.addExamples()).rejects.toThrow(
      `The commands folder ${displayDir(dir)} is a file, not a folder. Move or remove it.`,
    );
    expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("EEXIST"));
  });

  it("keeps a partially written stage private on disk-full and adds the example on retry", async () => {
    let scan: ReturnType<CommandStore["scan"]> | undefined;
    onNextStageOpen(async (file, openStage) => {
      const handle = await openStage();
      const writeFile = handle.writeFile.bind(handle);
      vi.spyOn(handle, "writeFile").mockImplementationOnce(async () => {
        await writeFile("partial");
        expect(await fs.readFile(file, "utf8")).toBe("partial");
        await expect(read("ponytail-review.md")).rejects.toMatchObject({ code: "ENOENT" });
        scan = store.scan();
        throw errno("ENOSPC", "disk full");
      });
      return handle;
    });
    expect(await store.addExamples()).toEqual([
      { name: "ponytail-review", status: "failed", error: "disk full" },
      { name: "ponytail-audit", status: "added" },
    ]);
    expect((await scan)?.commands.map(({ name }) => name)).toEqual(["ponytail-audit"]);
    expect(await fs.readdir(dir)).toEqual(["ponytail-audit.md"]);
    expect(await store.addExamples()).toEqual([
      { name: "ponytail-review", status: "added" },
      { name: "ponytail-audit", status: "exists" },
    ]);
  });
});

describe("presets", () => {
  const PRESET_MD =
    "---\ndescription: d\npaseo-provider: mock\npaseo-model: x # note\n---\nRun it\n";

  it("reads the preset on scan and get", async () => {
    await write("run.md", PRESET_MD);
    await write("plain.md", "Plain");
    await write("broken.md", "---\npaseo-model: x\n---\nRun");
    const expected = {
      preset: { values: { provider: "mock", model: "x" }, errors: [] },
      presetEditable: true,
    };
    expect(await command("run")).toMatchObject(expected);
    expect(await store.get("run")).toMatchObject(expected);
    expect(await command("plain")).not.toHaveProperty("preset");
    expect(await command("broken")).toMatchObject({
      preset: { errors: [{ field: "provider" }] },
    });
  });

  it("changes the revision on a preset-only edit", async () => {
    await write("run.md", PRESET_MD);
    const before = await command("run");
    await write("run.md", PRESET_MD.replace("paseo-model: x", "paseo-model: y"));
    const after = await command("run");
    expect(after.revision).not.toBe(before.revision);
    expect(after.preset?.values.model).toBe("y");
  });

  it("creates, replaces, keeps, and removes the preset", async () => {
    await store.save({ name: "run", description: "", template: "Run", preset: { provider: "a" } });
    expect(await read("run.md")).toBe("---\npaseo-provider: a\n---\nRun\n");

    let { revision } = await command("run");
    const base = { name: "run", previousName: "run", description: "", template: "Run" };
    await store.save({ ...base, revision, preset: { provider: "b", mode: "m" } });
    expect(await read("run.md")).toBe("---\npaseo-provider: b\npaseo-mode: m\n---\nRun\n");

    ({ revision } = await command("run"));
    await store.save({ ...base, revision, template: "Again" });
    expect(await read("run.md")).toBe("---\npaseo-provider: b\npaseo-mode: m\n---\nAgain\n");

    ({ revision } = await command("run"));
    await store.save({ ...base, revision, template: "Again", preset: null });
    expect(await read("run.md")).toBe("Again\n");
  });

  it("refuses a preset change at a stale revision, writing nothing", async () => {
    await write("run.md", PRESET_MD);
    const { revision } = await command("run");
    await write("run.md", PRESET_MD + "edited\n");
    await expect(
      store.save({
        name: "run",
        previousName: "run",
        revision,
        description: "d",
        template: "Run it",
        preset: { provider: "other" },
      }),
    ).rejects.toThrow("changed since you opened it");
    expect(await read("run.md")).toBe(PRESET_MD + "edited\n");
  });

  it("refuses to change a preset that isn't editable", async () => {
    const locked = "---\npaseo-provider: |\n  mock\n---\nRun\n";
    await write("run.md", locked);
    const { revision } = await command("run");
    await expect(
      store.save({
        name: "run",
        previousName: "run",
        revision,
        description: "",
        template: "Run",
        preset: { provider: "x" },
      }),
    ).rejects.toThrow("Edit the preset in the Markdown file");
    expect(await read("run.md")).toBe(locked);
  });

  it("rewrites a renamed file only when the preset changes", async () => {
    const original = "---\npaseo-provider:   mock\n---\nRun\n";
    await write("run.md", original);
    let { revision } = await command("run");
    const rename = (from: string, to: string, preset?: { provider: string }) =>
      store.save({
        name: to,
        previousName: from,
        revision,
        description: "",
        template: "Run",
        preset,
      });
    await rename("run", "go", { provider: "mock" });
    expect(await read("go.md")).toBe(original);

    ({ revision } = await command("go"));
    await rename("go", "walk", { provider: "other" });
    expect(await read("walk.md")).toBe("---\npaseo-provider: other\n---\nRun\n");
  });
});
