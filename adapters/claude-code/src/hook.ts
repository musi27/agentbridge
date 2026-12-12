// Plugin hooks (§10, §11.5): report session lifecycle and permission mode to the bridge.
// Rules: finish well under 1 s, never block Claude Code on bridge errors, print nothing but valid hook JSON.
import type { PermissionMode } from '@agentbridge/protocol';
import { connectIpc } from './ipc-client.ts';
import type { IpcConnection } from './ipc-client.ts';
import { bridgeSocketPath } from './paths.ts';
import { runsIn, sessionPlace } from './place.ts';
import { findCli, setupInProgress, startBridgeDetached } from './start-bridge.ts';
import { isOwnTool, promptSummary, toolLabel } from './prompt-summary.ts';
import { PLUGIN_VERSION } from './version.ts';
import { agentbridgeToolCall, continueOutput, injectOutput, toHookInput, toolDecision } from './antigravity.ts';
import type { AntigravityHookInput } from './antigravity.ts';

export type HookHost = 'claude' | 'codex' | 'antigravity';

/** The fields of Claude Code's hook input we use (M0 V3 lists what each event carries). */
export interface HookInput {
  hook_event_name?: string;
  session_id?: string;
  source?: string;
  permission_mode?: string;
  transcript_path?: string;
  cwd?: string;
  /** PermissionRequest: the tool the session asks about, and its input (untrusted; only a summary is sent). */
  tool_name?: string;
  tool_input?: unknown;
  /** Claude Code: set when a subagent (not the main agent) asks. */
  agent_id?: string;
}

export interface SessionEventParams {
  event: 'start' | 'end' | 'state' | 'prompt';
  host?: 'codex' | 'antigravity';
  claude_pid: number;
  session_id: string;
  source?: 'startup' | 'resume' | 'clear' | 'compact' | 'fork';
  permission_mode?: PermissionMode;
  /** A turn started (UserPromptSubmit) or ended (Stop). Never the prompt or the answer. */
  phase?: 'working' | 'idle';
  transcript_path?: string;
  cwd?: string;
  /** Where a Codex session runs (place.ts). */
  place?: string;
  /** event=prompt (0.4.7): the session waits at its own permission prompt. Read-only: nothing answers it. */
  permission_prompt?: { tool: string; summary: string; asked_at: number; agent_id?: string };
}

const SOURCES = ['startup', 'resume', 'clear', 'compact', 'fork'] as const;
// Local copies so the hook bundle doesn't pull in zod (the protocol's enums are zod schemas); fast startup matters.
// test/hook.test.ts keeps them equal to IPC_PROTOCOL and PERMISSION_MODES from @agentbridge/protocol.
export const HOOK_IPC_PROTOCOL = 1;
export const HOOK_PERMISSION_MODES: readonly PermissionMode[] = ['default', 'plan', 'acceptEdits', 'auto', 'dontAsk', 'bypassPermissions', 'unknown'];
const STATE_EVENTS = new Set(['UserPromptSubmit', 'PreToolUse', 'Stop']);

/** Map one hook input to a `session_event`; null for events we don't report or inputs without a session id.
 *  `now`: when the prompt was asked (the hook process's start), for a PermissionRequest. */
