// Google Antigravity host support (§11b). The same plugin runtime serves Antigravity when started with
// `--host=antigravity`. Antigravity can't post into a session from outside, so its hooks fetch deliveries from the
// bridge (PreInvocation while the session works, Stop when a turn ends), inject the standing instruction at
// SessionStart, and ask the bridge before every bridge_confirm (force_ask with the facts as issued, or deny).
// Hook payloads are camelCase JSON; `lastUserInput` (the user's prompt text) is never read.
import { SESSION_ID_RE } from '@agentbridge/protocol';
import type { HookInput } from './hook.ts';

/** The fields of an Antigravity hook payload we use (agy 1.5.30). */
export interface AntigravityHookInput {
  hookEventName?: string;
  conversationId?: string;
  rootConversationId?: string;
  cwd?: string;
  transcriptPath?: string;
  /** PreToolUse */
  toolCall?: { name?: string; args?: Record<string, unknown> };
  /** Stop */
  continuationActive?: boolean;
}

/** The MCP server's name in mcp_config.json (`agentbridge add antigravity`). Hooks see `mcp_<server>_<tool>`. */
export const ANTIGRAVITY_SERVER = 'agentbridge';

/** Antigravity's hook events, as `buildSessionEvent` (Claude Code names) understands them; null for the rest. */
export function toHookInput(a: AntigravityHookInput): HookInput | null {
  const name = a.hookEventName === 'SessionStart' ? 'SessionStart'
    : a.hookEventName === 'PreInvocation' ? 'UserPromptSubmit' // a model call: the session works
      : a.hookEventName === 'Stop' ? 'Stop' : null;
  if (!name || !isMain(a)) return null;
  return {
    hook_event_name: name, session_id: a.conversationId!, ...(name === 'SessionStart' ? { source: 'startup' } : {}),
    ...(typeof a.cwd === 'string' ? { cwd: a.cwd } : {}), ...(typeof a.transcriptPath === 'string' ? { transcript_path: a.transcriptPath } : {}),
  };
}

/** The conversation itself, not one of its subagents (their root is the main conversation). */
export function isMain(a: AntigravityHookInput): boolean {
  if (typeof a.conversationId !== 'string' || !SESSION_ID_RE.test(a.conversationId)) return false;
  return a.rootConversationId === undefined || a.rootConversationId === a.conversationId;
}

/**
 * Which agentbridge tool a PreToolUse is about: eager tools come as `mcp_agentbridge_<tool>` with the arguments,
 * lazy ones as `call_mcp_tool` with `{ ServerName, ToolName, Arguments }`. Null for any other tool.
 */
export function agentbridgeToolCall(call: AntigravityHookInput['toolCall']): { tool: string; args: Record<string, unknown> } | null {
  if (!call || typeof call.name !== 'string') return null;
  const args = call.args && typeof call.args === 'object' ? call.args : {};
  const prefix = `mcp_${ANTIGRAVITY_SERVER}_`;
  if (call.name.startsWith(prefix)) return { tool: call.name.slice(prefix.length), args };
  if (call.name === 'call_mcp_tool' && args['ServerName'] === ANTIGRAVITY_SERVER && typeof args['ToolName'] === 'string') {
    const inner = args['Arguments'];
    return { tool: args['ToolName'], args: inner && typeof inner === 'object' ? inner as Record<string, unknown> : {} };
  }
  return null;
}

/**
 * The conversation a tool call belongs to, from the metadata Antigravity adds to it: a subagent's call counts as its
 * root conversation's (`main` false), as the hooks only ever report the root. Null when the call names none.
 */
export function antigravityCaller(meta: unknown): { session: string; main: boolean } | null {
  const m = (meta && typeof meta === 'object' ? meta : {}) as Record<string, unknown>;
  const conv = m['antigravity.google/conversation_id']; const root = m['antigravity.google/root_conversation_id'];
  if (typeof conv !== 'string' || !SESSION_ID_RE.test(conv)) return null;
  if (root === undefined || root === conv) return { session: conv, main: true };
  return typeof root === 'string' && SESSION_ID_RE.test(root) ? { session: root, main: false } : null;
}

/** Hook output: text the model sees as a system message (SessionStart, PreInvocation). */
export const injectOutput = (text: string): string => JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: text } }] });
/** Stop hook output: keep the turn going with these deliveries. */
export const continueOutput = (text: string): string => JSON.stringify({ decision: 'continue', reason: text });
export const toolDecision = (decision: 'force_ask' | 'deny' | 'auto_approve' | 'allow', reason?: string): string =>
  JSON.stringify(reason ? { decision, reason } : { decision });
