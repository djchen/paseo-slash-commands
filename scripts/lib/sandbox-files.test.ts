import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertBareName, commandFiles, sandboxPaths, writeComposerSettings } from "./sandbox-files.ts";

let tmp: string;

beforeEach(async () => {
  tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "sandbox-files-"));
});

afterEach(async () => {
  await fsp.chmod(path.join(tmp, "commands"), 0o755).catch(() => {});
  await fsp.rm(tmp, { recursive: true, force: true });
});

describe("sandboxPaths", () => {
  it("re-derives folders from the canonical root", () => {
    const link = `${tmp}-link`;
    fs.symlinkSync(tmp, link);
    try {
      const paths = sandboxPaths({
        tmp: link,
        commandsDir: path.join(link, "home", ".config", "paseo-commands"),
        pluginSettingsDir: path.join(link, "paseo", "plugin-settings", "slash-commands"),
      });
      expect(paths.root).toBe(fs.realpathSync(tmp));
      expect(paths.commandsDir).toBe(path.join(fs.realpathSync(tmp), "home", ".config", "paseo-commands"));
    } finally {
      fs.unlinkSync(link);
    }
  });

  it.each([
    ["the root itself", (t: string) => t],
    ["a sibling", (t: string) => `${t}-other/commands`],
    ["an escaping path", (t: string) => path.join(t, "a", "..", "..", "x")],
    ["an unrelated absolute path", () => "/etc"],
  ])("rejects %s", (_label, dir) => {
    expect(() => sandboxPaths({ tmp, commandsDir: dir(tmp), pluginSettingsDir: path.join(tmp, "p") })).toThrow(
      /not strictly inside/,
    );
  });
});

describe("assertBareName", () => {
  it.each(["a.md", "..foo", "Bad Name.md", ".hidden"])("accepts %j", (name) => {
    expect(() => assertBareName(name)).not.toThrow();
  });

  it.each(["", ".", "..", "a/b.md", "../x.md", "a\\b.md", "a\0b"])("rejects %j", (name) => {
    expect(() => assertBareName(name)).toThrow(/bare file name/);
  });
});

describe("commandFiles", () => {
  it("writes new files, lists, reads, and removes them", async () => {
    const files = commandFiles(path.join(tmp, "commands"));
    await files.reset();
    await files.write("new.md", "hi");
    await files.write("..foo", "dots");
    expect(await files.list()).toEqual(["..foo", "new.md"]);
    expect(await files.read("new.md")).toBe("hi");
    expect(await files.exists("new.md")).toBe(true);
    await files.remove("new.md");
    expect(await files.exists("new.md")).toBe(false);
    expect(fs.existsSync(path.join(tmp, "..foo"))).toBe(false);
  });

  it("refuses separators and dot names", async () => {
    const files = commandFiles(path.join(tmp, "commands"));
    await files.reset();
    await expect(files.write("../escape.md", "x")).rejects.toThrow(/bare file name/);
    await expect(files.write("..", "x")).rejects.toThrow(/bare file name/);
    await expect(files.remove("sub/x.md")).rejects.toThrow(/bare file name/);
    expect(fs.existsSync(path.join(tmp, "escape.md"))).toBe(false);
  });

  it("refuses to write through or remove a symlink leaf", async () => {
    const files = commandFiles(path.join(tmp, "commands"));
    await files.reset();
    const outside = path.join(tmp, "outside.md");
    await fsp.writeFile(outside, "original");
    await fsp.symlink(outside, path.join(files.dir, "link.md"));
    await expect(files.write("link.md", "x")).rejects.toThrow(/symlink/);
    await expect(files.remove("link.md")).rejects.toThrow(/symlink/);
    expect(await fsp.readFile(outside, "utf8")).toBe("original");
  });

  it("refuses to chmod a symlinked folder", async () => {
    const real = path.join(tmp, "real");
    await fsp.mkdir(real);
    await fsp.symlink(real, path.join(tmp, "commands"));
    await expect(commandFiles(path.join(tmp, "commands")).chmod(0o700)).rejects.toThrow(/symlink/);
  });

  it("reset restores permissions and empties the folder, leaving link targets alone", async () => {
    const files = commandFiles(path.join(tmp, "commands"));
    await files.reset();
    const outside = path.join(tmp, "outside.md");
    await fsp.writeFile(outside, "keep");
    await files.write("a.md", "x");
    await fsp.symlink(outside, path.join(files.dir, "link.md"));
    await files.chmod(0o000);
    await files.reset();
    expect(await files.list()).toEqual([]);
    expect((await fsp.stat(files.dir)).mode & 0o777).toBe(0o755);
    expect(await fsp.readFile(outside, "utf8")).toBe("keep");
  });

  it.skipIf(process.getuid?.() === 0)("exists rejects with EACCES when the folder is unreadable", async () => {
    const files = commandFiles(path.join(tmp, "commands"));
    await files.reset();
    await files.write("a.md", "x");
    await files.chmod(0o000);
    await expect(files.exists("a.md")).rejects.toMatchObject({ code: "EACCES" });
  });
});

describe("writeComposerSettings", () => {
  it("creates the folder and file, and deletes the file for empty values", async () => {
    const dir = path.join(tmp, "plugin-settings", "slash-commands");
    await writeComposerSettings(dir, {});
    expect(fs.existsSync(dir)).toBe(false);
    await writeComposerSettings(dir, { alwaysShowPicker: true });
    expect(JSON.parse(await fsp.readFile(path.join(dir, "composer.json"), "utf8"))).toEqual({
      version: 1,
      values: { alwaysShowPicker: true },
    });
    await writeComposerSettings(dir, {});
    expect(fs.existsSync(path.join(dir, "composer.json"))).toBe(false);
  });
});
