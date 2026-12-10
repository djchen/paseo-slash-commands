import { promises as fs } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCommandFile } from "./frontmatter";
import { createCommandStore, MAX_FILE_BYTES, type CommandStore } from "./store";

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

  it("rejects a file that grows past 256 KB between stat and open", async () => {
    const file = path.join(dir, "small.md");
    let readsAttempted = 0;
    const hook = () => {
      let swapped = false;
      return spyOnRead(async (target, openHandle) => {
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
    };

    await write("small.md", "Small");
    hook();
    const snapshot = await store.scan();
    expect(snapshot.commands).toEqual([]);
    expect(snapshot.problems).toEqual([
      expect.objectContaining({ fileName: "small.md", error: "File is over 256 KB" }),
    ]);
    expect(readsAttempted).toBe(0);

    vi.restoreAllMocks();
    await write("small.md", "Small");
    hook();
    await expect(store.get("small")).resolves.toBeNull();
    expect(readsAttempted).toBe(0);
  });

  it("rejects a file that grows past 256 KB during the read without reading past the cap", async () => {
    const file = path.join(dir, "growing.md");
    const extra = "x".repeat(MAX_FILE_BYTES + 32 * 1024);
    const runWithGrowth = async () => {
      let bytesReadTotal = 0;
      let grew = false;
      spyOnRead(async (target, openHandle) => {
        const handle = await openHandle();
        if (target === file) {
          const readHandle = handle.read.bind(handle);
          vi.spyOn(handle, "read").mockImplementation(
            async (...args: Parameters<typeof handle.read>) => {
              if (!grew) {
                grew = true;
                await fs.appendFile(file, extra);
              }
              const result = await readHandle(...args);
              bytesReadTotal += result.bytesRead;
              return result;
            },
          );
        }
        return handle;
      });
      return () => bytesReadTotal;
    };

    await write("growing.md", "Small");
    let readBytes = await runWithGrowth();
    const snapshot = await store.scan();
    expect(snapshot.commands).toEqual([]);
    expect(snapshot.problems).toEqual([
      expect.objectContaining({ fileName: "growing.md", error: "File is over 256 KB" }),
    ]);
    expect(readBytes()).toBeLessThanOrEqual(MAX_FILE_BYTES + 1);

    vi.restoreAllMocks();
    await write("growing.md", "Small");
    readBytes = await runWithGrowth();
    await expect(store.get("growing")).resolves.toBeNull();
    expect(readBytes()).toBeLessThanOrEqual(MAX_FILE_BYTES + 1);
  });

  it("reports unusable names", async () => {
    await write("Review_Thing.md", "Body");
    expect((await problem("Review_Thing.md")).error).toMatch(/not usable/);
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
          error: expect.stringMatching(/^Unreadable:/),
        }),
      ]);
    },
  );

  it("warns about shell blocks", async () => {
    await write("sh.md", "Status: !`git status`");
    const found = await command("sh");
    expect(found.warnings).toEqual([expect.stringMatching(/shell blocks/)]);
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
      await fs.writeFile(path.join(root, "new.md"), "New");
      await fs.symlink("../old.md", link);
      let mutated = false;
      spyOnRead(async (_file, openHandle) => {
        if (!mutated) {
          mutated = true;
          await fs.unlink(link);
          if (change === "retargeted") await fs.symlink("../new.md", link);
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

    await expect(store.get("fix")).rejects.toThrow("Couldn't verify /fix on disk after retrying");
    expect(reads).toHaveLength(2);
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
        save = store.save({
          name: "fix",
          previousName: "fix",
          revision,
          description: "",
          template: "New",
        });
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
        "name exists",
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
      "name exists",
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
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`Couldn't clean up ${stage}: EPERM`));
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
    await expect(
      store.save({ name: "fix", previousName: "fix", revision, description: "", template: "New" }),
    ).rejects.toThrow("Temporary file already exists");
    expect(await read("fix.md")).toBe("Old");
    expect(await fs.readFile(temp, "utf8")).toBe("Someone else's temp");
    expect((await fs.readdir(dir)).sort()).toEqual([path.basename(temp), "fix.md"]);
  });

  it.each([
    { code: "EPERM", platform: "linux" },
    { code: "ENOTSUP", platform: "linux" },
    { code: "EOPNOTSUPP", platform: "linux" },
    { code: "ENOSYS", platform: "linux" },
    { code: "EISDIR", platform: "win32" },
  ] as const)(
    "leaves the destination free when linking gives $code on $platform",
    async ({ code, platform }) => {
      vi.spyOn(os, "platform").mockReturnValue(platform);
      vi.spyOn(fs, "link").mockRejectedValueOnce(errno(code));
      const open = vi.spyOn(fs, "open");

      await expect(store.save({ name: "fix", description: "", template: "New" })).rejects.toThrow(
        `hard link failed (${code}). Create or rename the Markdown file directly.`,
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

  it.each(["EACCES", "EIO", "ENOSPC", "EISDIR"])(
    "preserves the original link error %s on POSIX",
    async (code) => {
      vi.spyOn(os, "platform").mockReturnValue("linux");
      const failure = errno(code);
      vi.spyOn(fs, "link").mockRejectedValueOnce(failure);
      const open = vi.spyOn(fs, "open");

      await expect(store.save({ name: "fix", description: "", template: "New" })).rejects.toBe(
        failure,
      );
      expect(open).toHaveBeenCalledTimes(1);
      expect(await fs.readdir(dir)).toEqual([]);
    },
  );

  it("reports stage cleanup failure without publishing the destination", async () => {
    vi.spyOn(fs, "link").mockRejectedValueOnce(errno("ENOTSUP"));
    vi.spyOn(fs, "unlink").mockRejectedValueOnce(errno("EPERM"));
    const open = vi.spyOn(fs, "open");

    await expect(store.save({ name: "fix", description: "", template: "New" })).rejects.toThrow(
      /ENOTSUP; Couldn't clean up .*\.paseo-.*\.tmp: EPERM/,
    );
    expect(open).toHaveBeenCalledTimes(1);
    await expect(read("fix.md")).rejects.toMatchObject({ code: "ENOENT" });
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
      const name = operation === "edit" ? "old" : "new";
      const header = '---\ndescription: "a\\"b"\n---\n';
      const bodyBytes = MAX_FILE_BYTES - Buffer.byteLength(header) - 1;
      const template = "é".repeat(Math.floor(bodyBytes / 2)) + "x".repeat(bodyBytes % 2);
      const input = { ...previous, name, description: 'a"b', template };
      await expect(store.save({ ...input, template: template + "x" })).rejects.toThrow(
        "File is over 256 KB",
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
    const destination = path.join(dir, "new.md");
    const original = Buffer.from("é".repeat(MAX_FILE_BYTES / 2));
    await fs.writeFile(source, original);
    await fs.chmod(source, 0o640);
    const { mode } = await fs.stat(source);
    const { revision, description, template } = await command("old");

    const saved = await store.save({
      name: "new",
      previousName: "old",
      revision,
      description,
      template,
    });

    expect(await fs.readdir(dir)).toEqual(["new.md"]);
    expect((await fs.readFile(destination)).equals(original)).toBe(true);
    expect(saved.revision).toBe(revision);
    expect((await command("new")).revision).toBe(revision);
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

  it.each([
    { operation: "in-place edit", name: "old", linked: false, template: "Edited" },
    { operation: "regular rename", name: "new", linked: false, template: "Body" },
    { operation: "symlink in-place edit", name: "old", linked: true, template: "Edited" },
    { operation: "symlink rename and edit", name: "new", linked: true, template: "Edited" },
  ])("rejects invalid UTF-8 before writing on $operation", async ({ name, linked, template }) => {
    const source = path.join(dir, "old.md");
    const target = linked ? path.join(root, "target.md") : source;
    const original = Buffer.from("---\nmodel: \xff\n---\nBody\n", "latin1");
    await fs.writeFile(target, original);
    if (linked) await fs.symlink("../target.md", source);
    const { revision } = await command("old");
    const open = vi.spyOn(fs, "open");
    const symlink = vi.spyOn(fs, "symlink");

    await expect(
      store.save({ name, previousName: "old", revision, description: "", template }),
    ).rejects.toThrow("/old can't be saved: file contents are not valid UTF-8");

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
      name: "new",
      previousName: "old",
      revision,
      description,
      template,
    });

    expect(stageCalls(open)).toHaveLength(0);
    expect(await fs.readdir(dir)).toEqual(["new.md"]);
    expect(await readLink(path.join(dir, "new.md"))).toBe("../target.md");
    expect(await fs.readFile(target)).toEqual(original);
    expect(saved.revision).toBe(revision);
    expect((await command("new")).revision).toBe(revision);
  });

  it("saves valid UTF-8 containing a literal replacement character", async () => {
    const header = "---\nmodel: \uFFFD\n---\n";
    await write("old.md", header + "Body\n");
    const { revision } = await command("old");

    const saved = await store.save({
      name: "new",
      previousName: "old",
      revision,
      description: "",
      template: "Edited",
    });

    expect(await fs.readdir(dir)).toEqual(["new.md"]);
    expect(await fs.readFile(path.join(dir, "new.md"))).toEqual(Buffer.from(header + "Edited\n"));
    expect((await command("new")).revision).toBe(saved.revision);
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
      "Duplicate description; the last one is used",
    ]);
  });

  it("rejects a stale edit", async () => {
    await write("fix.md", "Old");
    const { revision } = await command("fix");
    await write("fix.md", "Changed elsewhere");
    await expect(
      store.save({ name: "fix", previousName: "fix", revision, description: "", template: "Mine" }),
    ).rejects.toThrow("changed on disk");
    expect(await read("fix.md")).toBe("Changed elsewhere");
  });

  it("does not recreate the folder for stale edits or deletes", async () => {
    await write("fix.md", "Old");
    const { revision } = await command("fix");
    await fs.unlink(path.join(dir, "fix.md"));
    await fs.rmdir(dir);

    await expect(
      store.save({ name: "fix", previousName: "fix", revision, description: "", template: "Mine" }),
    ).rejects.toThrow("deleted on disk");
    await expect(store.remove({ fileName: "fix.md", revision })).rejects.toThrow("deleted on disk");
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

      await expect(
        store.save({ name, previousName: "review", revision, description: "", template: "New" }),
      ).rejects.toThrow("/review was deleted on disk");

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
      "changed on disk",
    );
    await expect(
      store.save({
        name: "linked",
        previousName: "linked",
        revision,
        description: "",
        template: "New",
      }),
    ).rejects.toThrow("changed on disk");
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
    const saved = await store.save({
      name: "linked",
      previousName: "linked",
      revision,
      description: "",
      template: "New",
    });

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
      name: "new",
      previousName: "old",
      revision,
      description: "d",
      template: "Body",
    });
    expect(await fs.readdir(dir)).toEqual(["new.md"]);
    expect(await read("new.md")).toBe('---\ndescription: "d"\nmodel: x\n---\nBody\n');
    expect((await fs.stat(path.join(dir, "new.md"))).mode).toBe(mode);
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

    await expect(
      store.save({ name: "new", previousName: "old", revision, description: "", template: "Mine" }),
    ).rejects.toThrow("Rename the Markdown file directly");

    expect(link).not.toHaveBeenCalled();
    expect(stageCalls(open)).toHaveLength(0);
    expect((await fs.stat(source)).mode).toBe(mode);
    expect(await read("old.md")).toBe("Old");
    expect(await fs.readdir(dir)).toEqual(["old.md"]);
  });

  it("rejects a rename onto an existing name", async () => {
    await write("old.md", "Old");
    await write("new.md", "Taken");
    const { revision } = await command("old");
    await expect(
      store.save({ name: "new", previousName: "old", revision, description: "", template: "Old" }),
    ).rejects.toThrow("name exists");
    expect(await read("new.md")).toBe("Taken");
    expect(await read("old.md")).toBe("Old");
  });

  it("renames a relative symlink and writes through only after claiming the new name", async () => {
    const target = path.join(root, "target.md");
    await fs.writeFile(target, "Old");
    await fs.symlink("../target.md", path.join(dir, "old.md"));
    await fs.symlink("../missing.md", path.join(dir, "new.md"));
    const { revision } = await command("old");
    const input = {
      name: "new",
      previousName: "old",
      revision,
      description: "",
      template: "Edited",
    };

    await expect(store.save(input)).rejects.toThrow("name exists");
    expect(await readLink(path.join(dir, "old.md"))).toBe("../target.md");
    expect(await readLink(path.join(dir, "new.md"))).toBe("../missing.md");
    expect(await fs.readFile(target, "utf8")).toBe("Old");
    expect((await fs.readdir(root)).sort()).toEqual(["commands", "target.md"]);

    await fs.unlink(path.join(dir, "new.md"));
    const saved = await store.save(input);
    expect(await fs.readdir(dir)).toEqual(["new.md"]);
    expect(await readLink(path.join(dir, "new.md"))).toBe("../target.md");
    expect(await fs.readFile(target, "utf8")).toBe("Edited\n");
    expect((await command("new")).revision).toBe(saved.revision);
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
        .mockRejectedValueOnce(
          Object.assign(new Error("operation not permitted"), { code: "EPERM" }),
        );

      await expect(
        store.save({ name: "new", previousName: "old", revision, description: "", template }),
      ).rejects.toThrow(
        /Windows refused.*EPERM.*Developer Mode.*permission to create symlinks.*renaming the symlink manually/,
      );

      expect(symlink).toHaveBeenCalledWith(link, path.join(dir, "new.md"));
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
      const error = Object.assign(new Error(code), { code });
      vi.spyOn(fs, "symlink").mockRejectedValueOnce(error);

      await expect(
        store.save({
          name: "new",
          previousName: "old",
          revision,
          description: "",
          template: "Old",
        }),
      ).rejects.toBe(error);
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
        name: "new",
        previousName: "old",
        revision,
        description,
        template,
      });
      expect(stageCalls(open)).toHaveLength(0);
      expect(await fs.readdir(dir)).toEqual(["new.md"]);
      expect(await readLink(path.join(dir, "new.md"))).toBe("../target.md");
      expect(await fs.readFile(target, "utf8")).toBe(original);
      expect(saved.revision).toBe(revision);
      expect((await command("new")).revision).toBe(revision);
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

    await expect(
      store.save({ name: "old", previousName: "old", revision, description: "", template: "Mine" }),
    ).rejects.toThrow("changed on disk");
    expect(await fs.readdir(dir)).toEqual(["old.md"]);
    expect(await fs.readFile(path.join(dir, "old.md"))).toEqual(replacement);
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

      await expect(
        store.save({
          name: "old",
          previousName: "old",
          revision,
          description: "",
          template: "Mine",
        }),
      ).rejects.toThrow("changed on disk");
      expect(await fs.readFile(file, "utf8")).toBe("Edited elsewhere");
      expect(await fs.readdir(dir)).toEqual(["old.md"]);
    },
  );

  it.skipIf(process.platform === "win32").each([
    { operation: "in-place edit", name: "old" },
    { operation: "rename and edit", name: "new" },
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

    await expect(
      store.save({ name, previousName: "old", revision, description: "", template: "Mine" }),
    ).rejects.toThrow("changed on disk");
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
    await expect(
      store.save({ name: "new", previousName: "old", revision, description: "", template: "Mine" }),
    ).rejects.toThrow("changed on disk");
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

    await expect(
      store.save({ name: "new", previousName: "old", revision, description: "", template: "Mine" }),
    ).rejects.toBe(failure);
    expect(link).not.toHaveBeenCalled();
    expect(await read("old.md")).toBe("Old");
    expect(await fs.readdir(dir)).toEqual(["old.md"]);
  });

  it("doesn't publish a rename if the filesystem refuses the hard link", async () => {
    await write("old.md", "Old");
    const { revision } = await command("old");
    vi.spyOn(fs, "link").mockRejectedValueOnce(errno("ENOTSUP"));

    await expect(
      store.save({ name: "new", previousName: "old", revision, description: "", template: "Mine" }),
    ).rejects.toThrow("hard link failed");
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
    await expect(
      store.save({ name: "new", previousName: "old", revision, description: "", template: "Mine" }),
    ).rejects.toThrow(/Created \/new.*changed on disk.*Check both names/);
    expect(await read("old.md")).toBe("Changed elsewhere");
    expect(await read("new.md")).toBe("Mine\n");
  });

  it.each([
    { operation: "regular rename", linked: false, template: "Mine", removed: true },
    { operation: "symlink rename", linked: true, template: "Old", removed: false },
    { operation: "symlink rename and edit", linked: true, template: "Mine", removed: true },
  ])(
    "keeps /old when /new changes before unlink on $operation",
    async ({ linked, template, removed }) => {
      const source = path.join(dir, "old.md");
      const destination = path.join(dir, "new.md");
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
          if (!removed) await write("new.md", "External destination");
        }
        return lstat(file, ...args);
      });

      const issue = removed ? "was deleted" : "changed";
      await expect(
        store.save({ name: "new", previousName: "old", revision, description: "", template }),
      ).rejects.toThrow(`Created /new, but couldn't finish renaming /old (/new ${issue} on disk)`);
      expect(await read("old.md")).toBe(editedLink ? "Mine\n" : "Old");
      if (linked) expect(await readLink(source)).toBe("../target.md");
      if (removed) await expect(read("new.md")).rejects.toMatchObject({ code: "ENOENT" });
      else expect(await read("new.md")).toBe("External destination");
    },
  );

  it("keeps both commands when /old is rewritten during the final /new metadata check", async () => {
    await write("old.md", "Old");
    const { revision } = await command("old");
    const destination = path.join(dir, "new.md");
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

    await expect(
      store.save({ name: "new", previousName: "old", revision, description: "", template: "Mine" }),
    ).rejects.toThrow("Created /new, but couldn't finish renaming /old (/old changed on disk)");
    expect(await read("old.md")).toBe("External rewrite");
    expect(await read("new.md")).toBe("Mine\n");
    expect(mutations).toBe(1);
  });

  it("leaves both symlink targets untouched if /new is retargeted before the shared edit", async () => {
    const source = path.join(dir, "old.md");
    const destination = path.join(dir, "new.md");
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

    await expect(
      store.save({ name: "new", previousName: "old", revision, description: "", template: "Mine" }),
    ).rejects.toThrow("Created /new, but couldn't finish renaming /old (/new changed on disk)");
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
    "preserves an external change to $change during the /new read",
    async ({ linked, rewriteTarget }) => {
      const source = path.join(dir, "old.md");
      const destination = path.join(dir, "new.md");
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

      await expect(
        store.save({
          name: "new",
          previousName: "old",
          revision,
          description: "",
          template: "Mine",
        }),
      ).rejects.toThrow(/Created \/new.*changed on disk.*Check both names/);
      expect(changed).toBe(true);
      const retained = rewriteTarget ? "New" : "Old";
      expect(await read("old.md")).toBe(retained);
      expect(await read("new.md")).toBe(linked ? retained : "Mine\n");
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

    await expect(
      store.save({ name: "new", previousName: "old", revision, description: "", template: "Mine" }),
    ).rejects.toThrow(/Created \/new.*changed on disk.*Check both names/);
    expect((await fs.readdir(dir)).sort()).toEqual(["new.md", "old.md"]);
    expect(await read("old.md")).toBe("Changed elsewhere");
    expect(await read("new.md")).toBe("Changed elsewhere");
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

      await expect(
        store.save({
          name: "new",
          previousName: "old",
          revision,
          description: "",
          template: "Mine",
        }),
      ).rejects.toThrow(/Created \/new.*changed on disk.*Check both names/);
      expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
      expect(await fs.readFile(target, "utf8")).toBe("Old");
      expect(await readLink(path.join(dir, "old.md"))).toBe("../target.md");
      expect(await readLink(path.join(dir, "new.md"))).toBe("../target.md");
      expect((await fs.readdir(dir)).sort()).toEqual(["new.md", "old.md"]);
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
        store.save({ name: "new", previousName: "old", revision, description, template }),
      ).resolves.toEqual({ revision });
      expect((await fs.stat(target)).mode & 0o777).toBe(0o600);
      expect(await fs.readFile(target, "utf8")).toBe("Old");
      expect(await fs.readdir(dir)).toEqual(["new.md"]);
      expect(await readLink(path.join(dir, "new.md"))).toBe("../target.md");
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
    await expect(
      store.save({ name: "new", previousName: "old", revision, description: "", template: "Old" }),
    ).rejects.toThrow(/Created \/new.*EPERM.*Check both names/);
    expect((await fs.readdir(dir)).sort()).toEqual(["new.md", "old.md"]);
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
    const settled = Promise.allSettled([
      first,
      store.save({ name: "race", description: "", template: "B" }),
    ]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(stageCalls(spy)).toHaveLength(1);

    release();
    const [created, rejected] = await settled;
    expect(created.status).toBe("fulfilled");
    expect(rejected).toMatchObject({
      status: "rejected",
      reason: expect.objectContaining({ message: "/race name exists" }),
    });
    expect(stageCalls(spy)).toHaveLength(1);
    expect(await read("race.md")).toBe("A\n");
  });
});

