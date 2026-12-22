# Paseo slash commands

`index.server.ts` serves the **daemon user's** `~/.config/paseo-commands/`. `index.client.tsx`
shares one `CommandStore` across the registrar, picker, preset pill, and Settings. `commands.watch`
sends full snapshots. Define RPC schemas in `shared/commands.ts`.

Rules that live in one file are in that file's header comment: read it before editing
`server/store.ts`, `server/watch.ts`, `server/frontmatter.ts`, `shared/template.ts`,
`client/command-store.ts`, `client/composer-item.tsx`, `client/preset.ts` or
`client/preset-notice-pill.tsx`. This file keeps the rules that span files.

## Local checks and packaging

- After `npm ci`: `npm test`, `npm run typecheck`, `npm run format:check`, `npm run lint`,
  `npm run knip`. Format with `npm run format` (`oxfmt`). One suite:
  `npm test -- server/store.test.ts`. `npm test` doesn't type-check, so run `npm run typecheck`
  after editing tests too.
- Plugin and unit tests run on Linux, macOS, and Windows in CI, on the Node minimums listed in
  [CONTRIBUTING.md](CONTRIBUTING.md); the lowest is Paseo's own minimum. `paseo-sdk.test.ts` keeps
  them in sync with CI. `scripts/` harness tests are skipped on `win32` (matching the
  Linux/macOS-only E2E and screenshot harnesses). UI tests mock hooks and inspect element trees
  without a DOM. `scripts/` runs directly under Node's type stripping and `e2e/` imports from it,
  so both (and any `shared/` module they import) need explicit `.ts` relative imports;
  `tsconfig.json` already enforces erasable syntax and `import type` repo-wide. Only
  `scripts/screenshots.ts` gets a separate DOM typecheck.
- `npm ci`, `paseo plugin install .` once, then `paseo plugin reload slash-commands` after code
  or dependency changes. Directory installs (and screenshots) skip the manifest `build` and use the
  checkout's `node_modules/`. The daemon bundles source and watches command Markdown. E2E commits
  the packed plugin plus `package-lock.json` to a throwaway Git repo and installs its `file://` URL,
  so Paseo runs `npm ci --omit=dev` from an isolated home (needs registry access).
  `packaging.test.ts` checks `npm pack --dry-run --json` against runtime files, manifest assets,
  test exclusions and `OVERVIEW.md` listing rules.
