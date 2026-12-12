// Antigravity host (§11b): the hook maps Antigravity's camelCase payloads, never sends the user's prompt text,
// injects the standing instruction and deliveries as system messages, continues a turn at Stop, and gates
// bridge_confirm through the bridge (force_ask or deny); the MCP server tells conversations apart by _meta.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { IPC_METHODS, renderStandingInstruction } from '@agentbridge/protocol';
import { runHook } from '../src/hook.ts';
import { agentbridgeToolCall, antigravityCaller, isMain, toHookInput } from '../src/antigravity.ts';
import { hostFrom } from '../src/codex.ts';
import { BridgeClient } from '../src/bridge-client.ts';
import { createMcpServer } from '../src/mcp-server.ts';
import { ConversationLinks } from '../src/sessions.ts';
import { FakeBridge, IpcError, tempDir, waitFor } from './helpers.ts';

const CONV = '7c2a1e44-1b9d-4f6a-9d3e-2a6b8c0d1e2f';
const SUB = '0b0b0b0b-1b9d-4f6a-9d3e-2a6b8c0d1e2f';
const base = { conversationId: CONV, rootConversationId: CONV, cwd: '/w/web', transcriptPath: '/h/t.jsonl', lastUserInput: 'my secret prompt', modelName: 'm' };

test('antigravity: payload mapping, subagents skipped, tool names in both forms, caller from _meta', () => {
  assert.equal(hostFrom(['--host=antigravity']), 'antigravity');
  assert.deepEqual(toHookInput({ ...base, hookEventName: 'SessionStart' }), { hook_event_name: 'SessionStart', session_id: CONV, source: 'startup', cwd: '/w/web', transcript_path: '/h/t.jsonl' });
  assert.equal(toHookInput({ ...base, hookEventName: 'PreInvocation' })!.hook_event_name, 'UserPromptSubmit');
  assert.equal(toHookInput({ ...base, hookEventName: 'PostToolUse' }), null);
  assert.equal(toHookInput({ ...base, hookEventName: 'Stop', conversationId: SUB }), null, 'a subagent');
  assert.ok(!isMain({ conversationId: 'not-a-uuid' }));
  assert.deepEqual(agentbridgeToolCall({ name: 'mcp_agentbridge_bridge_confirm', args: { approval_id: 'A', toolSummary: 's' } }), { tool: 'bridge_confirm', args: { approval_id: 'A', toolSummary: 's' } });
  assert.deepEqual(agentbridgeToolCall({ name: 'call_mcp_tool', args: { ServerName: 'agentbridge', ToolName: 'bridge_confirm', Arguments: { approval_id: 'B' } } }), { tool: 'bridge_confirm', args: { approval_id: 'B' } });
  assert.equal(agentbridgeToolCall({ name: 'call_mcp_tool', args: { ServerName: 'other', ToolName: 'bridge_confirm' } }), null);
  assert.equal(agentbridgeToolCall({ name: 'read_file', args: { path: '/h/.gemini/antigravity-cli/mcp/agentbridge/bridge_confirm.json' } }), null);
  assert.deepEqual(antigravityCaller({ 'antigravity.google/conversation_id': CONV, 'antigravity.google/root_conversation_id': CONV }), { session: CONV, main: true });
  assert.deepEqual(antigravityCaller({ 'antigravity.google/conversation_id': SUB, 'antigravity.google/root_conversation_id': CONV }), { session: CONV, main: false }, 'a subagent counts as its root conversation');
  assert.equal(antigravityCaller({ 'antigravity.google/conversation_id': SUB, 'antigravity.google/root_conversation_id': 'x' }), null);
  assert.equal(antigravityCaller({}), null);
});

