import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync, Visitor } from "oxc-parser";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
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
// Type-only subtrees: their identifiers aren't runtime references.
const TYPE_KEYS = new Set([
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "typeArguments",
  "superTypeArguments",
]);
// Wrappers that vanish at runtime, around the expression they hold.
const TRANSPARENT = new Set([
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ParenthesizedExpression",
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

/** `var` names declared anywhere in `node`, stopping at nested functions. */
function addVarNames(node: AstNode, names: Set<string>): void {
  if (FUNCTIONS.has(node.type)) return;
  if (node.type === "VariableDeclaration" && node.kind === "var")
    for (const declarator of node.declarations as AstNode[]) addPatternNames(declarator.id, names);
  for (const child of childNodes(node)) addVarNames(child, names);
}

/** Names declared directly in a block's statements: `let`/`const`, functions and classes. */
function addBlockNames(statements: AstNode[], lexical: Set<string>, other: Set<string>): void {
  for (const statement of statements) {
    if (statement.type === "VariableDeclaration" && statement.kind !== "var")
      for (const declarator of statement.declarations as AstNode[])
        addPatternNames(declarator.id, lexical);
    else if (statement.type === "FunctionDeclaration" || statement.type === "ClassDeclaration")
      addPatternNames(statement.id, other);
  }
}

function unwrap(node: AstNode): AstNode {
  return TRANSPARENT.has(node.type) ? unwrap(node.expression as AstNode) : node;
}

function isSyncCallbackCall(node: AstNode): boolean {
  const callee = unwrap(node.callee as AstNode);
  if (callee.type !== "MemberExpression") return false;
  const property = callee.property as AstNode;
  // `rows.map` or `rows["map"]`.
  const name = callee.computed ? property.type === "Literal" && property.value : property.name;
  return typeof name === "string" && SYNC_CALLBACKS.has(name);
}

/** The binding a JSX tag reads: a component (not an intrinsic like `div`) or a member's root. */
function jsxTagReference(name: AstNode): string | undefined {
  if (name.type === "JSXIdentifier")
    return /^[a-z]/.test(name.name as string) ? undefined : (name.name as string);
  if (name.type !== "JSXMemberExpression") return undefined;
  let root = name.object as AstNode;
  while (root.type === "JSXMemberExpression") root = root.object as AstNode;
  return root.type === "JSXIdentifier" ? (root.name as string) : undefined;
}

/** A name's declaration: whether it's a fresh `let`/`const` per loop iteration, and in which function frame. */
interface Binding {
  loopBound: boolean;
  frame: number;
}

/**
 * Hermes V1 compiles plugin bundles at runtime without per-iteration bindings
 * (getpaseo/paseo#13536), so a closure created in a loop sees the loop's last `let`/`const` values.
 * Walks scopes and reports each closure (or class instance field initializer) that reads a
 * `let`/`const` declared in a loop of an outer function frame. Non-async, non-generator callbacks
 * passed as the first argument of eager array methods run within the iteration and are exempt.
 * Runtime compilation also leaves async generators off. Also reports classes evaluated in a loop,
 * which esbuild breaks on any engine (see `visitClassBody`).
 */
function checkHermesV1(program: AstNode, report: (message: string) => void): void {
  const scopes: Array<Map<string, Binding>> = [];
  const frames: Array<{ node: AstNode; exempt: boolean; loops: number }> = [
    { node: program, exempt: true, loops: 0 },
  ];
  const reported = new WeakSet<AstNode>();
  const frame = () => frames[frames.length - 1]!;

  const inScope = (lexical: Set<string>, other: Set<string>, body: () => void) => {
    const scope = new Map<string, Binding>();
    const index = frames.length - 1;
    for (const name of other) scope.set(name, { loopBound: false, frame: index });
    for (const name of lexical) scope.set(name, { loopBound: frame().loops > 0, frame: index });
    scopes.push(scope);
    body();
    scopes.pop();
  };
  const inLoop = (body: () => void) => {
    frame().loops++;
    body();
    frame().loops--;
  };

  const reference = (name: string) => {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const binding = scopes[i]!.get(name);
      if (!binding) continue;
      if (!binding.loopBound) return;
      const closure = frames.slice(binding.frame + 1).find((candidate) => !candidate.exempt);
      if (closure && !reported.has(closure.node)) {
        reported.add(closure.node);
        report(`closure in a loop captures ${name} (Hermes reuses loop bindings)`);
      }
      return;
    }
  };

  /** Runs a binding pattern's default values and computed keys; its names are declared elsewhere. */
  const visitPattern = (pattern: unknown): void => {
    if (!isAstNode(pattern)) return;
    switch (pattern.type) {
      case "Identifier":
        return;
      case "ObjectPattern":
        for (const property of pattern.properties as AstNode[]) {
          if (property.type === "RestElement") visitPattern(property.argument);
          else {
            if (property.computed) visit(property.key as AstNode);
            visitPattern(property.value);
          }
        }
        return;
      case "ArrayPattern":
        for (const element of pattern.elements as unknown[]) visitPattern(element);
        return;
      case "RestElement":
        visitPattern(pattern.argument);
        return;
      case "AssignmentPattern":
        visitPattern(pattern.left);
        visit(pattern.right as AstNode);
        return;
      default:
        visit(pattern); // An assignment target such as `a.b` in `for (a.b of xs)`.
    }
  };

  const visitDeclarations = (declaration: AstNode) => {
    for (const declarator of declaration.declarations as AstNode[]) {
      visitPattern(declarator.id);
      if (isAstNode(declarator.init)) visit(declarator.init);
    }
  };

  const visitFunction = (fn: AstNode, exempt: boolean) => {
    if (fn.async && fn.generator) report("async generator");
    const params = new Set<string>();
    // A function expression's own name is visible only inside it; a declaration's is the block's.
    if (fn.type === "FunctionExpression") addPatternNames(fn.id, params);
    for (const param of fn.params as AstNode[]) addPatternNames(param, params);
    frames.push({ node: fn, exempt, loops: 0 });
    // Parameters get their own scope, so body declarations don't shadow names in their defaults.
    inScope(new Set(), params, () => {
      for (const param of fn.params as AstNode[]) visitPattern(param);
      const body = fn.body as AstNode;
      if (body.type !== "BlockStatement") return visit(body);
      const vars = new Set<string>();
      addVarNames(body, vars);
      const lexical = new Set<string>();
      addBlockNames(body.body as AstNode[], lexical, vars);
      inScope(lexical, vars, () => {
        for (const statement of body.body as AstNode[]) visit(statement);
      });
    });
    frames.pop();
  };

  const visitBlock = (statements: AstNode[], walk: () => void) => {
    const lexical = new Set<string>();
    const other = new Set<string>();
    addBlockNames(statements, lexical, other);
    inScope(lexical, other, walk);
  };
  const visitCall = (node: AstNode) => {
    visit(node.callee as AstNode);
    const sync = node.type === "CallExpression" && isSyncCallbackCall(node);
    (node.arguments as AstNode[]).forEach((arg, index) => {
      const callback = unwrap(arg);
      // A named callback can pass itself on (`queue.push(retry)`), so only anonymous ones run inline.
      const inline =
        FUNCTIONS.has(callback.type) && !callback.async && !callback.generator && !callback.id;
      if (sync && index === 0 && inline) visitFunction(callback, true);
      else visit(arg);
    });
  };
  const visitFor = (node: AstNode) => {
    if (node.type === "ForOfStatement" && node.await) report("for await");
    const head = (node.type === "ForStatement" ? node.init : node.left) as AstNode | null;
    if (node.type !== "ForStatement") visit(node.right as AstNode); // Evaluated once.
    const declaration = head?.type === "VariableDeclaration" ? head : null;
    const lexical = new Set<string>();
    if (declaration && declaration.kind !== "var")
      for (const d of declaration.declarations as AstNode[]) addPatternNames(d.id, lexical);
    inLoop(() =>
      inScope(lexical, new Set(), () => {
        if (declaration) visitDeclarations(declaration);
        else if (head) visit(head); // An expression or assignment target reads its names.
        for (const part of [node.test, node.update, node.body]) if (isAstNode(part)) visit(part);
      }),
    );
  };
  // Not a Hermes issue, so keep it if the loop-binding rule goes: lowering class fields, private
  // members and static blocks to es2020, esbuild declares helper variables (`_a`, a WeakMap per
  // private name) in the nearest function and reassigns them each time the class is evaluated. A
  // class evaluated in that function's loop shares them across iterations, so earlier classes read
  // later ones' names, statics and private storage on any engine. Callbacks get fresh helpers.
  const visitClassBody = (node: AstNode) => {
    if (frame().loops > 0) report("class in a loop: define it outside the loop or use forEach");
    visitAll(node.body);
  };
  // Decorators, computed keys and static initializers run once, when the class is defined. An
  // instance field's initializer runs at each construction (esbuild lowers it into the
  // constructor), like a closure.
  const visitField = (node: AstNode) => {
    visitAll(node.decorators);
    if (node.computed) visit(node.key as AstNode);
    if (!isAstNode(node.value)) return;
    if (node.static) return visit(node.value);
    frames.push({ node, exempt: false, loops: 0 });
    visit(node.value);
    frames.pop();
  };
  const skip = () => {};
  const handlers: Record<string, (node: AstNode) => void> = {
    Identifier: (node) => reference(node.name as string),
    FunctionDeclaration: (node) => visitFunction(node, false),
    FunctionExpression: (node) => visitFunction(node, false),
    ArrowFunctionExpression: (node) => visitFunction(node, false),
    CallExpression: visitCall,
    NewExpression: visitCall,
    ClassBody: visitClassBody,
    PropertyDefinition: visitField,
    AccessorProperty: visitField,
    Program: (node) => visitBlock(node.body as AstNode[], () => visitAll(node.body)),
    BlockStatement: (node) => visitBlock(node.body as AstNode[], () => visitAll(node.body)),
    StaticBlock: (node) => visitBlock(node.body as AstNode[], () => visitAll(node.body)),
    SwitchStatement: (node) => {
      visit(node.discriminant as AstNode); // Outside the cases' scope.
      const cases = node.cases as AstNode[];
      visitBlock(
        cases.flatMap((switchCase) => switchCase.consequent as AstNode[]),
        () => visitAll(cases),
      );
    },
    CatchClause: (node) => {
      const params = new Set<string>();
      addPatternNames(node.param, params);
      inScope(new Set(), params, () => {
        visitPattern(node.param);
        visit(node.body as AstNode);
      });
    },
    VariableDeclaration: visitDeclarations,
    ForStatement: visitFor,
    ForInStatement: visitFor,
    ForOfStatement: visitFor,
    WhileStatement: (node) => inLoop(() => visitAll([node.test, node.body])),
    DoWhileStatement: (node) => inLoop(() => visitAll([node.body, node.test])),
    JSXOpeningElement: (node) => {
      const name = jsxTagReference(node.name as AstNode);
      if (name) reference(name);
      visitAll(node.attributes);
    },
    ExportNamedDeclaration: (node) => {
      if (isAstNode(node.declaration)) visit(node.declaration);
    },
    JSXClosingElement: skip,
    ImportDeclaration: skip,
    ExportAllDeclaration: skip,
    BreakStatement: skip,
    ContinueStatement: skip,
    MetaProperty: skip,
  };
  function visitAll(nodes: unknown): void {
    for (const node of nodes as unknown[]) if (isAstNode(node)) visit(node);
  }
  function visit(node: AstNode): void {
    // Type-only declarations such as `type id = string` declare no runtime names.
    if (node.type.startsWith("TS") && !("expression" in node)) return;
    const handler = handlers[node.type];
    if (handler) handler(node);
    else visitAll(childNodes(node));
  }

  visit(program);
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
      "bad.tsx: closure in a loop captures i (Hermes reuses loop bindings)",
      "bad.tsx: closure in a loop captures id (Hermes reuses loop bindings)",
      "bad.tsx: closure in a loop captures key (Hermes reuses loop bindings)",
      "bad.tsx: closure in a loop captures value (Hermes reuses loop bindings)",
      "bad.tsx: closure in a loop captures n (Hermes reuses loop bindings)",
      "bad.tsx: closure in a loop captures inner (Hermes reuses loop bindings)",
      "bad.tsx: closure in a loop captures id (Hermes reuses loop bindings)",
      "bad.tsx: closure in a loop captures i (Hermes reuses loop bindings)",
      ...[
        "id",
        "id",
        "id",
        "Icon",
        "item",
        "_Row",
        "id",
        "id",
        "id",
        "id",
        "x",
        "id",
        "id",
        "id",
      ].map((name) => `bad.tsx: closure in a loop captures ${name} (Hermes reuses loop bindings)`),
      "bad.tsx: async generator",
      "bad.tsx: for await",
    ]);
    expect(checkSource("server/file.tsx", source, new Set())).toEqual([]);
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
      for (const id of ids) later(() => rows.map((id) => id));
      for (const err of errs) later(() => { try { run(); } catch (err) { log(err); } });
      for (const f of fns) later(() => { function f() {} return f(); });
      const item = outer(); for (const g of groups) { later(() => item); if (g) { const item = 1; use(item); } }
      for (const id of ids) rows.map(((row) => id === row) as Handler);
      for (const id of ids) rows.filter((row) => row === id)!.map((row) => row);
      for (const Icon of icons) rows.map(() => <Icon />);
      for (const div of divs) later(() => <div>{label}</div>);
      for (const id of ids) later(() => { type id = string; interface Row { id: id } return 1; });
      for (const id of ids) rows["map"]((row) => row === id);
      async function run() { for (const step of steps) await step(); }
    `;
    expect(checkSource("ok.tsx", safe, new Set())).toEqual([]);
  });

  it("flags classes defined in a loop and class fields that capture loop bindings", () => {
    const source = `
      for (const id of ids) out.push(class Entry { static id = id; value = Entry.id; });
      for (const id of ids) out.push(new (class { #value = 1; read() { return this.#value; } })());
      for (const id of ids) out.push(class { [keys.shift()] = 1; });
      for (const id of ids) { class Entry { #value = 1; } out.push(new Entry()); }
      while (more()) out.push(class { static { init(); } });
      for (let i = 0; i < 3; i++) xs.push(class { value = i; });
      for (const id of ids) rows.map(() => class { value = id; });
      for (const id of ids) rows.map(() => class { accessor a = id; });
      for (const id of ids) rows.map(() => class { @register(() => id) value = 1; });
      class Entry { @register(async function* () {}) value = 1; }
    `;
    const inLoop = "bad.ts: class in a loop: define it outside the loop or use forEach";
    const captures = (name: string) =>
      `bad.ts: closure in a loop captures ${name} (Hermes reuses loop bindings)`;
    expect(checkSource("bad.ts", source, new Set())).toEqual([
      inLoop,
      inLoop,
      inLoop,
      inLoop,
      inLoop,
      inLoop,
      captures("i"),
      captures("id"),
      captures("id"),
      captures("id"),
      "bad.ts: async generator",
    ]);
    expect(checkSource("server/file.ts", source, new Set())).toEqual([]);
    const safe = `
      ids.forEach((id) => out.push(class Entry { static id = id; value = Entry.id; }));
      ids.forEach(() => out.push(new (class { #value = 1; read() { return this.#value; } })()));
      for (const id of ids) rows.map(() => class { static s = id; static [id] = 1; [id] = 1; });
      for (const id of ids) rows.map(() => class { accessor [id] = 1; value = 1; });
      function make() { return class { #value = 1; }; }
      for (const C of [class { #value = 1; }]) use(C);
      class Outside { #value = 1; static s = 1; }
    `;
    expect(checkSource("ok.ts", safe, new Set())).toEqual([]);
  });
});
