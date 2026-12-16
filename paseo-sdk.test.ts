import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { parse } from "yaml";

function readProjectFile(path: string) {
  return readFileSync(new URL(path, import.meta.url), "utf8");
}

it("keeps the Paseo minimum and host dependency ranges aligned with the installed SDK", () => {
  const sdk = JSON.parse(readProjectFile("./node_modules/@getpaseo/plugin/package.json"));
  const { devDependencies } = JSON.parse(readProjectFile("./package.json"));
  const { requirements } = JSON.parse(readProjectFile("./paseo-plugin.json"));

  expect(devDependencies["@getpaseo/plugin"]).toBe(sdk.version);
  expect(requirements.paseo).toBe(`>=${sdk.version}`);
  expect(readProjectFile("./README.md")).toContain(`Requires Paseo ${sdk.version}+`);
  expect(sdk.devDependencies).toMatchObject({
    "@types/react": devDependencies["@types/react"],
    react: devDependencies.react,
    "react-native": devDependencies["react-native"],
    zod: devDependencies.zod,
  });
});

it("keeps documented Node.js minimums aligned with CI and devDependency engines", () => {
  const min22 = "22.16";
  const ci = parse(readProjectFile("./.github/workflows/ci.yml")) as {
    jobs: { test: { strategy: { matrix: { node: Array<string | number> } } } };
  };
  expect(ci.jobs.test.strategy.matrix.node).toEqual([min22, 24, 26]);

  const contributing = readProjectFile("./CONTRIBUTING.md");
  expect(contributing).toContain(`Use Node.js ${min22}+, 24.3+, or 26+.`);
  expect(contributing).toContain("Node.js 24.3+ or 26+");
  expect(readProjectFile("./AGENTS.md")).toContain(`must run on Node ${min22}`);

  const rn = JSON.parse(readProjectFile("./node_modules/react-native/package.json")) as {
    engines?: { node?: string };
  };
  const vitest = JSON.parse(readProjectFile("./node_modules/vitest/package.json")) as {
    engines?: { node?: string };
  };
  expect(rn.engines?.node).toBe("^20.19.4 || ^22.13.0 || ^24.3.0 || >= 25.0.0");
  expect(vitest.engines?.node).toBe("^22.12.0 || ^24.0.0 || >=26.0.0");
});
