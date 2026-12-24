import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { parseSync, Visitor } from "oxc-parser";
import { describe, expect, it } from "vitest";

const ROOT = import.meta.dirname;
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_FILE = /\.test(?:\.|$)/;

function readProjectFile(relPath: string): string {
  return readFileSync(join(ROOT, relPath), "utf8");
}

function listRuntimeFiles(dirs: readonly string[]): string[] {
  const files: string[] = [];
  for (const dir of dirs) {
    for (const entry of readdirSync(join(ROOT, dir), { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !SOURCE_EXT.test(entry.name) || TEST_FILE.test(entry.name)) continue;
      const relDir = entry.parentPath
        .slice(ROOT.length)
        .replace(/^[/\\]+/, "")
        .replaceAll("\\", "/");
      files.push(posix.join(relDir, entry.name));
    }
  }
  return files.sort();
}

function listPackedFiles(): string[] {
  const opts: ExecFileSyncOptionsWithStringEncoding = {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 10 * 1024 * 1024,
    timeout: 30_000,
    stdio: ["ignore", "pipe", "pipe"],
  };
  const stdout =
    process.platform === "win32"
      ? execFileSync(
          process.env.ComSpec || "cmd.exe",
          ["/d", "/s", "/c", "npm pack --dry-run --json --ignore-scripts"],
          opts,
        )
      : execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], opts);
  const parsed: unknown = JSON.parse(stdout);
  // npm 10/11 emits a JSON array; npm 12 emits an object keyed by package name.
  const entries = Array.isArray(parsed) ? parsed : Object.values(parsed as Record<string, unknown>);
  expect(entries).toHaveLength(1);
  return (entries[0] as { files: Array<{ path: string }> }).files.map((entry) => entry.path);
}

interface AstNode {
  type: string;
  [key: string]: unknown;
}

const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
// Array methods that call their first argument before returning, so a loop binding it reads is
// current. Only the name is checked, so this assumes eager Array methods: don't reuse these names
// for lazy APIs (iterator helpers, observables) in client code.
const SYNC_CALLBACKS = new Set(
  "every filter find findIndex findLast findLastIndex flatMap forEach map reduce reduceRight some sort toSorted".split(
    " ",
  ),
);
const LOOPS = new Set([
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
]);

function isAstNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && typeof (value as AstNode).type === "string";
}

/** The callback an eager array method (`rows.map(...)`) runs before returning, if it's anonymous. */
function inlineCallback({ type, callee, arguments: args }: AstNode): AstNode | undefined {
  if (type !== "CallExpression") return undefined;
  const { property, computed } = callee as { property?: AstNode; computed?: boolean };
  const callback = (args as AstNode[])[0];
  if (!callback || computed || !SYNC_CALLBACKS.has(property?.name as string)) return undefined;
  // A named callback can pass itself on (`queue.push(retry)`).
  return callback.async || callback.generator || callback.id ? undefined : callback;
}

/**
 * Hermes V1 compiles plugin bundles at runtime without per-iteration bindings
 * (getpaseo/paseo#13536), so a closure created in a loop sees the loop's last `let`/`const` values.
 * Rejects every closure in a loop, whatever it reads, except inline callbacks. Runtime compilation
 * also leaves async generators off.
 */
function checkHermesV1(
  node: AstNode,
  report: (message: string) => void,
  inLoop = false,
  inline = false,
): void {
  if (FUNCTIONS.has(node.type)) {
    if (node.async && node.generator) report("async generator");
    if (inLoop && !inline) {
      report("closure in a loop (Hermes reuses loop bindings)");
      inLoop = false; // Report only the outermost closure.
    }
  }
  if (node.type === "ForOfStatement" && node.await) report("for await");
  const callback = inlineCallback(node);
  for (const child of Object.values(node).flat())
    if (isAstNode(child))
      checkHermesV1(child, report, inLoop || LOOPS.has(node.type), child === callback);
}

