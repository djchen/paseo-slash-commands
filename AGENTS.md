# Paseo slash commands

`index.server.ts` serves the **daemon user's** `~/.config/paseo-commands/`. Define RPC schemas in
`shared/commands.ts`. `index.client.tsx` shares one `CommandStore` across the registrar, picker,
preset pill and Settings. `commands.watch` sends full snapshots.

Keep cross-file rules here and file-specific rules in source headers. Read those headers before
editing `server/store.ts`, `server/watch.ts`, `server/frontmatter.ts`, `shared/template.ts`,
`client/command-store.ts`, `client/composer-item.tsx`, `client/preset.ts` or
`client/preset-notice-pill.tsx`.

## Local checks

- After `npm ci`: `npm test`, `npm run typecheck`, `npm run format:check`, `npm run lint`,
  `npm run knip`. CI also runs `bash .github/release.test.sh`. Keep lint and Knip exceptions
  narrow and documented.
- One suite: `npm test -- server/store.test.ts`. Run `npm run typecheck` even for test edits:
  Vitest skips types and plain `tsc` misses the separate client, shared and screenshot checks.
- CI runs `npm test` on Linux, macOS and Windows. See
  [CONTRIBUTING.md](CONTRIBUTING.md#run-local-checks) for Node minimums.
  Guard POSIX-only tests with `skipIf(process.platform === "win32")`; `scripts/` suites skip Windows.
- UI tests inspect element trees without a DOM. Keep helpers in `test/` to avoid shipping them.
  Use `test/render.ts` for new client component tests; legacy Settings mocks in `test/hooks.ts`
  track hooks by call order.
- Node strips types directly. Use explicit `.ts` relative imports in `scripts/`, `e2e/` and
  shared modules they load.
- `paseo plugin install .` once, then `paseo plugin reload slash-commands` after changes.
  Directory installs and screenshots skip the manifest build; rerun `npm ci` after dependency edits.

## Bundle boundaries

- Even for types: no Node/server imports in the client, no React/client imports in the server.
  In `shared/`, import only from `./`, `zod` or `@getpaseo/plugin`.
- Client and shared code: no classes (see `.oxlintrc.json` for the esbuild issue), DOM/Node globals,
  async generators or `for await`. Client code can use React Native's `AbortController`/`AbortSignal`
  without `.any`, `.timeout` or `.reason`.
- Client and shared code: [Hermes V1 reuses loop bindings](https://github.com/getpaseo/paseo/issues/13536).
  Don't create closures in a loop, whatever they read: iterate with `forEach` or `map`, or create
  the closure before the loop. The check only allows anonymous, synchronous, non-generator
  callbacks as the first argument of eager array methods (`map`, `some`, etc.). It matches by
  method name, so avoid lazy APIs with those names. Revisit when the Paseo minimum includes
  [#13553](https://github.com/getpaseo/paseo/pull/13553).
- Use Paseo's [host modules](https://github.com/getpaseo/paseo/blob/v0.23.0/public-docs/reference/plugins.md#runtime-modules).
  Pin other runtime dependencies exactly and allow them in the relevant lint group (`yaml` is
  server-only). Update the expected dependencies in `packaging.test.ts` even for version bumps.
  `npm test -- packaging.test.ts` checks the pins, manifest build, packed files and Hermes rules.
- SDK bumps: `paseo-sdk.test.ts` checks the manifest minimum, README, OVERVIEW, the link above
  and host dependency versions. Check `@getpaseo/cli`'s Node minimum and review `buildConfig`'s
  disabled providers against the provider manifest, bundled providers and snapshot discovery.
  The `i18next` TypeScript override keeps npm 10 and 11+ lockfiles consistent. Drop it when Node 22
  leaves CI, `i18next` accepts TypeScript 7, or `i18next` leaves the dependency tree.

## Browser tests and screenshots

- Linux/macOS, [browser-test Node versions](CONTRIBUTING.md#run-browser-tests-and-capture-screenshots),
  `npx playwright install chromium`, `paseo` on PATH or `PASEO_BIN`. PRs test the manifest's
  minimum Paseo version; weekly runs test latest.
- Use `npm run test:e2e` or `npm run test:e2e -- e2e/composer.e2e.ts`. The wrapper supplies
  `PASEO_E2E_STATE`; `--list` skips daemon startup. Failure logs: `test-results/daemon/`.
- E2E installs the packed plugin plus lockfile with a fresh npm cache. Each run needs registry
  access. Restart `npm run test:e2e:ui` after edits to repack.
- Keep one worker and the daemon environment allowlist. Use `e2e/fixtures.ts`'s mock `agent` in
  `*.e2e.ts`. Only command files reset between tests; assert relative counts for agents and logs.
- Check `e2e/` before changing labels, helper text or announcements. Paseo selectors live in
  `scripts/lib/paseo-ui.ts` (`SEL`). `npm run test:e2e -- -g "reserved names"` checks
  `shared/reserved.ts` against Paseo's web bundle; collisions silently drop commands.
- When README or registry images need updating (including visible changes to captured UI), follow
  [update-screenshots](.agents/skills/update-screenshots/SKILL.md).
  `npm run screenshots -- --skip-agent` skips the real Claude turn, `autocomplete` and `listing-run`.

## Sending and expanding

- Keep names registered through outages so submissions fail visibly. Gate sends and expansions
  on `ready`. Settings also needs `useHosts()` for silent reattachments.
- Only existing agents intercept typed `/cmd`. `client/register.ts` serializes per agent, calls
  `commands.get` at submit and sends with current settings. Only the lookup can time out. Never
  retry a send or let `onPresetSent` throw: the daemon may already have accepted the message.
- Picker and Expand read the watched template synchronously to protect newer typing. Explicit
  picker arguments (even empty) bypass `expandPrompt` so a leading `/name` stays literal.

## Presets and Settings

- Use `applyPreset` in `client/preset.ts` before draft insertion and only on **Apply preset** for
  running agents.
- Compare a preset with a running agent through `PluginComposer.agent`, not a catalog read: Paseo
  fills in the default model and thinking from its own catalog for the agent's `cwd`. Null means it
  couldn't (yet); warn that it's unverified. Apply checks IDs in `useAgent()`'s `cwd` and refuses
  without one. Drafts and Settings use host defaults.
- Load profiles on the first **Fill from agent profiles** press and cache per `useCatalog`
  provider-list read; the profile picker's **Retry** reads again. `config.get()` includes provider
  keys and environment variables. Map `agentProfiles` in the same `.then` in
  `client/settings/profiles.ts`; never retain, log or display the raw config or errors. Fills use
  `replace: true` and an Undo note.
- “Don't change” is `undefined` in `PresetDraft`; `default` can be a real ID.
- Mount live regions empty. When a Settings modal closes, return focus in that commit, never on a
  timer: the user may already be typing elsewhere. `DIALOG_EXIT_MS` delays announcements only.

## Command files

- Every command change must affect `(fileName, revision)`: `server/watch.ts` compares that pair.
- Create and rename must never overwrite. In-place saves replace the resolved symlink target;
  delete unlinks only the entry.
- Malformed YAML yields no fields and locks every header edit, pinning included; keep the header
  verbatim, but allow template saves. One unsafe preset field locks the whole preset;
  `paseo-pinned` is independent of that lock.

## Docs and pull requests

- Sync [the registry listing](https://paseo.sh/docs/plugins/publishing#your-listing-page)
  `OVERVIEW.md` with README changes to capabilities, setup, requirements, data access or limitations.
  Use factual prose in sentence case: what it does, how it works, setup, then capabilities, data
  access and limitations. Use HTTPS links only. Omit install commands, marketing, changelogs,
  implementation details and fine UI details.
- Use Conventional Commits and fill in [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md)
  even from the CLI. PR title prefixes `feat`, `fix` and `docs` drive release-note labels.
- The Release workflow takes `X.Y.Z` on `main`. Keep the generated PR's hidden
  `slash-commands-release` marker or merging won't create a draft release.
