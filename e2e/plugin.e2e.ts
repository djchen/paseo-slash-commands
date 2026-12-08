import { PLUGIN_ID } from "../scripts/lib/paseo-daemon.ts";
import { expect, test } from "./fixtures.ts";

test("T1: plugin is running and settings render", async ({ daemon, settingsPage: page }) => {
  const plugins = await daemon.paseoJson<Array<{ id: string; status: string }>>(["plugin", "ls"]);
  expect(plugins.find((p) => p.id === PLUGIN_ID)?.status).toBe("running");

  await expect(page.getByText("Slash Commands", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "New command", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Add example commands", exact: true })).toBeVisible();
  await expect(page.getByText("No commands yet.", { exact: true })).toBeVisible();
  await expect(page.getByRole("switch", { name: "Show command picker in existing agents" })).not.toBeChecked();
});
