// Google Antigravity sessions (§11b): registration as antigravity:<name>, the standing instruction at SessionStart,
// deliveries the hooks take (held until the session asks), the bridge_confirm gate (force_ask with the issued facts, or
// deny when the session would not ask), the Stop wait for an expected reply, and setup of ~/.gemini/config.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { renderStandingInstruction, ANTIGRAVITY_WRAPPER_BULLET, IPC_METHODS, LIMITS } from '@agentbridge/protocol';
import { ipcHarness, cleanup, FakePlugin, hookEvent, inviteFacts, until, sid, type IpcHarness } from './ipc-helpers.ts';
import { IpcClient } from '../src/ipc/client.ts';
import { antigravityUnsafe, antigravitySettingsPath, isSharedAntigravity } from '../src/ipc/antigravity.ts';
import { addAntigravity, removeAntigravity, antigravityConfigured, antigravityDoctor, ANTIGRAVITY_TOOL_MATCHER } from '../src/init/antigravity.ts';

const AGY = '/Users/x/.local/bin/agy';

/** One Antigravity hook request on a fresh connection, from a hook process `hookPid` under `agyPid`. */
async function hook(h: IpcHarness, hookPid: number, agyPid: number, method: string, params: Record<string, unknown>): Promise<unknown> {
  h.peer.queue.push(hookPid); h.peer.child(hookPid, agyPid);
  const c = await IpcClient.open(h.svc.paths.socket, 'hook');
  try { return await c.request(method, params); } finally { c.close(); }
}
let nextPid = 7000;
const take = async (h: IpcHarness, agy: number, session: string, phase: 'invocation' | 'stop'): Promise<string[]> =>
  ((await hook(h, nextPid++, agy, 'take_deliveries', { claude_pid: agy, session_id: session, phase })) as { texts: string[] }).texts;
const check = async (h: IpcHarness, agy: number, session: string, approval_id: string): Promise<{ decision: string; reason: string }> =>
  (await hook(h, nextPid++, agy, 'confirm_check', { claude_pid: agy, session_id: session, approval_id })) as { decision: string; reason: string };

/** An agy session at pid `agy` in `cwd`, started and registered; returns its plugin and the SessionStart result. */
async function agySession(h: IpcHarness, agy: number, session: string, cwd: string, args = AGY): Promise<{ ag: FakePlugin; start: { context?: string | undefined } }> {
  h.peer.argv.set(agy, args);
  h.peer.queue.push(nextPid); h.peer.child(nextPid++, agy);
  const started = hookEvent(h, { event: 'start', host: 'antigravity', claude_pid: agy, session_id: session, source: 'startup', cwd });
  h.peer.queue.push(nextPid); h.peer.child(nextPid++, agy);
  const ag = await FakePlugin.connect(h, agy, { host: 'antigravity' });
  return { ag, start: IPC_METHODS.session_event.result.parse(await started) };
}

/** A Claude session at pid `claude` in `cwd`, registered, in default mode. */
async function claudeSession(h: IpcHarness, claude: number, cwd: string): Promise<FakePlugin> {
  h.peer.queue.push(nextPid); h.peer.child(nextPid++, claude);
  await hookEvent(h, { event: 'start', claude_pid: claude, session_id: sid(`c-${claude}`), source: 'startup', cwd });
  h.peer.queue.push(nextPid); h.peer.child(nextPid++, claude);
  const cl = await FakePlugin.connect(h, claude);
  h.peer.queue.push(nextPid); h.peer.child(nextPid++, claude);
  await hookEvent(h, { event: 'state', claude_pid: claude, session_id: sid(`c-${claude}`), permission_mode: 'default' });
  return cl;
}

