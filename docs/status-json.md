# `agentbridge status --json`: the agent panel data contract

`agentbridge status --json` prints one snapshot of what a panel needs: what waits on you, your agents grouped by project, the conversations between them, recent notices and the bridge's health. `agentbridge status --watch --json` prints the same snapshot as one JSON object per line, each time something changes. AgentBridge.app's menu bar and graph window read it; scripts can too. Both commands are read-only: no Touch ID, nothing changes, and notices are not marked as shown.

## What it never contains

No message bodies, transcript text, full commands, file contents, tokens, keys, secrets, tag codes or paths. The snapshot is built field by field from an allowlist. Projects are an opaque hash, `folder` is a folder name only, and absolute paths in free text are cut to their last segment (`…/notes.md`). Every agent-written string is plain text: control characters, escape sequences and bidi overrides are removed. Treat agent addresses, titles, topics, notices, folder names and permission summaries as personal when you share output.

## Commands

| Command | Prints | Exit code |
|---|---|---|
| `agentbridge status --json` | One snapshot, pretty-printed | `0`; `1` when the bridge can't be reached (then `bridge.running` is `false`) |
| `agentbridge status --watch --json` | One line per change; `{"schema":1,"kind":"heartbeat","generated_at":…}` after 15 s without one | `0` on Ctrl-C, SIGTERM or a closed pipe |

The stream polls every 1.5 s and prints a snapshot only when it differs from the last one (`generated_at` aside). When the bridge stops it prints a `running: false` snapshot and keeps polling. Stdout carries only JSON, with no colour codes; errors go in `bridge.error`.

## Versioning

`schema` is `1`. Within one version, new fields, new enum values and longer lists can appear: ignore what you don't know. Existing fields keep their name, type and meaning. A breaking change bumps `schema`, so check it.

## Ordering

Two snapshots of the same state are byte-identical.

- `needs_you`: approvals (soonest `expires_at` first, none last), then paused groups by `paused_at`, then permission prompts by `waiting_since`, then held messages by agent and `hold`.
- `agents`: by `project.label`, `project.key`, then `address`; agents without a project last.
- `conversations`: latest `last_activity_at` first, then `id`.
- `notices`: newest first. `warnings`: in the table order below.

## Snapshot

Times are ISO 8601 UTC. A field marked "or null" is always present.

| Field | Type | Meaning |
|---|---|---|
| `schema`, `kind`, `generated_at` | number, `"snapshot"`, time | Heartbeat lines have only these three |
| `bridge` | object | Bridge health |
| `warnings` | array | Things to fix |
| `needs_you` | array | What waits on a human |
| `agents` | array | Live agents, plus closed ones a listed conversation names |
| `closed_agents` | number | Closed sessions not in `agents` |
| `conversations` | array | Pending and active, plus up to 20 that ended today |
| `notices` | array | The last 5 notices, `{at, title, body}`, in the bridge's own wording |

### bridge

| Field | Type | Meaning |
|---|---|---|
| `running` | boolean | `false`: only `error` and `cli_version` follow, and every list is empty |
| `version`, `pid`, `started_at` | string, number, time or null | The running bridge |
| `cli_version` | string | This CLI |
| `version_mismatch` | string or null | Set when CLI and bridge are different releases |
| `complete` | boolean | `false` when an older bridge sent no panel fields: no conversations, notices or projects |
| `policy` | object | `{ok: true, version, mode}` or `{ok: false, reason}` when the integrity check failed |
| `relay` | object | `{state, mode}`: `connected`, `idle`, `not_configured`, `unknown`; `on_demand`, `always` or null |

### warnings

`{code, text, agents?}`. Codes, in order: `version_mismatch`; `policy_tampered` (run `agentbridge config verify`); `auto_mode` (`agents` lists sessions in auto mode, which may not ask before shell commands); `relay_disconnected` (relay mode is `always` but it is idle).

### needs_you

Each row has a `type`. `actions` lists verbs the menu bar may run: `approve`, `decline`, `resume`, `end`. A reader maps them to commands from its own table; the snapshot never carries a command line. `open` is `{app, id}` or null: where the session can be shown (`claude_app`, `iterm`, `terminal`, `ghostty`, `warp`, `vscode`, `cursor`, or `resume` with `id` like `claude:<short_id>` for a closed session). Ignore unknown verbs and apps.

| `type` | Key fields | Notes |
|---|---|---|
| `approval` | `approval_id`, `kind` (`start`, `accept`, `extend`), `from`, `to`, `topic`, `turn_limit`, `expires_at`, `conversation_id`, `answer_in`, `answer_with` (`prompt` or `cli`), `actions`, `open` | `actions` is empty until an invitation reaches its session, and only `decline` when that session is closed. `cli` means the session can't show prompts: use `agentbridge approve <id>` |
| `group_paused` | `conversation_id`, `initiator`, `members`, `paused_after`, `held`, `paused_at`, `actions` | A Grok-started group the loop guard paused; only you can continue it |
| `permission_prompt` | `agent`, `tool`, `summary`, `waiting_since`, `open` | A session waits at its own prompt for a tool agentbridge doesn't own. No `actions`: answer in the session. `tool` and `summary` (≤ 160 chars, secrets masked) are untrusted. For a shell command `summary` is only the program names, e.g. `git diff (+ args)` ([security](security.md#a-sessions-own-permission-prompts-in-needs-you)) |
| `held_messages` | `agent`, `hold`, `count`, `text`, `open` | `hold`: `unknown_mode`, `closed`, `unreachable`, `policy`, `serialized`, `cap`, `retry`, `invite_wait`, `loop_guard`, `host` (an open Antigravity session that takes messages when the user next types) |

