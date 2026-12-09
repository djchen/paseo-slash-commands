# Paseo slash commands

Paseo plugin: Markdown files on the daemon host become `/commands` in any agent. `index.server.ts` wires the daemon side (`server/`: store, watcher, RPCs); `index.client.tsx` wires the app side (`client/`: agent registration, composer item, settings, picker action). `shared/` holds wire schemas and template expansion.

## Imports and bundling

- On install and reload, the daemon bundles `index.server.ts` and `index.client.tsx` from source with esbuild (nothing to build locally). Host-provided modules stay external; anything else must be bundled from `node_modules`. This plugin has no runtime `dependencies` and no manifest `build` step, so production code may import only host-provided modules (checked against Paseo 0.20.1):
  - Client (`index.client.tsx`, `client/`): `react`, `react/jsx-runtime`, `react-native`, `zod`, `@tanstack/react-query`, `@getpaseo/plugin`, `@getpaseo/plugin/client`, `@getpaseo/plugin/client/ui`, `@getpaseo/plugin/client/react-native`. No Node built-ins.
  - Server (`index.server.ts`, `server/`): `zod`, `@getpaseo/plugin`, `@getpaseo/plugin/server` (and `/server/provider`, `/server/usage`, `/server/acp`), and Node built-ins. No React or client SDK modules.
  - `shared/`: imported by both, so neither Node built-ins nor client- or server-only modules.
  - A runtime package would need `dependencies` plus a `paseo-plugin.json` `build` command (e.g. `[["npm", "ci", "--omit=dev"]]`) so `node_modules` exists before bundling.
- `npm pack` output is what gets installed (E2E too), so new runtime files must be listed in `package.json` `files`.
- Local testing: `paseo plugin install .` from the repo root, then `paseo plugin reload slash-commands` after code changes. Command Markdown edits are watched separately.

## Checks