test('antigravity: registers as antigravity:<folder> in auto mode; SessionStart gets the Antigravity standing instruction; reopen is agy --conversation', async () => {
  const h = await ipcHarness();
  try {
    const { ag, start } = await agySession(h, 3100, sid('ag-1'), '/w/api');
    assert.equal(ag.reg.address, 'antigravity:api');
    assert.equal(start.context, renderStandingInstruction(ag.nonce, 'antigravity'));
    assert.ok(start.context!.includes(ANTIGRAVITY_WRAPPER_BULLET));
    const row = h.svc.store.participant(ag.reg.participant_id)!;
    assert.equal(row.agent, 'antigravity'); assert.equal(row.session_id, sid('ag-1')); assert.equal(row.permission_mode, 'auto');
    const cli = await IpcClient.open(h.svc.paths.socket, 'cli');
    try { assert.deepEqual(await cli.request('cli.open', { address: 'antigravity:api' }), { command: `agy --conversation ${sid('ag-1')}`, cwd: '/w/api' }); } finally { cli.close(); }
    ag.close();
  } finally { await h.stop(); cleanup(h); }
});

test('antigravity: an invite waits for the session to ask; bridge_confirm counts only after the hook made Antigravity ask', async () => {
  const h = await ipcHarness();
  try {
    const { ag } = await agySession(h, 3200, sid('ag-2'), '/w/web');
    const cl = await claudeSession(h, 3300, '/w/api');
    const r = await cl.tool('bridge_start_conversation', { peer: 'antigravity:web', topic: 'name the app', first_message: 'hi antigravity' });
    assert.equal(r.status, 'pending_approval');
    await cl.tool('bridge_confirm', r.approval);
    // nothing is pushed: the session gets it when it next asks (the user types, or a turn ends)
    assert.equal(ag.posts.length, 0);
    // while held, the invite still expires as usual if nobody types there or answers in the menu bar
    await until(() => h.svc.engine.approvals.all().some((a) => a.context.kind === 'accept'));
    assert.notEqual(h.svc.engine.approvals.all().find((a) => a.context.kind === 'accept')!.expires_at, null);
    const [invite] = await take(h, 3200, sid('ag-2'), 'invocation');
    assert.match(invite!, new RegExp(`ab-notice-${ag.nonce}`));
    assert.match(invite!, /wants to start a conversation/);
    const f = inviteFacts(invite!);
    // the hook didn't ask (missing, disabled, or a setting skipped it): the approval doesn't count, and stays pending
    const early = await ag.tool('bridge_confirm', f);
    assert.equal(early.status, 'failed'); assert.equal(early.reason, 'host_refused');
    assert.match(early.hint!, /agentbridge approve/);
    // wrong session or unknown id: deny
    assert.equal((await check(h, 3200, sid('ag-other'), f.approval_id)).decision, 'deny');
    assert.equal((await check(h, 3200, sid('ag-2'), '01JZZZZZZZZZZZZZZZZZZZZZZZ')).decision, 'deny');
    // the prompt text comes from the approval as issued: Antigravity never shows the arguments
    const c = await check(h, 3200, sid('ag-2'), f.approval_id);
    assert.equal(c.decision, 'force_ask');
    assert.match(c.reason, /claude:api invites this session/); assert.match(c.reason, /"name the app"/); assert.match(c.reason, /up to 30 turns/);
    const acc = await ag.tool('bridge_confirm', f);
    // accepted; the first message waits for the session's next ask like any other delivery
    assert.ok(['delivered', 'handed_off', 'queued'].includes(acc.status), acc.status);
    assert.equal(h.svc.store.conversation(acc.conversation_id!)!.state, 'active');
    // the first message is there on the next ask
    const texts = await take(h, 3200, sid('ag-2'), 'invocation');
    assert.ok(texts.some((t) => /hi antigravity/.test(t)), texts.join('\n'));
    assert.deepEqual(await take(h, 3200, sid('ag-2'), 'invocation'), [], 'each delivery is handed over once');
    ag.close(); cl.close();
  } finally { await h.stop(); cleanup(h); }
});

