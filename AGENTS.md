# Paseo slash commands

This is a Paseo plugin. `index.server.ts` serves Markdown from the daemon user's
`~/.config/paseo-commands/`. `index.client.tsx` wires agent commands, settings, and the picker to
one `CommandStore` subscription (`client/command-store.ts`). `commands.watch` sends full snapshots;
keep RPC schemas in `shared/commands.ts`.

## Build and checks

- Local checkout: `paseo plugin install .`, then `paseo plugin reload slash-commands` after code
  changes. The daemon bundles both entrypoints from source; Markdown changes are watched separately.
  E2E installs from `npm pack`; check new runtime files against `package.json` `files` with
  `npm pack --dry-run`.
- A package in `devDependencies` is not an installed runtime dependency. Use Paseo's
  [host modules](https://github.com/getpaseo/paseo/blob/v0.21.0/public-docs/plugins/reference.md#runtime-modules)
  or declare `dependencies` and a `paseo-plugin.json` `build` step. Bundle boundaries apply to type
  imports too: no Node or server imports in `client/`, no React or client imports in `server/`,
  and only runtime-neutral imports in `shared/`.
- After `npm ci`, run `npm test`, `npm run typecheck`, `npm run format:check` (`npm run format`
  fixes formatting), `npm run lint`, and `npm run knip`. Vitest doesn't type-check tests. Single suite:
  `npm test -- server/store.test.ts`.
  Plugin code and Vitest suites, including harness tests, must work on Node 22.13 (CI minimum).
- Delete unused code; use only narrow, commented Knip exceptions. Run in default mode so Paseo
  host modules (`@getpaseo/plugin`, `react`, `react-native`, `zod`) can stay in `devDependencies`.
- Knip scans `playwright.config.ts` as source because executing it requires the E2E wrapper.
- UI unit tests mock React hooks and Paseo surfaces and inspect element trees without a DOM.
  `scripts/` and `e2e/` use erasable TypeScript, `import type`, and explicit `.ts` relative imports.
  Only `scripts/screenshots.ts` is type-checked with DOM globals.
- On `@getpaseo/plugin` bumps, match its `@types/react`, `react`, `react-native`, and `zod`
  declarations and update the manifest minimum and README install version (`paseo-sdk.test.ts`).
  Match upstream Paseo's `oxfmt`, and its `oxlint` version and generic rules (deviations are
  commented in `.oxlintrc.json`). Fix lint findings, or use narrow, commented overrides or inline
  disables; no directory-wide exceptions. Keep the `tinypool` override until it uses 2.1.2+.
  Keep the `i18next` → `typescript: "$typescript"` override for `npm ci` on Node 22's npm 10.
- Commits follow Conventional Commits. PR bodies fill in `.github/PULL_REQUEST_TEMPLATE.md`;
  `gh pr create --body` replaces the template rather than filling it.

## Browser tests and screenshots

- `npm run test:e2e -- e2e/composer.e2e.ts` runs one file; omit the path for the full suite. The
  wrapper starts the daemon that bare `playwright test` expects; add `--list` to skip startup.
  Use `*.e2e.ts` so Vitest won't collect it. Title tests by the behavior they check, not numbered
  IDs, and refer to them by title (`describe › test`). Restart `npm run test:e2e:ui` after edits;
  it packs the plugin only at startup.
- Use Node 24+ on Linux/macOS, `npx playwright install chromium`, and the Paseo version from
  `requirements.paseo` on PATH or via `PASEO_BIN`. PR CI uses the minimum; weekly E2E uses latest.
- `e2e/fixtures.ts` shares one throwaway daemon. Keep one worker and the daemon's sandboxed env
  allowlist; use the `agent` fixture's `mock` provider. Commands reset before each test; agents and
  logs accumulate, so assert relative counts. Check `test-results/daemon/` and
  `npx playwright show-trace <trace.zip>` on failure. `E2E_KEEP=1` leaves the daemon running.
