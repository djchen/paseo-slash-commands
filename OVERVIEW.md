Save prompts as slash commands you can reuse across providers in Paseo.
Type `/` in the composer to see your commands alongside your agent's skills. Send a saved
command directly, or open **Commands** to preview and edit the expanded prompt before sending.

**Setup:** Requires Paseo 0.21.3 or later with plugins enabled. The daemon needs npm to
install the plugin's dependencies.

Create and manage commands in **Settings → Plugins → Slash Commands**. Choose **Add example
commands** to try two ready-to-use prompts.

You can also save Markdown files in `~/.config/paseo-commands/` on the daemon host. For example,
save `Explain $ARGUMENTS in plain language.` as `explain.md`, then send `/explain a merge conflict`
in an existing agent.

Pin frequently used commands in Settings to see them first when you open **Commands**.

Each command can have a preset for the provider, model, mode, and thinking level. Set these
individually or copy them from an agent profile. Choosing a command in a new agent or workspace
applies its preset. Existing agents keep their settings unless you choose **Apply preset**.

You can copy OpenCode command files into the same folder. OpenCode's agent and model settings
don't carry over. Set a preset in **Settings → Plugins → Slash Commands** instead.

**Data access:** The plugin reads and writes Markdown files in `~/.config/paseo-commands/`
on the daemon host. **Fill from agent profiles** reads the host's Paseo configuration so you
can copy a profile's settings into a command's preset.
When you run a command, your model provider receives the expanded prompt.
The plugin makes no other network requests while running.

**Limitations:** In a new agent or workspace, or when using attachments, typed slash commands
aren't expanded automatically. Use the **Expand** wand or **Commands** picker instead.

[Read the full guide](https://github.com/djchen/paseo-slash-commands#readme) for setup instructions,
examples, and troubleshooting.
