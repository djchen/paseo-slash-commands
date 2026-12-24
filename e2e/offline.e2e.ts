// Host outages that Paseo 0.21 rides out without closing the plugin's subscription: Settings and
// typed commands have to notice through `useHosts()` and connection errors instead.

import type { Page, WebSocketRoute } from "@playwright/test";
import { openPluginSettings } from "../scripts/lib/paseo-ui.ts";
import {
  PRESET_MD,
  REVIEW_CHANGE_MD,
  SEL,
  commandMd,
  expect,
  isDaemonSocket,
  reviewChangeExpanded,
  test,
  userMessages,
} from "./fixtures.ts";

interface SocketBlocker {
  /**
   * Closes both sides of every live daemon socket. Until `unblock`, new ones are refused, or with
   * `hang`, accepted but never connected to the daemon, so Paseo's client waits in its handshake
   * (`connecting`) as on a dropped network, holding requests instead of failing them.
   */
  block(options?: { hang?: boolean }): void;
  /** Drops everything the daemon sends from now on, so requests stay unanswered until `unblock`. */
  mute(): void;
  /** Messages dropped by `mute`. */
  muted(): number;
  /** Lets new sockets through again, closing any left hanging so the page reconnects promptly. */
  unblock(): void;
  /** Sockets currently left hanging: reconnect attempts Paseo is waiting on. */
  hanging(): number;
}

/**
 * Proxies the page's WebSockets to the daemon so the test can cut them. Install it before the page
 * navigates: sockets opened earlier aren't routed.
 */
async function proxyDaemonSockets(page: Page, port: number): Promise<SocketBlocker> {
  let blocked: false | "refuse" | "hang" = false;
  let muted = 0;
  let isMuted = false;
  const live = new Set<{ client: WebSocketRoute; server: WebSocketRoute }>();
  const hanging = new Set<WebSocketRoute>();
  await page.routeWebSocket(isDaemonSocket(port), (client) => {
    if (blocked === "refuse") {
      void client.close();
      return;
    }
    if (blocked === "hang") {
      // Never connected to the daemon: the page's frames go nowhere and nothing answers.
      hanging.add(client);
      client.onMessage(() => {});
      client.onClose(() => hanging.delete(client));
      return;
    }
    const server = client.connectToServer();
    const pair = { client, server };
    live.add(pair);
    client.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (isMuted) muted++;
      else client.send(message);
    });
    client.onClose((code, reason) => {
      live.delete(pair);
      void server.close({ code, reason });
    });
    server.onClose((code, reason) => {
      live.delete(pair);
      void client.close({ code, reason });
    });
  });
  return {
    block({ hang = false } = {}) {
      blocked = hang ? "hang" : "refuse";
      for (const { client, server } of live) {
        void client.close();
        void server.close();
      }
      live.clear();
    },
    mute() {
      isMuted = true;
    },
    muted: () => muted,
    unblock() {
      blocked = false;
      isMuted = false;
      for (const client of hanging) void client.close();
      hanging.clear();
    },
    hanging: () => hanging.size,
  };
}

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
// Well under the plugin's 10 s lookup deadline; covers Paseo noticing the closed socket.
const FAIL_FAST_MS = 5_000;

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

test("the preset editor reads the host's providers again once it reconnects", async ({
  page,
  daemon,
  commands,
}) => {
  await commands.write("e2e-preset.md", PRESET_MD);
  const sockets = await proxyDaemonSockets(page, daemon.state.port);
  await openPluginSettings(page, daemon.state);
  const edit = page.getByRole("button", { name: /^Edit \/e2e-preset(,|$)/ });
  await expect(edit).toBeEnabled();

  try {
    // The editor only opens online, so drop the host while the provider list is being read.
    sockets.mute();
    await edit.click();
    await expect(page.getByText("Loading this host's providers…", { exact: true })).toBeVisible();
    sockets.block();
    // The whole message, so the host's internal ID isn't in it.
    await expect(
      page.getByText("Couldn't load this host's providers: the host couldn't be reached.", {
        exact: true,
      }),
    ).toBeVisible({ timeout: RECONNECT_MS });
  } finally {
    sockets.unblock();
  }

  // Without pressing Retry.
  await expect(page.getByRole("button", { name: /^Preset provider: / })).toBeVisible({
    timeout: RECONNECT_MS,
  });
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
    // Hanging, so the client waits in `connecting` and would hold the lookup rather than fail it.
    sockets.block({ hang: true });
    await composer.pressSequentially("/review-change x");
    await expect(SEL.autocomplete(page)).toBeHidden();
    // Mid-attempt: between attempts (backoff) Paseo fails requests at once anyway.
    await expect.poll(() => sockets.hanging(), { timeout: RECONNECT_MS }).toBeGreaterThan(0);
    await composer.press("Enter");
    // Refused up front rather than held until Paseo's 60 s request timeout, or the plugin's own
    // lookup deadline (which says the host didn't answer in time).
    await expect(
      SEL.text(
        page,
        "/review-change didn't run because the host couldn't be reached. Try again once it reconnects.",
      ),
    ).toBeVisible({ timeout: FAIL_FAST_MS });
    // Changed while disconnected, so the new description proves a fresh snapshot arrived.
    await commands.write(
      "review-change.md",
      commandMd(RECONNECTED, reviewChangeExpanded("$ARGUMENTS")),
    );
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

for (const row of [
  { when: "while the host is offline", midRead: false },
  { when: "just before the host drops", midRead: true },
])
  test(`a preset picked ${row.when} says so promptly, and applies once reconnected`, async ({
    page,
    daemon,
    commands,
    openNewWorkspace,
  }) => {
    await commands.write("preset-review.md", PRESET_MD);
    const sockets = await proxyDaemonSockets(page, daemon.state.port);
    const composer = await openNewWorkspace();
    await composer.fill("the last commit");
    const pick = async () => {
      await SEL.commandsButton(page).click();
      await SEL.slashCommandRow(page, "preset-review").click();
    };
    const failed = page.getByText(/^\/preset-review wasn't applied/);
    try {
      if (row.midRead) {
        sockets.mute();
        await pick();
        await expect.poll(() => sockets.muted()).toBeGreaterThan(0);
        sockets.block({ hang: true });
      } else {
        sockets.block({ hang: true });
        await expect.poll(() => sockets.hanging(), { timeout: RECONNECT_MS }).toBeGreaterThan(0);
        await pick();
      }
      await expect(failed).toBeVisible({ timeout: FAIL_FAST_MS });
      if (!row.midRead)
        await expect(failed).toHaveText(
          "/preset-review wasn't applied because the host couldn't be reached. Try again once it reconnects.",
        );
      await expect(composer).toHaveValue("the last commit");
    } finally {
      sockets.unblock();
    }

    // Nothing is left holding the lock, and the reconnected client is used without reopening.
    await expect(async () => {
      await expect(failed).toBeHidden({ timeout: 1_000 });
      await pick();
      await expect(composer).toHaveValue("Review the last commit", { timeout: FAIL_FAST_MS });
    }).toPass({ timeout: RECONNECT_MS });
  });
