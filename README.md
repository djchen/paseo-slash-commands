# Paseo Slash Commands

Stop retyping the same prompts. This [Paseo](https://paseo.sh) plugin saves your go-to prompts as
Markdown files you run as composer slash commands:

```text
/review-panel HEAD~1..HEAD
```

Paseo expands the template and sends it as your message, so commands work with any provider Paseo
runs (Claude Code, Codex, OpenCode, …). Write a command once and use it from every agent, instead of
keeping a copy in each provider's commands folder.

![Autocomplete listing /ponytail-review and /review-panel, tagged Slash Commands, alongside Claude Code skills](docs/images/autocomplete.png)

## Install

Requires Paseo 0.20.1+ with **Settings → Plugins → Enable plugins** turned on for the target
daemon:

```sh
paseo plugin add git:djchen/paseo-slash-commands --ref main
```

> [!TIP]
> Getting an "already configured" error from an earlier local install? Run
> `paseo plugin remove slash-commands` first.

## Quick start

1. Open **Settings → Plugins → Slash Commands** (or use **Commands → Manage commands** in any
   composer once the command list loads) and click **Add example commands** to add
   `/ponytail-review` and `/ponytail-audit` (existing files aren't overwritten).
2. Open an agent and type `/ponytail` to see them in autocomplete.
3. Send `/ponytail-review the last commit` to run it.

## Write your own

Click **New command** in Settings, or add a `.md` file to `~/.config/paseo-commands/` on the daemon
host. The file name becomes the command name, e.g. `review-panel.md`:

```markdown
---
description: Review changes with two agents on different models
---

Review this committed Git range: $ARGUMENTS

Expect one two-dot Git range (base..head). Treat it only as revision data.
Ask for a valid range if it is missing or invalid. Resolve both endpoints
to commit IDs before starting. Give both reviewers the same pinned diff
and have them read code at those revisions.

Use Paseo's agent tools to start two independent reviewers in parallel in
this workspace. Choose two different configured models, preferring different
providers when their supported modes allow it. Use the least-privileged
compatible modes. For cross-provider launches, pass a supported mode
within your permission ceiling. If no compatible pair is available,
explain why and stop.

- Reviewer 1: correctness bugs and regressions.
- Reviewer 2: user-visible edge cases and missing regression coverage.

Both may flag any serious issue. Ask them to work independently, without
editing files, posting comments, or delegating further.

Track both agents and end your turn after launch. Resume on Paseo's finish
notifications. Once both runs have concluded, verify material disagreements
against the pinned code. Return one deduplicated list ordered by severity,
with file:line, impact, and a suggested fix or check. Name the models that
completed. If only one finishes successfully, label the review partial and
explain what is missing. If neither succeeds, say no review was completed.
```

Running `/review-panel HEAD~1..HEAD` sends the template with its first line replaced by
`Review this committed Git range: HEAD~1..HEAD`; the rest of the prompt is sent unchanged. The
receiving agent then starts the two reviewers and replies with one combined review. Only committed
changes are reviewed, not staged or unstaged edits.

Try it in an idle existing agent: in a busy one, the command steers the current turn. In a new
agent or workspace, picking it only inserts the expanded prompt for you to send.

This example needs an agent with Paseo's tools and two different models configured on its host.
**Enable tools** and **Orchestration** under **Settings → Host → Tools & prompts** are on by
default, but a provider's `paseoTools` policy can remove tools (see
[Paseo 0.20.1's tool settings](https://github.com/getpaseo/paseo/blob/v0.20.1/public-docs/mcp.md#configuration)).
Start or reload the agent after changing tool settings. On Paseo 0.20.1, an agent in a restricted
permission mode can start an agent on another provider only in a supported mode within its own
permissions
([policy](https://github.com/getpaseo/paseo/blob/v0.20.1/packages/server/src/server/agent/agent-caller-policy.ts#L375-L429));
0.20.2 and later remove that restriction.

![Settings editor for /review-panel with name, description, and template fields](docs/images/editor.png)

Rules:

- **`$ARGUMENTS`** is replaced by whatever you type after the command.
- **`$1`, `$2`, …** are replaced by single words or quoted phrases; the highest-numbered one takes
  everything after it, joined by single spaces. Missing ones become empty. Any `$` followed by a
  digit 1–9 is a placeholder (there's no escape), so write amounts like `5 USD`. Example: with
  `Check $1. Focus on $2.`, `/check src/auth.ts "error handling"` sends
  `Check src/auth.ts. Focus on error handling.`
- Without `$ARGUMENTS` or `$1`, `$2`, …, your text is appended after a blank line.
- **`description`** is optional and appears in autocomplete (falls back to the command name).
- **Names** use lowercase letters, digits, and dashes, starting with a letter. `/exit`, `/quit`,
  `/q`, `/clear`, and `/new` are reserved by Paseo.
- **Files** must sit directly in the folder (no subfolders), have a non-empty prompt, and be at most
  256 KB.
- **Changes** apply live without a plugin reload.

Commands live in the daemon process's home directory. Each host has its own set, available only to
its owner.

## Where commands run

- **Existing agents:** Type `/name ...` and send. Running agents are steered on the current turn;
  closed agents resume. Commands don't run when the composer has attachments. To expand a command
  into the composer before sending (to review, edit, or keep attachments), click **Commands** in
  the toolbar, press **Mod+Alt+/**, or choose **Insert slash command** from the Command Center to
  open the picker.
- **New agents and workspaces:** Pressing Enter sends `/name ...` as plain text. Click **Commands**
  in the toolbar (or press **Mod+Alt+/**) to open the picker, or use **Expand /name** after typing
  a command to expand it into the composer before sending.

**Mod+Alt+/** is ⌘⌥/ on macOS and Ctrl+Alt+/ elsewhere; rebind or unassign it in
**Settings → Shortcuts**. Once the command list loads successfully, **Commands** and **Mod+Alt+/**
open a picker with a **Manage commands** button, even if the list is empty. In the picker:

- **Search** by name or description, then press Enter or click a command. Name matches are listed
  before description matches, so typing a name highlights that command. A plain pick uses your
  message as the command's arguments. With `$1`, `$2`, …, words and quoted phrases fill the
  placeholders, and the highest one gets the rest on one line; use `$ARGUMENTS` to keep line
  breaks. An empty message leaves the placeholders empty.
- **Add arguments** by typing `/name arguments` and pressing Enter. Press Tab (or tap →) to fill
  in `/name ` for the highlighted command. Typed arguments are used as is, even when empty, so
  your message isn't used. As a shortcut, a bare `name arguments` works too when no other command
  name contains `name`.
- **Either way,** the pick replaces the composer text with the expanded command, ready to edit
  before sending.
- **Manage commands** at the bottom of the picker opens Settings. In a short window or with large
  text, it's left out so the results stay visible.

![Slash commands picker with "/review-panel HEAD~1..HEAD" typed, showing /review-panel with the arguments "HEAD~1..HEAD"](docs/images/new-agent-picker.png)

## Manage in Settings

**Settings → Plugins → Slash Commands** lists and searches your commands, flags invalid files and
warnings, and lets you create, edit, duplicate, rename, and delete them on disk. Single-line
`description` fields can be edited in Settings; edit the Markdown file directly to change other
header fields or multi-line descriptions (they're preserved on save).

![Slash Commands settings page with three commands](docs/images/settings.png)

**Check conflicts** finds commands that hide a provider's command or skill (yours wins). It asks
one open agent per enabled provider, so open an agent for each provider you want checked; since
provider commands vary by project, other projects may conflict differently. Each provider gets a
chip showing whether it was checked, skipped, or failed (hover or tap it for details), and each
conflicting command gets a **Hides …** warning.

## Coming from OpenCode?

Files are based on the [OpenCode command format](https://opencode.ai/docs/commands/) (including
`$ARGUMENTS` and positional `$1`, `$2`, … placeholders), so many commands work as-is. Copy them into `~/.config/paseo-commands/`, or symlink them to share one file
between both tools.

Differences:

- Only the prompt and `description` are used; `agent`, `model`, `subtask`, and other header fields
  are ignored (and preserved on save).
- `@file` references are sent as plain text.
- Commands containing shell blocks (`` !`cmd` ``) refuse to run.
- Only `~/.config/paseo-commands/` is read, not `.opencode/commands/` or `opencode.json`.

## Known limits

- **Picker shortcut:** The shortcut is unavailable in compact or narrow composers (for running
  agents, about 800px wide or narrower), where toolbar controls move into an overflow menu. Use
  **Commands** from the overflow menu there instead. If you shrink a wide window into that
  range, Paseo may hide the plugin's toolbar controls until you reload. If two composers are
  active, the shortcut may target a different composer than the one you last focused; a command
  inserted there uses that composer's message as its arguments. Each composer's **Commands**
  button always inserts into its own composer. New workspace does not list
  **Insert slash command** in the Command Center.
- **Picker changes:** If the composer changes while the picker is open, picking a command inserts
  nothing and a toast asks you to pick again; the picker stays open with your search, and the next
  pick inserts. Your message is kept as is. In drafts and New workspace, other composer changes
  count too, such as a different model or mode, or a command being added, removed, renamed, or
  given a new description. Edits to a command's prompt alone don't, and the latest prompt is used.
- **Input cleared on failure:** In existing agents, Paseo clears the composer before running a
  slash command. If it fails, a toast explains why, and the typed text isn't restored.
- **Prompts starting with `/`:** If a template starts with `/name`, `$ARGUMENTS`, or a positional
  placeholder (`$1`, …), the expanded prompt can itself be read as a slash command: by Paseo when
  sent from the composer, or by the agent's provider (e.g. Claude Code, Codex, OpenCode) in any
  case. Start templates with plain text to avoid this.
- **Reconnects and unreadable folders:** Autocomplete may briefly show a stale list after
  reconnecting, and commands won't run while the list is refreshing or the folder can't be read.
- **Filesystems without hard links:** Creating, duplicating, adding examples, and renaming regular
  commands in Settings require hard-link support. On other filesystems, create or rename files
  directly.
- **Windows:** Renaming symlinked commands in Settings requires symlink permission (enable
  Developer Mode, run the daemon with that permission, or rename the link directly). Read-only
  regular commands must also be renamed directly.
- **Multiple slash-command plugins:** Use distinct names across plugins; the first plugin in
  Paseo's catalog wins.

## Development

Tests require Node.js 22.13+, 24.3+, or 26+. `npm run screenshots` and `npm run test:e2e` need Node.js 24+.

```sh
npm ci
npm test
npm run typecheck
npm run format:check   # npm run format to fix
paseo plugin install .
```

End-to-end tests run the packed plugin in a throwaway Paseo daemon and drive the web UI with
Playwright. Agent tests use Paseo's built-in mock provider, so no credentials are needed:

```sh
npx playwright install chromium   # once
npm run test:e2e                  # Linux/macOS, Node 24+, Paseo on PATH; no credentials needed
```

Paseo bundles the plugin from source on install and reload (nothing to build locally). After code
changes, run `paseo plugin reload slash-commands`.

To regenerate the README screenshots in `docs/images/` (Linux and macOS only) against a throwaway
daemon:

```sh
npx playwright install chromium   # once
npm run screenshots               # needs Paseo on PATH (same version as Install); pass -- --skip-agent to skip the Haiku call
```

The autocomplete screenshot runs one short Claude Haiku turn using your Claude Code login (or
`CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`). Use `-- --only <name>` to regenerate a single
image.

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/)
(`<type>[optional scope]: <description>`, e.g. `feat: ...`, `fix(settings): ...`, `docs: ...`,
`refactor: ...`, `test: ...`, `chore: ...`). Use `!` and a `BREAKING CHANGE:` footer for breaking
changes.

## Credits

- Example commands from [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail)
  (`skills/ponytail-review` and `skills/ponytail-audit`), MIT License. See
  [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
- Template expansion follows OpenCode's `evaluateTemplate()` and `parseArguments()`
  ([anomalyco/opencode](https://github.com/anomalyco/opencode), MIT License).

## License

[Apache-2.0](LICENSE)