- Check `e2e/` before changing settings or composer accessibility labels, picker helper text, or
  status announcements. Paseo-owned locators live in `SEL` (`scripts/lib/paseo-ui.ts`).
- Follow the [`update-screenshots` skill](.agents/skills/update-screenshots/SKILL.md) for README
  images and the registry listing images in `docs/listing/` (`media` in `paseo-plugin.json` links
  them on `raw.githubusercontent.com` from `main`; they aren't in the npm package).
  `npm run screenshots -- --skip-agent` skips the real Claude turn, `autocomplete`, and `listing-run`.

## Submit and picker

- `client/register.ts` intercepts typed commands only for existing agents: fetch the latest file
  via `commands.get` and serialize sends per agent. Keep last-good names registered during
  reconnect/read failure so a known `/cmd` still reaches the handler and fails visibly. Paseo
  silently drops built-in name collisions; keep `shared/reserved.ts` aligned with the host.
  The E2E test `reserved names › match Paseo's built-in commands` checks it against the daemon's
  web bundle; if it fails, re-read the host's client commands and update `shared/reserved.ts`.
- `client/command-store.ts`: a failure from `ready` enters `reconnecting` (last-good list, not
  ready) and escalates to `error` after 5 s with no snapshot, even with a retry in flight (it may
  never settle). Graceful stops and plugin reloads close subscriptions; network drops and worker
  crashes can reattach silently, so Settings uses `useHosts()` to detect outages independently of
  the store. Other failures report at once. Arm timers before `setState` (listeners may dispose).
  Settings shows `loadNotice`: muted while reconnecting, a stable warning with a `Last error:`
  line, and red only when the folder is unreadable.
- Drafts and New workspace can't intercept submit; `client/composer-item.tsx` expands into the
  composer synchronously from the watched snapshot to avoid typing/draft races. Agents offer
  Expand too, so a command can be sent with attachments (Paseo refuses commands with them); keep
  it synchronous there as well, even though typed sends read the latest file via `commands.get`.
  Explicit picker args, including empty args, bypass `expandPrompt` so `/name` within them stays
  literal.
- In `shared/template.ts`, reject shell blocks in the template before substituting. Keep
  `$ARGUMENTS` and `$N` in one callback-based replacement pass so arguments aren't rescanned and
  `$&`/`$$` stay literal. Preserve OpenCode-style tokenization and highest-`$N`-takes-the-rest.
- Keep the **Commands** button even with an empty ready catalog: a zero-width toolbar slot won't
  activate the `paseo/composer` action handler. The global picker action has no `run`; an obsolete
  handler returns `{ handled: false }`. In the compact layout, open **Commands** from the composer
  settings sheet; **Manage commands** leaves that sheet open over Settings (accepted limitation).
  New workspace has no plugin Command Center items. Native iOS/Android are unverified.
- Web typing publishes after an animation frame and a timer; `afterTypingPublishes` waits an
  extra timer. Picks compare prompt text within the active scope in every context. Paseo
  re-snapshots drafts on unrelated re-renders (width breakpoints, post-load), and each mounted item
  stays pinned to one composer; a real prompt change (e.g. another browser tab sharing the draft)
  still refuses. A stale pick keeps the modal open, preserves the text, and adopts the latest
  snapshot for the next pick. Refocusing after **Manage commands** would reopen the agent tab.
- Presets (`client/preset.ts`) configure drafts when a command is picked, and a running agent only
  from the preset pill's **Use preset settings**. Bound every catalog, host, and agent read
  and dispose `hosts.client` results; never time out a setter or send. Read providers with
  `snapshot()` and wait only for the requested one: `waitForReady` waits for every provider. Check IDs against `hosts.client(host.id)`'s
  catalog first: `setThinking` accepts and reads back an unknown ID, and `setModel` silently falls
  back to the default. Then await provider → model → mode → thinking, skipping values that already
  read back (`setProvider` resets the model even for the same provider) and re-reading
  `composer.agent` after each await. Recheck earlier preset fields before setting later ones.
  Before each draft step and the insert, require the same `scope`, an
  unchanged prompt, and the same command revision; never roll back. Allow one preset application
  in flight per host and composer context, not per `scope`: Paseo can mount two items for one
  draft (a hidden toolbar slot beside the composer settings sheet), and closing the compact sheet
  unmounts the item that started it.
- Typed `/cmd` never refuses over a preset or calls setters: it sends with the agent's settings.
  Before that, the composer pill (`client/preset-notice-pill.tsx`, logic in `preset-notice.ts`)
  watches the agent's live prompt and settings via `useComposers` and warns while the prompt
  invokes a preset command the agent doesn't match; it resolves defaults from the catalog for the
  agent's `cwd` (read through `getPaseoClient`), keeping only a ready catalog for that `cwd` for
  30 s and retrying anything else after 5 s, including while the warning stays up. A failed `cwd`
  lookup leaves defaults unknown and stops application. A send with a known `cwd` only reuses
  a catalog for that directory. Dismissal covers only the fields shown. **Use preset
  settings** runs in the pill factory, not the popover: an outside click or Escape unmounts the
  popover, so it reads the composer every mounted pill or popover publishes, allows one
  application per host and agent, and always reports failures in a toast. Before
  each step it requires a mounted composer whose prompt still invokes the command (argument edits
  are fine; a send clears the prompt) and the same command revision. After a send, the
  registrar's `onPresetSent` passes the file it sent, the submitted settings, and `cwd`; the
  mounted pill toasts from those and the live settings, never from what it last rendered (a quick
  Enter can send before typed text reaches it). No pill mounted, no toast. `emit` must not throw:
  it runs after a successful send. The agent picker warns with a toast. Drafts,
  Settings, and the agent picker's warning use the host default catalog, since the SDK exposes no
  draft workspace and composers expose no agent id or `cwd`.
- Keep the picker's status region empty on mount before announcing its highlight (iOS announces
  directly). If the last usable command disappears while open, web focus moves to the message so
  Enter/Space won't trigger an action; native announces the empty state.
