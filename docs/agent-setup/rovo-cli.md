# Rovo CLI Setup

Rovo CLI is Atlassian's coding agent for the terminal. Agent Client connects through its built-in ACP server, `rovo acp`. No separate ACP adapter is needed. Rovo CLI replaces Rovo Dev CLI (`acli rovodev`); see Atlassian's [Rovo CLI announcement](https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta).

## Install and Configure

Open a terminal (Terminal on macOS/Linux, PowerShell on Windows).

1. Install Rovo CLI with the official installer:

::: code-group

```bash [macOS/Linux]
bash <(curl -fsSL https://teamwork-graph.atlassian.com/cli/rovo-install)
```

```powershell [Windows]
irm https://acli.atlassian.com/plugins/rovodev/install.ps1 | iex
```

:::

2. Verify the installation and ACP support:

```bash
rovo --version
rovo acp --help
```

3. Open **Settings → Agent Client → Preset agents → Rovo CLI**. The default command is `rovo`. If it is not found, click **Auto-detect** or enter its absolute path. You can find it with `which rovo` on macOS/Linux or `where.exe rovo` on Windows.

4. Leave **Arguments** as `acp` (set by default).

## Authentication

Rovo CLI signs in with your Atlassian account in the browser. There is no API key field in the plugin.

1. Run `rovo auth login` in a terminal and complete the browser sign-in. You need to do this even if you are already signed in to Rovo Dev CLI.
2. Check the sign-in with `rovo auth status`.
3. Connect to Rovo CLI from Agent Client. The ACP process reuses the saved sign-in.

::: tip Migrating from a custom agent
Custom agent settings are not automatically copied to this preset. A custom agent with the id `rovo-cli` is renamed to `rovo-cli-2` (or the next available suffix) to make room for the preset. Copy any custom path, arguments, and environment variables into the preset before removing the old entry. The default agent setting, saved sessions and code blocks that use `rovo-cli` now resolve to the new preset.
:::

## Modes and Models

Rovo CLI offers three modes in the mode menu: **Default**, **Ask** (read-only) and **Yolo** (file changes and commands run without asking for permission).

Agent Client does not show a model menu for Rovo CLI. Rovo sends its model list only in the older `models` field of the session response, and Agent Client reads models from session config options. Sessions use the model Rovo CLI is configured with.

## Working Directory

`rovo acp` resolves relative file paths from the folder it was started in, not from the chat's working directory. Agent Client starts Rovo CLI in the chat's working directory (your vault by default), so the two usually match. **New chat in directory** starts your default agent in the new folder. If that is Rovo CLI and the chat is already running it, Agent Client keeps the running Rovo process, and relative paths still point to the previous folder. Choose **Restart agent** from the chat menu to start Rovo CLI in the new directory.

## Verify Setup

1. Open a chat view and select **Rovo CLI** from the agent menu.
2. Send a message, then try asking the agent to read or edit a vault note.
3. Review any permission request in the chat before approving it.

Rovo CLI reads project instructions from `AGENTS.md`; see [Context Files](/usage/context-files).

Having issues? See [Troubleshooting](/help/troubleshooting).
