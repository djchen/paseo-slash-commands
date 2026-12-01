# Paseo Slash Commands

A [Paseo](https://paseo.sh) plugin that turns Markdown files into composer slash commands. Type
`/ponytail-review the last commit` in an agent's composer and the command's template is expanded and
sent to the agent as a normal prompt, like [OpenCode commands](https://opencode.ai/docs/commands/).
No skills, no provider involvement.

## Install

```sh
paseo plugin add git:djchen/paseo-slash-commands --ref v0.0.1
```

Requires Paseo 0.18.2 or later. If you installed a local copy first, run
`paseo plugin remove slash-commands` before installing from git ("already configured" otherwise).

## Commands

Each command is one Markdown file in `~/.config/paseo-commands/` on the daemon's machine. The file
name is the command name:

`~/.config/paseo-commands/review.md`

```markdown
---
description: Review a change for bugs
---
Review $ARGUMENTS like the senior developer who will be paged when it breaks.
```

| Part          | Required | Notes                                                               |
| ------------- | -------- | ------------------------------------------------------------------- |
| File name     | Yes      | The command name: lowercase letters, digits, and dashes.            |
| Header        | No       | Between `---` lines at the top of the file.                         |
| `description` | No       | Shown in autocomplete. Missing or empty: the command name is used.  |
| Body          | Yes      | The prompt template. Must not be empty.                             |

- `$ARGUMENTS` is replaced with what you type after the command (an empty string when nothing).
- Without `$ARGUMENTS`, what you type is appended after a blank line.
- Commands update live when files change; no reload needed.
- Commands work in any existing agent's composer, whatever its status. Sending to a closed agent
  resumes it, as typing would. If the agent is running, the command steers the current turn.
- Symlinked command files are followed. Saving from Paseo writes through the link.
- `~` is the daemon process's home directory, which matters when the daemon runs in Docker or as
  another user.

The folder is separate from OpenCode's, so edits in Paseo don't change OpenCode. To share a
command, symlink the file to the one in `~/.config/opencode/commands/`.

## Settings

**Settings → Plugins → Slash Commands** lists every command with its warnings and errors, and lets
you create, edit, duplicate, rename, and delete commands. It writes the same files.

- **Add example commands** writes `ponytail-review` and `ponytail-audit` (see Credits). Existing
  files are never overwritten.
- **Check conflicts** asks one open agent per enabled provider for its slash commands and skills,
  and flags plugin commands that hide them. A plugin command wins over a provider command with the
  same name, so `review.md` hides Claude Code's `/review`. Command lists vary by project; each
  result says which project was checked. Providers without an open agent are listed as not checked.
- Names Paseo reserves (`exit`, `quit`, `q`, `clear`, `new`) are flagged and never registered.
- Saving only rewrites the `description` line in the header (as one JSON-quoted line); other header
  lines are kept. Saving a file that changed on disk since you opened it is refused.

## Differences from OpenCode

- No positional arguments (`$1`, `$2`, …). `$1` is sent as written, and the arguments are appended.
- Shell blocks (`` !`cmd` ``) aren't run. A command whose template contains one refuses to run,
  with a toast. Text you type as arguments is never checked.
- The `agent`, `model`, and `subtask` header fields are ignored (and kept when saving).
- No project commands (`.opencode/commands/`) and no JSON commands from `opencode.json`.
- No nested folders: `team/review.md` isn't read. Files with uppercase letters or `_` in the name
  are listed as unusable and can only be deleted from Paseo.
- Empty bodies are rejected. A missing description falls back to the command name.
- The header parser reads only `description` (plain, quoted, or `>` / `|` block values).

## Known limits

- Commands aren't available in new-agent drafts or the New workspace screen.
- Plugin slash commands don't run while the composer has attachments.
- Paseo clears the composer before the command runs, so when a command is refused (shell block,
  blank prompt, removed), the toast explains why but the typed text is gone.
- The expanded prompt appears in the chat as your message.
- Commands always steer a running turn; the composer's steer-or-interrupt setting isn't visible to
  plugins.
- Each connected host has its own commands, from its own folder.
- Only clients with `daemon.manage` (the owner) get commands.
- When two plugins register the same command name, the first in catalog order wins. If you also run
  another commands plugin, avoid overlapping names.

## Development

```sh
npm install
npm test
npm run typecheck
paseo plugin install .          # local install
paseo plugin reload slash-commands
```

## Credits

- Example commands from [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail)
  (`skills/ponytail-review` and `skills/ponytail-audit`), MIT License. See `THIRD_PARTY_NOTICES`.
- Template expansion follows OpenCode's `evaluateTemplate()`
  ([anomalyco/opencode](https://github.com/anomalyco/opencode), MIT License).

## License

Apache-2.0. See `LICENSE`.
