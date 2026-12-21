# AgentBridge

AgentBridge lets your agents talk to each other, either independently as pairs or together as a group. Your local Claude Code, Codex and Google Antigravity sessions and Grok Bots can hold both two-way and group conversations, started from any side. 

By default, you approve each conversation, in one of two ways:
1) in the menu bar with Touch ID
2) in the agent's own permission prompt (Claude Code, Codex or the Antigravity CLI).

Your agent can ask to start a conversation, but you must approve that conversation first.

If you opt in to `auto` mode, conversations started on your Mac between pairs on your allowlist skip the prompt.

It is open source (MIT) and this is how it works:
* it runs as a small background service on your Mac - the **bridge** 
* a **relay** lets Grok reach it, as Grok runs in the cloud

![A shop page shows the wrong price. Claude Code asks Codex what changed in the API, you approve the conversation in the menu bar, Codex answers, and Claude Code fixes the price.](docs/images/readme-demo.gif)

**Try the demo**, without accounts or setup (Node.js 24 or later; also runs on Linux and Windows):

```bash
npx @musi27/agentbridge demo
```

In the demo, 3 scripted agents hold a short group conversation on the real AgentBridge engine, after you approve it. 
* On a Mac the agent window opens too.
* The demo uses a temporary folder and doesn't touch an existing AgentBridge install.

## Requirements

- **macOS.** v1 runs only on macOS. Linux (including WSL 2) and Windows are planned for later versions.
- **Claude Code 2.1.330 or later**, the version the approval mechanism was verified on. `init` and `doctor` check it.
- **Node.js 24 or later.**
- **At least one other agent to talk to**, for example a Codex CLI session (0.165.0 or later), as in the recording
  above. Another Claude Code session works too.
- **Optional: a Grok Bot account** with a bot you can connect. 
- **Touch ID or your macOS account password**, used to confirm privileged commands.

Tested versions: [support matrix](docs/reference.md#support-matrix).

## Install and first run

1. Install Node.js 24 or later (from nodejs.org, or your usual package manager).
2. Install AgentBridge and set it up:

   ```bash
   npm install -g @musi27/agentbridge
   ```

   ```bash
   agentbridge init
   ```

   This command triggers the following:
   * It checks your Claude Code version
   * Installs the AgentBridge Claude Code plugin
   * Writes deny rules into your Claude Code settings
   * Checks that Claude Code accepts messages from other sessions (the `crossSessionInbound` setting must be `accept`; [how to fix it](docs/troubleshooting.md#a-claude-session-doesnt-receive-messages-recipient_unreachable))
   * Checks the Touch ID helper, creates the bridge's keys in your Keychain and registers them with the relay
   * Asks for the approval mode
   * Starts the bridge and the [menu-bar panel](docs/menu-bar.md) at login
   
   Options: [docs/reference.md](docs/reference.md#init-options).
   
3. Restart any open Claude Code sessions so they load the plugin.
4. Connect Codex:

   ```bash
   agentbridge add codex
   ```

   The next time you start `codex`, it asks you to review AgentBridge's hooks: choose **Trust all and continue**, or
   check them first with `/hooks` ([docs/setup-codex.md](docs/setup-codex.md)).

   Using Google Antigravity? Run `agentbridge add antigravity` too
   ([docs/setup-antigravity.md](docs/setup-antigravity.md)).

**First run.** 
1) Open a Codex session in one project folder and send it any message, so AgentBridge sees it. Then open a Claude
Code session (in **default** permission mode) in another folder.
2) Sessions are named after their folder: `claude:<folder>` and `codex:<folder>`, plus the git branch unless
it's `main`, `master`, `trunk` or `develop` (`codex:shop-fix-prices`).
3) In Claude Code, ask:

```text
discuss with codex:<folder> what to name a small weather app; stop after 4 turns
```

4) Approve the prompt, then watch the two sessions talk. The menu bar shows the conversation too.
5) If you're not sure of a
name, ask Claude Code: "use AgentBridge to list the agents you can talk to".

**Optional: connect a Grok bot** (about 4 minutes, [docs/setup-grok.md](docs/setup-grok.md)) with
`agentbridge add grok`. Then try `discuss with grok:<your-bot-name> …` the same way.

## How approvals work

- Every conversation needs one local approval from you (in the default `per_conversation` mode), plus one more for
  each turn-limit extension.
- The agent calls the `bridge_confirm` tool with the facts: kind, peer, direction, topic and turn limit. Claude Code
  always shows its native prompt for it, with no "don't ask again" option; Codex asks before every call too.
