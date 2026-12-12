# Reference: support matrix, `init` options and commands

## Support matrix

| Host | Status |
|---|---|
| Claude Code CLI 2.1.330 | ✓ Verified |
| Claude desktop app, Code tab (bundles Claude Code 2.1.330) | ✓ Verified in both directions. The approval dialog shows every field with only **Deny / Allow once**, also in auto mode. |
| VS Code and JetBrains extensions | Untested |
| Grok Bot app | ✓ Verified |
| Codex CLI 0.171.0 | ✓ Verified (interactive sessions). Set up with `agentbridge add codex`; see [setup-codex.md](setup-codex.md). |
| Antigravity CLI (`agy`) 1.5.30 | ✓ Verified (interactive sessions). Set up with `agentbridge add antigravity`; see [setup-antigravity.md](setup-antigravity.md). IDE 2.10 and desktop app 2.40: verified, several conversations at once. |
| macOS | ✓ Required (v1 is macOS only) |
| Linux, WSL 2, Windows | Not supported in v1 (only `agentbridge demo` runs there) |

## `init` options

Running `init` again only writes what changed. It also restarts the bridge if the running one is another version
(see [Upgrade](../README.md#upgrade)), updates the Claude Code plugin to the installed version, and refreshes the Codex CLI setup if
you added it. Options:

| Option | Effect |
|---|---|
| `--relay <url>` | Use another relay, for example your own ([the relay README](../packages/relay/README.md#run-and-deploy)) |
| `--mode per_conversation\|auto` | Choose the approval mode without asking |
| `--yes`, `-y` | Accept defaults without asking |
| `--skip-plugin` | Don't install the Claude Code plugin |
| `--skip-service` | Don't install the launchd agent (start the bridge with `agentbridge start`) |
| `--skip-relay` | Don't register with the relay |
| `--skip-panel` | Don't start the menu-bar panel (an existing one is left as it is) |

The Touch ID helper ships prebuilt in the npm package as `AgentBridge.app`, a background app with no Dock icon, so
the Touch ID dialog says "AgentBridge". It is **signed with the project's Apple Developer ID** (not notarised).
Packages installed with npm aren't quarantined by macOS, so Gatekeeper doesn't block it; a copy downloaded with a
browser would be.

## Commands

| Command | What it does |
|---|---|
| `agentbridge --version` | This agentbridge's version (and a note if the running bridge differs) |
| `agentbridge status` | Service, relay, participants, pending approvals |
| `agentbridge status --watch` | Live view of agents, conversations, what waits on you, notices and health; Ctrl-C to quit |
| `agentbridge status --json` | The same as one JSON snapshot for apps and scripts; `--watch --json` streams one line per change ([schema](status-json.md)) |
| `agentbridge agents` | Participants and their states |
| `agentbridge conversations` | Conversation metadata (no message text) |
| `agentbridge doctor` | Check Claude Code and Node versions, deny rules, `crossSessionInbound`, the Touch ID helper, the launchd agent, the relay, policy integrity and file permissions |
| `agentbridge doctor grok:<name>` | Run the Grok round-trip check for one bot |
| `agentbridge show <id>` | Show a transcript (needs Touch ID or password) |
| `agentbridge open <address>` | Print the command that reopens a Claude session |
| `agentbridge panel [start\|stop\|status]` | The [menu-bar panel](menu-bar.md): start it, turn it off for good, or check it |

The full list is in [SPEC.md §14](../SPEC.md#14-cli). For problems, see [troubleshooting.md](troubleshooting.md).
