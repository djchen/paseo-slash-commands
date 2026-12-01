Slash Commands turns Markdown files into composer slash commands. Put a file such as `review.md` in
`~/.config/paseo-commands/` on the host, then type `/review the last commit` in any agent's
composer. The file's text is sent to the agent as your prompt, with `$ARGUMENTS` replaced by what
you typed after the command, or what you typed appended at the end when the template has no
`$ARGUMENTS`.

Files use OpenCode's command format: an optional header with a `description`, then the prompt.
Many OpenCode commands can be copied in as they are. Changes to the folder show up in autocomplete
right away.

You can also manage commands in Settings, under Plugins, Slash Commands: create, edit, duplicate,
rename, and delete them, add two example review commands, and check which of your commands hide a
provider's own command or skill with the same name.

Limits:

- Commands work in existing agents, not in new-agent drafts or the New workspace screen.
- Shell blocks (`` !`cmd` ``) and positional arguments (`$1`) aren't supported. A command with a
  shell block refuses to run.
- If the agent is busy, the command steers the current turn.
- Commands don't run while the composer has attachments.
- Only the host's owner gets commands. Each host has its own folder.