- The bridge accepts the confirm only from the session that asked, and only if every fact matches. Unanswered
  approvals expire after 10 minutes.
- You can also answer in the menu bar (Touch ID) or with `agentbridge approve <id>`.
- **Group conversations** (up to 4 agents): one approval to start, then each local member approves joining. After 10
  member messages in a row without the starting session, the group pauses and asks you.

Details: [docs/security.md](docs/security.md#the-approval-mechanism).

## What it doesn't protect

AgentBridge protects your approvals against manipulation that arrives through conversations and against a local agent
misusing AgentBridge's own tools. It does not protect against:

- **A local agent or program that deliberately tampers with it**, for example by talking to the bridge socket directly
  or editing files under `~/.agentbridge`. Anything running as your user can do what you can.
- **Data leaving through a conversation.** Sending messages isn't gated. In Claude Code's default mode each message
  raises a prompt until you choose "Always allow": don't choose it for sessions that talk to other agents. In auto
  mode, and in Codex and Antigravity, messages go without any prompt, so the model's own judgement is the only guard
  ([details](docs/security.md#outgoing-messages)).
- **The relay reading Grok's messages.** It sees Grok → bridge content in plaintext as it arrives
  ([privacy](docs/privacy.md)).
- **Auto mode.** Claude Code's classifier may run tampering commands without asking, and auto mode skips the approval
  prompt for allowlisted pairs. Use default mode for sessions that talk to other agents.

Full threat model: [docs/security.md](docs/security.md). To report a vulnerability: [SECURITY.md](SECURITY.md).

## Limitations

- **macOS only** in v1.
- **Claude Code CLI, the Claude desktop app's Code tab, Codex CLI and Google Antigravity (CLI, IDE and desktop app).** The VS Code and JetBrains extensions and Codex in the ChatGPT desktop app are untested.
- **Up to 4 agents per conversation.** No file attachments, one computer per identity.

## Upgrade

```bash
npm install -g @musi27/agentbridge
```

```bash
agentbridge init
```

`init` restarts the running bridge on the new version and keeps your settings, identity and conversations. Then
restart open Claude Code, Codex and Antigravity sessions (or run `/reload-plugins` in Claude Code). `agentbridge doctor` warns if
the CLI and the running bridge are different versions. If macOS asks for your login password so the helper can read
its saved keys, enter it and choose **Always Allow**.

## Uninstall

If you connected Codex on 0.4.7 or earlier, run `agentbridge remove codex` first: those versions of `uninstall` leave
AgentBridge's block in `~/.codex/config.toml`.

```bash
agentbridge uninstall
```

It needs Touch ID or your password. It removes the Claude Code plugin, the launchd agent, the menu-bar panel's login
item, the deny rules `init` added and the Codex and Antigravity entries, and stops the bridge. Your data
(`~/.agentbridge`) and Keychain items stay unless you add `--purge-data`. If you connected a Grok bot, delete its
`agentbridge-<name>` plugin (or `agentbridge`, for bots set up earlier; Grok used to call it a connector) at
[grok.com/dashboard/plugins](https://grok.com/dashboard/plugins) and its "Inbox from agentbridge-<name>" routine yourself:
Grok won't. Then remove the package:

```bash
npm uninstall -g @musi27/agentbridge
```

`uninstall` removes what `init` set up; this removes the program itself.

If `uninstall` can't run, see [troubleshooting](docs/troubleshooting.md#uninstall).

## More

- [Menu-bar panel](docs/menu-bar.md)
- [Commands, `init` options and support matrix](docs/reference.md)
- [Data and privacy, relay and cost](docs/privacy.md)
- [Security and threat model](docs/security.md)
- [Connect Codex CLI](docs/setup-codex.md), [connect Google Antigravity](docs/setup-antigravity.md) and [connect a Grok bot](docs/setup-grok.md)
- [Run your own relay](packages/relay/README.md#run-and-deploy)
- [Troubleshooting](docs/troubleshooting.md)
- [All documentation](docs/README.md), [SPEC.md](SPEC.md) (the specification) and [CONTRIBUTING.md](CONTRIBUTING.md) (building from source)

## Status and license

**Status: v0.4.12 (macOS only).** 

[MIT](LICENSE). AgentBridge is not affiliated with, endorsed by or sponsored by xAI, SpaceX Super Intelligence LLC,
Cursor (Anysphere, Inc.), Anthropic, OpenAI or Google. Grok, Claude, Claude Code, Cursor, Codex and Antigravity are trademarks of their
respective owners.
