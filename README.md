# Paseo Slash Commands

Stop retyping the same prompts. This [Paseo](https://paseo.sh) plugin turns Markdown files into
composer slash commands:

```text
/review-panel HEAD~1..HEAD
```

Paseo expands the template and sends it as your message, so one command works with every provider
Paseo runs (Claude Code, Codex, OpenCode, …), with no copy in each provider's commands folder.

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

1. Open **Settings → Plugins → Slash Commands** and click **Add example commands** to add
   `/ponytail-review` and `/ponytail-audit` (existing files aren't overwritten).
2. In an agent, type `/ponytail` to see them in autocomplete.
3. Send `/ponytail-review the last commit`.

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

`/review-panel HEAD~1..HEAD` fills in the range on the first line and sends the rest unchanged. The
agent starts two reviewers and replies with one combined review of the committed changes. Run it in
an idle existing agent.

It needs Paseo's agent tools (**Settings → Host → Tools & prompts**, on by default unless a
provider's `paseoTools` policy removes them) and two different models on the host. On Paseo 0.20.1,
an agent in a restricted permission mode can start another provider's agent only in a supported
mode within its own permissions; 0.20.2 lifts this.

![Settings editor for /review-panel with name, description, and template fields](docs/images/editor.png)

### Template syntax

| Syntax          | Meaning                                                                                             |
| --------------- | --------------------------------------------------------------------------------------------------- |
| `$ARGUMENTS`    | Everything typed after the command.                                                                 |
| `$1`, `$2`, …   | Single words or quoted phrases; the highest-numbered one takes the rest. Missing ones become empty. |
| No placeholders | Your text is appended after a blank line.                                                           |
| `description`   | Optional; shown in autocomplete.                                                                    |

For example, with `Check $1. Focus on $2.`, `/check src/auth.ts "error handling"` sends
`Check src/auth.ts. Focus on error handling.` Any `$` followed by a digit 1–9 is a placeholder
(there's no escape), so write amounts like `5 USD`.

- **Names:** lowercase letters, digits, and dashes, starting with a letter. `/exit`, `/quit`, `/q`,
  `/clear`, and `/new` are reserved by Paseo.
- **Files:** directly in the folder (no subfolders), a non-empty prompt, at most 256 KB. Changes
  apply live.
- Commands belong to the daemon host's user; each host has its own set.

## Running commands

- **Existing agents:** type `/name …` and send. A busy agent is steered on its current turn; a
  closed one resumes. Commands don't run when the composer has attachments.
- **New agents and workspaces:** these composers don't run commands, so Enter sends
  `/review-panel uncommitted` as plain text. To fill in the template instead, type that command,
  click the wand icon (**Expand /review-panel**) in the composer toolbar (or pick the command in
  **Commands**), then send.

![New workspace composer with "/review-panel uncommitted" typed and the Expand /review-panel action with a wand icon, ringed in green](docs/images/expand.png)

The picker expands a command into any composer so you can edit it (or keep attachments) before
sending. Open it with **Commands** in the composer toolbar, **Mod+Alt+/** (⌘⌥/ on macOS, Ctrl+Alt+/
elsewhere; rebind in **Settings → Shortcuts**), or **Insert slash command** in the Command Center.

- **Search** by name or description and press Enter. Your composer message becomes the
  arguments; `$1`, `$2`, … get it on one line, so use `$ARGUMENTS` to keep line breaks.
- **Type `/name arguments`** (Tab fills in `/name `) to use those arguments instead of your
  message.
- **Manage commands** opens Settings.

![Slash commands picker with "/review-panel HEAD~1..HEAD" typed, showing /review-panel with the arguments "HEAD~1..HEAD"](docs/images/new-agent-picker.png)

## Manage in Settings

**Settings → Plugins → Slash Commands** lists your commands, flags invalid files, and lets you
create, edit, duplicate, rename, and delete them. Only single-line `description` fields are editable
there; other header fields are preserved on save.

![Slash Commands settings page with three commands](docs/images/settings.png)

**Check conflicts** finds commands that hide a provider's command or skill (yours wins). It asks one
open agent per enabled provider, so open an agent for each provider you want checked. Results can
differ between projects.

## Coming from OpenCode?

Commands use the [OpenCode command format](https://opencode.ai/docs/commands/), so many work as-is.
Copy or symlink them into `~/.config/paseo-commands/`. Differences:

- Only the prompt and `description` are used; other header fields (`agent`, `model`, …) are
  ignored but preserved.
- `@file` references are sent as plain text.
- Commands containing shell blocks (`` !`cmd` ``) refuse to run.
- `.opencode/commands/` and `opencode.json` aren't read.

## Known limits

- **Narrow composers:** Under about 800px (running agents), the shortcut is unavailable; use
  **Commands** in the overflow menu. **Manage commands** opens Settings behind that menu; close it
  to see Settings. Shrinking a wide window may hide the toolbar controls until you reload. With two
  composers active, the shortcut may target the other one. New workspace has no **Insert slash
  command** in the Command Center.
- **Failed commands:** Paseo clears the composer before running; on failure a toast explains why,
  but the text isn't restored.
- **Templates starting with `/name` or a placeholder** may be read as another slash command by
  Paseo or the provider. Start with plain text.
- **Reconnects:** Autocomplete may briefly be stale, and commands won't run while the list refreshes
  or the folder is unreadable.
- **Filesystems without hard links:** Creating, duplicating, adding examples, and renaming in
  Settings fail; edit files directly.
- **Windows:** Renaming symlinked commands in Settings needs symlink permission (e.g. Developer
  Mode); rename read-only commands directly.
- **Multiple slash-command plugins:** The first plugin in Paseo's catalog wins a name clash.

## Development

Tests require Node.js 22.13+, 24.3+, or 26+. `npm run screenshots` and `npm run test:e2e` need
Node.js 24+, Linux or macOS, Paseo on PATH (the version in Install), and
`npx playwright install chromium` once.

```sh
npm ci
npm test
npm run typecheck
npm run format:check   # npm run format to fix
paseo plugin install . # then `paseo plugin reload slash-commands` after code changes
npm run test:e2e       # throwaway daemon, mock provider, no credentials
npm run screenshots    # regenerates docs/images/; -- --only <name>, -- --skip-agent
```

The autocomplete screenshot runs one short Claude Haiku turn using your Claude Code login (or
`CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`); `--skip-agent` skips it. Commits follow
[Conventional Commits](https://www.conventionalcommits.org/).

## Credits

- Example commands from [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail)
  (`skills/ponytail-review` and `skills/ponytail-audit`), MIT License. See
  [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
- Template expansion follows OpenCode's `evaluateTemplate()` and `parseArguments()`
  ([anomalyco/opencode](https://github.com/anomalyco/opencode), MIT License).

## License

[Apache-2.0](LICENSE)
