import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { assertSandbox, commandFiles } from "./sandbox-files.ts";

describe.skipIf(process.platform === "win32")("sandbox-files (Linux/macOS only)", () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "paseo-e2e-"));
  });

  afterEach(async () => {
    await fsp.chmod(path.join(tmp, "commands"), 0o755).catch(() => {});
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  describe("assertSandbox", () => {
    const state = (commandsDir: string) => ({ tmp, commandsDir });

    it("accepts the launcher's layout, whether or not the commands folder exists yet", async () => {
      const commandsDir = path.join(tmp, "home", ".config", "paseo-commands");
      expect(() => assertSandbox(state(commandsDir))).not.toThrow();
      await fsp.mkdir(commandsDir, { recursive: true });
      expect(() => assertSandbox(state(commandsDir))).not.toThrow();
    });

    it("rejects a folder that isn't an E2E run folder", async () => {
      const other = await fsp.mkdtemp(path.join(os.tmpdir(), "other-"));
      try {
        expect(() => assertSandbox({ tmp: other, commandsDir: path.join(other, "c") })).toThrow(
          /Not an E2E run folder/,
        );
      } finally {
        await fsp.rm(other, { recursive: true, force: true });
      }
    });

    it.each([
      ["the root itself", () => tmp],
      ["a `..` escape", () => path.join(tmp, "a", "..", "..", "x")],
      ["an unrelated path", () => os.homedir()],
    ])("rejects %s", (_label, dir) => {
      expect(() => assertSandbox(state(dir()))).toThrow(/not strictly inside/);
    });

    it("rejects a symlink that leads outside", async () => {
      const outside = await fsp.mkdtemp(path.join(os.tmpdir(), "outside-"));
      try {
        await fsp.symlink(outside, path.join(tmp, "commands"));
        expect(() => assertSandbox(state(path.join(tmp, "commands")))).toThrow(
          /not strictly inside/,
        );
        expect(() => assertSandbox(state(path.join(tmp, "commands", "missing")))).toThrow(
          /not strictly inside/,
        );
      } finally {
        await fsp.unlink(path.join(tmp, "commands"));
        await fsp.rm(outside, { recursive: true, force: true });
      }
    });
  });

  describe("commandFiles", () => {
    it("writes new files, lists, reads, and removes them", async () => {
      const files = commandFiles(path.join(tmp, "commands"));
      await files.reset();
      await files.write("new.md", "hi");
      await files.write("b.md", "b");
      expect(await files.list()).toEqual(["b.md", "new.md"]);
      expect(await files.read("new.md")).toBe("hi");
      expect(await files.exists("new.md")).toBe(true);
      await files.remove("new.md");
      expect(await files.exists("new.md")).toBe(false);
    });

    it("reset restores permissions and empties the folder", async () => {
      const dir = path.join(tmp, "commands");
      const files = commandFiles(dir);
      await files.reset();
      await files.write("a.md", "x");
      await files.chmod(0o000);
      await files.reset();
      expect(await files.list()).toEqual([]);
      expect((await fsp.stat(dir)).mode & 0o777).toBe(0o755);
    });

    it.skipIf(process.getuid?.() === 0)(
      "exists rejects with EACCES when the folder is unreadable",
      async () => {
        const files = commandFiles(path.join(tmp, "commands"));
        await files.reset();
        await files.write("a.md", "x");
        await files.chmod(0o000);
        await expect(files.exists("a.md")).rejects.toMatchObject({ code: "EACCES" });
      },
    );
  });
});