- The Settings preset editor (`client/settings/preset-*.tsx`, logic in `preset-model.ts`) opens a
  host `Modal` picker per pill: Settings surfaces have no `openPopover`, and `SettingsSelect` takes
  no custom trigger. "Don't change" is `undefined`, never a sentinel string, so a real `default` ID
  can't collide. `Draft.preset` `null` means remove the file's preset (even an all-errors one);
  it's dirty, and Save sends `preset: null`. `Modal` reports no closed event, so focus return and
  announcements wait `DIALOG_EXIT_MS`.

## Server store and watcher

- Keep revision checks and writes together in `server/store.ts`'s `serialize()` queue. Reads retry
  on overlap; watcher refreshes stay outside the queue to avoid deadlock. Refresh even on failure:
  a rename can publish the destination before failing to unlink the source.
- `server/watch.ts` keys command changes by `(fileName, revision)`; any changed `Command` field
  must change the pair. Keep the poll beside `fs.watch` for symlink-target edits and replaced folders.
- In-place saves atomically replace the resolved symlink target; delete unlinks only the entry.
  Exclusive writes stage to `.paseo-*.tmp` and publish with `fs.link`; symlink renames create a new
  link. Neither may overwrite the destination.
- Preserve unknown frontmatter, comments, BOM, and CRLF in `server/frontmatter.ts`. Only a simple
  single-line root `description` is editable; leave complex, multiline, or duplicate entries alone.
  `paseo-*` preset keys are stricter: one single-line plain or quoted ID each, else a field error
  (including no space after the colon, or an unquoted YAML 1.2 null/boolean).
  If any present preset key isn't a simple single-line entry, the whole preset is read-only. A
  `preset` of `undefined` on save leaves those bytes alone. Revisions hash raw bytes, so preset-only
  edits publish without watcher changes.
