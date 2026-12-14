# Contributing

Thanks for helping improve Paseo Slash Commands! For coding invariants, bundle boundaries, and
deeper implementation notes, see [AGENTS.md](AGENTS.md).

## Run local checks

Use Node.js 22.13+, 24.3+, or 26+. Install dependencies and run the checks from the repository root:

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

Run `paseo plugin install .` once from the repository root. After each code change, run
`paseo plugin reload slash-commands`.

## Run browser tests and capture screenshots

Both tasks require Linux or macOS, Node.js 24+, and [Paseo](README.md#install). Put `paseo` on your
`PATH` or set `PASEO_BIN` to the executable path. Install Chromium once with
`npx playwright install chromium`.

- `npm run test:e2e` starts a temporary daemon with a mock provider. No credentials are needed.
- `npm run screenshots` updates `docs/images/` and `docs/listing/`. To capture a single image, run
  `npm run screenshots -- --only <name>`.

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
