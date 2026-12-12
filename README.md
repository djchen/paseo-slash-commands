# Paseo Slash Commands

Turn Markdown prompts into reusable slash commands with arguments and optional agent presets.
Use the same commands across providers in [Paseo](https://paseo.sh).

Many existing OpenCode commands work as-is.
See [Coming from OpenCode?](#coming-from-opencode) for details.

<table>
  <tr>
    <th width="50%">Autocomplete (existing agents)</th>
    <th width="50%">Commands picker (new and existing agents)</th>
  </tr>
  <tr>
    <td width="50%" valign="middle">
      <a href="docs/listing/run.png"><img src="docs/images/autocomplete.png" alt="Typing /review shows /ponytail-review and /review-panel alongside Claude Code skills"></a>
    </td>
    <td width="50%" valign="middle">
      <a href="docs/listing/pick.png"><img src="docs/images/new-agent.png" alt="Commands picker with /review-panel selected, showing Claude Opus 5.5 and high thinking, and /ponytail-review without saved settings"></a>
    </td>
  </tr>
  <tr>
    <td valign="top">
      Type <code>/</code> to find your saved prompts alongside your agent's skills.
      Send a command with the agent's current settings.
    </td>
    <td valign="top">
      Pick a command from <b>Commands</b> to fill in your prompt.
      New agents automatically use the command's saved settings.
      Existing agents keep their current settings.
    </td>
  </tr>
</table>

## Install

Requires Paseo 0.21.0+ with **Settings → Plugins → Enable plugins** turned on for the target
daemon:

```sh
paseo plugin add git:djchen/paseo-slash-commands --ref main
```

Update with `paseo plugin update slash-commands`, or uninstall with
`paseo plugin remove slash-commands`; your commands folder (`~/.config/paseo-commands/`) is kept.
Command missing? Check **Settings → Plugins → Slash Commands**.

## Quick start

1. Open **Settings → Plugins → Slash Commands** and click **Add example commands** to add
   `/ponytail-review` and `/ponytail-audit` (existing files aren't overwritten).
2. Try a command:
   - **Autocomplete (existing agents):** Type `/ponytail` in the composer to see both commands,
     then enter `/ponytail-review the last commit`.
   - **Picker (new and existing agents):** Click **Commands** (the square with a slash) in the
     composer toolbar. If you don’t see it, look in the toolbar’s overflow menu. Type
     `/ponytail-review the last commit` in the search box and select the result to expand it.
3. Send the message.

Already typed the command in a new agent or workspace? Click the wand to expand it before sending.

<img src="docs/images/expand.png" width="460" alt="New workspace composer with /ponytail-review the last commit typed and the Expand wand outlined in green">

## Write your own

Create `/explain` in Settings or your favorite text editor:

- **Settings:** Click **New command**, enter `explain` as the name, paste the text below into
  **Template**, and click **Save**.
- **Markdown:** Save the text below as `~/.config/paseo-commands/explain.md` on the daemon host.
  The file name becomes the command name.

```markdown
Explain $ARGUMENTS in plain language. Give one concrete example.
```

In an existing agent, send `/explain a merge conflict`. The words `a merge conflict` replace
`$ARGUMENTS`.

### Template syntax

| Syntax          | Meaning                                                                                                                                                                             |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `$ARGUMENTS`    | Everything typed after the command.                                                                                                                                                 |
| `$1`, `$2`, …   | Single words or quoted phrases; the highest-numbered one takes the rest. Missing ones become empty. Unquoted line breaks separate words like spaces; use `$ARGUMENTS` to keep them. |
| No placeholders | Your text is appended after a blank line.                                                                                                                                           |
| `description`   | Optional; shown in autocomplete and the picker. Defaults to the name.                                                                                                               |

For example, with `Check $1. Focus on $2.`, `/check src/auth.ts "error handling"` sends
`Check src/auth.ts. Focus on error handling.` Any `$` followed by a digit 1–9 is a placeholder
(there's no escape), so write amounts like `5 USD`.

- **Names:** lowercase letters, digits, and dashes, starting with a letter. `/exit`, `/quit`, `/q`,
  `/clear`, and `/new` are reserved by Paseo.
- **Files:** directly in the folder (no subfolders), a non-empty prompt, at most 256 KB. Changes
  apply live.
- Commands belong to the daemon host's user; each host has its own set.

### Agent presets

A **preset** saves agent settings with a command. For example, picking `/review-panel` in a
new agent fills in the prompt and selects Claude Opus 5.5 with high thinking. Changed settings
also become the defaults for future drafts, even if you never send.

[![Settings editor for /review-panel with a Markdown template and preset controls for Claude, Opus 5.5, unchanged mode, and high thinking](docs/images/editor.png)](docs/listing/write.png)

To give `/explain` a preset, add a header above the prompt in `explain.md`.
Choose IDs available on your host:

```markdown
---
description: Explain a concept with an example
paseo-provider: claude
paseo-model: claude-opus-5-5
paseo-mode: plan
paseo-thinking: high
---

Explain $ARGUMENTS in plain language. Give one concrete example.
```

| Key              | Meaning                                                                   |
| ---------------- | ------------------------------------------------------------------------- |
| `paseo-provider` | Required for a preset.                                                    |
| `paseo-model`    | Optional. Omit to keep the current model; a new provider resets it.       |
| `paseo-mode`     | Optional. Omit to keep the current mode.                                  |
| `paseo-thinking` | Optional; needs `paseo-model`, since thinking levels depend on the model. |

Values are exact, case-sensitive Paseo IDs (as `paseo inspect` shows them), not labels, each on
one line. Double-quoted values use JSON escapes. Quoted keys must spell the name literally (for
example, `"paseo-mode"`); keys with escapes aren't recognized. Edit presets with quoted keys in
their Markdown files. Pick IDs from the Preset pills in Settings to avoid typos. A preset with
errors is shown in Settings and isn't applied anywhere.

## Running commands

- **Existing agents:** type `/name …` and send. A busy agent is steered on its current turn rather
  than queued, even with Ctrl+Enter or a queue send preference (the plugin isn't told which key
  was pressed), so the command goes ahead of messages already in the queue. If the agent's
  provider can't steer, Paseo interrupts the current turn and starts a new one with the command
  instead. A closed agent resumes. Commands don't run when the composer has attachments: click **Expand /name**
  (or pick the command in **Commands**) to fill in the template, then send it with the attachments.
  If the expanded text starts with one of your command names (`/name`), Paseo runs that command,
  or refuses to send it with attachments; add some plain text before it to send it as a prompt.
- **New agents and workspaces:** Enter sends `/name …` as plain text. To fill in the template,
  type one of your commands and click the wand icon (**Expand /name**) in the composer toolbar
  (or pick the command in **Commands**), then send.
- **Presets:** In a new agent or the New workspace screen, picking a command with a preset (or
  **Apply preset and expand /name**) first sets the composer's provider, model, mode, and thinking,
  then expands the prompt; you still send. Applying a preset also saves changed settings as Paseo
  defaults for future drafts, even if you never send the prompt. Nothing changes if an ID isn't
  available on the host. A running agent keeps its own settings, and a typed `/name` always
  sends with them. While you type `/name` and the agent's settings differ from its preset, a
  **Preset not used** pill appears above the composer; click it, then **Use preset settings** to
  switch the agent's model, mode, and thinking before you send. Presets can't switch providers
  on a running agent. A typed command uses the current provider even if you've selected another
  for your next message. To use a different provider's preset, pick the command in a new agent.
  **Dismiss** hides the warning and the notification after sending unless another difference appears.
  In a running agent, picking a command in **Commands** expands only the prompt, with a warning
  if settings differ.

The picker expands a command into any composer so you can edit it (or keep attachments) before
sending. Open it with **Commands** in the composer toolbar, **Mod+Alt+/** (⌘⌥/ on macOS, Ctrl+Alt+/
elsewhere; rebind in **Settings → Shortcuts**), or **Insert slash command** in the Command Center.

- **Search** by name or description and press Enter. Your composer message becomes the
  arguments.
- **Type `/name arguments`** (Tab, or the arrow on touch, fills in `/name `) to use those arguments
  instead of your message.
- **Manage commands** opens Settings.

## Manage in Settings

**Settings → Plugins → Slash Commands** lists your commands, flags invalid files, and lets you
create, edit, duplicate, rename, and delete them. Only single-line `description` fields are editable
there; other header fields are preserved on save. The **Preset** pills (Provider, Model, Mode,
Thinking) each open a picker of the host's providers, models, modes, or thinking levels; the Model
picker has a filter field. A saved ID the host lacks stays, marked with ⚠ and a note.
**Don't change** omits the key. It differs from a provider's own **Default** option (such as
OpenCode's `default` thinking), which the preset sets. **Remove preset** (or **No preset** in the
Provider picker) removes it on save; **Undo** brings back what an edit reset.

![Settings listing /ponytail-audit, /ponytail-review, and /review-panel with its saved model and thinking level](docs/images/settings.png)

**Check conflicts** finds commands that hide a provider's command or skill (yours wins). It asks one
open agent per enabled provider, so open an agent for each provider you want checked. Results can
differ between projects.

## Coming from OpenCode?

Commands use the [OpenCode command format](https://opencode.ai/docs/commands/), so many work as-is.
Copy or symlink them into `~/.config/paseo-commands/`.

Differences:

- Only the prompt and `description` are used, plus [`paseo-*` presets](#agent-presets); other header
  fields (`agent`, `model`, `variant`, …) are ignored but preserved.
- `@file` references are sent as plain text.
- Commands containing shell blocks (`` !`cmd` ``) won't run.
- `.opencode/commands/` and `opencode.json` aren't read.

## Limitations

- **Narrow composers:** Under about 800px (running agents), the shortcut is unavailable; open
  **Commands** from the composer's agent features button (the model button's **Agent settings**
  sheet on phone-width windows). **Manage commands** opens Settings behind that dialog or sheet;
  close it to see Settings. Shrinking a wide window may hide the toolbar controls until you
  reload. With two composers active, the shortcut may target the other one. New workspace has no
  **Insert slash command** in the Command Center.
- **Reconnects:** Autocomplete may briefly be stale, and commands won't run while the list refreshes
  or the folder is unreadable.
- **Failed commands:** Paseo clears the composer before running; on failure a toast explains why,
  but the text isn't restored.
- **Start templates with plain text.** If the expanded message starts with `/name`, Paseo or the
  provider may treat it as another command. Use `Review $ARGUMENTS` instead of starting with
  `$ARGUMENTS`, which could expand to a slash command.
- **Windows:** Renaming symlinked commands in Settings needs symlink permission (e.g. Developer
  Mode); rename read-only commands directly.
- **Filesystems without hard links:** Creating, duplicating, adding examples, and renaming in
  Settings fail; edit files directly.
- **Presets:** Applying one sets each control in turn. If a step fails, the controls set so far
  stay changed (a toast lists them) and the prompt isn't expanded. Paseo's Send button stays active
  meanwhile, so sending mid-way launches with whatever is set by then. A typed command in a
  running agent never applies or enforces its preset: it reads the latest file and sends with the
  agent's own settings. A pill warns beforehand and a toast afterwards when they differ, and **Use
  preset settings** in the pill changes the agent first. A last-moment edit or deletion can still
  send the old prompt.
- **Duplicate command names:** If two plugins use the same name, the one listed first in Paseo's
  catalog wins.

## Development

Tests require Node.js 22.13+, 24.3+, or 26+. `npm run screenshots` and `npm run test:e2e` need
Node.js 24+, Linux or macOS, Paseo on PATH (the version in Install) or set `PASEO_BIN`, and
`npx playwright install chromium` once.

```sh
npm ci
npm test
npm run typecheck
npm run format:check   # npm run format to fix
npm run lint
npm run knip
paseo plugin install . # then `paseo plugin reload slash-commands` after code changes
npm run test:e2e       # throwaway daemon, mock provider, no credentials
npm run screenshots    # regenerates docs/images/ and docs/listing/; -- --only <name>, -- --skip-agent
```

The autocomplete screenshot and the listing cover (`listing-run`) run one short Claude Haiku turn using your Claude Code login (or
`CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY`); `--skip-agent` skips it. The editor shots
(`editor` and `listing-write`) need the Claude CLI to show Opus 5.5, but no login. Commits follow
[Conventional Commits](https://www.conventionalcommits.org/).

## Credits

- Example commands from [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail)
  (`skills/ponytail-review` and `skills/ponytail-audit`), MIT License. See
  [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
- Template expansion follows OpenCode's `evaluateTemplate()` and `parseArguments()`
  ([anomalyco/opencode](https://github.com/anomalyco/opencode), MIT License).

## License

[Apache-2.0](LICENSE)
