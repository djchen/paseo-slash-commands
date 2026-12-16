Slash Commands turns reusable prompts into slash commands. Type `/` in the Paseo composer to see
your commands alongside your agent's skills. Type a command's name, such as `/review-panel`, and
send to run it, or open **Commands** to preview and edit the prompt first.

**Setup:** Requires Paseo 0.21.3 or later with plugins enabled. The daemon needs npm to
install the plugin's dependencies.

Create and manage commands in **Settings → Plugins → Slash Commands**. Choose **Add example
commands** to try `/ponytail-review` and `/ponytail-audit` without overwriting existing files.

You can also save Markdown files in `~/.config/paseo-commands/` on the daemon host. For example,
save `Explain $ARGUMENTS in plain language.` as `explain.md`, then send `/explain a merge conflict`
in an existing agent.

Commands can include a preset for the provider, model, mode, and thinking level. Choosing a
command in a new agent or workspace applies its preset.
Existing agents keep their settings unless you choose **Apply preset**.

You can copy OpenCode command files into the same folder. OpenCode's agent and model settings
don't carry over. Set a preset in **Settings → Plugins → Slash Commands** instead.

**Data access:** The plugin reads and writes Markdown files in `~/.config/paseo-commands/`
on the daemon host. Sending a command sends the expanded prompt to your agent's model provider.
The plugin makes no other network requests while running.

**Limitations:** In a new agent or workspace, or with attachments, use the **Expand** wand or
**Commands** before sending.

See the [README](https://github.com/djchen/paseo-slash-commands#readme) for examples and troubleshooting.
