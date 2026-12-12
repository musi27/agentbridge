// Local IPC contract (§10). Unix socket ~/.agentbridge/run/bridge.sock (dir 0700, socket 0600, peer UID checked),
// newline-delimited JSON frames <= 256 KB. Every method below is the complete surface; anything else -> invalid_message.
import { z } from 'zod';
import { HOST_AGENTS, zPermissionMode, zReason, zStatus } from './enums.ts';
import { zAddress, zApprovalFacts, zBody, zTopic, zTurnLimit, zUlid, zConversationSummary } from './records.ts';
import { NONCE_RE } from './ids.ts';
import { LIMITS } from './limits.ts';

export const IPC_PROTOCOL = 1;
export const IPC_PROTOCOLS_SUPPORTED = [1] as const; // current + previous (§10 versioning)

export const zIpcError = z.object({ code: z.union([zReason, z.literal('unauthenticated'), z.literal('method_not_found'), z.literal('internal'), z.literal('session_unknown')]), message: z.string(), data: z.unknown().optional() });
export type IpcError = z.infer<typeof zIpcError>;

export const zIpcFrame = z.discriminatedUnion('type', [
  z.object({ type: z.literal('req'), id: z.string().min(1).max(64), method: z.string(), params: z.unknown().optional() }),
  z.object({ type: z.literal('res'), id: z.string().min(1).max(64), result: z.unknown().optional(), error: zIpcError.optional() }),
  z.object({ type: z.literal('evt'), method: z.string(), params: z.unknown().optional() }),
]);
export type IpcFrame = z.infer<typeof zIpcFrame>;

// ---------- result returned by every bridge_* tool ----------
export const zToolResult = z.object({
  status: zStatus,
  reason: zReason.optional(),
  conversation_id: zUlid.optional(),
  message_id: zUlid.optional(),
  approval: zApprovalFacts.optional(), // with pending_approval, and awaiting_local_approval while the menu bar asks the user
  candidates: z.array(z.object({ address: zAddress, title: z.string().optional(), short_id: z.string(), folder: z.string().optional() })).optional(), // recipient_ambiguous
  warning: z.string().optional(), // e.g. AUTO_MODE_WARNING
  hint: z.string().optional(),
  data: z.unknown().optional(), // list/transcript payloads
});
export type ToolResult = z.infer<typeof zToolResult>;

// ---------- method table ----------
const zHello = z.object({ protocol: z.number().int(), client: z.enum(['plugin', 'hook', 'cli']), client_version: z.string() });
const zHelloResult = z.object({ protocol: z.number().int(), bridge_version: z.string() });

/** Where a session runs, for AgentBridge.app's "Open session": an app's short name, and an id it can open (§7.3). */
export const PLACE_RE = /^[a-z_]{1,20}(:[A-Za-z0-9:_-]{1,100})?$/;
// a place this bridge can't read never fails the registration
const zPlace = z.string().regex(PLACE_RE).optional().catch(undefined);

/** Claude Code and Codex both name sessions with a UUID. The id ends up in a command you paste into a shell (`agentbridge open`). */
export const SESSION_ID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** The Codex MCP server's tool behind the SessionStart hook that names its session (§11a). Not listed to the model. */
export const CODEX_SESSION_TOOL = 'codex_session';

/** Hook → bridge (unauthenticated; bridge verifies the socket peer is a child of claude_pid, §10). */
const zSessionEvent = z.object({
  event: z.enum(['start', 'end', 'state', 'prompt']),
  host: z.enum(HOST_AGENTS).optional(), // default claude; codex asks for the standing instruction in the result (§11a)
  claude_pid: z.number().int().positive(),
  session_id: z.string().regex(SESSION_ID_RE),
  source: z.enum(['startup', 'resume', 'clear', 'compact', 'fork']).optional(), // event=start
  permission_mode: zPermissionMode.optional(), // event=state (and any event that carries it)
  phase: z.enum(['working', 'idle']).optional(), // event=state: a prompt was submitted, or the turn ended
  transcript_path: z.string().optional(),
  cwd: z.string().optional(),
  place: zPlace, // Codex, event=start: its MCP server doesn't get the terminal's variables
  // event=prompt (0.4.7): the session waits at its own permission prompt (read-only row in "Needs you"; nothing answers it).
  // Untrusted text: the bridge cleans it again and keeps it in memory only. asked_at: when the hook started (ms).
  // agent_id: a Claude Code subagent's prompt (its row is checked against the subagent's own transcript).
  permission_prompt: z.object({ tool: z.string().max(200), summary: z.string().max(800), asked_at: z.number().int().nonnegative(), agent_id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional() }).optional(),
});

/** Antigravity hook → bridge (§11b): the session's process and conversation. Same peer check as session_event. */
const zHookSession = { claude_pid: z.number().int().positive(), session_id: z.string().regex(SESSION_ID_RE) };
/** PreInvocation (`invocation`) or Stop (`stop`): hand over what waits for this session. At `stop` the bridge may wait
 *  for a reply the session expects (LIMITS.antigravityReplyWaitMs); `texts` are rendered posts, in order. */
const zTakeDeliveries = z.object({ ...zHookSession, phase: z.enum(['invocation', 'stop']) });
const zTakeDeliveriesResult = z.object({ texts: z.array(z.string()) });
/** PreToolUse for bridge_confirm: what the prompt shows (`reason`, from the approval as issued) and whether to ask at
 *  all. `deny` when the session would not ask the user (skip-permissions, always-proceed) or the approval isn't its. */
