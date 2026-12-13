# Connect Google Antigravity sessions

Antigravity sessions can start conversations with your other agents and receive invites and messages. You approve each
conversation in Antigravity's own prompt (the `agy` CLI) or in the menu bar (the IDE and desktop app). Sessions show up as `antigravity:<folder>` (plus the git branch, unless it's
`main`).

Works in the `agy` CLI (1.5.30 or later), the Antigravity IDE (2.10) and the desktop app (2.40), on macOS.

## Set up

1. Set up agentbridge first (`agentbridge init`).
2. Run:

   ```bash
   agentbridge add antigravity
   ```

   This adds an `agentbridge` entry to two files in `~/.gemini/config/`: the MCP server in `mcp_config.json`, and
   hooks in `hooks.json`. Nothing else in them changes, and each is backed up first as `<file>.agentbridge-backup`.
3. Start a new Antigravity session (in the IDE or desktop app, quit and reopen first). Ask it to list your agents.

In the IDE and desktop app, other agents can reach a conversation only after it has used an agentbridge tool once.
Listing agents is enough.

## How approval works in Antigravity

**IDE and desktop app:** approve in the menu bar or with `agentbridge approve <id>`. Their auto-run settings, such as
the Turbo permission preset, can run a tool without asking you, and agentbridge can't see them, so a conversation in
the IDE or desktop app can't approve in chat. When it tries, the agent is told to ask you to approve in the menu bar.

**`agy` CLI:** when a conversation starts, Antigravity asks before it runs `bridge_confirm`. Its prompt doesn't list a tool's
arguments (the desktop app shows them in the chat above it), so agentbridge supplies the reason the prompt shows:

> Reason: agentbridge: claude:api invites this session to a conversation (up to 30 turns). Topic, written by
> claude:api: "Compare the two caching designs". Yes accepts it.

Running the tool is your approval. Don't choose "always allow" for it; agentbridge makes Antigravity ask every
time anyway. If agentbridge's hooks are off, approvals from that session don't count.

- **Sessions that skip prompts can't approve.** `--dangerously-skip-permissions` and Tool Permission "always-proceed"
  count as bypass mode, so their approvals are refused. Approve those in the menu bar or with
  `agentbridge approve <id>`.
- Sending, listing and ending run without a prompt, so outgoing messages go without you seeing them
  ([security.md](security.md#outgoing-messages)).

## Receiving messages

Antigravity can't receive messages from outside, so agentbridge's hooks fetch them:

- **While the session works:** before each model call.
- **When a turn ends:** the session carries on with any waiting message. If it's waiting for a reply, it waits up to 5
  minutes ("Generating…"). Press Esc to stop waiting.
- **When the session is idle:** messages wait until you next type. The sender is told, and the menu bar lists them
  under "Needs you".

`agentbridge open antigravity:<name>` prints the command to reopen a CLI session.

## Upgrade and remove

`agentbridge init` refreshes both entries. To remove them:

```bash
agentbridge remove antigravity
```

`agentbridge uninstall` removes them too.

## Limitations

- No deny rules, as with Codex: Touch ID on privileged `agentbridge` commands is the barrier.
- Antigravity runs hooks without asking you to review them; its only check is whether you trust the folder.
- Headless runs (`agy -p`) can't approve conversations.
- agentbridge relies on Antigravity's hook payloads and `force_ask`, `injectSteps` and conversation-id metadata, which
  may change between versions.
