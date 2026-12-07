# Paseo slash commands

- On install and reload, the daemon bundles `index.server.ts` and `index.client.tsx` from source with esbuild. Host-provided modules stay external; anything else must be bundled from `node_modules`. This plugin has no runtime `dependencies` and no manifest `build` step, so production code may import only host-provided modules (checked against Paseo 0.19.2):
  - Client (`index.client.tsx`, `client/`): `react`, `react/jsx-runtime`, `react-native`, `zod`, `@tanstack/react-query`, `@getpaseo/plugin`, `@getpaseo/plugin/client`, `@getpaseo/plugin/client/ui`, `@getpaseo/plugin/client/react-native`. No Node built-ins.
  - Server (`index.server.ts`, `server/`): `zod`, `@getpaseo/plugin`, `@getpaseo/plugin/server` (and `/server/provider`, `/server/usage`, `/server/acp`), and Node built-ins. No React or client SDK modules.
  - `shared/`: imported by both, so neither Node built-ins nor client- or server-only modules.
  - `yaml` in `devDependencies` is test-only (`server/frontmatter.test.ts`). A real runtime package would need `dependencies` plus a `paseo-plugin.json` `build` command (e.g. `[["npm", "ci", "--omit=dev"]]`) so `node_modules` exists before bundling.
- README screenshots in `docs/images/` come from `npm run screenshots` (`scripts/screenshots.mjs`, dev-only, may import `playwright`); don't hand-edit them. Fix selectors in the script when Paseo's UI changes (see the `update-screenshots` skill).
- For local testing, run `paseo plugin install .` from the repo root, then `paseo plugin reload slash-commands` after code changes. Edits to command Markdown are watched separately.
- When bumping `@getpaseo/plugin` in `package.json`, match the new SDK's declarations for `@types/react`, `react`, `react-native`, and `zod`, and update the minimum Paseo version in `paseo-plugin.json` (`requirements.paseo`) and `README.md` (`## Install`). `paseo-sdk.test.ts` checks this in CI.
- Run both `npm test` and `npm run typecheck`: Vitest can pass with type errors in test files. For a single suite, run `npm test -- server/store.test.ts` (uses temporary directories, needs no running daemon). UI tests (`client/settings/*.test.tsx`, `client/composer.test.ts`) run in Node without a DOM by mocking React hooks, `@getpaseo/plugin/client*`, and (for settings) `react-native`, then walking returned element trees.
- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages (`<type>[optional scope]: <description>`), with standard types (`feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `build`, `ci`, `perf`, `style`, `revert`). Keep subjects concise, imperative, and lowercase with no trailing period, and mark breaking changes with `!` (e.g., `feat!: ...`) and a `BREAKING CHANGE:` footer.

## Command flow

- Command files belong to the **daemon host**, under `~/.config/paseo-commands/`. The client gets full snapshots through `commands.watch` and writes through RPCs. Keep wire schemas in `shared/commands.ts`; agent registration, settings, and the composer picker share one `CommandStore` subscription (`client/command-store.ts`).
- `shared/reserved.ts` mirrors Paseo's built-in commands (`exit`, `quit`, `q`, `clear`, `new`): plugins cannot read them at runtime, and Paseo silently drops conflicting plugin commands.
- Existing agents run commands via `client/register.ts`, fetch the latest file via `commands.get`, and steer the current turn (serialized per agent). Keep last-good command names registered while the store is stale or unreadable so typed `/cmd` still hits `onSubmit` and fails cleanly instead of sending plain text.
- New-agent and new-workspace composers cannot intercept submit: `client/composer-item.tsx` expands synchronously from the watched snapshot (no `commands.get` round-trip, avoiding typing/draft races) into the draft for the user to send. When host setting `composer.alwaysShowPicker` (`shared/settings.ts`, registered in `index.server.ts`) is enabled, existing agent composers also show the **Commands** picker (with `value=""` and no **Expand** action) to expand templates into the composer without replacing typed `/cmd` submission.
- Both execution paths use `shared/template.ts`: check for shell blocks (`` !`cmd` ``) in the template before substituting literal user arguments (`$ARGUMENTS` via a replacer callback so `$&`/`$$` stay literal).

## Server store and watcher

- Keep revision checks and disk writes together in `server/store.ts`’s `serialize()` mutation queue. Keep reads (`scan`, `get`) and `onMutated` watcher refreshes outside the queue: reads retry via `readAfterMutations` when a mutation overlaps, and refreshing inside the queue would deadlock.
- Refresh the watcher even after a failed mutation: a rename can publish the destination and then fail to unlink the source, leaving both files visible.
- `server/watch.ts` deduplicates `commands` snapshots by `(fileName, revision)`, so `revision` must change whenever any `Command` field changes. Keep the fallback poll alongside `fs.watch` to catch symlink-target edits and folder replacement.
- An in-place save atomically replaces the resolved symlink target; deleting unlinks only the directory entry. Exclusive creates and regular renames stage to a hidden `.paseo-*.tmp` file and publish with `fs.link` so existing files are never clobbered.
- `server/frontmatter.ts` is hand-written to preserve unknown frontmatter, comments, BOM, and CRLF. Only simple single-line root `description` entries are editable (`descriptionEditable`); leave complex, multi-line, or duplicate headers read-only rather than rewriting them.
