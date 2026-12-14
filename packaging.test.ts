import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const SOURCE_EXT = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_FILE = /\.test(?:\.|$)/;
const HERMES_UNSAFE = [
  { label: "regex lookbehind", pattern: /\(\?<[=!]/ },
  { label: "Unicode property escape", pattern: /\\[pP]\{/ },
  { label: "RegExp constructor", pattern: /\bRegExp\s*\(/ },
  {
    label: "custom instanceof",
    pattern:
      /\binstanceof\s+(?=\S)(?!(?:Error|TypeError|RangeError|SyntaxError|ReferenceError|URIError|EvalError|AggregateError|Array|Date|RegExp|Map|Set|WeakMap|WeakSet|Promise|URL|URLSearchParams)\b)/,
  },
];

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
        ...prose.matchAll(/(?:href|src)=["']([^"']+)["']/gi),
      ].map((match) => match[1]!),
    ),
  );
}

function findHermesViolations(relPath: string, source: string): string[] {
  return HERMES_UNSAFE.filter(({ pattern }) => pattern.test(source)).map(
    ({ label }) => `${relPath}: ${label}`,
  );
}

describe("packaging, listing, and Hermes compatibility", () => {
  it("packs runtime sources, manifest metadata, and local media without tests or runtime deps", () => {
    const pkg = JSON.parse(readProjectFile("package.json")) as {
      dependencies?: Record<string, string>;
    };
    const manifest = JSON.parse(readProjectFile("paseo-plugin.json")) as {
      icon?: string;
      media?: string[];
    };

    // Adding runtime dependencies requires a paseo-plugin.json build step.
    expect(pkg.dependencies).toBeUndefined();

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
          '<img src="docs/images/editor.png" alt="Editor">',
          "<a href='./local.md'>local</a>",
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
    ]);
  });

  it("keeps Hermes-unsafe regexes and custom instanceof out of client and shared code", () => {
    const violations: string[] = [];
    for (const relPath of ["index.client.tsx", ...listRuntimeFiles(["client", "shared"])]) {
      violations.push(...findHermesViolations(relPath, readProjectFile(relPath)));
    }
    expect(violations).toEqual([]);

    expect(findHermesViolations("bad.ts", "/(?<=a)b/")).toEqual(["bad.ts: regex lookbehind"]);
    expect(findHermesViolations("bad.ts", "/\\p{Cc}/u")).toEqual([
      "bad.ts: Unicode property escape",
    ]);
    expect(findHermesViolations("bad.ts", 'new RegExp("a")')).toEqual([
      "bad.ts: RegExp constructor",
    ]);
    expect(findHermesViolations("bad.ts", "err instanceof CustomError")).toEqual([
      "bad.ts: custom instanceof",
    ]);
    expect(
      findHermesViolations("ok.ts", "err instanceof  Error && val instanceof\n  TypeError"),
    ).toEqual([]);
  });
});