test('antigravity: a message to an idle session is held, and its sender hears it waits until the user types there', async () => {
  const h = await ipcHarness();
  try {
    const { ag } = await agySession(h, 3400, sid('ag-3'), '/w/web');
    const cl = await claudeSession(h, 3500, '/w/api');
    // Antigravity starts, Claude accepts
    const r = await ag.tool('bridge_start_conversation', { peer: 'claude:api', topic: 'review', first_message: 'please review' });
    assert.equal(r.status, 'pending_approval');
    assert.equal((await check(h, 3400, sid('ag-3'), r.approval!.approval_id)).decision, 'force_ask');
    const st = await ag.tool('bridge_confirm', r.approval);
    assert.ok(['delivered', 'handed_off', 'awaiting_local_approval'].includes(st.status), JSON.stringify(st));
    const f = inviteFacts(await cl.waitPost(/approval_id=/));
    await cl.tool('bridge_confirm', f);
    await cl.waitPost(/please review/);
    const conv = st.conversation_id!;
    // Claude replies while the Antigravity session isn't asking: held, with one notice to Claude
    const sent = await cl.tool('bridge_send', { conversation_id: conv, body: 'looks good' });
    assert.equal(sent.status, 'queued'); assert.match(sent.hint!, /not working right now/);
    const msgs = h.svc.store.messages(conv, { kinds: ['message'] });
    assert.equal(msgs.at(-1)!.status, 'queued');
    // the user types: PreInvocation takes it
    const texts = await take(h, 3400, sid('ag-3'), 'invocation');
    assert.ok(texts.some((t) => /looks good/.test(t)), texts.join('\n'));
    ag.close(); cl.close();
  } finally { await h.stop(); cleanup(h); }
});

test('antigravity hub: two conversations of one desktop-app window are two participants, each with its own deliveries', async () => {
  const h = await ipcHarness();
  const HUB = 3800; const A = sid('hub-a'); const B = sid('hub-b');
  try {
    h.peer.argv.set(HUB, '/Users/x/.gemini/bin/agy --hub --hub-port=51692 --app_data_dir=antigravity --add-dir=/w/app');
    for (const s of [A, B]) { h.peer.queue.push(nextPid); h.peer.child(nextPid++, HUB); await hookEvent(h, { event: 'start', host: 'antigravity', claude_pid: HUB, session_id: s, source: 'startup', cwd: '/w/app' }); }
    // the MCP server's first link learns its conversation from the first call; later conversations get links of their own
    const plug = async (s: string): Promise<FakePlugin> => {
      h.peer.queue.push(nextPid); h.peer.child(nextPid++, HUB);
      const p = await FakePlugin.connect(h, HUB, { host: 'antigravity', register: false });
      await p.register('/w/app', s); return p;
    };
    const a = await plug(A); const b = await plug(B);
    assert.notEqual(a.reg.participant_id, b.reg.participant_id);
    assert.notEqual(a.reg.address, b.reg.address);
    assert.equal(h.svc.store.participant(a.reg.participant_id)!.session_id, A);
    assert.equal(h.svc.store.participant(b.reg.participant_id)!.session_id, B);
    assert.ok(!a.events.some((e) => e.method === 'replaced') && !b.events.some((e) => e.method === 'replaced'), 'neither replaces the other');
    // a Claude session talks to the second conversation; only that conversation's hooks receive it
    const cl = await claudeSession(h, 3900, '/w/api');
    const r = await b.tool('bridge_start_conversation', { peer: 'claude:api', topic: 'second', first_message: 'hi from b' });
    // the result sends the user to the menu bar up front, and never offers bridge_confirm
    assert.equal(r.status, 'pending_approval');
    assert.match(r.hint!, /Antigravity IDE or desktop app/); assert.match(r.hint!, new RegExp(`agentbridge approve ${r.approval!.approval_id}`));
    assert.doesNotMatch(r.hint!, /bridge_confirm/);
    // IDE and desktop-app conversations never approve in chat: Turbo may run bridge_confirm without force_ask's prompt
    const c = await check(h, HUB, B, r.approval!.approval_id);
    assert.equal(c.decision, 'deny');
    assert.match(c.reason, /Turbo/); assert.match(c.reason, new RegExp(`agentbridge approve ${r.approval!.approval_id}`));
    assert.equal((await check(h, HUB, A, r.approval!.approval_id)).decision, 'deny', 'not asked in the other conversation');
    // so a bridge_confirm that ran anyway (hook skipped) doesn't count, and the approval stays pending
    const self = await b.tool('bridge_confirm', r.approval);
    assert.equal(self.status, 'failed'); assert.equal(self.reason, 'host_refused');
    // the user approves in the menu bar instead
    const cli = await IpcClient.open(h.svc.paths.socket, 'cli');
    const st = await cli.request('cli.approve', { approval_id: r.approval!.approval_id, via: 'menu_bar' }) as { conversation_id: string };
    cli.close();
    await cl.tool('bridge_confirm', inviteFacts(await cl.waitPost(/approval_id=/)));
    await cl.waitPost(/hi from b/);
    assert.equal((await cl.tool('bridge_send', { conversation_id: st.conversation_id!, body: 'for b only' })).status, 'queued');
    assert.deepEqual(await take(h, HUB, A, 'invocation'), []);
    assert.ok((await take(h, HUB, B, 'invocation')).some((t) => /for b only/.test(t)));
    // an invite to a hub conversation: approve in the menu bar or with the CLI, not bridge_confirm
    const inv = await cl.tool('bridge_start_conversation', { peer: a.reg.address, topic: 'third', first_message: 'hi a' });
    await cl.tool('bridge_confirm', inv.approval);
    const [notice] = await take(h, HUB, A, 'invocation');
    assert.match(notice!, /wants to start a conversation/);
    assert.match(notice!, /Antigravity IDE or desktop app/); assert.match(notice!, /agentbridge approve [0-9A-Z]{26}/);
    assert.doesNotMatch(notice!, /call bridge_confirm/);
    assert.match(notice!, /To decline, call bridge_decline/);
    a.close(); b.close(); cl.close();
  } finally { await h.stop(); cleanup(h); }
});