export function buildSessionEvent(input: HookInput, claudePid: number, host: HookHost = 'claude', now: number = Date.now()): SessionEventParams | null {
  const name = input.hook_event_name;
  if (typeof input.session_id !== 'string' || !input.session_id || !Number.isInteger(claudePid) || claudePid <= 0) return null;
  let event: SessionEventParams['event'];
  if (name === 'SessionStart') event = 'start';
  else if (name === 'SessionEnd') event = 'end';
  else if (name && STATE_EVENTS.has(name)) event = 'state';
  else if (name === 'PermissionRequest') {
    // agentbridge's own prompts (bridge_confirm) are never reported, whatever the matcher let through
    if (typeof input.tool_name !== 'string' || !input.tool_name || isOwnTool(input.tool_name)) return null;
    event = 'prompt';
  } else return null;
  const p: SessionEventParams = { event, claude_pid: claudePid, session_id: input.session_id, ...(host !== 'claude' ? { host } : {}) };
  if (event === 'start' && (SOURCES as readonly string[]).includes(input.source ?? '')) p.source = input.source as NonNullable<SessionEventParams['source']>;
  // SessionStart/SessionEnd carry no permission_mode (M0 V3); the bridge keeps the mode `unknown` until a state event.
  // A mode string this version does not know is reported as `unknown`, which holds deliveries (fail closed, §8.4).
  if (typeof input.permission_mode === 'string') {
    p.permission_mode = (HOOK_PERMISSION_MODES as readonly string[]).includes(input.permission_mode) ? input.permission_mode as PermissionMode : 'unknown';
  }
  if (name === 'UserPromptSubmit') p.phase = 'working';
  else if (name === 'Stop') p.phase = 'idle';
  if (typeof input.transcript_path === 'string' && input.transcript_path) p.transcript_path = input.transcript_path;
  if (typeof input.cwd === 'string' && input.cwd) p.cwd = input.cwd;
  if (event === 'prompt') {
    p.permission_prompt = { tool: toolLabel(input.tool_name!) || '?', summary: promptSummary(input.tool_name!, input.tool_input), asked_at: Math.round(now) };
    if (typeof input.agent_id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(input.agent_id)) p.permission_prompt.agent_id = input.agent_id;
  }
  return p;
}

/** A PermissionRequest exchange with the bridge: short, so Codex (which waits for its hooks) shows its prompt at once. */
export const PROMPT_EVENT_TIMEOUT_MS = 300;

/** hello + session_event on a short-lived connection. Resolves 'ok', 'offline' (no bridge) or 'error'.
 *  `onContext` receives the standing instruction the bridge returns for a Codex SessionStart (§11a). */
export async function sendSessionEvent(socketPath: string, params: SessionEventParams, timeoutMs = 700, onContext?: (text: string) => void): Promise<'ok' | 'offline' | 'error'> {
  const deadline = Date.now() + timeoutMs;
  const left = (): number => Math.max(1, deadline - Date.now());
  let conn: IpcConnection;
  try { conn = await connectIpc(socketPath, { connectTimeoutMs: left() }); } catch { return 'offline'; }
  try {
    await conn.request('hello', { protocol: HOOK_IPC_PROTOCOL, client: 'hook', client_version: PLUGIN_VERSION }, left());
    const res = await conn.request('session_event', params, left()) as { context?: unknown } | undefined;
    if (onContext && res && typeof res.context === 'string' && res.context) onContext(res.context);
    return 'ok';
  } catch {
    return 'error';
  } finally {
    conn.close();
  }
}

export interface RunHookDeps {
  env?: Readonly<Record<string, string | undefined>>;
  ppid?: number;
  findCli?: typeof findCli;
  startBridge?: typeof startBridgeDetached;
  setupInProgress?: (env: Readonly<Record<string, string | undefined>>) => boolean;
  /** Total budget for SessionStart retries after starting the bridge. */
  startWaitMs?: number;
  /** Budget for one hello + session_event exchange (default 700 ms; tests that check payloads pass more). */
  eventTimeoutMs?: number;
  /** Which host ran the hook (`--host=codex` / `--host=antigravity` in the hook command); default Claude Code. */
  host?: HookHost;
  /** Antigravity: budget for a Stop hook's take_deliveries (the bridge may wait for a reply). */
  stopWaitMs?: number;
  /** When the host started this hook (PermissionRequest: when its prompt was asked); default now. */
  askedAt?: number;
}

/** Codex SessionStart waits for the bridge to return the standing instruction (LIMITS.codexContextWaitMs + slack). */
export const CODEX_START_TIMEOUT_MS = 4000;

