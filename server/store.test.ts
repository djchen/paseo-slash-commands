import { promises as fs } from "node:fs";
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
        template: "Review $ARGUMENTS",
        warnings: [],
        usesShell: false,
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

  it("reports unusable names", async () => {
    await write("Review_Thing.md", "Body");
    expect((await problem("Review_Thing.md")).error).toMatch(/not usable/);
  });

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

  it("warns about shell blocks", async () => {
    await write("sh.md", "Status: !`git status`");
    const found = await command("sh");
    expect(found.usesShell).toBe(true);
    expect(found.warnings).toHaveLength(1);
  });
});

describe("save", () => {
  it("creates a new command", async () => {
    const { revision } = await store.save({ name: "fix", description: "Fix it", template: "Fix $ARGUMENTS" });
    expect(await read("fix.md")).toBe('---\ndescription: "Fix it"\n---\nFix $ARGUMENTS\n');
    expect((await command("fix")).revision).toBe(revision);
    expect(mutations).toBe(1);
  });

  it("rejects creating an existing name", async () => {
    await write("fix.md", "Old");
    await expect(store.save({ name: "fix", description: "", template: "New" })).rejects.toThrow("name exists");
    expect(await read("fix.md")).toBe("Old");
  });

  it("rejects an empty template", async () => {
    await expect(store.save({ name: "fix", description: "", template: "  " })).rejects.toThrow("Template required");
  });

  it("rejects names that escape the folder", async () => {
    await expect(store.save({ name: "../evil", description: "", template: "x" })).rejects.toThrow("Name not allowed");
  });

  it("edits a command, keeping other header lines", async () => {
    await write("fix.md", "---\nagent: build\ndescription: Old\n---\nOld body\n");
    const { revision } = await command("fix");
    await store.save({ name: "fix", previousName: "fix", revision, description: "New", template: "New body" });
    expect(await read("fix.md")).toBe('---\nagent: build\ndescription: "New"\n---\nNew body\n');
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

  it("requires a revision to edit", async () => {
    await write("fix.md", "Old");
    await expect(store.save({ name: "fix", previousName: "fix", description: "", template: "x" })).rejects.toThrow(
      "revision is required",
    );
  });

  it("writes through a symlink, with the temp file beside the target", async () => {
    const other = path.join(root, "elsewhere");
    await fs.mkdir(other);
    const target = path.join(other, "target.md");
    await fs.writeFile(target, "Old");
    await fs.symlink(target, path.join(dir, "linked.md"));
    const { revision } = await command("linked");

    const rename = vi.spyOn(fs, "rename");
    await store.save({ name: "linked", previousName: "linked", revision, description: "", template: "New" });

    expect((await fs.lstat(path.join(dir, "linked.md"))).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(target, "utf8")).toBe("New\n");
    const [from, to] = rename.mock.calls[0]!;
    expect(path.dirname(String(from))).toBe(other);
    expect(to).toBe(target);
    expect(await fs.readdir(other)).toEqual(["target.md"]);
  });

  it("renames a command", async () => {
    await write("old.md", "---\nmodel: x\n---\nBody");
    const { revision } = await command("old");
    await store.save({ name: "new", previousName: "old", revision, description: "d", template: "Body" });
    expect(await fs.readdir(dir)).toEqual(["new.md"]);
    expect(await read("new.md")).toBe('---\ndescription: "d"\nmodel: x\n---\nBody\n');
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

  it("reports both files when the old one can't be deleted", async () => {
    await write("old.md", "Old");
    const { revision } = await command("old");
    vi.spyOn(fs, "unlink").mockRejectedValueOnce(new Error("EPERM"));
    await expect(
      store.save({ name: "new", previousName: "old", revision, description: "", template: "Old" }),
    ).rejects.toThrow("Both files exist");
    expect((await fs.readdir(dir)).sort()).toEqual(["new.md", "old.md"]);
    expect(mutations).toBe(1);
  });

  it("serializes concurrent creates of one name", async () => {
    const results = await Promise.allSettled([
      store.save({ name: "race", description: "", template: "A" }),
      store.save({ name: "race", description: "", template: "B" }),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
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
    await expect(store.remove({ fileName: "gone.md", revision })).rejects.toThrow("changed on disk");
  });

  it("deletes a broken file", async () => {
    await write("empty.md", "");
    const { revision } = await problem("empty.md");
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
    const { revision } = await problem("dangling.md");
    await store.remove({ fileName: "dangling.md", revision });
    expect(await fs.readdir(dir)).toEqual([]);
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

  it("refuses files that aren't listed", async () => {
    await fs.writeFile(path.join(root, "outside.md"), "x");
    await expect(store.remove({ fileName: "../outside.md", revision: "x" })).rejects.toThrow();
    await expect(store.remove({ fileName: "missing.md", revision: "x" })).rejects.toThrow("deleted on disk");
  });
});

describe("addExamples", () => {
  it("adds every example", async () => {
    const results = await store.addExamples();
    expect(results).toEqual([
      { name: "ponytail-review", status: "added" },
      { name: "ponytail-audit", status: "added" },
    ]);
    const snapshot = await store.scan();
    expect(snapshot.problems).toEqual([]);
    for (const entry of snapshot.commands) {
      expect(entry.usesShell).toBe(false);
      expect(entry.warnings).toEqual([]);
      expect(entry.description).not.toBe("");
      expect(entry.template).not.toContain("$ARGUMENTS");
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

  it("continues past a failure and adds it on retry", async () => {
    const open = fs.open.bind(fs);
    vi.spyOn(fs, "open").mockImplementation(async (file, ...rest) => {
      if (String(file).endsWith("ponytail-review.md")) throw new Error("disk full");
      return open(file, ...rest);
    });
    expect(await store.addExamples()).toEqual([
      { name: "ponytail-review", status: "failed", error: "disk full" },
      { name: "ponytail-audit", status: "added" },
    ]);
    vi.restoreAllMocks();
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