- Run `npm test`, `npm run typecheck`, and `npm run format:check` (CI runs all three): Vitest can pass with type errors in test files. `npm run typecheck` covers both `tsconfig.json` and `scripts/tsconfig.json`. `npm run format` applies oxfmt (upstream Paseo's `.oxfmtrc.json`, 100 columns).
- Single suite: `npm test -- server/store.test.ts` (temporary directories, no running daemon).
- Plugin code and all Vitest suites (including `scripts/**/*.test.ts`) must run on Node 22.13: CI's `npm test` matrix is 22.13/24/26 plus macOS, and README `## Development` documents the minimums (22.13+, 24.3+, 26+).
- `scripts/` and `e2e/` are TypeScript run directly by Node 24+ or Playwright: erasable syntax only, `import type` for types, explicit `.ts` on relative imports. Only `scripts/screenshots.ts` has DOM types (for `page.evaluate`); everything else is checked without DOM.
- UI tests (`client/settings/*.test.tsx`, `client/composer.test.ts`, `client/command-picker-modal.test.tsx`, `index.client.test.ts`) run in Node without a DOM by mocking React hooks, `@getpaseo/plugin/client*`, and (for settings) `react-native`, then walking returned element trees.

## E2E

- `e2e/*.e2e.ts`, run with `npm run test:e2e` (args pass through to `playwright test`; `npm run test:e2e:ui` packs and installs the plugin once at startup, so restart it after editing plugin code). Running `npx playwright test` directly fails on purpose. Never name E2E files `*.test.*` or `*.spec.*` (Vitest would pick them up). Not part of `npm test`.
- Needs Node 24+, `paseo` on PATH (or `PASEO_BIN`), and `npx playwright install chromium`. CI uses the Paseo version in `paseo-plugin.json` `requirements.paseo` (weekly against latest); use that version locally.
- `scripts/e2e.ts` owns one throwaway daemon (`scripts/lib/paseo-daemon.ts`) per run and always stops it. Tests reach it through the `daemon` fixture (`attachDaemon`) and files through `commands` (`scripts/lib/sandbox-files.ts`). `workers: 1` and one run per checkout (lock in `node_modules/.cache/paseo-e2e`): tests share the commands folder, reset before each test. Plugin logs and agents accumulate, so assert relative state.
- Child processes get an allowlisted environment with a sandboxed `HOME`/`XDG_*`/`PASEO_HOME`; don't widen it. Agent tests use the dev-only `mock` provider (`PASEO_NODE_ENV=development`), one agent per test. Never use real credentials.
- Locate plugin UI by accessibility labels. Changing a label in `client/settings/*`, `composer-item.tsx`, or `command-picker-modal.tsx` may break E2E; grep `e2e/`.
- On failure: `npx playwright show-trace test-results/**/trace.zip` and daemon logs in `test-results/daemon/`. `E2E_KEEP=1` leaves the daemon running and prints its home and stop command.

## Screenshots

- `docs/images/` comes from `npm run screenshots` (`scripts/screenshots.ts`, dev-only); never hand-edit the PNGs. Paseo-owned locators live in `SEL` (`scripts/lib/paseo-ui.ts`), shared with E2E. Use the `update-screenshots` skill (`.claude/skills/`) when Paseo's UI changes. The README's **Write your own** example must match `REVIEW_PANEL_MD` (`scripts/lib/paseo-daemon.ts`, the screenshot seed); `scripts/lib/readme-example.test.ts` checks it.

## Dependencies

- When bumping `@getpaseo/plugin`, match the new SDK's declarations for `@types/react`, `react`, `react-native`, and `zod`, and update `requirements.paseo` in `paseo-plugin.json` and `Requires Paseo X+` in `README.md` `## Install`. `paseo-sdk.test.ts` enforces this.
- Keep `oxfmt` pinned to upstream Paseo's version. Drop the `tinypool` override once that oxfmt depends on tinypool 2.1.2+ (earlier versions have critical advisories). Keep the `i18next` → `typescript: "$typescript"` override: without it npm 10 (Node 22) wants a nested TypeScript 6 that npm 11+ prunes from the lockfile, so `npm ci` fails on Node 22.

## Commits

- [Conventional Commits](https://www.conventionalcommits.org/) with standard types (`feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `build`, `ci`, `perf`, `style`, `revert`) and optional scope. Subjects concise, imperative, lowercase, no trailing period; breaking changes use `!` plus a `BREAKING CHANGE:` footer.

## Command flow

- Command files belong to the **daemon host**, under `~/.config/paseo-commands/`. The client gets full snapshots through `commands.watch` and writes through RPCs. Keep wire schemas in `shared/commands.ts`; agent registration, settings, and the composer picker share one `CommandStore` subscription (`client/command-store.ts`).
- `shared/reserved.ts` mirrors Paseo's built-in commands (`exit`, `quit`, `q`, `clear`, `new`): plugins cannot read them at runtime, and Paseo silently drops conflicting plugin commands.
- Existing agents run commands via `client/register.ts`, fetch the latest file via `commands.get`, and steer the current turn (serialized per agent). Keep last-good command names registered while the store is stale or unreadable so typed `/cmd` still hits `onSubmit` and fails cleanly instead of sending plain text.
- New-agent and new-workspace composers cannot intercept submit: `client/composer-item.tsx` expands synchronously from the watched snapshot (no `commands.get` round-trip, avoiding typing/draft races) into the composer for the user to send. **Expand /name** handles typed commands there.
- Both execution paths use `shared/template.ts`: check for shell blocks (`` !`cmd` ``) in the template before substituting user arguments. `$ARGUMENTS` and positional `$N` are replaced in one `replaceAll` pass with a replacer callback, so argument text is never re-scanned and `$&`/`$$` stay literal. Tokenizing and the highest-`$N`-takes-the-rest join follow OpenCode's `parseArguments`/`evaluateTemplate` exactly.

## Command picker

`client/command-picker-modal.tsx` (UI), `client/picker.ts` (pure filter/parse/highlight, `PICKER_ACTION`), `client/composer-item.tsx` (`openPicker`).

- The **Commands** toolbar `Action` (not a `Select`), the `Mod+Alt+/` keybinding, and a Command Center item all share `openPicker`. **Insert slash command** (`picker.open`) is a global action with no `run` registered in `index.client.tsx`; its `paseo/composer` handler is enabled whenever the store is ready (even with no runnable commands) and returns `{ handled: false }` from an obsolete scope.
- Keep the **Commands** button rendered in every composer: Paseo's `PluginToolbarSlot` only activates composer items while the slot's measured width is non-zero, so a modal-only item never receives the action.
- Accepted limitations, not bugs: under 600px there is no toolbar slot and composer items mount only while the composer's settings sheet is open, so only the sheet's **Commands** button reaches the picker (and **Manage commands** leaves the sheet open over Settings). Paseo shows no plugin Command Center items on New workspace. Native iOS/Android are unverified.
- Stale composer: on web Paseo publishes typed text after the next paint (`rAF` then `setTimeout`), so `afterTypingPublishes` adopts the composer only after that. Later picks insert nothing (warning toast) unless `unchangedSince` holds; the modal then stays open and rebases onto the current composer. Drafts require the identical snapshot (Paseo replaces it on any prompt, agent-settings, or catalog name/description change); agent composers treat only prompt edits as changes.
- `parsePickerQuery` reads the search as a filter or `/name arguments`; arguments-mode picks call `expand` with the typed arguments (even empty) instead of the message.
- Accessibility: the highlight is announced through a `role="status"` live region that mounts empty and fills shortly after (`announceForAccessibility` on iOS), not `aria-selected`. With no runnable commands the picker shows only a message and **Manage commands**; otherwise **Manage commands** is a pinned footer, dropped when there isn't room for a result row plus the footer. On web, initial focus goes to the search field when commands exist, **Manage commands** on a fresh empty open, and the message (never a button, so Enter/Space can't activate it) if commands disappear while open.
- **Manage commands** calls `client.openSettings("commands")` and closes the picker without refocusing the composer (that would reopen an agent's tab); if it throws, show a toast and keep the picker open.
- The modal's labels (search field, rows, `Add arguments to /name`, `Manage commands`), helper line, and status text are E2E locators.

## Server store and watcher

- Keep revision checks and disk writes together in `server/store.ts`'s `serialize()` mutation queue. Keep reads (`scan`, `get`) and `onMutated` watcher refreshes outside it: reads retry via `readAfterMutations` when a mutation overlaps, and refreshing inside the queue would deadlock.
- Refresh the watcher even after a failed mutation: a rename can publish the destination and then fail to unlink the source, leaving both files visible.
- `server/watch.ts` deduplicates `commands` snapshots by `(fileName, revision)`, so `revision` must change whenever any `Command` field changes. Keep the fallback poll alongside `fs.watch` to catch symlink-target edits and folder replacement.
- An in-place save atomically replaces the resolved symlink target; deleting unlinks only the directory entry. Exclusive creates and regular renames stage to a hidden `.paseo-*.tmp` file and publish with `fs.link` so existing files are never clobbered.
- `server/frontmatter.ts` is hand-written to preserve unknown frontmatter, comments, BOM, and CRLF. Only simple single-line root `description` entries are editable (`descriptionEditable`); leave complex, multi-line, or duplicate headers read-only rather than rewriting them.
