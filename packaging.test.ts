import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import {
  parseSync,
  Visitor,
  type CallExpression,
  type NewExpression,
  type VisitorObject,
} from "oxc-parser";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_FILE = /\.test(?:\.|$)/;
const BUILTINS = new Set(
  "Error TypeError RangeError SyntaxError ReferenceError URIError EvalError AggregateError Array Date RegExp Map Set WeakMap WeakSet Promise URL URLSearchParams".split(
    " ",
  ),
);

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

function extractOverviewLinks(markdown: string): string[] {
  const prose = markdown
    .replace(/^[ \t]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]{0,3}\1[ \t]*$/gm, "")
    .replace(/(?<!`)(`+)(?!`)[^\n]*?(?<!`)\1(?!`)/g, "");
  return Array.from(
    new Set(
      [
        ...prose.matchAll(/(?<!\\)\]\(\s*<?([^)\s>]+)>?/g),
        ...prose.matchAll(/^[ \t]{0,3}\[[^\]]+\]:[ \t]*<?([^>\s]+)>?/gm),
        ...prose.matchAll(/<(https?:\/\/[^>\s]+)>/gi),
        ...prose.matchAll(/\s(?:href|src)\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi),
      ].map((match) => (match[1] ?? match[2] ?? match[3])!),
    ),
  );
}

function hermesChecks(report: (message: string) => void): VisitorObject {
  const checkRegExp = ({ callee }: CallExpression | NewExpression) => {
    if (
      (callee.type === "Identifier" && callee.name === "RegExp") ||
      (callee.type === "MemberExpression" && !callee.computed && callee.property.name === "RegExp")
    )
      report("RegExp constructor");
  };
  return {
    Literal(node) {
      if (!("regex" in node)) return;
      const pattern = node.regex.pattern.replaceAll("\\\\", " ");
      // Escapes and character classes can contain literal lookbehind punctuation.
      const groups = pattern.replace(/\\.|\[(?:\\.|[^\]\\])*\]/g, " ");
      if (/\(\?<[=!]/.test(groups)) report("regex lookbehind");
      if (/\\[pP]\{/.test(pattern)) report("Unicode property escape");
    },
    CallExpression: checkRegExp,
    NewExpression: checkRegExp,
    BinaryExpression({ operator, right }) {
      if (operator === "instanceof" && (right.type !== "Identifier" || !BUILTINS.has(right.name)))
        report("custom instanceof");
    },
  };
}

interface AstNode {
  type: string;
  [key: string]: unknown;
}

const LOOPS = [
  "ForStatement",
  "ForInStatement",
  "ForOfStatement",
  "WhileStatement",
  "DoWhileStatement",
] as const;
const FUNCTIONS = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
// Array methods that run their callback before returning, so the binding it reads is current. Only
// the name is checked, so this assumes eager Array methods: don't reuse these names for lazy APIs
// (iterator helpers, observables) in client code.
const SYNC_CALLBACKS = new Set(
  "every filter find findIndex findLast findLastIndex flatMap forEach map reduce reduceRight some sort toSorted".split(
    " ",
  ),
);
// Type-only subtrees: their identifiers aren't runtime references.
const TYPE_KEYS = new Set([
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "typeArguments",
  "superTypeArguments",
]);

function isAstNode(value: unknown): value is AstNode {
  return typeof value === "object" && value !== null && typeof (value as AstNode).type === "string";
}

/**
 * Child nodes in source order that can hold runtime references: skips type annotations,
 * non-expression TypeScript nodes, labels, and names like `a.name` or `{ name: 1 }`.
 */
function childNodes(node: AstNode): AstNode[] {
  const children: AstNode[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "label" || TYPE_KEYS.has(key)) continue;
    if ((key === "property" || key === "key") && !node.computed) continue;
    for (const item of Array.isArray(value) ? value : [value]) {
      if (!isAstNode(item)) continue;
      if (item.type.startsWith("TS") && !("expression" in item)) continue;
      children.push(item);
    }
  }
  return children;
}

function addPatternNames(pattern: unknown, names: Set<string>): void {
  if (!isAstNode(pattern)) return;
  switch (pattern.type) {
    case "Identifier":
      names.add(pattern.name as string);
      break;
    case "ObjectPattern":
      for (const property of pattern.properties as AstNode[])
        addPatternNames(
          property.type === "RestElement" ? property.argument : property.value,
          names,
        );
      break;
    case "ArrayPattern":
      for (const element of pattern.elements as unknown[]) addPatternNames(element, names);
      break;
    case "RestElement":
      addPatternNames(pattern.argument, names);
      break;
    case "AssignmentPattern":
      addPatternNames(pattern.left, names);
      break;
  }
}

/** `let`/`const` names declared in `node`, outside nested functions (each call gets its own). */
function blockBindings(node: unknown, names: Set<string>): void {
  if (!isAstNode(node) || FUNCTIONS.has(node.type)) return;
  if (node.type === "VariableDeclaration" && node.kind !== "var")
    for (const declarator of node.declarations as AstNode[]) addPatternNames(declarator.id, names);
  for (const child of childNodes(node)) blockBindings(child, names);
}

/** `names` minus those that `fn` declares itself (name, parameters, top-level `let`/`const`). */
function outerNames(fn: AstNode, names: Set<string>): Set<string> {
  const own = new Set<string>();
  addPatternNames(fn.id, own);
  for (const param of fn.params as AstNode[]) addPatternNames(param, own);
  blockBindings(fn.body, own);
  return new Set([...names].filter((name) => !own.has(name)));
}

/** The first of `names` that `node` reads, if any. */
function firstReference(node: AstNode, names: Set<string>): string | undefined {
  if (node.type === "Identifier")
    return names.has(node.name as string) ? (node.name as string) : undefined;
  for (const child of childNodes(node)) {
    const found = firstReference(child, names);
    if (found) return found;
  }
  return undefined;
}

function isSyncCallbackCall(node: AstNode): boolean {
  const callee = node.callee as AstNode;
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    SYNC_CALLBACKS.has((callee.property as AstNode).name as string)
  );
}

/**
 * Hermes V1 compiles plugin bundles at runtime without per-iteration bindings
 * (getpaseo/paseo#13536), so a closure created in a loop sees the loop's last `let`/`const` values.
 * Callbacks passed straight to synchronous array methods run within the iteration and are allowed.
 * Runtime compilation also leaves async generators off.
 */
function hermesV1Checks(report: (message: string) => void): VisitorObject {
  const reported = new WeakSet<AstNode>();
  const findCaptures = (node: AstNode, names: Set<string>): void => {
    if (FUNCTIONS.has(node.type)) {
      const name = reported.has(node) ? undefined : firstReference(node, outerNames(node, names));
      if (name) {
        reported.add(node);
        report(`closure in a loop captures ${name} (Hermes reuses loop bindings)`);
      }
      return;
    }
    if (node.type === "CallExpression" && isSyncCallbackCall(node)) {
      findCaptures(node.callee as AstNode, names);
      for (const arg of node.arguments as AstNode[]) {
        // An async or generator callback resumes after the iteration, so it's a closure like any other.
        if (FUNCTIONS.has(arg.type) && !arg.async && !arg.generator)
          findCaptures(arg.body as AstNode, outerNames(arg, names));
        else findCaptures(arg, names);
      }
      return;
    }
    for (const child of childNodes(node)) findCaptures(child, names);
  };
  const checkLoop = (loop: AstNode) => {
    const names = new Set<string>();
    blockBindings(loop.type === "ForStatement" ? loop.init : loop.left, names);
    blockBindings(loop.body, names);
    if (!names.size) return;
    if (loop.type === "ForStatement") {
      const { init } = loop;
      const inits =
        isAstNode(init) && init.type === "VariableDeclaration"
          ? (init.declarations as AstNode[]).map((declarator) => declarator.init)
          : [init];
      for (const part of [...inits, loop.test, loop.update])
        if (isAstNode(part)) findCaptures(part, names);
    }
    findCaptures(loop.body as AstNode, names);
  };
  const checkFunction = (fn: { async: boolean; generator: boolean }) => {
    if (fn.async && fn.generator) report("async generator");
  };
  const visitor: VisitorObject = {
    FunctionDeclaration: checkFunction,
    FunctionExpression: checkFunction,
  };
  for (const type of LOOPS)
    Object.assign(visitor, {
      [type]: (loop: AstNode) => {
        if (type === "ForOfStatement" && loop.await) report("for await");
        checkLoop(loop);
      },
    });
  return visitor;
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
    ...(!server && hermesChecks(report)),
    ...(!server && hermesV1Checks(report)),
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

    const links = extractOverviewLinks(overview);
    expect(links.length).toBeGreaterThan(0);
    for (const href of links) {
      expect(href, `OVERVIEW.md link ${href} must use https://`).toMatch(/^https:\/\//);
    }

    expect(
      extractOverviewLinks(
        [
          "Shell (`` !`cmd` ``) see [rel](./README.md) and `inline`",
          "Unmatched ` backtick",
          "[![Editor](https://example.com/img.png)](./linked.md)",
          "[see [docs]](./nested.md)",
          "Escaped \\](./escaped.md)",
          "",
          "[angle](<https://example.com>)",
          "  [ref]: ./other.md",
          "<http://insecure.example>",
          '<img src = "docs/images/editor.png" alt="Editor">',
          "<a href='./local.md'>local</a>",
          "<img src=./missing.png>",
          "`[ignored](./inline.md)`",
          "```md",
          "[ignored](./fenced.md)",
          "```",
        ].join("\n"),
      ),
    ).toEqual([
      "./README.md",
      "https://example.com/img.png",
      "./linked.md",
      "./nested.md",
      "https://example.com",
      "./other.md",
      "http://insecure.example",
      "docs/images/editor.png",
      "./local.md",
      "./missing.png",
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

  it("flags unsafe Hermes syntax but ignores comments, strings and server code", () => {
    const source = String.raw`/(?<=a)b/; /\p{Cc}/u; new RegExp("a"); globalThis.RegExp("b"); err instanceof CustomError`;
    expect(checkSource("bad.ts", source, new Set())).toEqual([
      "bad.ts: regex lookbehind",
      "bad.ts: Unicode property escape",
      "bad.ts: RegExp constructor",
      "bad.ts: RegExp constructor",
      "bad.ts: custom instanceof",
    ]);
    expect(checkSource("server/file.ts", source, new Set())).toEqual([]);
    const safe = `// Avoid instanceof checks
      "RegExp("; /[(?<=]/; /\\\\p{Cc}/; err instanceof Error && val instanceof TypeError`;
    expect(checkSource("ok.ts", safe, new Set())).toEqual([]);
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
      async function* stream() {}
      async () => { for await (const chunk of source) use(chunk); };
    `;
    expect(checkSource("bad.ts", source, new Set())).toEqual([
      "bad.ts: closure in a loop captures i (Hermes reuses loop bindings)",
      "bad.ts: closure in a loop captures id (Hermes reuses loop bindings)",
      "bad.ts: closure in a loop captures key (Hermes reuses loop bindings)",
      "bad.ts: closure in a loop captures value (Hermes reuses loop bindings)",
      "bad.ts: closure in a loop captures n (Hermes reuses loop bindings)",
      "bad.ts: closure in a loop captures inner (Hermes reuses loop bindings)",
      "bad.ts: closure in a loop captures id (Hermes reuses loop bindings)",
      "bad.ts: closure in a loop captures i (Hermes reuses loop bindings)",
      "bad.ts: async generator",
      "bad.ts: for await",
    ]);
    expect(checkSource("server/file.ts", source, new Set())).toEqual([]);
    const safe = `
      for (const item of items) if (item.tags.some((tag) => tag === item.name)) found.push(item);
      for (const name of names) list.forEach((entry) => entry.items.filter((x) => x === name));
      for (const id of ids) later(() => ({ id: 1, other: obj.id }));
      for (var legacy of values) later(() => legacy);
      for (const x of xs) later((y: typeof x) => y);
      for (const row of rows) { const handler = (event) => event; register(handler); }
      items.forEach((item) => later(() => item));
      for (const x of xs) later((x) => x * 2);
      for (const id of ids) later(({ id }) => id);
      for (const key of keys) later(() => { const key = next(); return key; });
      for (const x of xs) xs.map((x) => later(() => x));
      async function run() { for (const step of steps) await step(); }
    `;
    expect(checkSource("ok.ts", safe, new Set())).toEqual([]);
  });
});
