# Paseo slash commands

`index.server.ts` serves the **daemon user's** `~/.config/paseo-commands/`. `index.client.tsx`
shares one `CommandStore` across the registrar, picker, preset pill, and Settings. `commands.watch`
sends full snapshots. Define RPC schemas in `shared/commands.ts`.

## Local checks and packaging

- After `npm ci`: `npm test`, `npm run typecheck`, `npm run format:check`, `npm run lint`,
  `npm run knip`. Format with `npm run format` (`oxfmt`). One suite:
  `npm test -- server/store.test.ts`. Vitest doesn't type-check tests.
- Plugin and unit tests run on Linux, macOS, and Windows in CI and must run on Node 22.16
  (Paseo's minimum); `scripts/` harness tests are skipped on `win32` (matching the Linux/macOS-only
  E2E and screenshot harnesses). UI tests mock hooks and inspect element trees without a DOM. In
  `scripts/` and `e2e/` use erasable TS, `import type` and explicit `.ts` relative imports. Only
  `scripts/screenshots.ts` gets a separate DOM typecheck.
- `npm ci`, `paseo plugin install .` once, then `paseo plugin reload slash-commands` after code
  or dependency changes. Directory installs (and screenshots) skip the manifest `build` and use the
  checkout's `node_modules/`. The daemon bundles source and watches command Markdown. E2E commits
  the packed plugin plus `package-lock.json` to a throwaway Git repo and installs its `file://` URL,
  so Paseo runs `npm ci --omit=dev` from an isolated home (needs registry access).
  `packaging.test.ts` checks `npm pack --dry-run --json` against runtime files, manifest assets,
  test exclusions, `OVERVIEW.md` listing rules, and Hermes-unsafe regex/`instanceof` usage.