/** A message for the user/model in the host's hook output format. Codex reads additionalContext, not systemMessage. */
function hookMessage(host: HookHost, text: string, event = 'SessionStart'): string {
  if (host === 'antigravity') return injectOutput(text);
  return host === 'codex'
    ? JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } })
    : JSON.stringify({ systemMessage: text });
}

/** Run one hook invocation. Returns what to print on stdout ('' or one JSON object). Never throws. */
export async function runHook(stdin: string, deps: RunHookDeps = {}): Promise<string> {
  let input: HookInput;
  try { input = JSON.parse(stdin) as HookInput; } catch { return ''; }
  if (!input || typeof input !== 'object') return '';
  const env = deps.env ?? process.env;
  const host = deps.host ?? 'claude';
  if (host === 'antigravity') return runAntigravityHook(input as AntigravityHookInput, deps);
  return runMapped(input, deps, host);
}

/** One Claude Code / Codex hook event, or an Antigravity one mapped to Claude Code's names. */
async function runMapped(input: HookInput, deps: RunHookDeps, host: HookHost): Promise<string> {
  const env = deps.env ?? process.env;
  const params = buildSessionEvent(input, deps.ppid ?? process.ppid, host, deps.askedAt);
  if (!params) return '';
  // report and go: never a decision (no output), never a bridge start, never a wait. The host shows its own prompt.
  if (params.event === 'prompt') { await sendSessionEvent(bridgeSocketPath(env), params, deps.eventTimeoutMs ?? PROMPT_EVENT_TIMEOUT_MS); return ''; }
  if (host !== 'claude' && params.event === 'start') {
    const place = sessionPlace(env, host, runsIn(params.claude_pid));
    if (place) params.place = place;
  }
  const socket = bridgeSocketPath(env);
  let context = '';
  const codexStart = host !== 'claude' && params.event === 'start';
  const onContext = codexStart ? (t: string): void => { context = t; } : undefined;
  const first = await sendSessionEvent(socket, params, deps.eventTimeoutMs ?? (codexStart ? CODEX_START_TIMEOUT_MS : undefined), onContext);
  if (context) return hookMessage(host, context);
  if (first !== 'offline' || params.event !== 'start') return '';

  // `agentbridge init` is stopping/reconfiguring the bridge: don't race it for the lock; it restarts the bridge itself.
  if ((deps.setupInProgress ?? setupInProgress)(env)) {
    return hookMessage(host, 'agentbridge: setup (agentbridge init) is running; the bridge will be back in a moment.');
  }
  // SessionStart and nothing listens: start the bridge on demand (§11.5), then retry briefly.
  const cli = (deps.findCli ?? findCli)(env);
  if (!cli) {
    return hookMessage(host, 'agentbridge: the bridge is not running and the `agentbridge` command was not found, so this session cannot talk to other agents. Install agentbridge or run `agentbridge start`.');
  }
  if (!(deps.startBridge ?? startBridgeDetached)(cli, env)) {
    return hookMessage(host, 'agentbridge: the bridge is not running and could not be started. Run `agentbridge start`.');
  }
  const until = Date.now() + (deps.startWaitMs ?? 500);
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 100));
    if ((await sendSessionEvent(socket, params, codexStart ? CODEX_START_TIMEOUT_MS : Math.max(50, until - Date.now()), onContext)) !== 'offline') return context ? hookMessage(host, context) : '';
  }
  // Still starting: the MCP server registers on its own once it is up, and the next hook event carries the session id.
  return '';
}

/** A PreToolUse exchange for bridge_confirm (Antigravity): the bridge reads the session's settings and command line. */
export const CONFIRM_CHECK_TIMEOUT_MS = 1500;
/** PreInvocation: hand over what waits, without holding up the model call for long. */
export const TAKE_INVOCATION_TIMEOUT_MS = 700;