describe("remove", () => {
  it("deletes a command", async () => {
    await write("gone.md", "Body");
    const { revision } = await command("gone");
    await store.remove({ fileName: "gone.md", revision });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("rejects a stale delete", async () => {
    await write("gone.md", "Body");
    const { revision } = await command("gone");
    await write("gone.md", "Changed");
    await expect(store.remove({ fileName: "gone.md", revision })).rejects.toThrow(
      "changed on disk",
    );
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

    await expect(store.remove({ fileName, revision })).rejects.toThrow("changed on disk");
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

    await expect(store.remove({ fileName, revision })).rejects.toThrow("changed on disk");
    expect(await fs.readFile(file)).toEqual(replacement);

    const fresh = await command("gone");
    expect(fresh.revision).not.toBe(revision);
    await store.remove({ fileName, revision: fresh.revision });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("checks the delete revision after an earlier queued edit", async () => {
    await write("gone.md", "Body");
    const { revision } = await command("gone");
    const edit = store.save({
      name: "gone",
      previousName: "gone",
      revision,
      description: "",
      template: "Edited",
    });
    const remove = store.remove({ fileName: "gone.md", revision });
    await Promise.all([edit, expect(remove).rejects.toThrow("changed on disk")]);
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
    vi.spyOn(fs, "unlink").mockRejectedValueOnce(new Error("EPERM"));
    await expect(store.remove({ fileName: "gone.md", revision })).rejects.toThrow("EPERM");
    expect(await read("gone.md")).toBe("Body");
    expect(mutations).toBe(1);
  });

  it("deletes a broken file", async () => {
    await write("empty.md", "");
    const { revision, deletable } = await problem("empty.md");
    expect(deletable).toBe(true);
    await store.remove({ fileName: "empty.md", revision });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("deletes an unusable name", async () => {
    await write("Bad_Name.md", "Body");
    const { revision } = await problem("Bad_Name.md");
    await store.remove({ fileName: "Bad_Name.md", revision });
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it("deletes a dangling symlink", async () => {
    await fs.symlink(path.join(root, "nowhere.md"), path.join(dir, "dangling.md"));
    const { revision, deletable } = await problem("dangling.md");
    expect(deletable).toBe(true);
    await store.remove({ fileName: "dangling.md", revision });
    expect(await fs.readdir(dir)).toEqual([]);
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
    await expect(store.remove(folder)).rejects.toThrow("can't be deleted");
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
      "deleted on disk",
    );
    expect((await fs.readdir(dir)).sort()).toEqual([".md", "Gone.md"]);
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
    expect(snapshot.commands.map(({ name }) => name)).toEqual([
      "ponytail-audit",
      "ponytail-review",
    ]);
    for (const entry of snapshot.commands) {
      expect(entry.warnings).toEqual([]);
      expect(entry.description).not.toBe("");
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
          { name: "ponytail-audit", status: "failed", error: expect.stringContaining("EACCES") },
        ]);
      } finally {
        await fs.chmod(dir, 0o755);
      }
    },
  );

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

  it("writes the description parsed back from the file", async () => {
    await store.addExamples();
    expect(parseCommandFile(await read("ponytail-review.md")).description).toBe(
      "Review a change for bugs, risk, scale, tests, speed, and lean code",
    );
  });
});
