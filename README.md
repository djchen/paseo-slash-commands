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
      <a href="docs/listing/pick.png"><img src="docs/images/new-agent.png" alt="Commands picker with a pinned /review-panel selected, showing Claude Opus 5.5 and high thinking, and /ponytail-review without saved settings"></a>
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

Requires Paseo 0.23.0+ on the daemon and every connected app, including mobile.
Update both before updating the plugin. On Paseo 0.21.3–0.22.x, stay on
[v0.3.0](https://github.com/djchen/paseo-slash-commands/releases/tag/v0.3.0), or install it with
`paseo plugin add github:djchen/paseo-slash-commands --ref v0.3.0` and skip
`paseo plugin update` until you update Paseo.

Open **Settings → Plugins** and install **Slash Commands** from the registry. Installing
from the app enables plugins on the host. The daemon needs npm to install dependencies.

For a command-line install, turn on **Enable plugins** in the **⋯** menu on the Plugins
screen for the target host, then run:

```sh
paseo plugin add djchen/slash-commands
```

Update with `paseo plugin update slash-commands`.

Each device asks for approval before running the plugin for the first time and again when
its code changes. Check the plugin and host before approving. On protected hosts, the plugin's
own calls require Owner access (`daemon.manage`). The plugin shares command templates with
authorized clients.

## Quick start

1. Open **Settings → Plugins → Installed → Slash Commands**. If you have several hosts,
   use the intended host's settings card. Click **Add example commands** to add
   `/ponytail-review` and `/ponytail-audit` (existing files aren't overwritten).
2. Try a command:
   - **Autocomplete (existing agents):** Type `/ponytail` in the composer to see both commands,
     then enter `/ponytail-review the last commit`.
   - **Picker (new and existing agents):** Click **Commands** (the square with a slash) in the
     composer toolbar. On narrow screens, open the agent features button or tap the model button
     → **Agent settings**.
     Type `/ponytail-review the last commit` in the search box and select the result to expand it.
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
| `description`   | Optional; shown in autocomplete and the picker. Autocomplete shows the name when it's missing.                                                                                      |
| `argument-hint` | Optional; shown after the name in autocomplete and in the picker while you type arguments, for example `argument-hint: "[file] [focus]"`.                                           |

For example, with `Check $1. Focus on $2.`, `/check src/auth.ts "error handling"` sends
`Check src/auth.ts. Focus on error handling.` Any `$` followed by a digit 1–9 is a placeholder
(there's no escape), so write amounts like `5 USD`.

Without an `argument-hint`, a template whose highest placeholder is `$2` or `$3` shows
`[arg1] [arg2…]` or `[arg1] [arg2] [arg3…]`; `…` marks the placeholder that takes the rest. Other
templates show no hint.

Quote hints containing brackets: `argument-hint: "[file] [focus]"`. Without the quotes in this
example, Paseo ignores the header and OpenCode skips the file.

- **Names:** lowercase letters, digits, and dashes, starting with a letter. `/exit`, `/quit`, `/q`,
  `/clear`, and `/new` are reserved by Paseo.
- **Files:** directly in the folder (no subfolders), a non-empty prompt, at most 256 KB. Changes
  apply live.
- Commands belong to the daemon host's user; each host has its own set.

### Agent presets

A **preset** saves agent settings with a command. For example, picking `/review-panel` in a
new agent fills in the prompt and selects Claude Opus 5.5 with high thinking. Changed settings
also become the defaults for future drafts, even if you never send.

<a href="docs/listing/write.png"><img src="docs/images/editor.png" width="90%" alt="Settings editor for /review-panel with a Markdown template and preset controls for Claude, Opus 5.5, Auto mode, and high thinking"></a>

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

Pick IDs in Settings or use the exact, case-sensitive IDs from `paseo inspect`, one per line.
If in doubt, quote the ID. Settings flags invalid presets, and Paseo won't apply them.

### Pinned commands

In Settings, click the pin next to a command to show it at the top of the **Commands** picker.
Click again to unpin it. Pinning doesn't affect search results or `/` autocomplete.

Pinning adds `paseo-pinned: true` to the command's YAML header. Unpinning removes that line.
Values other than `true` or `false` trigger a warning and leave the command unpinned.

### YAML headers

YAML headers are optional. Use `key: value` (with a space) and quote values with special characters.

Settings preserves comments and unrelated fields. Edit read-only fields in Markdown.
Valid read-only presets still apply.

Paseo warns you and ignores invalid headers. You can still run and edit the prompt.

## Running commands

| Situation              | What to do                                                                                                       |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Existing agent         | Type `/explain a merge conflict` and send.                                                                       |
| New agent or workspace | Type `/explain a merge conflict`, click the wand (**Expand /explain**), then send. Enter alone sends plain text. |
| Attachments or edits   | Use the wand or the **Commands** picker to fill in the prompt before sending.                                    |

Paseo won't run a slash command with attachments.

### Use the Commands picker

Click **Commands** in the composer toolbar. [Pinned commands](#pinned-commands) appear first
when the picker opens. The keyboard shortcut is **⌘⌥/** on macOS and
**Ctrl+Alt+/** elsewhere. You can change it in **Settings → Shortcuts**.

- **Use text already in the composer:** Search by name, description, or template text and press
  Enter. Rows that match only in the template show the matching part. The picker
  uses your message as the command's arguments.
- **Replace the composer text:** Type `/explain a merge conflict` in the picker and press Enter.
  Tab or the arrow on touch completes the command name.

Review the expanded prompt, then send. **Manage commands** opens Settings.

### Use a preset

**New agent or workspace:** Pick the command or click **Apply preset and expand /explain**. Paseo
applies the [preset](#agent-presets) before filling in the prompt. Changed settings become
**defaults for future drafts**, even if you never send. If the host lacks a preset ID, nothing changes.
The picker stays open until the preset is applied. Closing it stops the remaining steps and leaves
your prompt as it was, but settings already changed stay changed.

**Existing agent:** Typed commands use the agent's current settings. The picker fills in only
the prompt and warns if the settings differ.
**Preset unverified** means Paseo couldn't confirm whether the agent's defaults match the preset.

- **Switch settings:** While typing the command, click the preset pill (**Preset differs** or
  **Preset unverified**) → **Apply preset** to update this agent's model, mode, and thinking level
  before sending.
- **Keep current:** Hide the warning. It can return if the command or the agent's settings change.
- **Switch providers:** Pick the command in a new agent. A typed command uses the current
  provider even if you've selected another for your next message.

### Busy agents

A typed command steers the current turn ahead of queued messages, even with Ctrl+Enter
or a queue preference. If the provider can't steer, Paseo interrupts the turn and starts a new
one with the command.

## Manage in Settings

Open **Settings → Plugins → Installed → Slash Commands** to create, edit, duplicate, rename, or delete
commands on the connected host. The list flags invalid files. You can edit the prompt, a
single-line `description`, an `argument-hint`, and the [agent preset](#agent-presets).

Click a command to edit it or the pin icon to [pin or unpin it](#pinned-commands).
The **…** menu offers **Copy template**, **Duplicate**, and **Delete**. When the host is
offline, **Copy template** uses the last list loaded.
A command whose name is reserved by Paseo or matches a provider command (see **Check conflicts**
below) shows a **Rename…** button that opens the editor on the name.

In the editor, **Copy** copies the template as you've edited it, which helps when the file changed
on disk and saving would fail. **Test with sample arguments** shows what the template sends for
the arguments you type, without changing the command. **Find** searches the template, ignoring
case; click the match preview, or click Previous or Next, to select the match in the editor.
**Expand** makes the template box taller for long templates, and **Collapse** restores its
inline height.

Under **Preset**, click **Provider**, **Model**, **Mode**, or **Thinking** to see the options
available on your host. You can filter the model list by typing. If a saved option is unavailable,
the editor keeps its ID and shows a ⚠ with an explanation.

- **Don't change** leaves the field out of the preset, so the agent keeps its current setting.
- **Default** explicitly selects the provider's default for that field.
- **Remove preset** or **No preset** in the **Provider** picker clears the preset when you save.
- **Fill from agent profiles** reads the host's Paseo configuration so you can choose a profile.
  It copies only the provider, model, mode, and thinking level into the preset. Later changes to
  the profile don't affect the command.
- **Undo** restores settings that an edit reset.

<img src="docs/images/settings.png" width="90%" alt="Settings listing /ponytail-audit, /ponytail-review, and a pinned /review-panel with its saved model and thinking level">

Click **Check conflicts** to see which of your commands share a name with a provider's command
or skill. When names match, your command runs instead.

Make sure you have an agent open for each provider you want to check. Paseo checks one open
agent per enabled provider, so results reflect that agent's project.

## Coming from OpenCode?

Copy your [OpenCode command files](https://opencode.ai/docs/commands/) directly into
`~/.config/paseo-commands/` on the daemon host. The plugin doesn't read `.opencode/commands/`
or `opencode.json`.

You can reuse the Markdown prompt, `description`, and [argument placeholders](#template-syntax).
OpenCode ignores `argument-hint`, so files that set one still work there.
Key differences:

- **Agent settings:** The plugin preserves OpenCode headers like `agent`, `model`, and `variant`
  but ignores them. Use a [preset](#agent-presets) to set agent preferences in Paseo.
- **Shell commands:** Remove shell blocks like `` !`cmd` `` before running the command. The plugin
  rejects any template that contains one.

## Limitations

### Opening the picker

| Situation                                                    | Workaround                                                                                                                   |
| ------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Shortcut unavailable in a running agent (under about 800 px) | Open **Commands** from the agent features button. At phone widths, use the model button → **Agent settings** → **Commands**. |
| Settings hidden after clicking **Manage commands**           | Close the composer dialog or sheet to reveal Settings.                                                                       |
| Toolbar controls missing after resizing                      | Reload the page.                                                                                                             |
| Two composers active                                         | Click **Commands** in the composer you want. The shortcut may target the other one.                                          |

### Sending commands

- **Failed commands:** Paseo clears the composer before running a command. If it fails, a
  notification explains why, but Paseo doesn't restore your text.
- **Presets:** Wait for all settings to apply. **Send** stays active and can send with a
  partial preset. If a step fails, or you close the picker or the composer's settings sheet early,
  the prompt won't expand. Changes already made stay in effect, and a notification lists them.
- **Reconnects:** Autocomplete may briefly show outdated commands. Commands won't run while the
  list refreshes or the folder is unreadable.
- **Last-minute edits:** Paseo reads the file when you send a typed command. If you edit or
  delete it during the send, the agent may still receive the previous prompt.
- **Duplicate names:** If two plugins register the same command, Paseo uses the first plugin
  in its catalog.

### Managing files in Settings

- **Windows:** Renaming a symlinked command requires symlink permission (for example, via
  Developer Mode). Rename read-only files directly.
- **Filesystems without hard links:** Create, duplicate, and rename command files directly.
  These actions and **Add example commands** won't work in Settings.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for local setup, checks, E2E tests, and screenshot
generation.

## Credits

- Example commands from [DietrichGebert/ponytail](https://github.com/DietrichGebert/ponytail)
  (`skills/ponytail-review` and `skills/ponytail-audit`), MIT License. See
  [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
- Template expansion follows OpenCode's `evaluateTemplate()` and `parseArguments()`
  ([anomalyco/opencode](https://github.com/anomalyco/opencode), MIT License).

## License

[Apache-2.0](LICENSE)