- Even for type imports: no Node/server in `client/`, no React/client in `server/`, only
  runtime-neutral code in `shared/`. No ES `class`, `instanceof` on custom error types, regex
  lookbehind, `\p{…}`, `RegExp(...)`, or DOM/Node globals in `client/`, `shared/` or
  `index.client.tsx`. Lint, `tsconfig.{client,shared}.json`, and `packaging.test.ts` enforce these
  rules. Use Paseo's
  [host modules](https://github.com/getpaseo/paseo/blob/v0.21.3/public-docs/plugins/reference.md#runtime-modules)
  or declare exact runtime `dependencies` installed by the `paseo-plugin.json` build step. The only
  one is `yaml`, imported by `server/` alone (`!yaml` in the server lint group).
- SDK bumps: `paseo-sdk.test.ts` checks the manifest minimum, README install version, SDK ranges
  for React, React Native, React types and Zod, and that documented Node minimums match CI.
  CI checks dependency compatibility with `npm ci --engine-strict`. Check `@getpaseo/cli`'s `engines.node`
  when bumping Paseo. Keep the `i18next` TypeScript override for npm 10. Keep lint/Knip exceptions
  narrow and documented.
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

- Linux/macOS, Node 24.3+ or 26+, `npx playwright install chromium`, `paseo` on PATH or `PASEO_BIN`.
  Match `requirements.paseo` for PR CI; weekly E2E runs against latest.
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
- Keep last-good names registered through outages so submissions fail visibly. In `client/command-store.ts`
  arm timers before notifying listeners (they may dispose). After losing `ready`, escalate a stalled
  reconnect after 5 s even mid-retry. Settings also needs `useHosts()` for silent reattachments.
- Picker and Expand use the watched template synchronously to avoid overwriting newer typing.
  Explicit picker arguments (even empty) bypass `expandPrompt` so a leading `/name` stays literal.
  In `shared/template.ts` reject shell blocks **before** one callback replacement pass for both
  `$ARGUMENTS` and `$N`. The highest `$N` takes the rest; never rescan arguments.
- In `client/composer-item.tsx`, compare prompt text within the active scope after
  `afterTypingPublishes`; non-prompt state changes can replace composer handles, so never use handle
  equality to reject a pick or establish continued ownership. A stale pick preserves the prompt and
  keeps the picker open against the latest snapshot.
- Keep **Commands** visible for an empty ready catalog: zero-width slots lose the shortcut handler.
  Refocusing after **Manage commands** reopens the agent tab. Mount live regions empty and wait
  `DIALOG_EXIT_MS` before returning focus from Settings modals.

## Presets

- Drafts apply presets before insertion. Lock by host + composer context, not mounted item (toolbar
  and compact sheet can coexist). Recheck scope, prompt and command revision before each step and insert.
- Running agents apply only via **Apply preset**. Lock by host + agent in the pill factory:
  the popover can unmount mid-apply. Track mounted pill/popover counts separately from live SDK reads
  (`client.composers({ agentId })[0]`; never select by focus): Apply requires both a mounted owner
  and a live handle invoking the same command revision (argument edits are fine). Post-send warnings
  use `onPresetSent` and read live settings from `client.composers({ agentId })[0]` (falling back to
  submitted settings), not the pill's last render (Enter can beat it). `emit` must never throw after
  a successful send.
- `client/agent-catalog.ts` shares the agent `cwd` catalog cache between the pill and existing-agent
  expansions by weakly mapping exact same-host handles to `{ hostId, agentId }`. Matched expansions
  reuse pending or fresh `cwd` reads and warn if the directory or catalog cannot be read (never
  retrying against host defaults); unmatched handles fall back to host defaults without populating
  the agent cache. Failed directory reads stop explicit Apply. Drafts and Settings still use host
  defaults. In `client/preset.ts` bound reads, dispose host clients and wait only for the requested
  provider via `snapshot()`.
- **Fill from agent profiles** (`client/settings/profiles.ts`) calls `config.get()` only on the
  first press, cached per `useCatalog` host client. It returns the whole daemon config, provider
  env and keys included: map `agentProfiles` in the same `.then`, and never keep, log or show the
  rest or a raw error. Fills pass `replace: true` and an Undo note.
- Validate IDs against that catalog first: setters can accept unknown IDs or silently fall back.
  Await provider → model → mode → thinking, skipping matches (even resetting the same provider
  resets the model). Re-read `composer.agent` and verify earlier fields after each setter.
  Never time out setters or roll back partial changes.

## Command files

- In `server/store.ts` serialize revision checks with writes. Retry overlapping reads. Refresh
  outside the queue to avoid deadlock, even on failure: a rename may publish before unlink fails.
- In-place saves atomically replace the resolved symlink target; delete unlinks only the entry.
  Create and rename must never overwrite: publish staged files with `fs.link`, links with `fs.symlink`.
- `server/watch.ts` compares `(fileName, revision)`; every command change must affect that pair.
  Revisions hash raw bytes and resolved link targets. Keep polling alongside `fs.watch` for
  symlink-target edits and replaced directories.
- `server/frontmatter.ts` reads with `yaml`'s `parseDocument` (`uniqueKeys: false`); parse and
  write share one `readHeader`. States: `editable`, `readOnly` (valid but unsafe: indented root,
  root props, markers, row-leading BOMs, merge or non-scalar keys) and `malformed` (any document
  error or a plain scalar like `description:foo` for a known key). Never repair malformed YAML
  or let it authorize edits or presets: malformed headers yield no fields. Use physical ranges
  up to `valueEnd`, never `toJS()`.
- The writer replaces only single rows: a plain column-zero key whose value is empty, a plain or
  quoted scalar, or (for `argument-hint`) a one-line flow list without anchors, aliases or tagged
  collections. It preserves unknown keys, comments, BOM and CRLF. One unsafe preset field locks the
  whole preset. On save, omitted `preset` preserves its bytes, `null` removes it and an object replaces
  it. In Settings, use `undefined` for “Don't change” — `default` can be a real ID.
- `paseo-pinned` is in `KNOWN_KEYS` but is not a preset key: keep it out of `PRESET_*` and the
  preset lock. Pinned only by one untagged, unanchored boolean `true`. `setPinnedInFile` writes the
  literal row `paseo-pinned: true` (never `keyEdit`, which JSON-quotes), removes the row to unpin,
  and keeps every byte after the closing fence verbatim (no `normalizeTemplate`); it shares
  `headerRows`/`editRows` with `writeCommandFile`. `commands.set-pinned` reuses the in-place save
  transaction (`sourceChecks` + `replaceInPlace`) and returns the current revision for a no-op.
  RPC names must match the SDK's `^[a-z][a-z0-9._-]*$`.
- `server/store.ts` caches `ParsedFile` (warnings included) by revision per store. Only a scan
  accepted by `readAfterMutations` and started since the last `releaseCaches` (the watcher's
  `onIdle`) publishes its fresh map; standalone reads use it without growing it. Copy warnings and
  preset values/errors out of the cache.
