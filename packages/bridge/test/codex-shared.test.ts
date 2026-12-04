// Plain `codex` sessions share one background server (§11a): every session's MCP server and hooks have the same parent
// process, so only the session id tells them apart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderStandingInstruction } from '@agentbridge/protocol';
import { ipcHarness, cleanup, FakePlugin, hookEvent, sid, sleep, type IpcHarness } from './ipc-helpers.ts';

const SERVER = 800; // the shared server's pid
let child = 8000;
const hook = (h: IpcHarness, pid: number, session: string, e: Record<string, unknown>): Promise<unknown> => {
  h.peer.queue.push(++child); h.peer.child(child, pid);
  return hookEvent(h, { host: 'codex', claude_pid: pid, session_id: sid(session), ...e });
};
/** Open a session like Codex does: its MCP server starts first, the hooks run at the first prompt. */
async function open(h: IpcHarness, session: string, cwd: string, o: { mode?: string; source?: string } = {}): Promise<FakePlugin & { context?: string | undefined }> {
  h.peer.sharedCodex.add(SERVER);
  h.peer.queue.push(++child); h.peer.child(child, SERVER);
  const p: FakePlugin & { context?: string | undefined } = await FakePlugin.connect(h, SERVER, { host: 'codex', register: false });
  await p.register(cwd).catch(() => {}); // the session isn't known yet
  const start = hook(h, SERVER, session, { event: 'start', source: o.source ?? 'startup', cwd, permission_mode: o.mode ?? 'default' });
  if (!p.reg) await p.register(cwd, sid(session));
  p.context = (await start as { context?: string }).context;
  return p;
}
async function claude(h: IpcHarness): Promise<FakePlugin> {
  h.peer.queue.push(++child); h.peer.child(child, 950);
  await hookEvent(h, { event: 'start', claude_pid: 950, session_id: sid('claude'), source: 'startup', cwd: '/w/lead' });
  h.peer.queue.push(++child); h.peer.child(child, 950);
  const cl = await FakePlugin.connect(h, 950);
  await hookEvent(h, { event: 'state', claude_pid: 950, session_id: sid('claude'), permission_mode: 'default' });
  return cl;
}
const row = (h: IpcHarness, p: FakePlugin) => h.svc.store.participant(p.reg.participant_id)!;

test('shared Codex server: two open sessions are two agents, each with its own tag code and session id', async () => {
  const h = await ipcHarness();
  try {
    const a = await open(h, 'a', '/w/test-api'); const b = await open(h, 'b', '/w/cart-api');
    assert.equal(a.reg.address, 'codex:test-api'); assert.equal(b.reg.address, 'codex:cart-api');
    assert.equal(a.context, renderStandingInstruction(a.nonce, 'codex')); assert.equal(b.context, renderStandingInstruction(b.nonce, 'codex'));
    assert.equal(row(h, a).session_id, sid('a')); assert.equal(row(h, b).session_id, sid('b'));
    assert.deepEqual([row(h, a).state, row(h, b).state], ['live', 'live']); assert.equal(a.events.length, 0, 'never replaced');
    // a third one in the same folder is its own agent too
    const c = await open(h, 'c', '/w/cart-api'); assert.equal(c.reg.address, 'codex:cart-api-2');
    // closing one leaves the others
    b.close(); await sleep(50);
    assert.deepEqual([row(h, a).state, row(h, b).state, row(h, c).state], ['live', 'closed', 'live']);
    a.close(); c.close();
  } finally { await h.stop(); cleanup(h); }
});

test('shared Codex server: an invitation for a closed session never reaches the next one', async () => {
  const h = await ipcHarness();
  try {
    const a = await open(h, 'a', '/w/test-api'); a.close(); await sleep(50);
    const cl = await claude(h);
    const r = await cl.tool('bridge_start_conversation', { peer: 'codex:test-api', topic: 'secret plan', first_message: 'for test-api only' });
    await cl.tool('bridge_confirm', r.approval);
    const b = await open(h, 'b', '/w/cart-api'); await sleep(300);
    assert.deepEqual(b.posts, []);
    const again = await open(h, 'a', '/w/test-api', { source: 'resume' });
    assert.equal(again.reg.participant_id, a.reg.participant_id);
    await again.waitPost(/secret plan/);
    assert.ok(again.threads.every((t) => t === sid('a'))); assert.deepEqual(b.posts, []);
    cl.close(); b.close(); again.close();
  } finally { await h.stop(); cleanup(h); }
});

test('shared Codex server: one session\'s permission mode and turns never count for another', async () => {
  const h = await ipcHarness();
  try {
    const a = await open(h, 'a', '/w/test-api', { mode: 'bypassPermissions' }); const b = await open(h, 'b', '/w/cart-api');
    await hook(h, SERVER, 'b', { event: 'state', permission_mode: 'default', phase: 'working' });
    assert.equal(row(h, a).permission_mode, 'bypassPermissions'); assert.equal(row(h, b).permission_mode, 'default');
    assert.equal(h.svc.engine.turnOf(row(h, a))!.state, 'idle'); assert.equal(h.svc.engine.turnOf(row(h, b))!.state, 'working');
    a.close(); b.close();
  } finally { await h.stop(); cleanup(h); }
});

test('shared Codex server: a server that does not know its session is refused, and gets no agent', async () => {
  const h = await ipcHarness();
  try {
    h.peer.sharedCodex.add(SERVER);
    h.peer.queue.push(++child); h.peer.child(child, SERVER);
    const p = await FakePlugin.connect(h, SERVER, { host: 'codex', register: false });
    await assert.rejects(p.register('/w/test-api'), /runs several sessions/);
    assert.deepEqual(h.svc.store.participants(), []);
    p.close();
  } finally { await h.stop(); cleanup(h); }
});

test('shared Codex server: a session filed under another folder\'s agent by an older version gets its own', async () => {
  const h = await ipcHarness();
  try {
    const a = await open(h, 'a', '/w/test-api'); a.close(); await sleep(50);
    h.svc.store.upsertSession({ session_id: sid('b'), participant_id: a.reg.participant_id, claude_pid: SERVER, source: 'startup', transcript_path: null, cwd: '/w/cart-api', linked_from: sid('a'), created_at: 1, last_seen_at: 1 });
    const b = await open(h, 'b', '/w/cart-api', { source: 'resume' });
    assert.equal(b.reg.address, 'codex:cart-api');
    b.close();
  } finally { await h.stop(); cleanup(h); }
});

test('a session resumed in a second terminal never changes the first one\'s permission mode', async () => {
  const h = await ipcHarness();
  try {
    void hook(h, 960, 'a', { event: 'start', source: 'startup', cwd: '/w/web', permission_mode: 'bypassPermissions' });
    h.peer.queue.push(++child); h.peer.child(child, 960);
    const first = await FakePlugin.connect(h, 960, { host: 'codex', cwd: '/w/web' });
    void hook(h, 970, 'a', { event: 'start', source: 'resume', cwd: '/w/web', permission_mode: 'default' }).catch(() => {}); // its MCP server isn't up yet
    await sleep(100); await hook(h, 970, 'a', { event: 'state', permission_mode: 'default' });
    assert.equal(row(h, first).permission_mode, 'bypassPermissions');
    first.close();
  } finally { await h.stop(); cleanup(h); }
});