const zConfirmCheck = z.object({ ...zHookSession, approval_id: zUlid });
const zConfirmCheckResult = z.object({ decision: z.enum(['force_ask', 'deny']), reason: z.string() });

/** Plugin MCP server → bridge. */
const zRegister = z.object({
  claude_pid: z.number().int().positive(), // the host process (claude or codex), kept under its original name
  host: z.enum(HOST_AGENTS).optional(), // default claude
  tag_nonce: z.string().regex(NONCE_RE),
  inbox: z.object({ socket: z.string().min(1), token: z.string().min(1) }).optional(), // Claude Code only (§11.3); Codex posts with codex queue
  plugin_version: z.string(),
  cwd: z.string().optional(),
  place: zPlace, // Claude Code
  session_id: z.string().regex(SESSION_ID_RE).optional(), // Codex, once known; required when its server is shared (else `session_unknown`, §11a)
});
const zRegisterResult = z.object({ participant_id: zUlid, address: zAddress, epoch: z.number().int().positive(), session_secret: z.string() });
const zReconnect = z.object({ participant_id: zUlid, session_secret: z.string(), claude_pid: z.number().int().positive() });

const zIdem = { idempotency_key: z.string().max(128).optional() };
export const toolParams = {
  'tool.bridge_list_agents': z.object({}),
  // `peer` for two agents; `peers` for a group (§6.7). Exactly one of them.
  'tool.bridge_start_conversation': z.object({ peer: zAddress.optional(), peers: z.array(zAddress).min(1).max(LIMITS.groupMaxAgents - 1).optional(), topic: zTopic, first_message: zBody, turn_limit: zTurnLimit.optional(), continues: zUlid.optional(), ...zIdem })
    .refine((a) => (a.peer === undefined) !== (a.peers === undefined), { message: 'give either peer or peers', path: ['peer'] }),
  'tool.bridge_confirm': zApprovalFacts,
  'tool.bridge_cancel': z.object({ approval_id: zUlid }),
  'tool.bridge_decline': z.object({ conversation_id: zUlid }),
  'tool.bridge_send': z.object({ conversation_id: zUlid, body: zBody, in_reply_to: zUlid.optional(), reply_expected: z.boolean().optional(), ...zIdem }),
  'tool.bridge_extend_conversation': z.object({ conversation_id: zUlid, add_turns: z.number().int().min(1).max(200) }),
  'tool.bridge_end_conversation': z.object({ conversation_id: zUlid }),
  'tool.bridge_list_conversations': z.object({}),
  'tool.bridge_get_transcript': z.object({ conversation_id: zUlid, before_seq: z.number().int().optional(), limit: z.number().int().min(1).max(200).optional() }),
} as const;

/** Bridge → plugin: posts to put into the session inbox, in order, >= 200 ms apart. Each text is unique (§8.1). */
const zDeliverEvt = z.object({ items: z.array(z.object({ post_id: zUlid, text: z.string() })).min(1), thread_id: z.string().min(1).optional() }); // thread_id: Codex session to queue into (§11a)
/** Plugin → bridge: outcome of one inbox write. Writes never report delivery (§11.3), so ok=true means handed_off. */
const zPostResult = z.object({ post_id: zUlid, ok: z.boolean(), error: z.string().optional() });

/** CLI methods (§14). `privileged` ones trigger the bridge-run user-presence check (§9.2). */
export const CLI_METHODS = {
  'cli.status': { privileged: false }, 'cli.agents': { privileged: false }, 'cli.conversations': { privileged: false },
  'cli.doctor': { privileged: false }, 'cli.logs': { privileged: false }, 'cli.open': { privileged: false }, 'cli.config_get': { privileged: false },
  'cli.show': { privileged: true }, 'cli.end': { privileged: true }, 'cli.extend': { privileged: true }, 'cli.resume': { privileged: true },
  'cli.approve': { privileged: true }, 'cli.decline': { privileged: false }, 'cli.revoke': { privileged: true }, 'cli.remove': { privileged: true },
  'cli.add_grok': { privileged: true }, 'cli.config_set': { privileged: true }, 'cli.config_verify': { privileged: true },
  'cli.identity_rotate': { privileged: true }, 'cli.purge': { privileged: true }, 'cli.stop': { privileged: true },
} as const;
export type CliMethod = keyof typeof CLI_METHODS;

export const IPC_METHODS = {
  hello: { params: zHello, result: zHelloResult, auth: 'none' },
  ping: { params: z.object({}).optional(), result: z.object({ t: z.number() }), auth: 'none' },
  session_event: { params: zSessionEvent, result: z.object({ ok: z.literal(true), context: z.string().optional() }), auth: 'hook' },
  register_session: { params: zRegister, result: zRegisterResult, auth: 'none' },
  reconnect_session: { params: zReconnect, result: zRegisterResult, auth: 'none' },
  take_deliveries: { params: zTakeDeliveries, result: zTakeDeliveriesResult, auth: 'hook' },
  confirm_check: { params: zConfirmCheck, result: zConfirmCheckResult, auth: 'hook' },
  post_result: { params: zPostResult, result: z.object({ ok: z.literal(true) }), auth: 'participant' },
} as const;

/** Bridge → plugin: a newer valid registration replaced this connection, which is closed right after.
 *  The plugin must not reconnect on its own after receiving it. */
const zReplacedEvt = z.object({ reason: z.string() });

export const IPC_EVENTS = { deliver: zDeliverEvt, replaced: zReplacedEvt } as const;

export type ToolMethod = keyof typeof toolParams;
export const TOOL_METHODS = Object.keys(toolParams) as ToolMethod[];

export { zConversationSummary };