test('antigravity desktop app: one language_server for all folders; each conversation is its own agent, named by its folder', async () => {
  const h = await ipcHarness();
  const APP = 3950; const A = sid('app-a'); const B = sid('app-b');
  try {
    h.peer.argv.set(APP, '/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --override_ide_name antigravity --subclient_type hub --app_data_dir antigravity');
    for (const [s, cwd] of [[A, '/w/api'], [B, '/w/web']] as const) { h.peer.queue.push(nextPid); h.peer.child(nextPid++, APP); await hookEvent(h, { event: 'start', host: 'antigravity', claude_pid: APP, session_id: s, source: 'startup', cwd }); }
    const plug = async (s: string): Promise<FakePlugin> => {
      h.peer.queue.push(nextPid); h.peer.child(nextPid++, APP);
      const p = await FakePlugin.connect(h, APP, { host: 'antigravity', register: false });
      await p.register('/', s); return p; // the app's MCP server runs in /
    };
    const a = await plug(A); const b = await plug(B);
    assert.deepEqual([a.reg.address, b.reg.address], ['antigravity:api', 'antigravity:web']);
    assert.equal(h.svc.store.participant(a.reg.participant_id)!.session_id, A, 'the second conversation did not take the first one over');
    assert.ok(!a.events.some((e) => e.method === 'replaced'));
    a.close(); b.close();
  } finally { await h.stop(); cleanup(h); }
});

