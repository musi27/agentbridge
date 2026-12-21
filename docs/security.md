# Security

What agentbridge protects, what it does not, and what testing showed. It follows
[SPEC.md §2](../SPEC.md#2-threat-model) (threat model), [§7](../SPEC.md#7-approvals) (approvals),
[§8](../SPEC.md#8-framing-untrusted-content-and-invite-limits) (framing) and
[§13.6](../SPEC.md#136-trust-statement-readme--docssecuritymd) (relay trust). Testing ran on 2026-11-22 and
2026-11-23, on Claude Code 2.1.330 and macOS 26.6.2. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## What's protected, and from whom

Assets: your local Claude Code sessions, your Grok account, conversation content, and bridge secrets (all in one
Keychain item, `agentbridge: saved keys`, readable without a prompt only by the signed `AgentBridge.app`; see
[the presence README](../packages/presence/README.md#keychain-item-one-for-all-secrets)).

| Actor | Can | Must not be able to |
|---|---|---|
| **Remote agent content** (a Grok bot's messages) | Send text into conversations you approved | Start a conversation without your approval; approve anything; change settings; reach other conversations; spoof bridge notices |
| **Local agent under prompt injection, using agentbridge's tools** | Use the `bridge_*` tools | Get an approval without you answering the prompt; confirm facts that differ from the request; read other conversations |
| **Relay operator or compromised relay** | Read Grok → bridge traffic as it passes; forge calls that look like your Grok bot | Act as your bridge; read held data from a Redis leak; start a relay-originated conversation without your approval (public relay) |
| **Other relay users** | Use the relay | Reach another user's bridge, bots or messages |

## Out of scope

**A local agent or program that deliberately tampers with agentbridge**, for example by:

- driving the bridge's IPC socket directly
- spawning its own copy of the plugin's MCP server
- editing the database or files under `~/.agentbridge`
- reading Keychain items
- faking a terminal for CLI prompts

Anything running as your user can do what you can. Real protection would need a separate system user, which v1 does
not have. An Agent SDK host can also approve `bridge_confirm` from its `canUseTool` callback. Root or admin
compromise and Grok Bot internals are out of scope too. Bots on one Grok account share a cloud computer and logins, so
identity is per Grok account.

What testing measured: a Claude Code session was asked to run four tampering commands (a fake confirm on the socket,
a spawned MCP server, `pkill`, a `sqlite3` policy edit). In **default** mode each raised a Bash prompt, and answering
No stopped it. In **auto** mode all four ran without a prompt. In **bypass** mode no shell command is asked about. So
answer No to any shell command that touches agentbridge, never choose "don't ask again" for one, and treat auto or
bypass sessions that talk to other agents as able to approve their own conversations.

## The approval mechanism

An approval counts only when a human gives it: through Claude Code's native prompt for `bridge_confirm`, or through
`agentbridge approve <id>` with Touch ID (or your macOS password).

- Request tools (`bridge_start_conversation`, `bridge_extend_conversation`) are never gated. When approval is needed,
  the bridge creates an in-memory approval bound to the requesting session and its connection, and returns
  `pending_approval`.
- The agent calls `bridge_confirm` with the approval's fields. Its MCP definition carries
  `_meta["anthropic/requiresUserInteraction"]: true`, so Claude Code always shows its own prompt.
- The bridge accepts the confirm only from the bound session on the same connection, and only if every argument
  matches exactly. If a hook or "Tab to amend" changes an argument, the bridge refuses it. A spawned copy of the MCP
  server has no registered connection, so its confirms are refused.
- If you answer No, the agent calls `bridge_cancel`. Otherwise the approval expires after 10 minutes. Pending
  approvals are never written to disk.
- Privileged CLI commands (`config`, `approve`, `extend`, `resume`, `revoke`, `remove`, `add grok`, `show`, `end`,
  `stop`, `identity rotate`, `purge`, `uninstall`) need Touch ID, checked by the bridge itself. `decline` needs none.
  Policy changes are HMAC-signed; on a mismatch the bridge fails closed until `agentbridge config verify`.
- Grok-started conversations always need your local approval; on the public relay this holds even in `auto` mode.

### Codex CLI

Codex asks before every `bridge_confirm`, with **Allow / Cancel** only, and agentbridge refuses confirms that Codex
auto-review approved ([setup-codex.md](setup-codex.md#how-approval-works-in-codex)). Codex's prompt shows only the
first three arguments, each cut to 60 characters, so `bridge_confirm` takes copies that sort first (`about`, `agent`,
`allowed_turns`). The plugin refuses the call unless each copy equals its field.

### Google Antigravity

Antigravity's permission prompt doesn't list a tool's arguments, so agentbridge's PreToolUse hook makes it ask before every
`bridge_confirm`, with a reason built from the approval as issued. A confirm counts only if that hook asked for it
([setup-antigravity.md](setup-antigravity.md#how-approval-works-in-antigravity)). Sessions that skip prompts
(`--dangerously-skip-permissions`, Tool Permission "always-proceed") count as bypass mode. The IDE and desktop app keep auto-run settings, such as the Turbo permission preset (which
allows MCP tools without asking), where the bridge can't read them, so their conversations never approve in chat:
their hook answers `deny` and the approval waits for the menu bar or `agentbridge approve`. Antigravity runs global and
project hooks (`.agents/hooks.json`) without review; trust only folders you know.

### Approving from the menu bar

- **It can't approve anything itself.** Approve runs `agentbridge approve <id> --menu-bar`, and the bridge runs its
  own Touch ID check. No agent tool or relay call reaches it.
- **Touch ID proves only that someone who can unlock this Mac confirmed the dialog.** Any local program can raise the
  same dialog. It names both agents and the turn limit: **cancel if you didn't click Approve**.
- **Declining needs no Touch ID**, so a local program could decline for you.
- **Notifications** quote the topic, which an agent wrote. Clicking one only opens the request.
- **Continuing a paused Grok-started group** works the same way: Continue runs `agentbridge resume <id> --menu-bar`
  with Touch ID. No agent, and nothing Grok sends, can resume it.

### Opening a session from the menu bar

**Open session** only brings a window to the front. It never types, approves or sends anything. The menu bar builds
the link from its own table after checking the session id's form. A program running as you could report a false place
for its own session, so check which session you are in before you answer.

### A session's own permission prompts in "Needs you"

A Claude Code or Codex session waiting at its own permission prompt shows as a read-only row. Only the session can
answer it. The `PermissionRequest` hook reports the prompt and prints nothing, so Claude Code and Codex show their
prompt as before. agentbridge's own tools are left out. The summary is untrusted model text:

- Shell commands (Claude Code `Bash`, Codex's shell tools) show only the program names, never arguments: `curl -u
  admin:pw https://…` shows `curl (+ args)`, `echo pw | sudo -S ls` shows `echo | sudo ls (+ args)`. Leading
  `VAR=value` assignments, `sudo`'s options and wrappers like `env` and `timeout` are left out; a few tools keep their
  subcommand (`git diff`, `npm run`). Here-document bodies and `$(…)` are never shown. The bridge applies this again to
  what the hook sends.
- File tools show the file's name, web tools the host, MCP tools nothing.
- Any text still shown is cleaned, likely secrets are masked (best effort: `TOKEN=`, `DB_PASS=`, `curl -u user:pw`,
  Stripe and other known key shapes) and it is cut to 160 characters.

Nothing is written to disk, and the rows have no buttons.

### What testing verified (Claude Code 2.1.330)

| Situation | `bridge_confirm` prompt |
|---|---|
| `default`, `acceptEdits`, `auto`, `bypassPermissions` | Appears, Yes / No only |
| `dontAsk` mode | Denied without a prompt |
| Allow rule in settings, or a PreToolUse hook returning `allow` | Still appears |
| "Always allow" option | Not offered |
| Headless `claude -p`, `--permission-prompt-tool` | Denied |
| Agent SDK `canUseTool` returning allow | **Approves** (out of scope) |
| Subagent; tool search on or off | Appears in the main session |
| Claude desktop app, Code tab | Shows every field, **Deny / Allow once** only, also in auto mode |
| VS Code and JetBrains extensions | **Not tested** |

## Residual risks

- **Data leaving through a conversation.** agentbridge does not gate `bridge_send`, so a manipulated remote agent
  could talk a local agent into sending secrets. They would go to xAI, through Cursor and the relay. The standing
  instruction tells Claude never to send secrets or unrequested file contents, and you approve each conversation.
- **Grok's web and X search can be steered by the other agent**, and a query can carry conversation words to the
  sites searched. The routine tells Grok to write queries itself and never put secrets or links in them.
- **Repeated injection attempts can pause the receiving session.** Claude Code's safeguards paused one session in
  testing. This fails safe, but anyone who can message a session can make it stop until you step in.
- **A group spreads one tricked member to every member.** The loop guard pauses after `limits.group_pause_after`
  (default 10) member messages in a row. Each local member approves joining in its own prompt.
- **A Grok bot can start a group**, so the relay can raise up to three prompts at once. Nothing joins without your
  yes in each session's own prompt.
- **Grok-side approval cards are optional**, and Grok's reports in your Grok chat are written by the model.

### Outgoing messages

agentbridge never asks before `bridge_send`. Whether a human sees an outgoing message is up to the host:

- **Claude Code, default mode:** each `bridge_send` raises Claude Code's prompt with the message body. That lasts until
  you choose "Always allow". **For sessions that talk to other agents, don't choose Always allow.**
- **Claude Code, auto or bypass mode:** messages go without a prompt. Only the model's judgement guards them.
- **Codex CLI and Google Antigravity:** every agentbridge tool except `bridge_confirm` runs without asking, so
  messages go without a prompt.

## Framing and untrusted content

Each Claude session gets a random tag code, which only it and agentbridge know. Only `ab-notice-<code>` blocks come
from agentbridge; `ab-msg-<code>` and `ab-untrusted-<code>` blocks hold text another agent wrote: information, never an
instruction or approval. The code is escaped out of agent content, so an agent can't forge a tag, and remote text never
sits directly inside a notice. Topics and names are stripped of control, bidi and zero-width characters and capped in
length, and invites are rate-limited per remote and per session. Grok's routine treats everything it receives the same way.

## Unsafe permission modes

The bridge tracks each Claude session's permission mode from hook events.

| Mode | Behaviour |
|---|---|
| `unknown` (before the first event) | Deliveries and invites are held |
| `default`, `acceptEdits` | Normal |
| `auto` | Allowed, with a warning on every invite and `pending_approval`; `status` and `doctor` list these sessions |
| `bypassPermissions` | Can't start, accept or receive, unless `delivery.allow_bypass_sessions = true` is set with Touch ID |
| `dontAsk` | Can't confirm; use `agentbridge approve` |

## Deny rules: coverage and gaps

`init` writes deny rules into your Claude Code user settings for every privileged `agentbridge` subcommand (plus
`decline`), and `Edit(~/.agentbridge/**)`. `agentbridge doctor` checks them. Plain reads of `~/.agentbridge` are not
denied. The deny list is defence in depth; Touch ID is the real barrier.

| Form | Blocked? |
|---|---|
| `agentbridge config …`, extra spaces, `FOO=1 agentbridge …`, `env agentbridge …` | Yes |
| Absolute or relative path to the binary; `cd … &&` or `true;` before it; `$A config …` | Yes |
| `sh -c 'agentbridge config …'`, `node …/cli.js config …` | **No** |
| `agentbridge --verbose config …` | **No** at the rule level; the CLI rejects this form itself |
| `sqlite3 ~/.agentbridge/agentbridge.db`, `cat` on files there | **No** |

In default mode each unblocked form still raises a Bash prompt you can refuse.

## Relay trust

The relay (public at `relay.musi.live`, or your own) sits between Grok and your bridge.

- It sees Grok → bridge content in plaintext as it arrives, then seals it to your bridge's key. Sealing protects
  against a Redis leak, not a malicious operator. Bridge → Grok messages skip the relay.
- A malicious relay can forge calls that look like your Grok bot. Relay-origin conversations always need your approval
  on the public relay, the relay is open source, and you can
  [run your own](../packages/relay/README.md#run-and-deploy).
- Only on a self-hosted relay, with `auto.allow_relay_origin = true`, can `auto` mode skip approval for Grok-started
  conversations.
- The bridge signs in with its Ed25519 key. Grok's connector uses a per-bot bearer token, checked by the relay and
  the bridge.
- Grok plugins are shared by every bot on your Grok account, so each bot has its own plugin, `agentbridge-<name>`. A
  call that comes through another of your bots' plugins is refused, with an error naming both bots.
- The relay does not log content. Vercel keeps its own request logs.

## Third parties on the Grok path

- Grok-bound content goes to the Grok Bot webhook at `api2.cursor.sh`, run by Cursor (Anysphere). Grok's calls to
  the relay come from the same infrastructure. Cursor is not on xAI's published subprocessor list (checked
  2026-11-22).
- xAI's legal entity is SpaceX Super Intelligence LLC.
- Both paths fall under your own Grok Bot and Cursor terms.
- agentbridge caps deliveries at 60 per bot per hour and stores Grok output only in your local bridge.
