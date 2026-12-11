// Host outages that Paseo 0.21 rides out without closing the plugin's subscription: Settings and
// typed commands have to notice through `useHosts()` and connection errors instead.

import type { Page, WebSocketRoute } from "@playwright/test";
import { openPluginSettings } from "../scripts/lib/paseo-ui.ts";
import {
  REVIEW_CHANGE_MD,
  SEL,
  commandMd,
  expect,
  reviewChangeExpanded,
  test,
  userMessages,
} from "./fixtures.ts";

interface SocketBlocker {
  /** Closes both sides of every live daemon socket and refuses new ones until `unblock`. */
  block(): void;
  unblock(): void;
}

// The web UI reaches the daemon as `localhost` even though the host was added as 127.0.0.1.
const LOOPBACK = new Set(["127.0.0.1", "localhost"]);

/**
 * Proxies the page's WebSockets to the daemon so the test can cut them. Only `ws:`/`wss:` on the
 * daemon's loopback host and exact port; everything else stays with the context guard. Install it
 * before the page navigates: sockets opened earlier aren't routed.
 */
async function proxyDaemonSockets(page: Page, port: number): Promise<SocketBlocker> {
  let blocked = false;
  const live = new Set<{ client: WebSocketRoute; server: WebSocketRoute }>();
  await page.routeWebSocket(
    (url) =>
      (url.protocol === "ws:" || url.protocol === "wss:") &&
      LOOPBACK.has(url.hostname) &&
      url.port === String(port),
    (client) => {
      if (blocked) {
        void client.close();
        return;
      }
      const server = client.connectToServer();
      const pair = { client, server };
      live.add(pair);
      client.onMessage((message) => server.send(message));
      server.onMessage((message) => client.send(message));
      client.onClose((code, reason) => {
        live.delete(pair);
        void server.close({ code, reason });
      });
      server.onClose((code, reason) => {
        live.delete(pair);
        void client.close({ code, reason });
      });
    },
  );
  return {
    block() {
      blocked = true;
      for (const { client, server } of live) {
        void client.close();
        void server.close();
      }
      live.clear();
    },
    unblock() {
      blocked = false;
    },
  };
}

// REVIEW_CHANGE_MD's template, so `reviewChangeExpanded` still describes it after a rewrite.
const REVIEW_CHANGE_TEMPLATE =
  "Review $ARGUMENTS for bugs and suggest the smallest fix for each finding.";
const RECONNECTED = "Review a change, after reconnecting";

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
// The visible notice, not the hidden live region that announces the same text.
const offlineNotice = (page: Page) =>
  page
    .getByText(
      /^Not connected to .+\. Changes can't be saved and typed slash commands can't run until it reconnects\.$/,
    )
    .and(page.locator(':not([role="status"])'));
// The host's own offline state is shown on its card in the sidebar; our notice is the signal here.
const RECONNECT_MS = 60_000;

// Paseo backs off between reconnect attempts.
test.describe.configure({ timeout: 3 * RECONNECT_MS });

test("a host outage blocks Settings changes and keeps the editor's draft until it reconnects", async ({
  page,
  daemon,
  commands,
}) => {
  await commands.write("e2e-draft.md", commandMd("Draft", "Original $ARGUMENTS"));
  await commands.write("e2e-other.md", commandMd("Other before", "Other"));
  const sockets = await proxyDaemonSockets(page, daemon.state.port);
  await openPluginSettings(page, daemon.state);

  await page.getByRole("button", { name: /^Edit \/e2e-draft(,|$)/ }).click();
  const template = page.getByLabel("Command template");
  await template.fill("Edited $ARGUMENTS");
  await expect(button(page, "Save")).toBeEnabled();

  try {
    sockets.block();
    await expect(offlineNotice(page)).toBeVisible({ timeout: RECONNECT_MS });
    await expect(button(page, "Save")).toBeDisabled();
    await expect(template).toHaveValue("Edited $ARGUMENTS");
    await expect(button(page, "Cancel")).toBeEnabled();
    // Changed elsewhere while disconnected; the list catches up after reconnecting.
    await commands.write("e2e-other.md", commandMd("Other after", "Other"));
  } finally {
    sockets.unblock();
  }

  await expect(offlineNotice(page)).toBeHidden({ timeout: RECONNECT_MS });
  await expect(button(page, "Save")).toBeEnabled({ timeout: RECONNECT_MS });
  await expect(template).toHaveValue("Edited $ARGUMENTS");
  await button(page, "Save").click();
  await expect(page.getByText("Saved /e2e-draft", { exact: true })).toBeVisible();
  await expect.poll(() => commands.read("e2e-draft.md")).toContain("Edited $ARGUMENTS");
  await expect(
    page.getByRole("button", { name: "Edit /e2e-other, Other after", exact: true }),
  ).toBeVisible({ timeout: RECONNECT_MS });
});

test("typed /cmd during a host outage explains it didn't run, and runs once reconnected", async ({
  page,
  daemon,
  commands,
  agent,
  openAgent,
}) => {
  await commands.write("review-change.md", REVIEW_CHANGE_MD);
  const demo = await agent("Offline");
  const sockets = await proxyDaemonSockets(page, daemon.state.port);
  const composer = await openAgent(demo);

  // Registered: autocomplete offers it.
  await expect(SEL.commandsButton(page)).toBeVisible();
  await composer.click();
  await composer.pressSequentially("/review-change");
  await expect(SEL.autocomplete(page).getByText("/review-change", { exact: true })).toBeVisible();
  await composer.fill("");
  const before = await userMessages(daemon, demo.agentId);

  try {
    sockets.block();
    await composer.pressSequentially("/review-change x");
    await expect(SEL.autocomplete(page)).toBeHidden();
    await composer.press("Enter");
    await expect(
      SEL.text(
        page,
        "/review-change didn't run because the host couldn't be reached. Try again once it reconnects.",
      ),
    ).toBeVisible({ timeout: RECONNECT_MS });
    // Changed while disconnected, so the new description proves a fresh snapshot arrived.
    await commands.write("review-change.md", commandMd(RECONNECTED, REVIEW_CHANGE_TEMPLATE));
  } finally {
    sockets.unblock();
  }
  expect(await userMessages(daemon, demo.agentId)).toEqual(before);

  // Wait for the list to be back (the command won't run until it is), then send once (never retry:
  // a retry could duplicate the message). Daemon traffic and the Commands button don't prove it:
  // the button stays visible throughout, and a hello can arrive before a fresh snapshot.
  await composer.fill("");
  await composer.pressSequentially("/review-change");
  await expect(SEL.autocomplete(page).getByText(RECONNECTED, { exact: true })).toBeVisible({
    timeout: RECONNECT_MS,
  });
  await composer.fill("/review-change y");
  await composer.press("Enter");
  await expect
    .poll(async () => (await userMessages(daemon, demo.agentId)).slice(before.length))
    .toEqual([reviewChangeExpanded("y")]);
});