test('antigravity: the Stop hook waits for a reply the session expects, and returns it', async () => {
  const h = await ipcHarness();
  try {
    const { ag } = await agySession(h, 3600, sid('ag-4'), '/w/web');
    const cl = await claudeSession(h, 3700, '/w/api');
    const r = await cl.tool('bridge_start_conversation', { peer: 'antigravity:web', topic: 'plan', first_message: 'your turn' });
    await cl.tool('bridge_confirm', r.approval);
    const f = inviteFacts((await take(h, 3600, sid('ag-4'), 'invocation'))[0]!);
    await check(h, 3600, sid('ag-4'), f.approval_id);
    const conv = (await ag.tool('bridge_confirm', f)).conversation_id!;
    await take(h, 3600, sid('ag-4'), 'invocation');
    // Antigravity hasn't answered yet: its Stop doesn't wait (it owes the reply, it doesn't expect one)
    assert.deepEqual(await take(h, 3600, sid('ag-4'), 'stop'), []);
    const sent = await ag.tool('bridge_send', { conversation_id: conv, body: 'answer one' });
    assert.ok(['delivered', 'handed_off'].includes(sent.status), JSON.stringify(sent));
    await cl.waitPost(/answer one/);
    // now it expects Claude's reply: Stop waits for it
    const waiting = take(h, 3600, sid('ag-4'), 'stop');
    await new Promise((res) => setTimeout(res, 300));
    await cl.tool('bridge_send', { conversation_id: conv, body: 'reply two' });
    const texts = await waiting;
    assert.ok(texts.some((t) => /reply two/.test(t)), texts.join('\n'));
    // Esc kills a waiting Stop hook: a reply after that stays held for the next prompt, never lost
    await ag.tool('bridge_send', { conversation_id: conv, body: 'answer three' });
    await cl.waitPost(/answer three/);
    h.peer.queue.push(nextPid); h.peer.child(nextPid++, 3600);
    const hc = await IpcClient.open(h.svc.paths.socket, 'hook');
    void hc.request('take_deliveries', { claude_pid: 3600, session_id: sid('ag-4'), phase: 'stop' }).catch(() => {});
    await new Promise((res) => setTimeout(res, 300));
    hc.close();
    await new Promise((res) => setTimeout(res, 100));
    const held = await cl.tool('bridge_send', { conversation_id: conv, body: 'reply four' });
    assert.equal(held.status, 'queued');
    const later = await take(h, 3600, sid('ag-4'), 'invocation');
    assert.ok(later.some((t) => /reply four/.test(t)), later.join('\n'));
    ag.close(); cl.close();
  } finally { await h.stop(); cleanup(h); }
});

test('antigravity: a session that would not ask (skip-permissions, always-proceed) counts as bypass and its confirm is denied', async () => {
  const h = await ipcHarness();
  try {
    const { ag } = await agySession(h, 3800, sid('ag-5'), '/w/one', `${AGY} --dangerously-skip-permissions`);
    assert.equal(h.svc.store.participant(ag.reg.participant_id)!.permission_mode, 'bypassPermissions');
    const r = await ag.tool('bridge_list_agents', {});
    assert.notEqual(r.status, 'failed');
    const s = await ag.tool('bridge_start_conversation', { peer: 'antigravity:one', topic: 'x', first_message: 'y' });
    assert.equal(s.status, 'failed');
    // Tool Permission set in /config while the session runs: the next hook event sees it
    const { ag: ag2 } = await agySession(h, 3900, sid('ag-6'), '/w/two');
    const cl = await claudeSession(h, 4000, '/w/api');
    const inv = await cl.tool('bridge_start_conversation', { peer: 'antigravity:two', topic: 'z', first_message: 'w' });
    await cl.tool('bridge_confirm', inv.approval);
    const f = inviteFacts((await take(h, 3900, sid('ag-6'), 'invocation'))[0]!);
    mkdirSync(join(h.root, '.gemini', 'antigravity-cli'), { recursive: true });
    writeFileSync(join(h.root, '.gemini', 'antigravity-cli', 'settings.json'), JSON.stringify({ toolPermission: 'always-proceed' }));
    const d = await check(h, 3900, sid('ag-6'), f.approval_id);
    assert.equal(d.decision, 'deny'); assert.match(d.reason, /always-proceed/); assert.match(d.reason, new RegExp(`agentbridge approve ${f.approval_id}`));
    assert.equal((await ag2.tool('bridge_confirm', f)).reason, 'host_refused');
    ag.close(); ag2.close(); cl.close();
  } finally { await h.stop(); cleanup(h); }
});

