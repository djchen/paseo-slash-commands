# Paseo Slash Commands

Stop retyping the same prompts. This [Paseo](https://paseo.sh) plugin saves your go-to prompts as
Markdown files you run as composer slash commands:

```text
/review-change the last commit
```

Paseo expands the template and sends it as your message, so commands work with any provider Paseo
runs (Claude Code, Codex, OpenCode, …). Write a command once and use it from every agent, instead of
keeping a copy in each provider's commands folder.

![Autocomplete listing /ponytail-review and /review-change, tagged Slash Commands, alongside Claude Code skills](docs/images/autocomplete.png)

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

1. Open **Settings → Plugins → Slash Commands** and click **Add example commands** to add
   `/ponytail-review` and `/ponytail-audit` (existing files aren't overwritten).
2. Open an agent and type `/ponytail` to see them in autocomplete.
3. Send `/ponytail-review the last commit` to run it.

## Write your own

Click **New command** in Settings, or add a `.md` file to `~/.config/paseo-commands/` on the daemon
host. The file name becomes the command name, e.g. `review-change.md`:

```markdown
---
description: Review a change for bugs
---
Review $ARGUMENTS for bugs and suggest the smallest fix for each finding.
```

Running `/review-change the last commit` sends:

> Review the last commit for bugs and suggest the smallest fix for each finding.

![Settings editor for /review-change with name, description, and template fields](docs/images/editor.png)

Rules:

- **`$ARGUMENTS`** is replaced by whatever you type after the command. Without it, your text is
  appended after a blank line.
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
  closed agents resume. Commands don't run when the composer has attachments. Turn on
  **Show command picker in existing agents** in Settings to keep the **Commands** picker available
  here too (picking a command expands the template into the prompt so you can review, edit, or keep
  attachments before sending).
- **New agents and workspaces:** Pressing Enter sends `/name ...` as plain text. Use the toolbar's
  **Commands** picker (existing draft text becomes the arguments) or **Expand /name** after typing
  a command to expand it into the prompt before sending.

Where the toolbar shows **Commands**, press **Mod+Alt+/** (⌘⌥/ on macOS, Ctrl+Alt+/ elsewhere)
to open the searchable picker. This works in drafts and New workspace, and in existing agents when
**Show command picker in existing agents** is on. You can also choose **Insert slash command** from
the Command Center where available. Rebind or unassign the shortcut in **Settings → Shortcuts**.

![Commands picker in a new-workspace composer, with "the last commit" as draft text](docs/images/new-agent-picker.png)

## Manage in Settings

**Settings → Plugins → Slash Commands** lets you turn on **Show command picker in existing agents**
(saved per host), lists and searches your commands, flags invalid files and warnings, and lets you
create, edit, duplicate, rename, and delete them on disk. Single-line `description` fields can be
edited in Settings; edit the Markdown file directly to change other header fields or multi-line
descriptions (they're preserved on save).

![Slash Commands settings page with the picker toggle and three commands](docs/images/settings.png)

**Check conflicts** reports when a command hides a provider's built-in command or skill (yours
wins). It queries one open agent per enabled provider, so open an agent for each provider you want
checked.

## Coming from OpenCode?

Files are based on the [OpenCode command format](https://opencode.ai/docs/commands/), so many
commands work as-is. Copy them into `~/.config/paseo-commands/`, or symlink them to share one file
between both tools.

Differences:

- Only the prompt and `description` are used; `agent`, `model`, `subtask`, and other header fields
  are ignored (and preserved on save).
- Positional placeholders (`$1`) and `@file` references are sent as plain text.
- Commands containing shell blocks (`` !`cmd` ``) refuse to run.
- Only `~/.config/paseo-commands/` is read, not `.opencode/commands/` or `opencode.json`.

## Known limits

- **Picker shortcut:** The shortcut is unavailable in compact or narrow composers (for running
  agents, about 800px wide or narrower) or when **Commands** moves into toolbar overflow. In
  toolbar overflow, the Command Center may still list **Insert slash command**, but choosing it
  does nothing; use **Commands** from the overflow menu instead. If two composers are active, the
  shortcut may target a different composer than the one you last focused; a command inserted
  there uses that composer's draft as its arguments. Each composer's **Commands** button always
  inserts into its own composer. New workspace does not
  list **Insert slash command** in the Command Center.
- **Picker cancelled by changes:** If the prompt changes while the searchable picker is open,
  choosing a command does nothing and a toast asks you to reopen the picker. Your draft is kept as
  is. In drafts and New workspace, other composer changes cancel the pick too, such as a different
  model or mode, or a command being added, removed, renamed, or given a new description. Edits to
  a command's prompt alone don't cancel it; the latest prompt is used.
- **Input cleared on failure:** In existing agents, Paseo clears the composer before running a
  slash command. If it fails, a toast explains why, and the typed text isn't restored.
- **Prompts starting with `/`:** If a template starts with `/name` or `$ARGUMENTS`, the expanded
  prompt can itself be read as a slash command: by Paseo when sent from the composer, or by the
  agent's provider (e.g. Claude Code, Codex, OpenCode) in any case. Start templates with plain text
  to avoid this.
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
- Template expansion follows OpenCode's `evaluateTemplate()`
  ([anomalyco/opencode](https://github.com/anomalyco/opencode), MIT License).

## License

[Apache-2.0](LICENSE)
