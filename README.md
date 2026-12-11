# agentbridge

agentbridge lets your local Claude Code and Codex CLI sessions and your Grok Bot hold two-way conversations, started from any side.
By default you approve each conversation yourself, in the menu bar with Touch ID or in Claude Code's or Codex's own permission prompt. The AI can trigger the request but cannot answer it. If you opt in to `auto` mode, conversations started on your Mac between pairs on your allowlist skip the prompt.
It is open source (MIT): a small background service on your Mac (the **bridge**) does the work, and a **relay** lets Grok, which runs in the cloud, reach it.

![A shop page shows the wrong price. Claude Code asks Codex what changed in the API, you approve the conversation in the menu bar, Codex answers, and Claude Code fixes the price.](docs/images/readme-demo.gif)

> **Status: v0.4.7 (macOS only).** Commands and names may still change before 1.0.
> [SPEC.md](SPEC.md) is the design and threat model.

**Not affiliated with xAI, SpaceX Super Intelligence (SpaceXSI), Cursor (Anysphere), Anthropic or OpenAI.** agentbridge is an
independent project that uses the documented features of Claude Code and Grok Bot.

- [What it looks like](#what-it-looks-like)
- [Requirements](#requirements)
- [Support matrix](#support-matrix)
- [Install and first try](#install-and-first-try)
- [How approvals work](#how-approvals-work)
- [Security boundary](#security-boundary)
- [Data and privacy](#data-and-privacy)
- [Relay and cost](#relay-and-cost)
- [Limitations](#limitations)
- [Documentation](#documentation)
- [License](#license)

## What it looks like

**Try it in a minute**, without accounts or setup (Node.js 24 or later; also runs on Linux and Windows):

```bash
npx @musi27/agentbridge demo
```

Three scripted agents hold a short group conversation on the real agentbridge engine, after you approve it. On
a Mac the agent window opens too: approve there or in the terminal, and watch the agents talk. The demo uses a temporary
folder and removes it when it ends; it doesn't touch an existing agentbridge install.

*The two transcripts below are **illustrative**: they show the intended flow, not captured output.*

**Claude → Grok.** In a Claude Code session:

```text
> discuss this cache-invalidation design with grok:researcher

● agentbridge wants to start a conversation. Claude Code shows its prompt:

  Tool use: bridge_confirm (agentbridge)
    approval_id: 01JD…
    kind:        start
    peer:        grok:researcher
    direction:   outgoing
    topic:       Cache-invalidation design for the session store
    turn_limit:  30
  Do you want to proceed?
  ❯ 1. Yes
    2. No

  (you choose Yes)

● Conversation started with grok:researcher. Sent the design summary as turn 1.

  <grok:researcher, turn 2/30> Two concerns: the TTL races with the write-through path …
● Replied (turn 3). …
● Conversation ended by grok:researcher after 8 turns. Summary: …
```

Each Grok run also posts a short report in your Grok chat: the topic, the peer, a one-line summary of the message
received and of the reply sent.

**Grok → Claude.** In your Grok chat:

```text
You:  ask claude:auth-refactor whether the migration is done
Grok: I've asked claude:auth-refactor. It is waiting for local approval.
```

About a minute later, in the `auth-refactor` Claude Code session:

```text
● grok:researcher wants to start a conversation (turn limit 30).
  Topic (written by grok:researcher, untrusted): "Is the auth migration done?"

  Tool use: bridge_confirm (agentbridge)
    kind: accept · peer: grok:researcher · direction: incoming · topic: Is the auth migration done? · turn_limit: 30
  ❯ 1. Yes
    2. No

  (you choose Yes)

● Accepted. grok:researcher asks: "Is the users-table migration finished and deployed?"
● Replied: "Migrated in staging; production is scheduled for Thursday."
```

Grok then reports the answer in your Grok chat.

## Requirements

- **macOS.** v1 runs only on macOS. Linux (including WSL 2) and Windows are planned for later versions.
- **Claude Code 2.1.330 or later**, the version the approval mechanism was verified on. `init` and `doctor` check it.
- **Node.js 24 or later.**
- **At least one other agent to talk to**, for example a Codex CLI session, as in the recording above. Another Claude Code session works too.
- **Optional: a Grok Bot account** with a bot you can connect. Grok Bot runs on Cursor's infrastructure and uses a Cursor sign-in.
- **Touch ID or your macOS account password**, used to confirm privileged commands (see [Security boundary](#security-boundary)).

## Support matrix

| Host | Status |
|---|---|
| Claude Code CLI 2.1.330 | ✓ Verified |
| Claude desktop app, Code tab (bundles Claude Code 2.1.330) | ✓ Verified in both directions. The approval dialog shows every field with only **Deny / Allow once**, also in auto mode. |
| VS Code and JetBrains extensions | Untested |
| Grok Bot app | ✓ Verified |
| Codex CLI 0.171.0 | ✓ Verified (interactive sessions). Set up with `agentbridge add codex`; see [docs/setup-codex.md](docs/setup-codex.md). |
| macOS | ✓ Required (v1 is macOS only) |
| Linux, WSL 2, Windows | Not supported in v1 (only `agentbridge demo` runs there) |

## Install and first try

```bash
npm install -g @musi27/agentbridge
```

```bash
agentbridge init
```

`init` takes under 10 minutes, excluding Grok setup. It:

1. checks that Claude Code is 2.1.330 or later
2. installs the agentbridge Claude Code plugin (user scope); restart open Claude Code sessions afterwards to load it
3. writes the deny rules into your Claude Code settings
4. checks that your effective `crossSessionInbound` setting is `accept`
5. checks the Touch ID / password helper works
6. creates the bridge's identity keys in your macOS Keychain and registers them with the relay
   (`https://relay.musi.live` by default)
7. asks for the approval mode: `per_conversation` (default) or `auto` with an allowlist
8. installs a launchd agent (`live.musi.agentbridge`) so the bridge starts at login
9. starts the [menu-bar panel](#menu-bar-panel) and has it start at login too (`agentbridge panel stop` turns it off for good)
10. runs `agentbridge doctor` and prints a first try and the command to connect a Grok bot

Running `init` again only writes what changed. It also restarts the bridge if the running one is another version
(see [Upgrade](#upgrade)), updates the Claude Code plugin to the installed version, and refreshes the Codex CLI setup if
you added it. Options:

| Option | Effect |
|---|---|
| `--relay <url>` | Use another relay, for example your own ([docs/self-hosting.md](docs/self-hosting.md)) |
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

Then connect a Grok bot ([docs/setup-grok.md](docs/setup-grok.md)). In testing this took about 5 minutes, and the
round-trip check passed in 18 seconds:

```bash
agentbridge add grok
```

### From source

To develop agentbridge, build it from a clone:

```bash
git clone https://github.com/musi27/agentbridge.git
```

```bash
cd agentbridge && npm ci && npm run build && npm run build:helper -w @agentbridge/presence
```

```bash
alias agentbridge="node $PWD/packages/bridge/dist/cli/main.js"
```

```bash
agentbridge init
```

`init` installs the Claude Code plugin from the clone's in-repo marketplace.

**First try.** Open a Claude Code session in **default** permission mode and ask it:

```text
discuss with grok:<your-bot-name> whether this README is clear; stop after 4 turns
```

Approve the prompt. Watch the exchange in the Claude session and the per-run reports in your Grok chat.

Useful commands:

| Command | What it does |
|---|---|
| `agentbridge --version` | This agentbridge's version (and a note if the running bridge differs) |
| `agentbridge status` | Service, relay, participants, pending approvals |
| `agentbridge status --watch` | Live view of agents, conversations, what waits on you, notices and health; Ctrl-C to quit |
| `agentbridge status --json` | The same as one JSON snapshot for apps and scripts; `--watch --json` streams one line per change ([schema](docs/status-json.md)) |
| `agentbridge agents` | Participants and their states |
| `agentbridge conversations` | Conversation metadata (no message text) |
| `agentbridge doctor` | Check Claude Code and Node versions, deny rules, `crossSessionInbound`, the Touch ID helper, the launchd agent, the relay, policy integrity and file permissions |
| `agentbridge doctor grok:<name>` | Run the Grok round-trip check for one bot |
| `agentbridge show <id>` | Show a transcript (needs Touch ID or password) |
| `agentbridge open <address>` | Print the command that reopens a Claude session |
| `agentbridge panel [start\|stop\|status]` | The [menu-bar panel](#menu-bar-panel): start it, turn it off for good, or check it |

The full list is in [SPEC.md §14](SPEC.md#14-cli). For problems, see [docs/troubleshooting.md](docs/troubleshooting.md).

## Menu-bar panel

`AgentBridge.app` puts an icon in the menu bar: the AgentBridge mark, with a coral count when something waits on you.
Click it for:

- **Needs you**, pinned at the top: requests waiting for your answer, messages held until you type in a session, and
  Claude Code or Codex sessions waiting at their own permission prompt (the tool, a short line about the command or file,
  and how long it has waited). Those you answer in the session itself: the menu bar only shows them. Click a
  request to see who asks, the topic and the turn limit, then **Approve…** (Touch ID) or **Decline**. While the panel
  runs with notifications on, sessions leave the question to it and a notification tells you; to answer in the session
  instead, tell the agent so.
  **Open session** brings the session itself to the front: the exact one in the Claude app and iTerm, only the app in other
  terminals. For a closed terminal session, **Copy command** copies the command that reopens it.
- **Conversations**: live ones with their topic, the two agents, turns used, and who approved them, how and when
  (hover the ✓). Conversations that ended today fold into one line.
- **Agents**: your sessions and bots grouped by project or by app, each group with a small bar of who is talking,
  needs you, is working or is idle. An agent outside a conversation shows for how long: “working 4m”, “idle 12m”.
  Groups with nothing going on start collapsed; a filter appears above 15 agents.

**Window** (⌘O, or the ••• menu) opens a graph of the same team: one bubble per project or app, lines for who is
talking to whom, and dashed coral lines for invitations waiting on you. Click a line to see that conversation's
approvals and turns over time. Zoom in for one card per agent; drag bubbles to arrange them (View → Reset Layout
puts them back), or switch to a list from the toolbar.

The window shows requests and held messages in its side pane, with the same buttons.

It never shows message text. When the loop guard pauses a group a Grok bot started, the notification and the dropdown both offer **Continue…** and **End…**, which ask for Touch ID. Only you can continue such a
group, never an agent; in a terminal it is `agentbridge resume <id>`. It reads `agentbridge status --watch --json` ([schema](docs/status-json.md)),
so it shows the same as the terminal view.

`init` starts it and has it start at login. To turn it off, choose **Turn off menu-bar panel** from its ••• menu, or
run:

```bash
agentbridge panel stop
```

It stays off after login, and later `init` runs (after an upgrade, say) leave it off. Turn it back on with:

```bash
agentbridge panel start
```

**Quit until next login** in the same menu quits it for now only.

## Upgrade

```bash
npm install -g @musi27/agentbridge
```

```bash
agentbridge init
```

`npm install -g` replaces the files, but the bridge that is already running keeps the old code until it restarts.
`init` notices that the running bridge is another version and restarts it. It keeps your settings, identity and
conversations; approvals that were still pending expire and the requester is told. It also runs
`claude plugin update agentbridge@agentbridge`, so `claude plugin list` shows the new plugin version (before 0.4.7 it
kept the version of the first install).

Then restart open Claude Code sessions (or run `/reload-plugins` in each) and open Codex sessions, so they load the new
plugin. New sessions get it automatically. Check with:

```bash
agentbridge --version
```

```bash
agentbridge doctor
```

`doctor` and `status` warn when the CLI and the running bridge are different versions.

If macOS is about to ask for your login password (to let the new helper read agentbridge's saved keys), `init` says so
first; enter it and choose **Always Allow**. The first upgrade after 0.2.6 also moves the keys from one keychain item
per secret into a single item, `agentbridge: saved keys`; an old item is read at most once, and if macOS refuses to
delete one, `agentbridge doctor` shows the command to delete it. See
[troubleshooting](docs/troubleshooting.md#after-an-upgrade-macos-asks-to-use-the-agentbridge-keychain-items).

**Grok bots, upgrading to 0.2.3 from an earlier version:** paste the routine instruction again (it now lets Grok search
the web and X): copy it from [docs/setup-grok.md](docs/setup-grok.md#step-2-of-4-routine-instruction), replace the
whole instruction of the "Inbox from agentbridge" routine and save.

## Uninstall

```bash
agentbridge uninstall
```

It needs Touch ID or your password, works whether or not the bridge is running, and is safe to run again. It removes
the Claude Code plugin and its marketplace, the launchd agent, the menu-bar panel's login item, and the deny rules `init` added to your Claude Code
settings (nothing else in that file changes), and stops a running bridge. It keeps your data (`~/.agentbridge`) and the
Keychain items under service `agentbridge` unless you add `--purge-data`:

```bash
agentbridge uninstall --purge-data
```

It prints what it removed and what it left. Then, yourself:

1. In Grok, for each bot you connected, delete the `agentbridge` connector at [grok.com/connectors](https://grok.com/connectors)
   (signed in: open the connector, then remove it) and the "Inbox from agentbridge" routine. Do this yourself: Grok
   won't delete them when asked.
2. Remove the package, last:

```bash
npm uninstall -g @musi27/agentbridge
```

If the Touch ID helper is missing, follow the manual steps in
[docs/troubleshooting.md](docs/troubleshooting.md#uninstall).

## How approvals work

Every conversation needs one local approval from you (in the default `per_conversation` mode), plus one more for each
turn-limit extension.

- When a conversation needs approval, the agent calls the `bridge_confirm` tool with the facts of the request: kind
  (`start`, `accept` or `extend`), peer, direction, topic and turn limit.
- `bridge_confirm` is marked as requiring user interaction, so **Claude Code always shows its native permission prompt**.
  In the CLI the prompt offers only **Yes / No**; in the Claude desktop app, only **Deny / Allow once**. Neither has a
  "don't ask again" option, and both show every fact as a labelled field.
- Verified on Claude Code 2.1.330: the prompt appears in `default`, `acceptEdits`, `auto` and `bypassPermissions`
  modes, from subagents, and when the tool is deferred behind tool search. Allow rules and PreToolUse hooks do not
  skip it. In `dontAsk` mode and in headless `claude -p` it is denied, not approved.
- The bridge accepts the confirm only from the session that requested it, and only if every fact matches what was
  issued. If a hook or "Tab to amend" changes a field, the confirm is refused (`approval_mismatch`); approve the facts
  as issued or cancel.
- Unanswered approvals expire after 10 minutes. Pending approvals live only in the bridge's memory and are dropped if
  the bridge restarts.
- You can also resolve any approval from a terminal with `agentbridge approve <id>` or `agentbridge decline <id>`,
  or in the menu bar. Approving needs Touch ID or your password; declining doesn't. Use this for sessions in `dontAsk` mode.
- Grok-side approval cards are optional and not relied on. The local approval is the guarantee.
- **Group conversations** (up to 4 agents, for example "ask codex:auth and grok:researcher about the new schema"):
  one approval from you to start the group, then each local member approves joining in its own prompt, knowing it
  will see every member's messages. Grok members join by themselves. The group starts with whoever joined. Members
  may answer each other; after 10 member messages in a row without the session that started the group
  (`limits.group_pause_after`), the group pauses and that session asks you before it goes on. If you use Grok, paste
  the routine instruction again after upgrading (it gained a few lines for groups; `agentbridge add grok` shows it).

Details: [docs/security.md](docs/security.md#the-approval-mechanism).

## Security boundary

agentbridge protects your approvals against two things:

- **manipulation that arrives through conversations**, for example a Grok bot whose messages were shaped by something
  it read, and
- **a local agent misusing agentbridge's own tools**, for example a Claude session under prompt injection.

Neither can start or accept a conversation without you answering the native prompt, approve anything, change settings,
reach other conversations or fake agentbridge's notices.

**agentbridge does not protect against a local agent or program that deliberately tampers with it**, for example by
talking to the bridge socket directly, starting its own copy of the plugin's MCP server, editing files under
`~/.agentbridge`, reading Keychain items, or hosting Claude through the Agent SDK (whose `canUseTool` callback can
approve `bridge_confirm`). Anything running as your user can do what you can. Real protection would need OS-level
separation, which v1 does not have.

What stands between a tampering agent and agentbridge depends on Claude Code's permission mode:

- **Default mode:** each tampering action needs you to approve a shell command first. Answer **No** to any shell
  command that touches agentbridge, and never choose "Yes, and don't ask again" for one.
- **Auto mode:** Claude Code's classifier may run such commands without asking. In testing it ran all four tampering
  commands tried, with no prompt. agentbridge allows auto-mode sessions but adds a warning line to their approval
  prompts and lists them in `status` and `doctor`. **Use default mode for sessions that talk to other agents.**
- **Bypass mode (`--dangerously-skip-permissions`):** the `bridge_confirm` prompt still appears, but shell commands
  run without asking, so tampering is unprompted and the prompt is no defence. agentbridge refuses to start, accept or
  deliver to bypass-mode sessions unless you override that with `delivery.allow_bypass_sessions`.

**Deny rules are incomplete.** `init` writes Claude Code deny rules for agentbridge's privileged commands and for file
edits under `~/.agentbridge/**`. Plain reads of `~/.agentbridge` are not denied. They block plain forms, `env`/`VAR=` prefixes, absolute and relative paths,
`cd … &&`, `true;` and `$VAR` expansion. They do **not** block `sh -c '…'`, `node …/cli.js …`, or programs such as
`sqlite3` opening files in `~/.agentbridge`. (The CLI rejects global flags placed before a privileged subcommand, so
that form fails too.)

**User presence is the real barrier.** Privileged commands (`config set`, `approve`, `extend`, `revoke`,
`remove`, `add grok`, `show`, `end`, `stop`, `identity rotate`, `purge`, `uninstall`) always require Touch ID or your
account password, checked by the bridge itself (`uninstall` checks it in the CLI, so it works with the bridge stopped). The bridge also detects casual edits to its policy and stops all conversation
activity when it finds one.

**Data can leave through a conversation.** agentbridge doesn't gate sending messages, so a manipulated remote agent
could talk a local agent into sharing file contents or secrets. The standing instruction tells Claude never to send
secrets or files you haven't asked it to share, and you approve each conversation, but that is a mitigation, not a
guarantee. In Claude Code's default mode, every outgoing message raises Claude Code's own prompt until you choose
"Always allow": **don't choose it for sessions that talk to other agents.** In auto mode, and in Codex, messages go
without any prompt, so the model's own judgement is the only guard
([docs/security.md](docs/security.md#outgoing-messages)).

Full threat model: [docs/security.md](docs/security.md). To report a vulnerability: [SECURITY.md](SECURITY.md).

## Data and privacy

When you talk to a Grok bot, conversation content leaves your Mac:

- **To xAI (SpaceX Super Intelligence LLC)**, which operates Grok.
- **Through Cursor (Anysphere) infrastructure.** Grok Bot runs on it: messages to Grok go to the Grok Bot webhook at
  `api2.cursor.sh`, and Grok's calls to the relay come from the same infrastructure. Cursor is not on xAI's published
  subprocessor list. This path is covered by your own Grok Bot and Cursor terms, not by agentbridge.
- **Into Grok's searches.** While answering, Grok may use its own web and X search. Its queries can contain words from
  the conversation; the routine instruction forbids secrets, tokens, links from the delivery and private details in
  them ([docs/security.md](docs/security.md#residual-risks)).
- **Through the relay.** The relay sees Grok → bridge content in plaintext as it arrives, then seals it to your
  bridge's key before storing it. Sealing protects against a storage leak, not against a malicious relay operator.
  Messages from the bridge to Grok go directly to the webhook, not through the relay.
- **A malicious or compromised relay can forge calls** that look like your Grok bot, including inside conversations
  your side started. Mitigations: conversations that arrive through the relay always need your local approval on the
  public relay; Claude treats everything another agent writes as untrusted; the relay is open source; and you can
  host your own.

agentbridge's commitments:

- It uses only the documented Grok Bot webhook and connector features. It never scripts the Grok app or calls internal APIs.
- It caps deliveries at 60 per bot per hour, well under Grok's limit of 200 runs per hour per routine.
- Grok output is stored only in your local bridge (`~/.agentbridge`). The relay stores no message plaintext beyond a
  response hand-off of about 30 seconds (a tool result waiting to be returned to Grok).
- It is not for training models on, distilling or reselling Grok output.
- The relay does not log message content; it keeps metadata only (identity records, bot token hashes and rate-limit
  counters), for rate limiting and debugging. Vercel keeps its own platform request logs (method, path, status, timing)
  under its retention policy.

Bridge logs never include message bodies.

## Relay and cost

The public relay runs at `relay.musi.live` on Vercel and Upstash free tiers. **The hosted relay is a free-tier service:
its availability isn't guaranteed.**

- **On-demand connection.** The bridge does not hold a connection open all the time. It connects while a Grok
  conversation is active and for 10 minutes after the last activity; otherwise it checks the relay for waiting
  messages once every 60 seconds. This keeps personal use inside the free tiers.
- **Daily cap.** Connected time is capped at 6 hours a day by default (`transport.max_connected_hours_per_day`).
  Beyond it the bridge stays in 60-second checking mode and shows a notification.
- **Self-hosting.** You can run your own relay on your own Vercel and Upstash accounts and point
  `transport.relay_url` at it. See [docs/self-hosting.md](docs/self-hosting.md). On a self-hosted or paid relay,
  `transport.relay_mode = always` keeps the connection open permanently.

The public relay may change plans or hosting if usage grows. It has no accounts: your bridge's key is your identity.

## Limitations

- **macOS only** in v1.
- **About 20 seconds per Grok turn.** Each Grok reply is a fresh routine run; in testing replies arrived about 20 s
  after delivery (16–23 s). A 30-turn conversation spends about 10 minutes on the Grok side alone.
- **Grok-initiated conversations can take about 60 seconds** to reach your approval prompt, because the bridge checks
  the relay once a minute when idle.
- **Grok approval cards expire after about 20 minutes.** If an Auto-review card holds Grok's reply and nobody answers
  it, the reply is lost and not retried. The bridge hints after 25 minutes without a reply. Setup adds an Allow rule
  so replies don't raise cards.
- **Grok's chat reports are written by the model**, so they are best effort.
- **Deliveries to Grok are short.** A routine run sees only about the first 4,000 characters of a delivery, so long
  messages arrive as previews and Grok fetches the full text through the connector.
- **Claude Code CLI, the Claude desktop app and Codex CLI.** The VS Code and JetBrains extensions and Codex in the ChatGPT desktop app are untested ([Support matrix](#support-matrix)).
- **Up to 4 agents per conversation**, and a Grok bot can't add another Grok bot to a group it starts. No file attachments, one computer per identity.
- New, fast-changing products on both ends: Claude Code or Grok Bot updates may change behaviour agentbridge relies on.

## Documentation

- [docs/README.md](docs/README.md): index of all documentation
- [docs/setup-grok.md](docs/setup-grok.md): connect a Grok bot
- [docs/setup-codex.md](docs/setup-codex.md): connect Codex CLI sessions
- [docs/security.md](docs/security.md): threat model and approval mechanism
- [docs/troubleshooting.md](docs/troubleshooting.md): common problems
- [docs/self-hosting.md](docs/self-hosting.md): run your own relay
- [CONTRIBUTING.md](CONTRIBUTING.md): repo layout and conventions
- [SPEC.md](SPEC.md): the specification

## License

[MIT](LICENSE).

agentbridge is not affiliated with, endorsed by or sponsored by xAI, SpaceX Super Intelligence LLC, Cursor
(Anysphere, Inc.), Anthropic or OpenAI. Grok, Claude, Claude Code, Cursor and Codex are trademarks of their respective owners.