test('antigravity: reading the host process — hub, settings path, what skips the prompt', () => {
  assert.ok(isSharedAntigravity('/Users/x/.gemini/bin/agy --hub --hub-port=1234 --app_data_dir=antigravity'));
  assert.ok(isSharedAntigravity('/Applications/Antigravity.app/Contents/Resources/bin/language_server --standalone --subclient_type hub --app_data_dir antigravity'));
  assert.ok(!isSharedAntigravity('/x/language_server --subclient_type=cli'));
  assert.ok(!isSharedAntigravity(AGY));
  assert.equal(antigravitySettingsPath('agy --hub --app_data_dir=antigravity', '/h'), '/h/.gemini/antigravity/settings.json');
  assert.equal(antigravitySettingsPath(AGY, '/h'), '/h/.gemini/antigravity-cli/settings.json');
  const files: Record<string, string> = {};
  const read = (p: string): string => { if (!(p in files)) throw Object.assign(new Error('nope'), { code: 'ENOENT' }); return files[p]!; };
  assert.equal(antigravityUnsafe(AGY, '/h', read), null, 'no settings file: Antigravity asks');
  assert.match(antigravityUnsafe(null, '/h', read)!, /could not read/);
  assert.match(antigravityUnsafe(`${AGY} --dangerously-skip-permissions`, '/h', read)!, /skip-permissions/);
  assert.match(antigravityUnsafe(`${AGY} --settings {"toolPermission":"always-proceed"}`, '/h', read)!, /always-proceed/);
  files['/tmp/s.json'] = '{"toolPermission":"always-proceed"}';
  assert.match(antigravityUnsafe(`${AGY} --settings /tmp/s.json`, '/h', read)!, /--settings file/);
  files['/h/.gemini/antigravity-cli/settings.json'] = '{"toolPermission":"ask","trustedWorkspaces":[]}';
  assert.equal(antigravityUnsafe(AGY, '/h', read), null);
  files['/h/.gemini/antigravity-cli/settings.json'] = '{ not json';
  assert.match(antigravityUnsafe(AGY, '/h', read)!, /settings\.json/, 'unreadable counts as skipping');
});

