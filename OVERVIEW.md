Save prompts as slash commands and reuse them across providers in Paseo.

In an existing agent, type `/` to find and run a command. Use the **Commands** picker to
review or edit the expanded prompt before sending.

**Setup:** Requires Paseo 0.23.0 or later on the daemon and all connected apps, including
mobile. The daemon needs npm. Installing from the app enables plugins on the host.

Open **Plugins** directly or through **Settings**, then select **Installed → Slash Commands**.
If you have multiple hosts, choose the one you want to use. Select **Add example commands**,
then try `/ponytail-review the last commit` in an existing agent.

**Customize commands:** Add arguments, pin favorites, or save a preset for the provider,
model, mode, and thinking level. New agents use the preset automatically. Existing agents
keep their settings unless you choose **Apply preset**.

**Data access:** The plugin reads and writes Markdown files in `~/.config/paseo-commands/`
on the daemon host and shares templates with authorized Paseo clients. Protected hosts
require Owner access to load or manage commands.

**Fill from agent profiles** reads the host's full Paseo configuration, which may include
credentials, and keeps only the profile details needed for presets. Your model provider
receives the expanded prompt when you send it.

**Limitations:** In a new agent or workspace, or with attachments, use **Commands** or
**Expand** before sending. Switching providers requires a new agent.

[Read the full guide](https://github.com/djchen/paseo-slash-commands#readme) for template
examples, OpenCode compatibility, and troubleshooting.
