# Contributing

Thanks for helping improve Paseo Slash Commands! For coding invariants, bundle boundaries, and
deeper implementation notes, see [AGENTS.md](AGENTS.md).

## Run local checks

Use Node.js 22.16+, 24.3+, or 26+.

On Windows, `npm test` creates symbolic links. Use an account with permission to create them
or enable Windows Developer Mode.

Install dependencies and run the checks from the repository root:

```sh
npm ci
npm test
npm run typecheck
npm run format:check
npm run lint
npm run knip
```

Run `npm run format` to fix formatting.

## Try local changes in Paseo

Run `npm ci`, then `paseo plugin install .` once from the repository root. A directory install
skips the manifest's `build` step and uses your local `node_modules/` for the runtime dependency
(`yaml`), so run `npm ci` again after dependency changes. After each code change, run
`paseo plugin reload slash-commands`.

## Run browser tests and capture screenshots

Both tasks require Linux or macOS, Node.js 24.3+ or 26+, and [Paseo](README.md#install). Put
`paseo` on your `PATH` or set `PASEO_BIN` to the executable path. Install Chromium once with
`npx playwright install chromium`.

- `npm run test:e2e` starts a temporary daemon with a mock provider. No credentials are needed.
  It installs the packed plugin (plus `package-lock.json`) as a local Git source, so Paseo runs
  the manifest build (`npm ci --omit=dev`) in a fresh, isolated home with an empty npm cache, so
  every run needs registry access.
- `npm run screenshots` updates `docs/images/` and `docs/listing/`. To capture a single image, run
  `npm run screenshots -- --only <name>`. It installs your checkout as a directory, so run `npm ci`
  first.

The `autocomplete` and `listing-run` screenshots share one short Claude Haiku turn using your
Claude Code login, `CLAUDE_CODE_OAUTH_TOKEN`, or `ANTHROPIC_API_KEY`. To skip both, run
`npm run screenshots -- --skip-agent`.

The `editor` and `listing-write` screenshots need the Claude CLI to show Opus 5.5, but don't
require a login.

## Pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/).
- Fill in [.github/PULL_REQUEST_TEMPLATE.md](.github/PULL_REQUEST_TEMPLATE.md) when opening a PR.
- Keep user-facing docs in [README.md](README.md) and [OVERVIEW.md](OVERVIEW.md) in sync, and
  update screenshots for visible UI changes.