test('antigravity: add/remove edit only the agentbridge keys in ~/.gemini/config, with a backup', () => {
  const home = mkdtempSync(join(tmpdir(), 'ab-agy-'));
  const env = { HOME: home };
  const dir = join(home, '.gemini', 'config');
  const o = { env, nodePath: '/usr/local/bin/node', runtimeDir: '/opt/ab/plugin/runtime', version: null };
  // fresh: both files created
  assert.equal(antigravityConfigured(env), false);
  const r = addAntigravity(o);
  assert.ok(r.ok && r.changed, r.message);
  const mcp = JSON.parse(readFileSync(join(dir, 'mcp_config.json'), 'utf8'));
  assert.deepEqual(mcp.mcpServers.agentbridge, { command: '/usr/local/bin/node', args: ['/opt/ab/plugin/runtime/server.mjs', '--host=antigravity'] }, 'no eager tools');
  const hooks = JSON.parse(readFileSync(join(dir, 'hooks.json'), 'utf8'));
  assert.deepEqual(Object.keys(hooks.agentbridge), ['SessionStart', 'PreToolUse', 'PreInvocation', 'Stop']);
  assert.equal(hooks.agentbridge.PreToolUse[0].matcher, ANTIGRAVITY_TOOL_MATCHER);
  assert.ok(new RegExp(ANTIGRAVITY_TOOL_MATCHER).test('mcp_agentbridge_bridge_confirm') && new RegExp(ANTIGRAVITY_TOOL_MATCHER).test('call_mcp_tool'));
  assert.ok(!new RegExp(ANTIGRAVITY_TOOL_MATCHER).test('run_command'));
  assert.equal(hooks.agentbridge.SessionStart[0].command, '/usr/local/bin/node /opt/ab/plugin/runtime/hook.mjs --host=antigravity');
  assert.ok(hooks.agentbridge.Stop[0].timeout > LIMITS.antigravityReplyWaitMs / 1000);
  assert.equal(antigravityConfigured(env), true);
  assert.equal(addAntigravity(o).changed, false, 'idempotent');
  // the user's own servers and hooks stay; a backup is made before the first change
  const userMcp = { mcpServers: { other: { command: 'x' }, agentbridge: mcp.mcpServers.agentbridge }, extra: 1 };
  writeFileSync(join(dir, 'mcp_config.json'), JSON.stringify(userMcp));
  writeFileSync(join(dir, 'hooks.json'), JSON.stringify({ mine: { enabled: false, Stop: [] }, agentbridge: hooks.agentbridge }));
  assert.ok(addAntigravity({ ...o, runtimeDir: '/new/runtime' }).changed);
  assert.ok(existsSync(join(dir, 'mcp_config.json.agentbridge-backup')));
  const mcp2 = JSON.parse(readFileSync(join(dir, 'mcp_config.json'), 'utf8'));
  assert.deepEqual(mcp2.mcpServers.other, { command: 'x' }); assert.equal(mcp2.extra, 1);
  assert.equal(mcp2.mcpServers.agentbridge.args[0], '/new/runtime/server.mjs');
  // remove: only our keys go
  assert.ok(removeAntigravity({ env }).changed);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'mcp_config.json'), 'utf8')), { mcpServers: { other: { command: 'x' } }, extra: 1 });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'hooks.json'), 'utf8')), { mine: { enabled: false, Stop: [] } });
  assert.equal(removeAntigravity({ env }).changed, false);
  // a file that isn't JSON is never overwritten
  writeFileSync(join(dir, 'hooks.json'), '{ broken');
  const bad = addAntigravity(o);
  assert.equal(bad.ok, false); assert.match(bad.message, /not valid JSON/);
  assert.equal(readFileSync(join(dir, 'hooks.json'), 'utf8'), '{ broken');
  // too old an agy
  assert.equal(addAntigravity({ ...o, version: '1.4.0' }).ok, false);
});

test('antigravity doctor: silent when not set up; flags missing files and always-proceed', () => {
  const home = mkdtempSync(join(tmpdir(), 'ab-agyd-'));
  const env = { HOME: home };
  assert.equal(antigravityDoctor(env), null);
  addAntigravity({ env, nodePath: '/usr/local/bin/node', runtimeDir: '/opt/ab/plugin/runtime', version: null });
  assert.equal(antigravityDoctor(env, () => true)!.ok, true);
  const gone = antigravityDoctor(env, (p) => p !== '/opt/ab/plugin/runtime/server.mjs')!;
  assert.equal(gone.ok, false); assert.match(gone.detail, /server\.mjs/); assert.equal(gone.fix, 'agentbridge add antigravity');
  mkdirSync(join(home, '.gemini', 'antigravity-cli'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{"toolPermission":"always-proceed"}');
  assert.match(antigravityDoctor(env, () => true)!.detail, /CLI: Tool Permission is "always-proceed"/);
  // the IDE's and desktop app's settings (app_data_dir antigravity) count too
  writeFileSync(join(home, '.gemini', 'antigravity-cli', 'settings.json'), '{}');
  assert.equal(antigravityDoctor(env, () => true)!.ok, true);
  mkdirSync(join(home, '.gemini', 'antigravity'), { recursive: true });
  writeFileSync(join(home, '.gemini', 'antigravity', 'settings.json'), '{"toolPermission":"always-proceed"}');
  assert.match(antigravityDoctor(env, () => true)!.detail, /desktop app: Tool Permission is "always-proceed"/);
});