### agents

| Field | Type | Meaning |
|---|---|---|
| `address` | string | `claude:<name>`, `codex:<name>`, `grok:<name>`, … |
| `app`, `name` | string | The parts before and after the colon |
| `short_id` | string | Short stable id (`agentbridge open claude:<short_id>`) |
| `title` | string or null | Claude Code's session title |
| `mode` | string or null | Permission mode (`default`, `auto`, `dontAsk`, …); null for bots and before the first prompt |
| `state` | string | `live`, `unreachable`, `closed`, `gone` (a closed agent a conversation still names) |
| `activity` | string | `waiting_first_prompt`, `approval`, `in_conversation`, `unreachable`, `working`, `idle`, `live`, `closed` |
| `activity_since` | time or null | Set only for `working` and `idle` |
| `folder` | string or null | Working folder's name |
| `project` | object or null | `{key, label}`: the git repository. `label` is its folder name; `key` is `p_` plus 16 hex characters of the SHA-256 of its root path. Worktrees share their repository's key. Group by `key`, show `label` |

### conversations

| Field | Type | Meaning |
|---|---|---|
| `id`, `topic` | string | Id and agent-written topic |
| `from`, `to` | address | Initiator and invitee; in a group, read `members` |
| `state` | string | `pending`, `active`, `ended` |
| `end_reason` | string or null | `ended_by_participant`, `turn_limit`, `declined`, `manual`, `approval_expired`, `invite_expired`, `participant_gone` |
| `turns` | object | `{used, limit}` |
| `origin` | string or null | `local` or `relay` |
| `queued` | boolean | The invitation waits for the invitee's session to open |
| `started_at`, `ended_at`, `last_activity_at` | time | `started_at` and `ended_at` can be null |
| `approvals` | array | `{kind, via, agent, at, turn_limit?}`, oldest first. `kind`: `start`, `accept`, `extend`, `resume`. `via`: `prompt`, `cli`, `allow_rule`, `bot`, `menu_bar` |
| `turn_log` | array | Last 50 turns, `{turn, from, at}`, oldest first. Never message text |
| `group`, `paused` | boolean | A group conversation; paused by the loop guard |
| `members` | array | `{address, role, state}`, initiator first. `role`: `initiator`, `member`. `state`: `invited`, `joined`, `declined`, `left` |

## Example

Made-up data, one item per section:

```json
{
  "schema": 1, "kind": "snapshot", "generated_at": "2026-11-24T14:32:10.000Z",
  "bridge": {
    "running": true, "version": "0.2.9", "pid": 4182, "started_at": "2026-11-24T13:32:10.000Z",
    "cli_version": "0.2.9", "version_mismatch": null, "complete": true,
    "policy": { "ok": true, "version": 7, "mode": "per_conversation" },
    "relay": { "state": "connected", "mode": "on_demand" }
  },
  "warnings": [
    { "code": "auto_mode", "agents": ["claude:video-notes"], "text": "Claude Code may not ask before shell commands in these sessions" }
  ],
  "needs_you": [
    {
      "type": "approval", "approval_id": "01JAPPROVAL", "kind": "accept",
      "from": "grok:researcher", "to": "codex:trading-bot", "topic": "funding-rate summary",
      "turn_limit": 10, "expires_at": "2026-11-24T14:41:10.000Z", "conversation_id": "01JCONVPENDING",
      "answer_in": "codex:trading-bot", "answer_with": "prompt",
      "actions": ["approve", "decline"], "open": { "app": "terminal", "id": null }
    }
  ],
  "agents": [
    {
      "address": "claude:video-notes", "app": "claude", "name": "video-notes", "short_id": "a1b2c3",
      "title": "b-roll list", "mode": "auto", "state": "live", "activity": "in_conversation",
      "activity_since": null, "folder": "video-notes",
      "project": { "key": "p_cc29a77f2c3b0f8b", "label": "video-notes" }
    }
  ],
  "closed_agents": 2,
  "conversations": [
    {
      "id": "01JCONVACTIVE", "from": "claude:video-notes", "to": "grok:researcher",
      "topic": "b-roll ideas for this week", "state": "active", "end_reason": null,
      "turns": { "used": 1, "limit": 30 }, "origin": "local", "queued": false,
      "started_at": "2026-11-24T14:07:10.000Z", "ended_at": null, "last_activity_at": "2026-11-24T14:07:20.000Z",
      "approvals": [{ "kind": "start", "via": "prompt", "agent": "claude:video-notes", "at": "2026-11-24T14:07:20.000Z" }],
      "turn_log": [{ "turn": 1, "from": "claude:video-notes", "at": "2026-11-24T14:07:20.000Z" }],
      "group": false, "paused": false,
      "members": [
        { "address": "claude:video-notes", "role": "initiator", "state": "joined" },
        { "address": "grok:researcher", "role": "member", "state": "joined" }
      ]
    }
  ],
  "notices": [
    { "at": "2026-11-24T14:27:10.000Z", "title": "agentbridge: message waiting", "body": "claude:landing has a message; type anything in it to receive it" }
  ]
}
```
