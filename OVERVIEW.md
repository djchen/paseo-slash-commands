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
- **Argument hints:** An optional `argument-hint` (for example, `argument-hint: "[file] [focus]"`)
  is shown in autocomplete and in the picker while you type arguments. Without one, templates
  whose highest placeholder is `$2` or `$3` show `[arg1] [arg2…]` or `[arg1] [arg2] [arg3…]`; other
  templates show no hint. An unquoted bracket hint such as `argument-hint: [file] [focus]` makes
  the file unreadable to OpenCode; Settings warns about it and adds the quotes only to a single-line
  hint.
- **Picker search:** The **Commands** picker matches names, descriptions, and template text. Rows
  that match only in the template show the matching part.
- **Frontmatter and presets:** Optional YAML-style frontmatter sets a single-line `description`, an
  `argument-hint`, and agent preset fields (`paseo-provider`, `paseo-model`, `paseo-mode`, `paseo-thinking`) using exact
  Paseo IDs. Unknown frontmatter keys and comments are preserved when saving from Settings.
- **Preset behavior:** In a new agent or workspace draft, picking a command or clicking **Apply
  preset and expand** validates the preset against the host's provider catalog and applies the saved
  settings before inserting the prompt. Changed draft settings also become Paseo's defaults for
  future drafts, even if you never send. In an existing agent, typed commands always send with the
  agent's current settings, and picking a command inserts only the prompt; if the command has a
  different or unverified preset, the pill (**Preset differs** or **Preset unverified**) lets you
  update the agent's model, mode, and thinking level (**Apply preset**) or keep its settings
  (**Keep current**) before sending.
  **Preset unverified** means Paseo couldn't confirm whether the agent's defaults match the preset.
- **OpenCode compatibility:** Many OpenCode command files work when copied into
  `~/.config/paseo-commands/`. The prompt body, `description`, and argument placeholders work as-is.
  OpenCode headers such as `agent`, `model`, and `variant` are preserved on disk but ignored;
  `@file` references are sent as plain text; and templates containing shell blocks (`` !`cmd` ``)
  are rejected.

## Setup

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

## Data and limitations

Commands live in `~/.config/paseo-commands/` on the daemon host, and running or sending one sends
the expanded prompt to the agent's model provider. The plugin makes no other network requests and
runs no shell commands.

Typed `/command` sends only run in existing agents without attachments (use **Commands** or the
**Expand** wand otherwise), and running agents cannot switch providers from a preset. For full
frontmatter syntax, OpenCode notes, and other caveats, see the
[README](https://github.com/djchen/paseo-slash-commands#readme).
