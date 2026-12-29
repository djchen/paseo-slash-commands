Save prompts as slash commands you can reuse across providers in Paseo.

In an existing agent, type `/` to find and run your saved commands alongside the agent's skills.

Use the **Commands** picker in a new agent or workspace, or whenever you want to review or edit
the expanded prompt before sending.

**Setup:** Requires Paseo 0.23.0 or later on the daemon and every connected app, including
mobile. Update both before updating the plugin. On Paseo 0.21.3–0.22.x, stay on v0.3.0.
Installing from the app enables plugins on the host. The daemon needs npm to
install the plugin's dependencies.

Each device asks for approval before running the plugin for the first time and again when
its code changes. Check the plugin and host before approving.

Create and manage commands in **Settings → Plugins → Installed → Slash Commands**. If you have
several hosts, use the intended host's settings card. Choose **Add example
commands** to try two ready-to-use prompts.

You can also save Markdown files in `~/.config/paseo-commands/` on the daemon host. For example,
save `Explain $ARGUMENTS in plain language.` as `explain.md`. Sending `/explain a merge conflict`
in an existing agent expands to `Explain a merge conflict in plain language.`

Pin frequently used commands in Settings to see them first when you open **Commands**.

Each command can have a preset for the provider, model, mode, and thinking level. Choose these
settings individually or copy them from an agent profile.

In a new agent or workspace, picking a command applies its preset. Existing agents keep their
settings unless you choose **Apply preset**. Switching providers requires a new agent.

You can reuse many OpenCode command files by copying them into the same folder. The plugin
ignores OpenCode's agent and model settings and rejects templates containing shell blocks.
Use a preset to configure agent settings in Paseo.

**Data access:** The plugin reads and writes Markdown files in `~/.config/paseo-commands/`
on the daemon host and shares command templates with authorized Paseo clients. On protected
hosts, the plugin's own calls require Owner access (`daemon.manage`). **Fill from agent
profiles** retrieves the host's full Paseo configuration, which may include credentials, and
keeps only the profile information needed for presets.

When you send a command, your model provider receives the expanded prompt. The plugin contacts
no external services directly.

**Limitations:** In a new agent or workspace, typed commands are sent as plain text unless you
expand them first. Existing agents won't run typed commands with attachments. In either case,
use the **Expand** wand or **Commands** picker before sending. Closing the picker while a preset is
being applied stops the remaining steps but keeps settings that already changed.

[Read the full guide](https://github.com/djchen/paseo-slash-commands#readme) for setup instructions,
examples, and troubleshooting.
