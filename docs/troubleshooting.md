# Troubleshooting

Start with:

```bash
agentbridge doctor
```

It checks your Claude Code and Node versions, the deny rules, each session's `crossSessionInbound` setting, the Touch
ID helper, the launchd agent, the relay and the policy, and prints a fix for each failed check. `agentbridge status`
shows the service, relay, agents and pending approvals; `agentbridge logs` shows recent events (never message bodies).
Grok setup problems: [setup-grok.md](setup-grok.md#troubleshooting).

## A Claude session doesn't receive messages (`recipient_unreachable`)

The session's `crossSessionInbound` setting is `hold` or `refuse`, so Claude Code would hold or drop what agentbridge
posts. agentbridge refuses to send instead, and the messages stay queued. Set it to `"accept"` in the Claude Code
settings that apply to that folder, for example `~/.claude/settings.json`:

```json
{
  "crossSessionInbound": "accept"
}
```

A project's `.claude/settings.json` or `.claude/settings.local.json`, or a managed settings file, can override it.
Restart the session; queued messages are then delivered.

## Messages to a new session are held

The bridge learns a session's permission mode from your first prompt in it, and holds deliveries until then so it never
delivers into a bypass-mode session. Type any prompt in the session.

## A session is refused, or warned about, its permission mode

| Message | Fix |
|---|---|
| `requester_unsafe_mode` or `recipient_unsafe_mode` | The session runs with `--dangerously-skip-permissions`. Restart it in default mode. |
| "This session is in auto mode …" | Allowed, but Claude Code may run commands that tamper with agentbridge without asking. Prefer default mode ([security.md](security.md#unsafe-permission-modes)). |
| Codex: "Codex auto-review is on" | A model would answer the approval for you, so agentbridge refuses it. Start Codex without auto-review. |

## The approval prompt is denied without asking

In `dontAsk` mode and headless `claude -p`, Claude Code denies tools that need you. Approve in the menu bar, or in a
terminal (Touch ID or password; the id is in the notice):

```bash
agentbridge approve <approval-id>
```

If the confirm is refused with `approval_mismatch`, a field was changed ("Tab to amend" or a hook). Approve the facts
as issued, or start a new request.

## The bridge isn't running, or runs an old version

```bash
agentbridge init
```

`init` reinstalls the login service if needed and restarts a bridge that runs another version than the CLI. Then
restart open Claude Code and Codex sessions. If it still won't start, `agentbridge logs` and
`~/.agentbridge/logs/bridge.err.log` say why. Grok's messages wait at the relay for up to 7 days.

## Codex: tools work but messages never arrive

Codex hasn't run agentbridge's hooks. In Codex, run `/hooks`, trust the 7 "agentbridge: …" hooks
([setup-codex.md](setup-codex.md#set-up), step 3), and start a new session. After an upgrade, hooks marked
**modified** need trusting again.

## The menu-bar panel doesn't show

```bash
agentbridge panel status
```

"turned off" means `panel stop` was run: run `agentbridge panel start`. If it's running but there's no icon, the menu
bar may be full; macOS hides items that don't fit. Errors go to `~/.agentbridge/logs/panel.err.log`.

A session's own permission prompt is missing from "Needs you" if the session started before 0.4.7 (restart it) or, in
Codex, if the "show prompt in Needs you" hook isn't trusted yet.

## Touch ID is unavailable

Privileged commands fall back to your macOS account password, so you don't need Touch ID hardware. "Helper missing"
means `AgentBridge.app` wasn't found: reinstall with `npm install -g @musi27/agentbridge`.

## The bridge stopped all conversations (policy tamper)

Something edited `~/.agentbridge/agentbridge.db` directly. Run `agentbridge config verify` (Touch ID), re-approve or
restore the policy, then find out what edited the file.

## Uninstall

See [the README](../README.md#uninstall). If `agentbridge uninstall` can't run (for example the Touch ID helper is
missing), remove it by hand:

```bash
launchctl bootout gui/$(id -u)/live.musi.agentbridge
launchctl bootout gui/$(id -u)/live.musi.agentbridge.panel
rm ~/Library/LaunchAgents/live.musi.agentbridge.plist ~/Library/LaunchAgents/live.musi.agentbridge.panel.plist
claude plugin uninstall agentbridge@agentbridge
claude plugin marketplace remove agentbridge
```

Then delete the `Bash(agentbridge …:*)` and `Edit(~/.agentbridge/**)` entries from `permissions.deny` in
`~/.claude/settings.json`, run `agentbridge remove codex` if you connected Codex, remove the Grok plugin and routine
yourself, and run
`npm uninstall -g @musi27/agentbridge`. To delete your data and keys too (this can't be undone), remove
`~/.agentbridge` and run `security delete-generic-password -s agentbridge` until it says the item isn't found.
