import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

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