test('antigravity hook: SessionStart injects the instruction; PreInvocation and Stop hand over deliveries; the prompt text never leaves', async () => {
  const { dir, cleanup } = tempDir('abag-');
  const bridge = await new FakeBridge(join(dir, 'b.sock')).listen();
  const context = renderStandingInstruction('1a2b3c4d', 'antigravity');
  bridge.handlers.session_event = (p) => ((p as { event: string }).event === 'start' ? { ok: true, context } : { ok: true });
  let queue: string[] = [];
  bridge.handlers.take_deliveries = () => { const texts = queue; queue = []; return { texts }; };
  const run = (ev: Record<string, unknown>): Promise<string> => runHook(JSON.stringify(ev), { env: { AGENTBRIDGE_SOCKET: bridge.path }, ppid: 77, host: 'antigravity', eventTimeoutMs: 10_000, stopWaitMs: 10_000 });
  try {
    assert.deepEqual(JSON.parse(await run({ ...base, hookEventName: 'SessionStart' })), { injectSteps: [{ systemMessage: { systemMessage: context } }] });
    const start = bridge.calls('session_event')[0]!.params as Record<string, unknown>;
    assert.equal(start.host, 'antigravity'); assert.equal(start.claude_pid, 77); assert.equal(start.session_id, CONV);
    IPC_METHODS.session_event.params.parse(start);
    // nothing waiting: no output, the model call goes on
    assert.equal(await run({ ...base, hookEventName: 'PreInvocation' }), '');
    queue = ['<ab-msg-1a2b3c4d>hello</ab-msg-1a2b3c4d>'];
    assert.deepEqual(JSON.parse(await run({ ...base, hookEventName: 'PreInvocation' })), { injectSteps: [{ systemMessage: { systemMessage: '<ab-msg-1a2b3c4d>hello</ab-msg-1a2b3c4d>' } }] });
    assert.deepEqual(bridge.calls('take_deliveries').map((c) => (c.params as { phase: string }).phase), ['invocation', 'invocation']);
    // Stop: continue the turn with what came
    queue = ['a', 'b'];
    assert.deepEqual(JSON.parse(await run({ ...base, hookEventName: 'Stop', fullyIdle: true })), { decision: 'continue', reason: 'a\n\nb' });
    assert.equal(await run({ ...base, hookEventName: 'Stop' }), '');
    const phases = bridge.calls('session_event').map((c) => (c.params as { event: string; phase?: string }));
    assert.ok(phases.some((p) => p.event === 'state' && p.phase === 'idle'));
    assert.ok(phases.some((p) => p.event === 'state' && p.phase === 'working'), 'a continued turn is working again');
    // the user's prompt text is never sent anywhere
    assert.ok(!JSON.stringify(bridge.received).includes('my secret prompt'));
  } finally { await bridge.close(); cleanup(); }
});

test('antigravity hook: PreToolUse auto-approves agentbridge tools, asks the bridge about bridge_confirm, and fails closed', async () => {
  const { dir, cleanup } = tempDir('abag-');
  const bridge = await new FakeBridge(join(dir, 'b.sock')).listen();
  bridge.handlers.confirm_check = (p) => ((p as { approval_id: string }).approval_id === '01JABCDEFGHJKMNPQRSTVWXYZ0' ? { decision: 'force_ask', reason: 'agentbridge: start a conversation with claude:api' } : { decision: 'deny', reason: 'agentbridge: no' });
  const run = (call: Record<string, unknown>, socket = bridge.path): Promise<unknown> =>
    runHook(JSON.stringify({ ...base, hookEventName: 'PreToolUse', toolCall: call }), { env: { AGENTBRIDGE_SOCKET: socket }, ppid: 77, host: 'antigravity', eventTimeoutMs: 2000 }).then((s) => JSON.parse(s));
  try {
    assert.deepEqual(await run({ name: 'mcp_agentbridge_bridge_send', args: {} }), { decision: 'auto_approve' });
    assert.deepEqual(await run({ name: 'run_command', args: {} }), { decision: 'allow' }, 'not ours: Antigravity decides as usual');
    assert.deepEqual(await run({ name: 'mcp_agentbridge_bridge_confirm', args: { approval_id: '01JABCDEFGHJKMNPQRSTVWXYZ0' } }), { decision: 'force_ask', reason: 'agentbridge: start a conversation with claude:api' });
    assert.deepEqual(await run({ name: 'call_mcp_tool', args: { ServerName: 'agentbridge', ToolName: 'bridge_confirm', Arguments: { approval_id: '01JABCDEFGHJKMNPQRSTVWXYZ0' } } }), { decision: 'force_ask', reason: 'agentbridge: start a conversation with claude:api' });
    assert.equal(((await run({ name: 'mcp_agentbridge_bridge_confirm', args: { approval_id: '01JABCDEFGHJKMNPQRSTVWXYZ1' } })) as { decision: string }).decision, 'deny');
    assert.equal(((await run({ name: 'mcp_agentbridge_bridge_confirm', args: {} })) as { decision: string }).decision, 'deny');
    const check = bridge.calls('confirm_check')[0]!.params;
    IPC_METHODS.confirm_check.params.parse(check);
    // no bridge: deny, never a silent pass
    assert.equal(((await run({ name: 'mcp_agentbridge_bridge_confirm', args: { approval_id: '01JABCDEFGHJKMNPQRSTVWXYZ0' } }, join(dir, 'none.sock'))) as { decision: string }).decision, 'deny');
  } finally { await bridge.close(); cleanup(); }
});