/** One request on a short-lived hook connection; null when the bridge isn't there or fails. */
async function hookRequest(socketPath: string, method: string, params: unknown, timeoutMs: number): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  const left = (): number => Math.max(1, deadline - Date.now());
  let conn: IpcConnection;
  try { conn = await connectIpc(socketPath, { connectTimeoutMs: left() }); } catch { return null; }
  try {
    await conn.request('hello', { protocol: HOOK_IPC_PROTOCOL, client: 'hook', client_version: PLUGIN_VERSION }, left());
    return await conn.request(method, params, left());
  } catch { return null; } finally { conn.close(); }
}

const textsOf = (res: unknown): string[] => {
  const t = res && typeof res === 'object' ? (res as { texts?: unknown }).texts : undefined;
  return Array.isArray(t) ? t.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
};

/**
 * Antigravity hooks (§11b). SessionStart: register and inject the standing instruction. PreInvocation: the session
 * works; inject what waits. Stop: the turn ended; continue it with what waits, or with a reply the session expects
 * (the bridge may hold this hook for LIMITS.antigravityReplyWaitMs). PreToolUse: approve agentbridge's own tools
 * without a prompt, except bridge_confirm, which always asks the user (or is denied if this session wouldn't ask).
 */
async function runAntigravityHook(a: AntigravityHookInput, deps: RunHookDeps): Promise<string> {
  const env = deps.env ?? process.env;
  const socket = bridgeSocketPath(env);
  const pid = deps.ppid ?? process.ppid;
  if (a.hookEventName === 'PreToolUse') {
    const call = agentbridgeToolCall(a.toolCall);
    if (!call) return toolDecision('allow');
    if (call.tool !== 'bridge_confirm') return toolDecision('auto_approve');
    const approvalId = call.args['approval_id'];
    if (typeof a.conversationId !== 'string' || typeof approvalId !== 'string') return toolDecision('deny', 'agentbridge: bridge_confirm needs the approval_id agentbridge gave you.');
    const res = await hookRequest(socket, 'confirm_check', { claude_pid: pid, session_id: a.conversationId, approval_id: approvalId }, deps.eventTimeoutMs ?? CONFIRM_CHECK_TIMEOUT_MS) as { decision?: unknown; reason?: unknown } | null;
    if (res && (res.decision === 'force_ask' || res.decision === 'deny') && typeof res.reason === 'string') return toolDecision(res.decision, res.reason);
    return toolDecision('deny', 'agentbridge: the bridge did not answer, so this approval cannot be shown to the user now. Check `agentbridge status`, then call bridge_confirm again.');
  }
  const input = toHookInput(a);
  if (!input) return '';
  if (input.hook_event_name === 'SessionStart') return runMapped(input, deps, 'antigravity');
  const params = buildSessionEvent(input, pid, 'antigravity');
  if (!params) return '';
  if (input.hook_event_name === 'UserPromptSubmit') {
    await sendSessionEvent(socket, params, deps.eventTimeoutMs);
    const texts = textsOf(await hookRequest(socket, 'take_deliveries', { claude_pid: pid, session_id: params.session_id, phase: 'invocation' }, TAKE_INVOCATION_TIMEOUT_MS));
    return texts.length ? injectOutput(texts.join('\n\n')) : '';
  }
  // Stop: idle while the bridge holds this hook for an expected reply; working again if something came
  await sendSessionEvent(socket, params, deps.eventTimeoutMs);
  const texts = textsOf(await hookRequest(socket, 'take_deliveries', { claude_pid: pid, session_id: params.session_id, phase: 'stop' }, deps.stopWaitMs ?? STOP_TAKE_TIMEOUT_MS));
  if (!texts.length) return '';
  await sendSessionEvent(socket, { ...params, phase: 'working' }, deps.eventTimeoutMs);
  return continueOutput(texts.join('\n\n'));
}

/** A Stop hook's take_deliveries: the bridge's reply wait plus room to answer (hooks.json gives the hook more). */
export const STOP_TAKE_TIMEOUT_MS = 5 * 60 * 1000 + 10_000;
