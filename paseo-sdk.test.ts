import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { minVersion, satisfies } from "semver";
import { parse } from "yaml";

const CI_NODE_MINIMUMS = ["22.16", "24.3", 26] as const;

function readProjectFile(path: string) {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

it("keeps the Paseo minimum and host dependency ranges aligned with the installed SDK", () => {
  const sdk = JSON.parse(readProjectFile("./node_modules/@getpaseo/plugin/package.json"));
  const renderer = JSON.parse(readProjectFile("./node_modules/test-renderer/package.json")) as {
    testRenderer: { supportedReactRange: string };
  };
  const { devDependencies } = JSON.parse(readProjectFile("./package.json"));
  const { requirements } = JSON.parse(readProjectFile("./paseo-plugin.json"));

  expect(devDependencies["@getpaseo/plugin"]).toBe(sdk.version);
  expect(requirements.paseo).toBe(`>=${sdk.version}`);
  expect(requirements.app).toBeUndefined();
  expect(readProjectFile("./README.md")).toContain(`Requires Paseo ${sdk.version}+`);
  expect(readProjectFile("./OVERVIEW.md")).toContain(`Requires Paseo ${sdk.version} or later`);
  expect(readProjectFile("./AGENTS.md")).toContain(
    `https://github.com/getpaseo/paseo/blob/v${sdk.version}/public-docs/reference/plugins.md#runtime-modules`,
  );
  expect(sdk.devDependencies).toMatchObject({
    "@types/react": devDependencies["@types/react"],
    react: devDependencies.react,
    "react-native": devDependencies["react-native"],
    zod: devDependencies.zod,
  });
  expect(satisfies(devDependencies.react, renderer.testRenderer.supportedReactRange)).toBe(true);
});

it("keeps documented Node.js minimums aligned with CI", () => {
  const [min22, min24, min26] = CI_NODE_MINIMUMS;
  const ci = parse(readProjectFile("./.github/workflows/ci.yml")) as {
    jobs: { test: { strategy: { matrix: { node: Array<string | number> } } } };
  };
  expect(ci.jobs.test.strategy.matrix.node).toEqual([...CI_NODE_MINIMUMS]);

  const contributing = readProjectFile("./CONTRIBUTING.md");
  expect(contributing).toContain(`Use Node.js ${min22}+, ${min24}+, or ${min26}+.`);
  expect(contributing).toContain(`Node.js ${min24}+ or ${min26}+`);
  expect(readProjectFile("./.agents/skills/update-screenshots/SKILL.md")).toContain(
    `Node ${min24}+ or ${min26}+`,
  );
  expect(readProjectFile("./scripts/screenshots.ts")).toContain(`(Node ${min24}+ or ${min26}+)`);
});

it("keeps every locked non-optional package compatible with the CI Node minimums", () => {
  const versions = CI_NODE_MINIMUMS.map((v) => minVersion(String(v))!.version);
  const lock = JSON.parse(readProjectFile("./package-lock.json")) as {
    packages: Record<string, { optional?: boolean; engines?: { node?: string } }>;
  };
  const incompatible = Object.entries(lock.packages).flatMap(([name, pkg]) => {
    const range = pkg.engines?.node;
    if (!name || pkg.optional || !range) return [];
    return versions
      .filter((version) => !satisfies(version, range))
      .map((version) => `${name} (${range}) rejects Node ${version}`);
  });
  expect(incompatible).toEqual([]);
});