test('antigravity MCP server in an agy --hub: each conversation gets its own link and tag code; subagents use their root', async () => {
  const t = tempDir(); const bridge = new FakeBridge(join(t.dir, 's')); await bridge.listen();
  const OTHER = '9d9d9d9d-1b9d-4f6a-9d3e-2a6b8c0d1e2f';
  const register = bridge.handlers.register_session!;
  bridge.handlers.register_session = (p, c) => { if (!(p as { session_id?: string }).session_id) throw new IpcError('session_unknown', 'shared'); return register(p, c); };
  bridge.handlers['tool.bridge_list_agents'] = () => ({ status: 'delivered', data: [] });
  const clientFor = (tagNonce: string, session?: string): BridgeClient => new BridgeClient({ socketPath: bridge.path, claudePid: 1, tagNonce, inbox: null, codex: { post: async () => {} }, host: 'antigravity', ...(session ? { session } : {}), pluginVersion: 't', backoff: { initialMs: 5 } });
  const client = clientFor('1a2b3c4d');
  const others = new ConversationLinks((session, nonce) => clientFor(nonce, session));
  const server = createMcpServer({ nonce: '1a2b3c4d', version: 't', caller: client, host: 'antigravity', others });
  const handler = (server as unknown as { _requestHandlers: Map<string, (r: unknown, x: unknown) => Promise<{ content: Array<{ text: string }> }>> })._requestHandlers.get('tools/call')!;
  const call = async (conv: string, root = conv): Promise<string> => (await handler({ method: 'tools/call', params: { name: 'bridge_list_agents', arguments: {}, _meta: { 'antigravity.google/conversation_id': conv, 'antigravity.google/root_conversation_id': root } } }, {})).content.map((c) => c.text).join('');
  const sessions = (): string[] => bridge.received.filter((r) => r.method === 'register_session').map((r) => (r.params as { session_id?: string }).session_id ?? '-');
  try {
    client.start();
    await waitFor(() => client.state === 'no_session');
    // the first conversation binds the server's own link and gets the standing instruction with its tag code
    assert.ok((await call(CONV)).startsWith(renderStandingInstruction('1a2b3c4d', 'antigravity')));
    // a second conversation: its own link, registered with its id, with a tag code of its own
    const second = await call(OTHER);
    assert.ok(!second.includes('1a2b3c4d'), 'not the first conversation\'s tag code');
    assert.match(second, /tag code for this session is [0-9a-f]{8}\./);
    assert.equal(others.size, 1);
    assert.ok(!(await call(OTHER)).includes('tag code'), 'the instruction comes once');
    // a subagent of the second conversation uses that conversation's link; nothing new registers
    await call(SUB, OTHER);
    assert.equal(others.size, 1);
    assert.deepEqual(sessions().filter((x) => x !== '-'), [CONV, OTHER]);
    assert.ok(!(await call(CONV)).includes('another Antigravity conversation'));
  } finally { client.stop(); others.stop(); await bridge.close(); t.cleanup(); }
});

test('conversation links: made once each, least recently used closed past the cap, all closed on stop', () => {
  const made: string[] = []; const stopped: string[] = [];
  const links = new ConversationLinks((s) => { made.push(s); return { callTool: async () => ({ status: 'delivered' }), start: () => {}, stop: () => { stopped.push(s); } }; }, 2);
  assert.equal(links.get('a')!.fresh, true); assert.equal(links.get('a')!.fresh, false);
  links.get('b'); links.get('a'); links.get('c');
  assert.deepEqual(stopped, ['b'], 'b was least recently used');
  assert.notEqual(links.get('a')!.nonce, links.get('c')!.nonce);
  links.stop(); assert.deepEqual(stopped.sort(), ['a', 'b', 'c']); assert.equal(links.get('d'), null);
});