function checkSource(path: string, code: string, targets: Set<string>): string[] {
  const parsed = parseSync(path, code, { preserveParens: false });
  expect(parsed.errors, path).toEqual([]);
  const violations: string[] = [];
  const report = (message: string) => violations.push(`${path}: ${message}`);
  const checkImport = (id: string) => {
    if (id.startsWith(".") && !targets.has(posix.join(posix.dirname(path), id)))
      report(`unpacked import ${id}`);
  };
  const server = path === "index.server.ts" || path.startsWith("server/");
  new Visitor({
    TSImportType: () => report("use import type instead of inline import() types"),
    ImportDeclaration: ({ source }) => checkImport(source.value),
    ExportAllDeclaration: ({ source }) => checkImport(source.value),
    ExportNamedDeclaration: ({ source }) => {
      if (source) checkImport(source.value);
    },
    ImportExpression: ({ source }) => {
      if (source.type === "Literal" && typeof source.value === "string") checkImport(source.value);
      else report("cannot verify computed import");
    },
  }).visit(parsed.program);
  if (!server) checkHermesV1(parsed.program as unknown as AstNode, report);
  return violations;
}

describe("packaging, listing, and Hermes compatibility", () => {
  it("packs runtime sources, manifest metadata, and local media; builds the pinned runtime dep", () => {
    const pkg = JSON.parse(readProjectFile("package.json")) as {
      dependencies?: Record<string, string>;
    };
    const manifest = JSON.parse(readProjectFile("paseo-plugin.json")) as {
      icon?: string;
      media?: string[];
      build?: string[][];
    };

    // Runtime dependencies are exact pins that Paseo installs with the manifest's build step.
    expect(pkg.dependencies).toEqual({ yaml: "2.9.1" });
    expect(manifest.build).toEqual([["npm", "ci", "--omit=dev", "--ignore-scripts"]]);

    const packedFiles = listPackedFiles();
    const packed = new Set(packedFiles);

    for (const relPath of [
      "paseo-plugin.json",
      "OVERVIEW.md",
      "index.client.tsx",
      "index.server.ts",
      ...listRuntimeFiles(["client", "server", "shared"]),
    ]) {
      expect(packed.has(relPath), `${relPath} should be packed`).toBe(true);
    }

    for (const asset of [manifest.icon, ...(manifest.media ?? [])]) {
      if (!asset || /^https?:\/\//i.test(asset)) continue;
      expect(existsSync(join(ROOT, asset)), `${asset} should exist on disk`).toBe(true);
      expect(packed.has(asset), `${asset} should be packed`).toBe(true);
    }

    expect(packedFiles.filter((file) => TEST_FILE.test(posix.basename(file)))).toEqual([]);

    const sources = packedFiles.filter((file) => SOURCE_EXT.test(file));
    const targets = new Set(packed);
    for (const file of sources) {
      const stem = file.replace(SOURCE_EXT, "");
      targets.add(stem);
      if (stem.endsWith("/index")) targets.add(posix.dirname(stem));
    }
    expect(sources.flatMap((file) => checkSource(file, readProjectFile(file), targets))).toEqual(
      [],
    );
  }, 35_000);

  it("keeps OVERVIEW.md free of install commands and non-HTTPS links", () => {
    const overview = readProjectFile("OVERVIEW.md");
    expect(overview).not.toMatch(/\bpaseo\s+plugin\s+(?:add|install)\b/i);
    expect(overview).not.toMatch(/\bnpm\s+(?:install|i)\b/i);

    // Also matches inside code spans and fences. The tail puts the offending URL in the failure.
    const badLink =
      /(?:(?:\]\(\s*|^[ \t]{0,3}\[[^\]]+\]:[ \t]*)(?:<[ \t]*)?(?!https:\/\/)[^\s<>)]|\s(?:href|src)\s*=\s*(?:["'](?!https:\/\/)|(?!https:\/\/)[^\s"'=<>`])|<http:)[^\s<>)"']*/gim;
    expect(overview.match(badLink)).toBeNull();
    const samples = `[a](./a.md) [![b](https://b.co)](./b.md) [c [c]](./c.md) <http://d.co> <img src = "e.png">
  [f]: ./f.md
<a href='./g.md'> <img src=./h.png> [ok](<https://ok.co>) [ok]( https://ok.co) <img src="https://ok.co">
[ok]: https://ok.co
[i](< ./i.md>) [ok](< https://ok.co>)
[j]: < ./j.md>
<https://ok.co>`;
    expect(samples.match(badLink)?.map((link) => link.slice(-6))).toEqual([
      "./a.md",
      "./b.md",
      "./c.md",
      "//d.co",
      '"e.png',
      "./f.md",
      "./g.md",
      "/h.png",
      "./i.md",
      "./j.md",
    ]);
  });

  it("checks relative imports and re-exports against shipped files", () => {
    const source = `
      import { x } from "./helper";
      export * from "./client/missing";
      export { y } from "./shared/commands";
      import("./lazy");
      export type Parsed = import("./server/frontmatter").ParsedFile;
    `;
    expect(checkSource("index.client.tsx", source, new Set(["shared/commands"]))).toEqual([
      "index.client.tsx: unpacked import ./helper",
      "index.client.tsx: unpacked import ./client/missing",
      "index.client.tsx: unpacked import ./lazy",
      "index.client.tsx: use import type instead of inline import() types",
    ]);
  });

  it("flags closures over loop bindings and async generators that Hermes V1 mis-scopes", () => {
    const source = `
      for (let i = 0; i < 3; i++) fns.push(() => i);
      for (const { id, ...rest } of items) later(function () { return [id, rest]; });
      for (const key in map) setTimeout(() => console.log(key));
      while (next()) { const value = read(); promise.then(() => value); }
      do { let n = 1; queue(() => { if (ok) return list.map(() => n); }); } while (more);
      for (const outer of a) for (const inner of b) defer(() => inner);
      for (const id of ids) rows.map(async (row) => { await save(row); return id; });
      for (let i = 0; i < n; i++, later(() => i)) {}
      for (const id of ids) later(() => { if (ok) { const id = other(); use(id); } return id; });
      for (const id of ids) list.map(() => { later(() => id); if (ok) { const id = 1; } });
      for (const id of ids) later((x = id) => { const id = 1; return x + id; });
      for (const Icon of icons) renderers.push(() => <Icon />);
      for (const item of items) renderers.push(() => <item.Icon size={1} />);
      for (const _Row of rows) renderers.push(() => <_Row />);
      for (const id of ids) handlers.push(rows.reduce((fn) => fn, () => id));
      for (const id of ids) list.forEach((x) => x, () => id);
      for (const [id, cb = () => id] of pairs) callbacks.push(cb);
      for (const id of ids) rows.map(({ cb = () => id }) => cb);
      for (let x = 0; x < 3; x++) later(() => { [x] = arr; });
      for (const id of ids) { function named() { return id; } later(named); }
      for (const id of ids) switch (id) { case 1: later(() => id); }
      for (const id of ids) rows.forEach(function retry(row) { if (!save(id, row)) queue.push(retry); });
      async function* stream() {}
      async () => { for await (const chunk of source) use(chunk); };
    `;
    expect(checkSource("bad.tsx", source, new Set())).toEqual([
      ...Array(22).fill("bad.tsx: closure in a loop (Hermes reuses loop bindings)"),
      "bad.tsx: async generator",
      "bad.tsx: for await",
    ]);
    expect(checkSource("server/file.tsx", source, new Set())).toEqual([]);
    const safe = `
      for (const item of items) if (item.tags.some((tag) => tag === item.name)) found.push(item);
      for (const name of names) list.forEach((entry) => entry.items.filter((x) => x === name));
      items.forEach((item) => later(() => item));
      for (const Icon of icons) rows.map(() => <Icon />);
      async function run() { for (const step of steps) await step(); }
    `;
    expect(checkSource("ok.tsx", safe, new Set())).toEqual([]);
  });
});