- Even for type imports: no Node/server in `client/`, no React/client in `server/`, only
  runtime-neutral code in `shared/`. No DOM/Node globals in `client/`, `shared/` or
  `index.client.tsx`. Lint, `tsconfig.{client,shared}.json`, and `packaging.test.ts` enforce these
  rules. Paseo builds client code with esbuild (`es2020`) and the app runs it on Hermes V1, so
  classes, custom errors and ES2018 regex are fine; revisit if `requirements.paseo` drops below
  0.21.3 or `requirements.app` is added. Use Paseo's
  [host modules](https://github.com/getpaseo/paseo/blob/v0.21.3/public-docs/plugins/reference.md#runtime-modules)
  (the docs for the `requirements.paseo` minimum) or declare exact runtime `dependencies` installed
  by the `paseo-plugin.json` build step. The only one is `yaml`, imported by `server/` alone
  (`!yaml` in the server lint group).
- Paseo compiles client bundles at runtime on Hermes V1, which doesn't give loops per-iteration
  bindings ([getpaseo/paseo#13536](https://github.com/getpaseo/paseo/issues/13536)). In `client/`,
  `shared/` and `index.client.tsx`, a closure (or a class's instance field initializer) created in
  a loop must not read a `let`/`const` declared in that loop's header or body: it would see the
  last iteration's value. Non-async, non-generator callbacks passed as the first argument of eager
  array methods (`map`, `some`, …, matched by name) are fine; otherwise loop with `forEach`/`map`.
  No async generators or `for await` either. `packaging.test.ts` enforces this with a scope-aware
  check. Drop the rule once `requirements.paseo` requires a release with
  [getpaseo/paseo#13553](https://github.com/getpaseo/paseo/pull/13553).
- Don't define classes in a loop in `client/`, `shared/` or `index.client.tsx`: lowering fields,
  private members and static blocks, esbuild shares helper variables across iterations, so earlier
  classes read later ones' data or throw, on any engine. Define them outside the loop, or loop
  with `forEach`/`map`. This isn't the Hermes rule above: keep it, and its check in
  `packaging.test.ts`, when that rule goes.
- SDK bumps: `paseo-sdk.test.ts` checks the manifest minimum, the Paseo version in `README.md`,
  `OVERVIEW.md` and the host-modules link above, and SDK ranges for React, React Native, React
  types and Zod. CI checks dependency compatibility with `npm ci --engine-strict`. Check
  `@getpaseo/cli`'s `engines.node` when bumping Paseo. The `i18next` → `typescript: "$typescript"`
  override keeps npm 10 (Node 22) and npm 11+ agreeing on the lockfile despite i18next's optional
  `typescript ^5 || ^6` peer; drop it once Node 22 leaves CI, or i18next accepts TypeScript 7 or
  leaves the dependency tree. Keep lint/Knip exceptions narrow and documented.
- `OVERVIEW.md` is the registry listing, written to help someone decide whether to install the
  plugin. Update it when `README.md` changes what the plugin does, its setup or requirements, its
  data access or its limitations, not for finer UI details (individual buttons, menus, previews).
  Follow Paseo's [listing rules](https://paseo.sh/docs/plugins/publishing#your-listing-page):
  plain factual prose in sentence case covering, in order, what it does, how it works, setup,
  then capabilities, data access and limitations; no marketing, changelogs or implementation
  details; no install commands (`paseo plugin add`, `npm install`, `npm i`); absolute links only.
- Use Conventional Commits and fill in [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md)
  even when supplying the PR body on the command line.

## Browser tests and screenshots

- Linux/macOS, the browser-test Node versions in [CONTRIBUTING.md](CONTRIBUTING.md),
  `npx playwright install chromium`, `paseo` on PATH or `PASEO_BIN`. Match `requirements.paseo`
  for PR CI; weekly E2E runs against latest.
- Use `npm run test:e2e` or `npm run test:e2e -- e2e/composer.e2e.ts`. The wrapper supplies
  `PASEO_E2E_STATE`; `--list` skips daemon startup. Restart `npm run test:e2e:ui` after plugin
  edits: it packs only at startup. Failure logs: `test-results/daemon/`.
- Use `*.e2e.ts` and `e2e/fixtures.ts`'s mock `agent`. Keep one worker and the daemon's environment
  allowlist. Only command files reset between tests; assert relative counts for agents and logs.
- Check `e2e/` before changing labels, helper text or announcements. Paseo-owned selectors live in
  `SEL` in `scripts/lib/paseo-ui.ts`. The `reserved names` test in `e2e/settings.e2e.ts` compares
  `shared/reserved.ts` with Paseo's web bundle; built-in collisions silently drop commands.
- For README and registry images follow [update-screenshots](.agents/skills/update-screenshots/SKILL.md).
  `npm run screenshots -- --skip-agent` skips the real Claude turn, `autocomplete` and `listing-run`.

## Sending vs. expanding

- Only existing agents intercept typed `/cmd`. `client/register.ts` serializes per agent, reads
  `commands.get` at submit and sends with current settings regardless of presets. Never time out
  or retry a send: the daemon may already have accepted it.
- Keep last-good names registered through outages so submissions fail visibly
  (`client/command-store.ts` feeds `client/register.ts`). Settings also needs `useHosts()` for
  silent reattachments.
- Picker and Expand use the watched template synchronously to avoid overwriting newer typing.
  Explicit picker arguments (even empty) bypass `expandPrompt` so a leading `/name` stays literal.
- Mount live regions empty and wait `DIALOG_EXIT_MS` before returning focus from Settings modals.

## Presets

- Drafts apply presets before insertion (`client/composer-item.tsx`). Running agents apply only via
  **Apply preset** (`client/preset-notice-pill.tsx`). Both go through `applyPreset` in
  `client/preset.ts`. Post-send warnings use `onPresetSent`; `emit` must never throw after a
  successful send.
- `client/agent-catalog.ts` shares the agent `cwd` catalog cache between the pill and existing-agent
  expansions by weakly mapping exact same-host handles to `{ hostId, agentId }`. Matched expansions
  reuse pending or fresh `cwd` reads and warn if the directory or catalog cannot be read (never
  retrying against host defaults); unmatched handles fall back to host defaults without populating
  the agent cache. Failed directory reads stop explicit Apply. Drafts and Settings still use host
  defaults.
- **Fill from agent profiles** (`client/settings/profiles.ts`) calls `config.get()` only on the
  first press, cached per `useCatalog` host client. It returns the whole daemon config, provider
  env and keys included: map `agentProfiles` in the same `.then`, and never keep, log or show the
  rest or a raw error. Fills pass `replace: true` and an Undo note.
- In Settings, a preset field's "Don't change" is `undefined`, never a sentinel string: `default`
  can be a real ID (see `PresetDraft` in `client/settings/preset-model.ts`).

## Command files

- Create and rename must never overwrite. In-place saves replace the resolved symlink target;
  delete unlinks only the entry.
- Every command change must change its `(fileName, revision)` pair: `server/watch.ts` detects
  changes by it and `server/store.ts` computes it.
- Never repair malformed YAML or let it authorize edits or presets: malformed headers yield no
  fields. One unsafe preset field locks the whole preset. `paseo-pinned` is not a preset key.
