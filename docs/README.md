# agentbridge documentation

## Using agentbridge

| Document | What's in it |
|---|---|
| [../README.md](../README.md) | What agentbridge is, requirements, install and first try, approvals, what it doesn't protect, limitations |
| [setup-codex.md](setup-codex.md) | Connect Codex CLI sessions with `agentbridge add codex`, trust the hooks, and how approval works there |
| [setup-antigravity.md](setup-antigravity.md) | Connect Google Antigravity sessions with `agentbridge add antigravity`, how approval and receiving work there |
| [antigravity-research.md](antigravity-research.md) | What Antigravity's hooks, prompts and MCP support were tested to do, and why the adapter works the way it does |
| [setup-grok.md](setup-grok.md) | Connect a Grok bot with `agentbridge add grok`, its limitations, and fixing round-trip failures |
| [menu-bar.md](menu-bar.md) | The menu-bar panel: Needs you, conversations, agents, the window, turning it off |
| [reference.md](reference.md) | Support matrix, `init` options and the most useful commands |
| [privacy.md](privacy.md) | What leaves your Mac when you talk to a Grok bot, agentbridge's commitments, the relay and its cost |
| [troubleshooting.md](troubleshooting.md) | Unreachable sessions, held deliveries, permission modes, the bridge, Codex hooks, the menu bar, Touch ID, uninstalling by hand |
| [status-json.md](status-json.md) | `agentbridge status --json` and `status --watch --json`: the versioned snapshot schema the agent panel reads, with an example |

## Security

| Document | What's in it |
|---|---|
| [security.md](security.md) | Threat model, the approval mechanism and what testing verified, framing, deny-rule gaps, relay trust, third parties |
| [../SECURITY.md](../SECURITY.md) | How to report a vulnerability |

## Design

| Document | What's in it |
|---|---|
| [../SPEC.md](../SPEC.md) | The specification: design and threat model (authoritative) |
| [releasing.md](releasing.md) | Building, verifying and publishing the npm package |
| [release-notes/](release-notes/README.md) | User-facing notes for each release (the GitHub release bodies) |
| [release-signing.md](release-signing.md) | How the Touch ID and keychain helper (`AgentBridge.app`) is Developer ID-signed, and why |

## Contributing

| Document | What's in it |
|---|---|
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | Repo layout, conventions, tests, commits |
| [../packages/bridge/README.md](../packages/bridge/README.md) | Bridge internals and contracts with other packages |
| [../packages/presence/README.md](../packages/presence/README.md) | macOS Keychain, Touch ID helper, notifications and launchd |
| [../adapters/claude-code/README.md](../adapters/claude-code/README.md) | The Claude Code plugin: MCP server, hooks, dev loop |
