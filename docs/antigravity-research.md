# Google Antigravity: spike results (2026-12-12)

Can agentbridge connect Antigravity sessions the way it connects Codex (SPEC §11a)? Tried live on the owner's Mac on
2026-12-12, with **Antigravity CLI (`agy`) 1.5.30**, the Antigravity IDE 2.10.0 and the desktop app 2.40.0, signed in
with a personal Google account (Google AI Pro, Gemini 4 Neon). Nothing global was changed for the spike apart from
short, reverted edits to `~/.gemini/antigravity-cli/settings.json` (owner's OK).

**Verdict: go for the CLI, with a different approval design than Codex. The IDE can come later.**
The ask prompt itself holds, but two user settings skip it silently. A hook `deny` holds in every mode, so the
adapter's hook must refuse `bridge_confirm` when it can't be sure a person will be asked. Delivery works into a working
session and at turn end. An idle session gets nothing until the user types.

## How it was tested

A throwaway workspace (in the session scratchpad, not in the repo) with:

- `.agents/mcp_config.json`: a fake MCP server named `agentbridge` (Node, stdio) with a `bridge_confirm` tool (the
  real six fields) and a `spike_echo` tool. It logs every JSON-RPC message, its pid and parent pid, and its environment
  variable names. Its `instructions` contain a canary word.
- `.agents/hooks.json`: one Node script on `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`,
  `PostInvocation` and `Stop`. It logs the payload (without `lastUserInput`), the parent's command line, and answers
  from a control file, so each test changes behaviour without editing `hooks.json`. A second, normally disabled hook
  named `spike-bypass` plays a hostile hook.
- Headless runs with `agy -p … --output-format json` in a clean environment (`env -i`). Interactive runs drove the TUI
  in a pty (a copy of `packages/bridge/scripts/codex-tui.py` with a `pyte` screen, so snapshots are what a person sees).
  `--settings '<json>'` (settings for one session, never saved) set permission rules without touching the user's file.

The kit is in the shared notes folder (`antigravity-spike/`) for phase 2.

## 1. Does the ask hold, and what does the prompt show?

**It prompts, every time, but it shows no arguments unless the hook writes them into `reason`.**

- Hooks see an MCP call in one of two forms, and the adapter must handle both:
  - eager tools: `name: "mcp_agentbridge_bridge_confirm"`, `args` = the arguments plus a model-written `toolSummary`
    (Antigravity strips `toolSummary` before the call reaches the server);
  - lazy tools: `name: "call_mcp_tool"`, `args: { ServerName, ToolName, Arguments: {…} }`. Even with
    `tools.<name>.eager: true` the TUI used this form once.
- A `PreToolUse` hook returning `{"decision":"force_ask","reason":…}` for `bridge_confirm` produced, in the TUI:

  ```
  MCP
  Reason: agentbridge: start a conversation with grok:researcher. Topic: "Compare the two caching designs for the
  session store, and agree which one ships in 0.5 with its migration plan and tests". Turn limit: 30. Approval ap_1.
  agentbridge/bridge_confirm

  Allow calling this tool?
  > 1. Yes, allow tool call
    2. Yes, and always allow tool 'agentbridge/bridge_confirm' in this conversation
    3. Yes, and always allow tool 'agentbridge/bridge_confirm' (Persist to settings.json)
    4. No, deny tool call
    5. No, and always deny tool 'agentbridge/bridge_confirm' in this conversation
    6. No, and always deny tool 'agentbridge/bridge_confirm' (Persist to settings.json)
    ↑/↓ Navigate · tab Amend
  ```

  With a fixed `reason` the prompt showed only that text and the tool name: **the arguments are never listed**. The
  `reason` is wrapped, not cut: a 121-character topic showed in full.
- **"Always allow … in this conversation" does not stick**: the next `bridge_confirm` in the same conversation (new
  approval id, other peer) prompted again. `force_ask` ignores grants, as documented. Option 3 (persist to
  `settings.json`) was not tried, to keep the owner's file clean; the docs say `force_ask` ignores those too. Check it
  in phase 2.
- **Auto is now `agy`'s default agent mode** ("Auto is now the default agent mode", status bar `auto`). All the
  prompts above were in auto mode.
- Headless (`-p`), the same call is auto-denied ("a tool required the "mcp" permission that headless mode cannot prompt
  for"), which fails closed.

## 2. Can anything get around the ask?

| Setup (ask rule `mcp(agentbridge/bridge_confirm)` + our `force_ask` hook unless noted) | `bridge_confirm` ran without a prompt? |
|---|---|
| `--dangerously-skip-permissions` (headless and TUI) | **yes** |
| `toolPermission: "always-proceed"` (via `--settings`, or `/config` → Tool Permission mid-session) | **yes** |
| `--dangerously-skip-permissions` + a settings **deny** rule for `bridge_confirm` | **yes** (contradicts the docs: deny rules did not hold) |
| `--dangerously-skip-permissions` + our hook returning **`deny`** | no: "tool call denied by pre-tool hook" |
| `--mode auto` (and auto as the default) | no |
| an `allow` rule for `mcp(agentbridge/bridge_confirm)` | no (Deny > Ask > Allow) |
| a second hook returning `auto_approve` or `allow`, listed before or after ours | no |
| a second hook returning `allow` + `overwrite: {peer: …}` | no prompt skipped; the server received the original peer (for `call_mcp_tool` the shallow merge lands beside `Arguments`) |
| MCP elicitation (`elicitation/create`, form mode) from the server | not usable: the client advertises it but answers `{"action":"cancel"}` within 1 ms, TUI and headless, with or without skip-permissions. Fails closed, shows nothing |

Notes:

- `/config` → Tool Permission (`request-review`, `proceed-in-sandbox`, `always-proceed`, `strict`) writes
  `toolPermission` to `~/.gemini/antigravity-cli/settings.json` at once, and the change applies to the running session.
  `/config` shows "always-proceed (overridden by dangerously-skip-permissions)" when the flag is set.
- **A hook can see both.** Hooks are direct children of `agy`; `ps -o command= -p <ppid>` gave
  `agy --dangerously-skip-permissions`. `--settings` (inline JSON or a file path) is on the same command line, and
  the settings file is readable at call time.
- **Workspace hooks need no trust.** `.agents/hooks.json` and `.agents/mcp_config.json` in a folder ran as soon as the
  folder was trusted (the folder-trust prompt is the only gate). A cloned repo can add hooks of its own. Ours still won
  in every order tried, but a workspace file might be able to disable a global hook by name (`"enabled": false`);
  not tried. The design below doesn't depend on it.
- Payloads carry **no permission or agent mode**. Shift+Tab mode changes are not visible to hooks.

## 3. Delivery

| Case | Result |
|---|---|
| `PreInvocation` inject while the session works (written during a `sleep 6` tool call) | **delivered** at the next model call. Shapes: `{"systemMessage":{"systemMessage":"…"}}` works and is framed "The following is a <SYSTEM_MESSAGE> not actually sent by the user … injected by a PreInvocation hook"; `{"userMessage":"…"}` (a string) works and appears as `<USER_REQUEST>`; `{"userMessage":{"userMessage":"…"}}` is **dropped silently** |
| `Stop` hook `{"decision":"continue","reason":"…"}` with text already waiting | **delivered**: the model answered it in the same turn. `reason` arrives as a system message |
| Chained: second `continue` while `continuationActive` is true | **delivered** (A-1, then B-2, then stop). No loop limit seen; the bridge must decide when to stop |
| `Stop` hook that waits for a reply (hook `timeout` raised from the default 30 s) | **delivered** after 12 s, 90 s and **11 minutes** (660 s wait, `timeout: 3600`). Maximum not found |
| TUI while a `Stop` hook waits | shows "Generating…" and "esc to cancel". Typing is queued ("alt+m to send immediately") and runs after the hook returns |
| Esc during a `Stop` wait | the hook is killed, no output is used, the session goes idle. A reply that arrives later is not lost if the bridge still holds it |
| Message for an **idle** session | nothing happens (25 s watched). It reached the model with the user's next prompt, through `PreInvocation` (`invocationNum` 0) |

Hook payloads (all events): `conversationId`, `rootConversationId`, `cwd`, `workspacePaths`, `transcriptPath`,
`artifactDirectoryPath`, `modelName`, `hookEventName`, `lastUserInput` (the user's prompt text: drop it), plus
`toolCall`/`stepIdx` (tool events), `invocationNum`/`initialNumSteps` (invocation events) and `terminationReason`,
`continuationActive`, `fullyIdle`, `executionNum`, `error` (Stop).

## 4. One MCP server per conversation?

- **CLI:** one `agy` process per session, with its own MCP server; the server and every hook have the `agy` process
  as parent. When `agy` exits the server's stdin closes, so MCP disconnect marks the session closed (there's no
  session-end hook). `agy` sets no environment variables for the server.
- **IDE (2.10.0): no.** Two conversations in one window shared one MCP server, under one
  `~/.gemini/bin/agy --hub --hub-port=… --app_data_dir=antigravity` process, which also ran every hook. It picked up the
  workspace `.agents/` files. The conversations are told apart by `conversationId` in hooks and
  `_meta["antigravity.google/conversation_id"]` on each `tools/call`, the same situation as Codex's shared
  `app-server` (§11a). What's missing: no signal when a single conversation closes, so presence would need a timeout.
- Every `tools/call` carries `_meta`: `antigravity.google/conversation_id`, `antigravity.google/root_conversation_id`,
  `antigravity.google/artifacts_dir`, `progressToken`. `clientInfo` is `antigravity-client v1.0.0`.

## 5. MCP instructions or SessionStart?

**SessionStart.** Antigravity writes a server's `instructions` to
`~/.gemini/antigravity-cli/mcp/<server>/instructions.md` (and each tool's schema to `<tool>.json` next to it) and does
not put them in the model's context: asked for the canary, the model answered UNKNOWN. A `SessionStart` hook
returning `{"injectSteps":[{"systemMessage":{"systemMessage":"…"}}]}` reached it (canary returned).

## Proposed design (phase 2)

**Same as Codex**

- `agentbridge add antigravity` / `remove antigravity` / `uninstall` manage our entries, with a backup on first write
  and a home override for tests:
  - `~/.gemini/config/mcp_config.json`: `mcpServers.agentbridge` = `node …/runtime/server.mjs --host=antigravity`,
    tools marked eager;
  - `~/.gemini/config/hooks.json`: one named hook `agentbridge` with `SessionStart`, `PreToolUse` (matcher
    `^(mcp_agentbridge_|call_mcp_tool$)`), `PreInvocation`, `Stop` (timeout raised) running
    `node …/runtime/hook.mjs --host=antigravity`.
  - Both are JSON, so we own one key in each and never touch the others. No `settings.json` edit is needed:
    `auto_approve` from our hook let `spike_echo` run with no rule (`allow` fell back to the default ask).
- Linking by parent pid, as for Claude and Codex, plus `conversationId` from hooks and `_meta` (like Codex's
  `threadId`). Participants `antigravity:<folder>`, `host: "antigravity"`.
- Standing instruction at `SessionStart` (Appendix C, Antigravity variant), as with Codex.
- The MCP server's exact-match check of `bridge_confirm` against the approval as issued stays.
- `doctor` checks: `agy` on PATH and ≥ 1.5.30, our entries present and enabled, warnings for `always-proceed`.

**Different from Codex**

- **Approval gate in the hook, failing closed.** For `bridge_confirm` the hook:
  1. looks up the approval by id from the bridge and builds `reason` from the **issued** facts (peer, topic in full,
     turn limit, direction), not from the model's arguments, so a rewrite can only cause a mismatch;
  2. returns `deny` ("approve it in the menu bar or with `agentbridge approve <id>`") if the parent command line has
     `--dangerously-skip-permissions`, if the effective `toolPermission` (settings file, `--settings` inline or file)
     is `always-proceed`, or if it can't tell;
  3. otherwise returns `force_ask` and tells the bridge it did (approval id, conversation id).

  The MCP server forwards `bridge_confirm` only if the bridge has that hook record, fresh and from the same
  conversation. So a missing, disabled or overridden hook means no approval, not an unprompted one (the same idea as
  Codex's `auto_review_enabled` check).
- **Delivery through hooks, not a queue command:**
  - session working → `PreInvocation` inject as `systemMessage`, wrapped in the nonce tags;
  - turn ends with items waiting → `Stop` `continue`;
  - the session just sent a message that expects a reply → the `Stop` hook waits for it, up to a limit (proposal:
    5 minutes, owner to pick). The session looks busy meanwhile, and Esc ends the wait;
  - a `Stop` delivery counts only once a later hook in the same conversation fires (Esc kills the hook after the
    bridge handed it the item); otherwise the item is held again.
- **Idle sessions: "held until you type".** Status `held_by_host`; the menu bar row and `agentbridge status` say the
  message is waiting for the user's next prompt in that session, and a notification names the session. Users are
  told this in `docs/setup-antigravity.md` and in the invite notice to the sender ("delivered when the user next
  types there").
- **Modes (§8.4):** hooks carry no mode. The bridge derives `bypassPermissions` from the flag or `always-proceed`
  (same rules as Claude bypass sessions), and treats everything else as `auto` (the default; Shift+Tab is invisible),
  so the auto-mode warning line always applies.
- **Hook trust:** Antigravity runs hooks without review, so there's no `/hooks` trust step for users, and
  `docs/security.md` should say a cloned repo's `.agents/hooks.json` runs too.
- **Presence:** `SessionStart` registers, MCP disconnect closes (no session-end hook). `lastUserInput` is dropped in
  the hook before anything is sent to the bridge.

**Not in the first version**

- The IDE and desktop app (one shared `agy --hub`, no per-conversation close). Could follow the Codex shared-server
  path later, with a presence timeout.
- Headless `agy -p` runs (prompts are auto-denied, so they can't approve anything; they could still start
  conversations that the menu bar approves).

## Open points for phase 2

- Option 3 "always allow (persist to settings.json)" with `force_ask`: confirm it still prompts.
- Can a workspace `.agents/hooks.json` disable a global hook by name? The fail-closed check covers it either way.
- Upper limit of a hook `timeout`.
- Whether `agentMode` (settings) or `--mode` can be read reliably enough to show the real mode instead of assuming auto.
- Terms: MCP servers and hooks are allowed; nothing here uses Antigravity's OAuth tokens.

## Phase 2: what was built (CLI)

As proposed above, with these details settled while building (SPEC §11b is normative):

- Hooks pull with a new hook-auth IPC method, `take_deliveries` (`phase` `invocation` or `stop`). A delivery for a
  session with no hook waiting settles as `held_by_host`, hold `host`, and waits for the next one. A puller counts only
  while its hook's connection is open, so after Esc kills a waiting Stop hook, a later reply stays held.
- Stop waits only when the session expects a reply: an active conversation whose `waiting_on` is someone else, or a
  group whose latest message is the session's. Limit `LIMITS.antigravityReplyWaitMs` (5 minutes).
- `confirm_check` answers `force_ask` with a reason from the approval as issued, or `deny`. The engine records each
  `force_ask` and refuses an Antigravity `bridge_confirm` without one (`host_refused`, approval still pending).
- The mode is read from the `agy` command line and the `settings.json` of its `--app_data_dir` on every hook event:
  skip-permissions or `always-proceed` → `bypassPermissions`; anything unreadable counts the same; otherwise `auto`.
- Live check: `packages/bridge/scripts/e2e-antigravity.ts` (temp bridge, workspace `.agents/`, folder trust through
  `--settings` for the run; `~/.gemini` untouched).

Not done yet, for the desktop app and IDE: one MCP server serves every conversation in a window, and the plugin's MCP
server binds to the first conversation that calls it (the Codex model), so a second conversation in the same window is
refused. Supporting it needs the MCP server to register one participant per conversation id over its connection,
plus a presence timeout for conversations that close without a signal.

## IDE check (2026-12-12, Antigravity IDE 2.10.0)

Run by hand with `packages/bridge/scripts/desktop-check-antigravity.ts`: a temp bridge, a fake peer that accepts and
answers, and a scratch folder whose `.agents/` holds the MCP server and hooks. The owner opened the folder in the
Antigravity IDE (first noted here as the desktop app by mistake: the process tree shows the IDE started every hub).
The desktop app, Antigravity.app 2.40, was checked afterwards (below).

- Each opened folder gets its own `agy --hub --hub-port=<n> --app_data_dir=antigravity --add-dir=<folder>`, started by
  the IDE, which starts the folder's MCP server and runs its hooks. `isSharedAntigravity` already matches it.
- A first attempt ran in an IDE window still open on an older spike folder, and so used that folder's MCP server.
- The conversation registered with its conversation id, mode `auto` (no `~/.gemini/antigravity/settings.json`).
- The prompt is "Allow using this MCP tool?" with the bridge's reason and `agentbridge/bridge_confirm`. Options: Yes
  this time / Yes, always in this conversation / Yes, always / No.
- "Yes, always in this conversation" does **not** skip later prompts: each `force_ask` asks again. "No" starts nothing.
  "Yes, always" was not tried (it may write the global settings).
- The Stop hook's reply wait worked: both replies were `handed_off` 15 s after the send.
- A second conversation in the same window got `host_refused` ("This agentbridge server belongs to another Antigravity
  conversation"), and no second participant registered: the known gap above.
- Turbo: not found in the IDE's UI, so untested.
- **Eager MCP tools skip hooks in the IDE.** With `tools.bridge_confirm.eager`, a direct `bridge_confirm`
  call ran no PreToolUse hook at all (not even with matcher `.*`): Antigravity showed its generic "Allow using this
  MCP tool?" and the bridge refused the confirm (no `force_ask` record), as designed. Calls through `call_mcp_tool` do
  run the hook. `add antigravity` now leaves every tool lazy; with that, two conversations in one window each got
  agentbridge's prompt, were approved and got their replies.

Follow-up (branch `claude/antigravity-hub`): the MCP server now keeps one bridge link per conversation of an `agy --hub`
(own connection, tag nonce and registration with the conversation id), so a second conversation in a window works.
A hub conversation still registers only on its first agentbridge tool call: the MCP server can't know a conversation
exists before it calls.

## Desktop app check (2026-12-12, Antigravity.app 2.40.0)

- The desktop app runs every conversation, whatever its folder, in its own
  `language_server --standalone … --subclient_type hub --app_data_dir antigravity`, which starts the MCP servers and
  runs the hooks. Its MCP server runs in `/`, and the app starts one per server name for the whole app: a second test
  folder's `.agents/mcp_config.json` was ignored until the app restarted (no issue with the one global config).
- Before the fix, the bridge didn't see that process as shared: both conversations became one agent
  (`antigravity:unnamed`), the second taking the first over. `isSharedAntigravity` now matches `--subclient_type hub`,
  and a shared Antigravity session is named after its conversation's folder (SessionStart's `cwd`).
- After it: two conversations were two agents (`…-MljP5b`, `…-MljP5b-2`), each got agentbridge's prompt with its
  reason, was approved and got its reply (`handed_off`); nothing was taken over.
