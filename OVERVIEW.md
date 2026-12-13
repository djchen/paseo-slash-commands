Slash Commands turns Markdown files on a daemon host into reusable `/command` prompts with argument
placeholders and optional agent presets. Commands work across every provider in Paseo, alongside
each provider's own commands and skills.

In an existing agent, type `/command` in the composer and send to expand and run it with the agent's
current settings. In both new and existing agents, open **Commands** from the composer toolbar (or
use the **Expand** wand after typing `/command`) to expand the prompt into the composer so you can
review or edit it before sending.

## How it works

Each `.md` file directly inside `~/.config/paseo-commands/` on the daemon host defines one command
named after its file (lowercase letters, digits, and dashes, starting with a letter; no subfolders;
non-empty prompt; up to 256 KB). Changes to the folder apply live. Paseo's built-in command names
(`/exit`, `/quit`, `/q`, `/clear`, `/new`) are reserved and skipped.

- **Arguments:** Use `$ARGUMENTS` for everything typed after the command, or `$1`, `$2`, … for words
  and quoted phrases (the highest-numbered placeholder takes the remaining text). If a template has
  no placeholders, any arguments are appended after a blank line.
- **Frontmatter and presets:** Optional YAML-style frontmatter sets a single-line `description` and
  agent preset fields (`paseo-provider`, `paseo-model`, `paseo-mode`, `paseo-thinking`) using exact
  Paseo IDs. Unknown frontmatter keys and comments are preserved when saving from Settings.
- **Preset behavior:** In a new agent or workspace draft, picking a command or clicking **Apply
  preset and expand** validates the preset against the host's provider catalog and applies the saved
  settings before inserting the prompt. Changed draft settings also become Paseo's defaults for
  future drafts, even if you never send. In an existing agent, typed commands always send with the
  agent's current settings, and picking a command inserts only the prompt; if the command has a
  different preset, a **Preset not used** pill lets you apply its model, mode, and thinking level
  (**Use preset settings**) before sending or dismiss the notice.
- **OpenCode compatibility:** Many OpenCode command files work when copied into
  `~/.config/paseo-commands/`. The prompt body, `description`, and argument placeholders work as-is.
  OpenCode headers such as `agent`, `model`, and `variant` are preserved on disk but ignored;
  `@file` references are sent as plain text; and templates containing shell blocks (`` !`cmd` ``)
  are rejected.

## Setup

Requires Paseo 0.21.0+ with **Settings → Plugins → Enable plugins** turned on for the target daemon.
No accounts, tokens, or external tools are required. Works across Linux, macOS, and Windows daemons
and desktop, web, and mobile clients.

The plugin creates `~/.config/paseo-commands/` empty on startup if it does not exist. Add commands
in **Settings → Plugins → Slash Commands** (including an optional **Add example commands** button
that writes `/ponytail-review` and `/ponytail-audit` without overwriting existing files) or save
`.md` files directly in that folder. Commands belong to the daemon user on each host and are not
synced between hosts.

## Capabilities and settings

- **Commands picker and shortcut:** Open **Commands** from the composer toolbar (or **Agent settings
  → Commands** on narrow screens), via Command Center (**Insert slash command**), or with **⌘⌥/** on
  macOS and **Ctrl+Alt+/** elsewhere (customizable in **Settings → Shortcuts**). Pick a command to
  wrap text already in the composer as arguments, or type `/name args` inside the picker to replace
  the composer text.
- **Manage commands in Settings:** Open **Settings → Plugins → Slash Commands** to create, edit,
  duplicate, rename, or delete commands, pick preset values from the host's available providers,
  models, modes, and thinking levels, and see invalid files or unavailable preset IDs flagged.
- **Conflict check:** Click **Check conflicts** in Settings to see when your commands share a name
  with a provider's command or skill. When names match, your command runs instead.
- **Busy agents:** Submitting a typed `/command` steers the active turn ahead of queued messages (or
  interrupts and starts a new turn if the provider cannot steer).

## Data and access

- **Daemon filesystem:** Reads, watches (via filesystem events and polling), creates, edits,
  renames, and deletes `.md` files in `~/.config/paseo-commands/` as the daemon's OS user. In-place
  edits replace resolved symlink targets atomically; deletes unlink only the directory entry.
- **Connected Paseo clients:** Streams command names, descriptions, templates, preset metadata, and
  file errors from the daemon to connected Paseo clients. Reads the active composer prompt and agent
  settings, queries the target host's provider catalog to validate or apply presets, and updates
  composer or agent settings when you expand a draft or click **Use preset settings**. **Check
  conflicts** lists open, non-archived agents on the host and queries one open agent per enabled
  provider for its commands and skills.
- **Data sent to agent providers:** Running a command—or sending a prompt inserted by the picker or
  **Expand** wand—sends the expanded prompt text (saved template plus your arguments) to the target
  agent and its configured model provider.
- **Network and execution:** Makes no direct network requests of its own, runs no subprocesses or
  shell commands, and does not download or install any software.

## Limitations

- **New agents and attachments:** Pressing Enter on a typed `/command` in a new agent or workspace
  sends plain text; use **Commands** or the **Expand** wand first. Paseo does not run slash commands
  when attachments are present; expand first with the picker or wand.
- **Presets:** Running agents cannot switch providers from a preset—pick the command in a new agent
  instead. While a preset is applying, **Send** stays active and can send with partial settings; if
  a step fails, the prompt is not expanded and earlier setting changes remain in effect.
- **Failed sends and reconnects:** Paseo clears the composer before running a typed command and does
  not restore your text if it fails. During host reconnects, autocomplete may briefly list outdated
  commands while sends are blocked until the catalog refreshes.
- **Conflict checks and plugin collisions:** **Check conflicts** checks one open agent per enabled
  provider, so results reflect that agent's project and other projects may differ. If two plugins
  register the same slash command name, Paseo uses the first plugin in its catalog.
- **Narrow viewports and multiple composers:** Below about 800 px in a running agent, the picker
  shortcut may be unavailable; open **Commands** from the agent features menu or **Agent settings**.
  When two composers are open, click **Commands** in the composer you want.
- **Windows and filesystems without hard links:** On Windows, renaming a symlinked command requires
  symlink permission (such as Developer Mode), and read-only files must be renamed outside Settings.
  On filesystems without hard links, creating, duplicating, renaming, and adding example commands in
  Settings will not work; manage those files directly on disk.

For full frontmatter syntax, OpenCode migration notes, and development instructions, see the
[README](https://github.com/djchen/paseo-slash-commands#readme).
