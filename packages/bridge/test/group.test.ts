// Group conversations (§6.7, §7.4 E; docs/group-conversations-design.md, "C-minimal"): members table, one start
// approval for the whole group, an accept per local member, partial starts (AP4), every message to every member (T3),
// the L3 loop guard with resume R3, leaving, Grok members, transcripts and status.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APPROVAL_PEER_RE, groupPeerLabel, toolParams, type ToolResult } from '@agentbridge/protocol';
import { openDatabase, migrate } from '../src/db/db.ts';
import { MIGRATIONS } from '../src/db/migrations.ts';
import { Store } from '../src/db/store.ts';
import { handleCli } from '../src/ipc/cli-methods.ts';
import { buildStatusJson } from '../src/cli/status-json.ts';
import type { WatchStatus } from '../src/cli/panel.ts';
import type { Caller } from '../src/core/engine.ts';
import { harness, openConversation, type Harness } from './helpers.ts';

type Who = Caller & { address: string };
interface Facts { approval_id: string; kind: 'accept'; peer: string; direction: 'incoming'; topic: string; turn_limit: number }

/** The facts of the latest group invitation a fake participant received (its peer is quoted: it has spaces). */
function groupInvite(h: Harness, pid: string): Facts & { text: string } {
  const item = h.fake.inbox(pid).filter((i) => i.notices.some((n) => n.code === 'invite')).at(-1);
  if (!item) throw new Error('no invite received');
  const n = item.notices.find((x) => x.code === 'invite')!;
  const text = n.parts.map((p) => p.text).join('\n');
  return {
    approval_id: /approval_id=([0-9A-Z]{26})/.exec(text)![1]!, kind: 'accept', peer: /peer="([^"]+)"/.exec(text)![1]!, direction: 'incoming',
    topic: n.parts.find((p) => p.kind === 'untrusted')!.text, turn_limit: Number(/turn_limit=(\d+)/.exec(text)![1]), text,
  };
}

async function startGroup(h: Harness, a: Who, peers: Who[], o: { first?: string; turn_limit?: number } = {}): Promise<{ start: ToolResult; created: ToolResult; id: string }> {
  const start = await h.tool(a, 'bridge_start_conversation', { peers: peers.map((p) => p.address), topic: 'new schema', first_message: o.first ?? 'opinions on the new schema?', ...(o.turn_limit ? { turn_limit: o.turn_limit } : {}) });
  assert.equal(start.status, 'pending_approval', JSON.stringify(start));
  const created = await h.tool(a, 'bridge_confirm', start.approval);
  await h.idle();
  return { start, created, id: created.conversation_id! };
}

/** A started group of the initiator and every peer (all accept). */
async function openGroup(h: Harness, a: Who, peers: Who[], o: { first?: string; turn_limit?: number } = {}): Promise<string> {
  const g = await startGroup(h, a, peers, o);
  for (const p of peers) { const r = await h.tool(p, 'bridge_confirm', groupInvite(h, p.participant_id)); assert.notEqual(r.status, 'failed', JSON.stringify(r)); await h.idle(); }
  assert.equal(h.store.conversation(g.id)!.state, 'active');
  return g.id;
}

const bodiesIn = (h: Harness, pid: string, cid: string): string[] => h.fake.inbox(pid).filter((i) => i.conversation?.id === cid).flatMap((i) => i.messages.map((m) => m.body));
const sent = (r: ToolResult): boolean => r.status === 'delivered' || r.status === 'handed_off';
const codesIn = (h: Harness, pid: string, cid: string): string[] => h.fake.inbox(pid).filter((i) => i.conversation?.id === cid).flatMap((i) => i.notices.map((n) => n.code));

test('migration 5: members filled from initiator/invitee, messages.to_id nullable, rows kept', () => {
  const db = openDatabase(':memory:', { migrations: MIGRATIONS.slice(0, 4) });
  const now = 1_700_000_000_000;
  for (const [id, name] of [['P1', 'a'], ['P2', 'b'], ['P3', 'c']]) {
    db.run("INSERT INTO participants (id, agent, name, display_name, state, created_at, updated_at) VALUES (?, 'fake', ?, ?, 'live', ?, ?)", id!, name!, name!, now, now);
  }
  const conv = (id: string, inv: string, state: string, turns: number): void => {
    db.run("INSERT INTO conversations (id, initiator_id, invitee_id, topic, state, turn_count, turn_limit, effective_mode, origin, created_at, updated_at) VALUES (?, 'P1', ?, 't', ?, ?, 30, 'per_conversation', 'local', ?, ?)", id, inv, state, turns, now, now);
  };
  conv('C_ACTIVE', 'P2', 'active', 3); conv('C_PENDING', 'P3', 'pending', 0); conv('C_DECLINED', 'P2', 'ended', 0);
  // accepted, then every turn given back (its deliveries failed): turn_count 0, but the invitee joined (review #6)
  conv('C_REFUNDED', 'P3', 'ended', 0);
  db.run("INSERT INTO events (ts, level, type, participant_id, conversation_id, data) VALUES (?, 'info', 'conversation_active', NULL, 'C_REFUNDED', '{}')", now);
  db.run("INSERT INTO messages (id, conversation_id, seq, turn, from_id, to_id, kind, body, status, created_at) VALUES ('M1', 'C_ACTIVE', 1, 1, 'P1', 'P2', 'message', 'hello', 'handed_off', ?)", now);
  db.run("INSERT INTO events (ts, level, type, participant_id, conversation_id, data) VALUES (?, 'info', 'conversation_approved', 'P2', 'C_ACTIVE', '{\"kind\":\"accept\",\"via\":\"cli\"}')", now);
  migrate(db, MIGRATIONS, now);
  const s = new Store(db);
  assert.deepEqual(s.members('C_ACTIVE').map((m) => [m.participant_id, m.role, m.state, m.approved_via]), [['P1', 'initiator', 'joined', null], ['P2', 'member', 'joined', 'cli']]);
  assert.deepEqual(s.members('C_PENDING').map((m) => [m.role, m.state]), [['initiator', 'joined'], ['member', 'invited']]);
  assert.deepEqual(s.members('C_DECLINED').map((m) => m.state), ['joined', 'declined']);
  assert.deepEqual(s.members('C_REFUNDED').map((m) => [m.state, m.joined_at]), [['joined', now], ['joined', now]]);
  assert.equal(s.members('C_DECLINED')[1]!.joined_at, null);
  assert.equal(s.message('M1')!.body, 'hello'); assert.equal(s.message('M1')!.to_id, 'P2');
  assert.equal(s.conversation('C_ACTIVE')!.is_group, 0);
  // a group message has no single recipient
  db.run("INSERT INTO messages (id, conversation_id, seq, turn, from_id, to_id, kind, body, status, created_at) VALUES ('M2', 'C_ACTIVE', 2, 2, 'P2', NULL, 'message', 'to all', 'accepted', ?)", now);
  assert.equal(s.message('M2')!.to_id, null);
  db.close();
});

test('two agents: unchanged, and their member rows follow accept and decline', async () => {
  const h = await harness();
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' }); const c = h.engine.registerLocal({ name: 'carol' });
  const cid = await openConversation(h, a, b);
  const conv = h.store.conversation(cid)!;
  assert.equal(conv.is_group, 0);
  assert.equal(h.store.message(conv.first_message_id!)!.to_id, b.participant_id);
  assert.deepEqual(h.store.members(cid).map((m) => [m.role, m.state, m.approved_via]), [['initiator', 'joined', 'prompt'], ['member', 'joined', 'prompt']]);
  const s = await h.tool(a, 'bridge_list_conversations', {});
  assert.equal((s.data as Array<{ members?: string[] }>)[0]!.members, undefined, 'two-agent summaries carry no member list');
  const r = await h.tool(a, 'bridge_start_conversation', { peer: c.address, topic: 't', first_message: 'x' });
  const p = await h.tool(a, 'bridge_confirm', r.approval);
  await h.idle();
  await h.tool(c, 'bridge_decline', { conversation_id: p.conversation_id });
  assert.deepEqual(h.store.members(p.conversation_id!).map((m) => m.state), ['joined', 'declined']);
  // peers with a single address is the same two-agent start
  const one = await h.tool(a, 'bridge_start_conversation', { peers: [b.address], topic: 'one', first_message: 'x' });
  assert.equal(one.approval!.peer, b.address);
  h.engine.stop();
});

test('start: peers validated; cap of 4 agents (a policy limit); peer and peers exclusive; a Grok bot cannot start a group with another bot', async () => {
  const h = await harness();
  const [a, b, c, d, e] = ['alice', 'bob', 'carol', 'dave', 'erin'].map((n) => h.engine.registerLocal({ name: n })) as [Who, Who, Who, Who, Who];
  assert.equal((await h.tool(a, 'bridge_start_conversation', { peers: [b.address, c.address, d.address, e.address], topic: 't', first_message: 'x' })).reason, 'invalid_message');
  assert.equal(toolParams['tool.bridge_start_conversation'].safeParse({ peer: b.address, peers: [c.address], topic: 't', first_message: 'x' }).success, false);
  assert.equal(toolParams['tool.bridge_start_conversation'].safeParse({ topic: 't', first_message: 'x' }).success, false);
  assert.equal((await h.tool(a, 'bridge_start_conversation', { peers: [b.address, 'fake:nobody'], topic: 't', first_message: 'x' })).reason, 'recipient_gone');
  assert.equal((await h.tool(a, 'bridge_start_conversation', { peers: [b.address, a.address], topic: 't', first_message: 'x' })).reason, 'recipient_gone');
  assert.equal((await h.tool(a, 'bridge_start_conversation', { peers: [b.address, c.address, d.address], topic: 't', first_message: 'x' })).status, 'pending_approval');
  await h.setPolicy('limits.group_max_agents', '3');
  const r = await h.tool(a, 'bridge_start_conversation', { peers: [b.address, c.address, d.address], topic: 't', first_message: 'x' });
  assert.equal(r.reason, 'invalid_message'); assert.match(r.hint!, /at most 3 agents/);
  await assert.rejects(h.setPolicy('limits.group_max_agents', '5'));
  // a deny rule on any pair refuses the whole group
  await h.setPolicy('allowlist.add', `deny ${a.address} -> ${c.address}`);
  assert.equal((await h.tool(a, 'bridge_start_conversation', { peers: [b.address, c.address], topic: 't', first_message: 'x' })).reason, 'not_allowed');
  // a Grok bot (relay caller) may start a group of local agents (grok-group.test.ts), but not one with another bot
  const bot = h.engine.createBot({ name: 'researcher', bot_id: 'b1', token_hash: 'x' });
  h.engine.createBot({ name: 'writer', bot_id: 'b2', token_hash: 'y' });
  const g = await h.tool({ participant_id: bot.id, epoch: 0 }, 'bridge_start_conversation', { peers: [b.address, 'grok:writer'], topic: 't', first_message: 'x' });
  assert.equal(g.reason, 'not_allowed');
  h.engine.stop();
});

test('§7.4 E: one start approval naming the sorted members; each local member gets its own accept invitation for the whole group', async () => {
  const h = await harness();
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' }); const c = h.engine.registerLocal({ name: 'carol' });
  const { start, created, id } = await startGroup(h, a, [c, b]);
  assert.equal(start.approval!.peer, 'fake:bob, fake:carol');
  assert.ok(APPROVAL_PEER_RE.test(start.approval!.peer));
  assert.equal(created.status, 'awaiting_local_approval');
  const conv = h.store.conversation(id)!;
  assert.equal(conv.is_group, 1); assert.equal(conv.state, 'pending');
  assert.deepEqual(h.store.members(id).map((m) => [m.role, m.state]), [['initiator', 'joined'], ['member', 'invited'], ['member', 'invited']]);
  // no message reaches anyone before the group starts
  assert.deepEqual(bodiesIn(h, b.participant_id, id), []);
  const ib = groupInvite(h, b.participant_id); const ic = groupInvite(h, c.participant_id);
  assert.equal(ib.peer, 'fake:alice (+ fake:carol)'); assert.equal(ic.peer, 'fake:alice (+ fake:bob)');
  assert.match(ib.text, /group conversation/); assert.match(ib.text, /you will see messages from all members \(fake:alice, fake:carol\)/);
  assert.match(ib.text, /every message you send goes to all of them/);
  // the confirm must repeat the group peer exactly
  const { text: _t, ...facts } = ib;
  assert.equal((await h.tool(b, 'bridge_confirm', { ...facts, peer: 'fake:alice' })).reason, 'approval_mismatch');
  assert.equal((await h.tool(b, 'bridge_confirm', { ...facts, peer: 'fake:alice (+ fake:dave)' })).reason, 'approval_mismatch');
  const r = await h.tool(b, 'bridge_confirm', facts);
  assert.equal(r.status, 'awaiting_local_approval'); assert.match(r.hint!, /every invited member/);
  await h.idle();
  assert.equal(h.store.conversation(id)!.state, 'pending');
  const { text: _u, ...fc } = ic;
  const last = await h.tool(c, 'bridge_confirm', fc);
  await h.idle();
  assert.equal(h.store.conversation(id)!.state, 'active'); assert.notEqual(last.status, 'failed');
  for (const m of [b, c]) {
    assert.deepEqual(bodiesIn(h, m.participant_id, id), ['opinions on the new schema?']);
    assert.ok(codesIn(h, m.participant_id, id).includes('group_joined'));
  }
  assert.ok(codesIn(h, a.participant_id, id).includes('group_started'));
  // provenance for the panel: start + one accept per member
  const via = h.store.members(id).map((m) => m.approved_via);
  assert.deepEqual(via, ['prompt', 'prompt', 'prompt']);
  h.engine.stop();
});

test('N4: full names when they fit in what Codex shows (60 chars), short ids when not, never cut', async () => {
  assert.equal(groupPeerLabel([{ full: 'codex:auth', short: 'codex:aaaaaa' }]), 'codex:auth');
  const long = [{ full: `codex:${'x'.repeat(30)}`, short: 'codex:k3f9aa' }, { full: `grok:${'y'.repeat(30)}`, short: 'grok:r7a2bb' }];
  assert.equal(groupPeerLabel(long, { full: 'claude:api', short: 'claude:zzzzzz' }), 'claude:zzzzzz (+ codex:k3f9aa, grok:r7a2bb)');
  const h = await harness();
  const a = h.engine.registerLocal({ name: 'api' });
  const b = h.engine.registerLocal({ name: 'auth-service-with-a-really-long-session-name' });
  const c = h.engine.registerLocal({ name: 'docs-site-also-with-a-long-name' });
  const { start } = await startGroup(h, a, [b, c]);
  const peer = start.approval!.peer;
  assert.ok(peer.length <= 60, peer);
  assert.match(peer, /^fake:[0-9a-z]{6}, fake:[0-9a-z]{6}$/);
  // short ids resolve like any address
  // bob's invite fits in full (49 chars); carol's would be 63, so it uses short ids
  assert.equal(groupInvite(h, b.participant_id).peer, 'fake:api (+ fake:docs-site-also-with-a-long-name)');
  const inv = groupInvite(h, c.participant_id);
  assert.ok(inv.peer.length <= 60); assert.match(inv.peer, /^fake:[0-9a-z]{6} \(\+ fake:[0-9a-z]{6}\)$/);
  assert.equal((await h.tool(a, 'bridge_start_conversation', { peer: peer.split(', ')[0]!, topic: 't', first_message: 'x' })).status, 'pending_approval');
  h.engine.stop();
});

test('AP4: the group starts with the members who accepted; the initiator hears who declined; a declined member gets nothing (canary)', async () => {
  const h = await harness();
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' }); const c = h.engine.registerLocal({ name: 'carol' });
  const { id } = await startGroup(h, a, [b, c], { first: 'FIRST' });
  assert.equal((await h.tool(c, 'bridge_decline', { conversation_id: id })).status, 'declined');
  await h.idle();
  assert.equal(h.store.conversation(id)!.state, 'pending');
  const { text: _t, ...fb } = groupInvite(h, b.participant_id);
  await h.tool(b, 'bridge_confirm', fb);
  await h.idle();
  assert.equal(h.store.conversation(id)!.state, 'active');
  const started = h.fake.inbox(a.participant_id).flatMap((i) => i.notices).find((n) => n.code === 'group_started')!;
  assert.match(started.text, /started with fake:bob/); assert.match(started.text, /fake:carol did not join/);
  await h.tool(b, 'bridge_send', { conversation_id: id, body: 'CANARY from bob' });
  await h.tool(a, 'bridge_send', { conversation_id: id, body: 'CANARY from alice' });
  await h.idle();
  assert.deepEqual(bodiesIn(h, a.participant_id, id), ['CANARY from bob']);
  assert.deepEqual(bodiesIn(h, c.participant_id, id), [], 'a member who declined receives no message from the group');
  assert.ok(!h.fake.inbox(c.participant_id).some((i) => i.messages.length > 0));
  assert.equal((await h.tool(c, 'bridge_send', { conversation_id: id, body: 'let me in' })).reason, 'not_participant');
  assert.equal((await h.tool(c, 'bridge_get_transcript', { conversation_id: id })).reason, 'not_participant');
  assert.ok(!(await h.tool(c, 'bridge_list_conversations', {})).data!.toString().includes(id));
  h.engine.stop();
});

test('AP4: when nobody joins, the group ends as declined and the initiator is told', async () => {
  const h = await harness();
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' }); const c = h.engine.registerLocal({ name: 'carol' });
  const { id } = await startGroup(h, a, [b, c]);
  await h.tool(b, 'bridge_decline', { conversation_id: id });
  await h.tool(c, 'bridge_end_conversation', { conversation_id: id }); // an invited member's end declines too
  await h.idle();
  const conv = h.store.conversation(id)!;
  assert.equal(conv.state, 'ended'); assert.equal(conv.end_reason, 'declined');
  const n = h.fake.inbox(a.participant_id).flatMap((i) => i.notices).find((x) => x.code === 'declined')!;
  assert.match(n.text, /Nobody joined/);
  h.engine.stop();
});

test('AP4: an invitation that expires counts as not joining; withdrawing tells members who saw it', async () => {
  const h = await harness();
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' }); const c = h.engine.registerLocal({ name: 'carol' });
  const { id } = await startGroup(h, a, [b, c]);
  const { text: _t, ...fb } = groupInvite(h, b.participant_id);
  await h.tool(b, 'bridge_confirm', fb);
  await h.clock.advance(11 * 60_000); // carol never answers (approval timeout 10 min)
  await h.idle();
  assert.equal(h.store.conversation(id)!.state, 'active');
  assert.equal(h.store.member(id, c.participant_id)!.state, 'declined');
  assert.deepEqual(bodiesIn(h, c.participant_id, id), []);
  // carol's expiry starts the pair's 10-minute cooldown, as a decline does (§8.3)
  const cool = await h.tool(a, 'bridge_start_conversation', { peers: [b.address, c.address], topic: 't', first_message: 'x' });
  assert.equal(cool.reason, 'rate_limited'); assert.match(cool.hint!, /fake:carol: cooldown/);
  await h.clock.advance(10 * 60_000);
  // withdrawal of a pending group
  const g2 = await startGroup(h, a, [b, c]);
  await h.tool(a, 'bridge_end_conversation', { conversation_id: g2.id });
  await h.idle();
  assert.equal(h.store.conversation(g2.id)!.state, 'ended');
  for (const m of [b, c]) assert.ok(codesIn(h, m.participant_id, g2.id).includes('declined'), 'withdrawn notice');
  h.engine.stop();
});

test('T3: every message goes to every other member and anyone may answer; one shared turn limit; extend covers the group', async () => {
  const h = await harness();
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' }); const c = h.engine.registerLocal({ name: 'carol' });
  const id = await openGroup(h, a, [b, c], { turn_limit: 5 });
  const r = await h.tool(b, 'bridge_send', { conversation_id: id, body: 'bob: I like it' });
  assert.ok(sent(r), r.status);
  assert.equal(h.store.message(r.message_id!)!.to_id, null);
  await h.tool(c, 'bridge_send', { conversation_id: id, body: 'carol: disagree with bob' });
  await h.idle();
  assert.deepEqual(bodiesIn(h, a.participant_id, id), ['bob: I like it', 'carol: disagree with bob']);
  assert.deepEqual(bodiesIn(h, b.participant_id, id), ['opinions on the new schema?', 'carol: disagree with bob']);
  assert.deepEqual(bodiesIn(h, c.participant_id, id), ['opinions on the new schema?', 'bob: I like it']);
  // deliveries say who is in the group and who wrote each message
  const item = h.fake.inbox(c.participant_id).filter((i) => i.messages.length).at(-1)!;
  assert.deepEqual(item.conversation!.members, ['fake:alice', 'fake:bob', 'fake:carol']);
  assert.equal(item.messages[0]!.from_address, 'fake:bob');
  assert.equal(h.store.conversation(id)!.turn_count, 3);
  // extend: one confirm raises the limit for the whole group; the approval names the other members
  const ext = await h.tool(b, 'bridge_extend_conversation', { conversation_id: id, add_turns: 5 });
  assert.equal(ext.approval!.peer, 'fake:alice, fake:carol');
  await h.tool(b, 'bridge_confirm', ext.approval);
  await h.idle();
  assert.equal(h.store.conversation(id)!.turn_limit, 10);
  for (const m of [a, c]) assert.ok(codesIn(h, m.participant_id, id).includes('extended'));
  // the shared limit: the message that reaches it is delivered to everyone, then the group ends
  for (let i = 0; i < 7; i++) await h.tool([a, b, c][i % 3]!, 'bridge_send', { conversation_id: id, body: `turn ${4 + i}` });
  await h.idle();
  const conv = h.store.conversation(id)!;
  assert.equal(conv.state, 'ended'); assert.equal(conv.end_reason, 'turn_limit');
  assert.ok(bodiesIn(h, a.participant_id, id).includes('turn 8')); assert.ok(bodiesIn(h, b.participant_id, id).includes('turn 9'));
  for (const m of [b, c]) assert.equal(bodiesIn(h, m.participant_id, id).at(-1), 'turn 10', 'the last turn reaches every member before the end');
  const summary = h.fake.inbox(b.participant_id).flatMap((i) => i.notices).find((n) => n.code === 'ended')!;
  assert.match(summary.text, /Participants: fake:alice, fake:bob, fake:carol/);
  assert.equal((await h.tool(a, 'bridge_send', { conversation_id: id, body: 'late' })).reason, 'conversation_ended');
  h.engine.stop();
});

test('L3: K member messages in a row without the initiator pause the group (hold: loop_guard), one notice; the initiator resumes it (R3)', async () => {
  const h = await harness();
  await h.setPolicy('limits.group_pause_after', '3');
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' }); const c = h.engine.registerLocal({ name: 'carol' });
  const id = await openGroup(h, a, [b, c]);
  await h.tool(b, 'bridge_send', { conversation_id: id, body: 'b1' });
  await h.tool(c, 'bridge_send', { conversation_id: id, body: 'c1' });
  const third = await h.tool(b, 'bridge_send', { conversation_id: id, body: 'b2' });
  assert.ok(sent(third), 'the K-th member message is still delivered');
  await h.idle();
  const paused = h.fake.inbox(a.participant_id).flatMap((i) => i.notices).filter((n) => n.code === 'group_paused');
  assert.equal(paused.length, 1);
  assert.match(paused[0]!.text, /sent 3 messages in a row without you/); assert.match(paused[0]!.text, /only if the user says to continue/);
  // the next member message is held for everyone
  const held = await h.tool(c, 'bridge_send', { conversation_id: id, body: 'HELD c2' });
  assert.equal(held.status, 'queued'); assert.match(held.hint!, /group paused/);
  await h.idle();
  for (const m of [a, b]) assert.ok(!bodiesIn(h, m.participant_id, id).includes('HELD c2'), 'held messages reach nobody');
  assert.ok(h.store.deliveriesOf(id).some((d) => d.hold === 'loop_guard'));
  // one held message per member while paused; no repeated pause notice
  assert.equal((await h.tool(c, 'bridge_send', { conversation_id: id, body: 'c3' })).reason, 'rate_limited');
  const heldB = await h.tool(b, 'bridge_send', { conversation_id: id, body: 'HELD b3' });
  assert.equal(heldB.status, 'queued');
  await h.idle();
  assert.equal(h.fake.inbox(a.participant_id).flatMap((i) => i.notices).filter((n) => n.code === 'group_paused').length, 1);
  // a restart keeps the pause (it is computed from the messages)
  const h2 = await h.restart();
  await h2.idle();
  for (const m of [a, b]) assert.ok(!bodiesIn(h2, m.participant_id, id).includes('HELD c2'));
  h2.engine.stop();
  // the initiator writes: the group resumes and the held messages go out, in order, before its own
  const h3 = await harness({ store: h.store, secrets: h.secrets, clock: h.clock, fake: h.fake, grok: h.grok });
  const a3 = h3.engine.registerLocal({ name: 'alice', id: a.participant_id }); const b3 = h3.engine.registerLocal({ name: 'bob', id: b.participant_id }); const c3 = h3.engine.registerLocal({ name: 'carol', id: c.participant_id });
  await h3.idle();
  const go = await h3.tool(a3, 'bridge_send', { conversation_id: id, body: 'alice: carry on' });
  assert.ok(sent(go));
  await h3.idle();
  const toB = bodiesIn(h3, b3.participant_id, id);
  assert.deepEqual(toB.slice(toB.indexOf('HELD c2')), ['HELD c2', 'alice: carry on']);
  const toC = bodiesIn(h3, c3.participant_id, id);
  assert.deepEqual(toC.slice(toC.indexOf('HELD b3')), ['HELD b3', 'alice: carry on']);
  assert.ok(bodiesIn(h3, a3.participant_id, id).includes('HELD c2'));
  // the count starts again after the initiator's message
  assert.ok(sent(await h3.tool(b3, 'bridge_send', { conversation_id: id, body: 'b4' })));
  h3.engine.stop();
});

test('L3: while paused, the last turn is kept for the initiator', async () => {
  const h = await harness();
  await h.setPolicy('limits.group_pause_after', '2');
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' }); const c = h.engine.registerLocal({ name: 'carol' });
  const id = await openGroup(h, a, [b, c], { turn_limit: 4 });
  await h.tool(b, 'bridge_send', { conversation_id: id, body: 'b1' });
  await h.tool(c, 'bridge_send', { conversation_id: id, body: 'c1' }); // turn 3; paused from here
  const r = await h.tool(b, 'bridge_send', { conversation_id: id, body: 'b2' });
  assert.equal(r.reason, 'turn_limit'); assert.match(r.hint!, /kept for fake:alice/);
  assert.notEqual((await h.tool(a, 'bridge_send', { conversation_id: id, body: 'wrap up' })).status, 'failed');
  h.engine.stop();
});

test('leaving: a member\'s end = it leaves (others told, nothing more reaches it); the initiator\'s end or the last member leaving ends the group', async () => {
  const h = await harness();
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' }); const c = h.engine.registerLocal({ name: 'carol' }); const d = h.engine.registerLocal({ name: 'dave' });
  const id = await openGroup(h, a, [b, c, d]);
  await h.tool(b, 'bridge_send', { conversation_id: id, body: 'before bob left' });
  const left = await h.tool(b, 'bridge_end_conversation', { conversation_id: id });
  assert.equal(left.status, 'delivered'); assert.deepEqual(left.data, { left: true });
  await h.idle();
  assert.equal(h.store.conversation(id)!.state, 'active');
  assert.equal(h.store.member(id, b.participant_id)!.state, 'left');
  for (const m of [a, c, d]) assert.ok(codesIn(h, m.participant_id, id).includes('member_left'));
  await h.tool(c, 'bridge_send', { conversation_id: id, body: 'CANARY after bob left' });
  await h.tool(a, 'bridge_send', { conversation_id: id, body: 'CANARY 2' });
  await h.idle();
  assert.ok(!bodiesIn(h, b.participant_id, id).some((x) => x.startsWith('CANARY')), 'a member who left receives nothing more');
  assert.equal((await h.tool(b, 'bridge_send', { conversation_id: id, body: 'x' })).reason, 'conversation_ended');
  // it reads the transcript only up to when it left
  const t = await h.tool(b, 'bridge_get_transcript', { conversation_id: id });
  const seen = (t.data as { messages: Array<{ body: string }> }).messages.map((m) => m.body);
  assert.ok(seen.includes('before bob left')); assert.ok(!seen.some((x) => x.startsWith('CANARY')));
  // the last member leaving ends it
  await h.tool(c, 'bridge_end_conversation', { conversation_id: id });
  const last = await h.tool(d, 'bridge_end_conversation', { conversation_id: id });
  assert.equal((last.data as { ended?: boolean }).ended, true);
  await h.idle();
  assert.equal(h.store.conversation(id)!.state, 'ended');
  assert.ok(codesIn(h, a.participant_id, id).includes('ended'));
  // the initiator's end ends it for everyone
  const id2 = await openGroup(h, a, [c, d]);
  await h.tool(a, 'bridge_end_conversation', { conversation_id: id2 });
  await h.idle();
  assert.equal(h.store.conversation(id2)!.state, 'ended');
  for (const m of [c, d]) assert.ok(codesIn(h, m.participant_id, id2).includes('ended'));
  h.engine.stop();
});

test('a removed member leaves the group; a removed initiator ends it', async () => {
  const h = await harness();
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' }); const c = h.engine.registerLocal({ name: 'carol' });
  const id = await openGroup(h, a, [b, c]);
  h.engine.removeParticipant(c.participant_id);
  await h.idle();
  assert.equal(h.store.conversation(id)!.state, 'active');
  assert.equal(h.store.member(id, c.participant_id)!.state, 'left');
  h.engine.removeParticipant(a.participant_id);
  await h.idle();
  assert.equal(h.store.conversation(id)!.state, 'ended');
  h.engine.stop();
});

test('Grok member: joins by itself, deliveries carry members and from, replies once per message it got', async () => {
  const h = await harness();
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' });
  const bot = h.engine.createBot({ name: 'researcher', bot_id: 'b1', token_hash: 'x' });
  const g: Caller = { participant_id: bot.id, epoch: 0 };
  const { id } = await startGroup(h, a, [b, { ...g, address: 'grok:researcher' }]);
  assert.equal(h.store.member(id, bot.id)!.state, 'joined'); assert.equal(h.store.member(id, bot.id)!.approved_via, 'bot');
  assert.deepEqual(h.grok.inbox(bot.id), [], 'nothing reaches the bot before the group starts');
  const { text: _t, ...fb } = groupInvite(h, b.participant_id);
  assert.equal(fb.peer, 'fake:alice (+ grok:researcher)');
  await h.tool(b, 'bridge_confirm', fb);
  await h.idle();
  const first = h.grok.inbox(bot.id).find((i) => i.messages.length)!;
  assert.deepEqual(first.conversation!.members, ['fake:alice', 'fake:bob', 'grok:researcher']);
  assert.equal(first.conversation!.peer_address, 'fake:alice');
  assert.equal(first.messages[0]!.from_address, 'fake:alice');
  const r1 = await h.tool(g, 'bridge_send', { conversation_id: id, body: 'grok: sources say yes' });
  assert.ok(sent(r1));
  assert.equal((await h.tool(g, 'bridge_send', { conversation_id: id, body: 'again' })).reason, 'duplicate_reply');
  await h.idle();
  assert.ok(bodiesIn(h, a.participant_id, id).includes('grok: sources say yes'));
  assert.ok(bodiesIn(h, b.participant_id, id).includes('grok: sources say yes'));
  // bob answers: the bot may reply to that one (the grok reply wait is per bot)
  await h.tool(b, 'bridge_send', { conversation_id: id, body: 'bob: which sources?' });
  await h.idle();
  const second = h.grok.inbox(bot.id).filter((i) => i.messages.length).at(-1)!;
  assert.equal(second.messages.at(-1)!.from_address, 'fake:bob');
  assert.ok(sent(await h.tool(g, 'bridge_send', { conversation_id: id, body: 'grok: these', in_reply_to: second.reply_to! })));
  // the bot's own transcript shows the group (no held message leaks)
  const t = await h.tool(g, 'bridge_get_transcript', { conversation_id: id });
  assert.ok((t.data as { messages: unknown[] }).messages.length >= 4);
  const list = await h.tool(g, 'bridge_list_conversations', {});
  assert.deepEqual((list.data as Array<{ members?: string[] }>).find((x) => (x as { id: string }).id === id)!.members, ['fake:alice', 'fake:bob', 'grok:researcher']);
  h.engine.stop();
});

test('status: conversations carry group and members (role, state); from/to kept; no message text', async () => {
  const h = await harness();
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' }); const c = h.engine.registerLocal({ name: 'carol' });
  const id = await openGroup(h, a, [b, c], { first: 'SECRET BODY' });
  await h.tool(c, 'bridge_end_conversation', { conversation_id: id });
  const two = await openConversation(h, a, b);
  const out = await handleCli({ engine: h.engine }, 'cli.status', { watch: true });
  const snap = buildStatusJson(out.result as WatchStatus, { cliVersion: 'test', nowMs: h.clock.now() });
  const g = snap.conversations.find((x) => x.id === id)!;
  assert.equal(g.group, true); assert.equal(g.from, 'fake:alice'); assert.equal(g.to, 'fake:bob');
  assert.deepEqual(g.members, [
    { address: 'fake:alice', role: 'initiator', state: 'joined' }, { address: 'fake:bob', role: 'member', state: 'joined' }, { address: 'fake:carol', role: 'member', state: 'left' },
  ]);
  const p = snap.conversations.find((x) => x.id === two)!;
  assert.equal(p.group, false); assert.deepEqual(p.members.map((m) => m.address), ['fake:alice', 'fake:bob']);
  assert.ok(!JSON.stringify(snap).includes('SECRET BODY'));
  h.engine.stop();
});

// ---------------------------------------------------------------------------------------------------------------------
// PR review fixes
// ---------------------------------------------------------------------------------------------------------------------

test('review #1: an invitation issued after every other member declined names the inviter alone, and its confirm works', async () => {
  assert.equal(groupPeerLabel([], { full: 'claude:api', short: 'claude:k3f9aa' }), 'claude:api');
  assert.ok(APPROVAL_PEER_RE.test(groupPeerLabel([], { full: 'claude:api', short: 'claude:k3f9aa' })));
  const h = await harness();
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' }); const c = h.engine.registerLocal({ name: 'carol' });
  h.engine.setLocalLive(c.participant_id, false); // carol's session is closed: her invitation waits
  const { id } = await startGroup(h, a, [b, c]);
  await h.tool(b, 'bridge_decline', { conversation_id: id });
  await h.idle();
  assert.equal(h.store.conversation(id)!.state, 'pending');
  h.engine.setLocalLive(c.participant_id, true);
  await h.idle();
  const { text, ...fc } = groupInvite(h, c.participant_id);
  assert.equal(fc.peer, 'fake:alice');
  assert.match(text, /group conversation with you \(the other invited members declined\)/);
  const r = await h.tool(c, 'bridge_confirm', fc);
  assert.notEqual(r.status, 'failed', JSON.stringify(r));
  await h.idle();
  assert.equal(h.store.conversation(id)!.state, 'active');
  assert.equal(h.store.member(id, c.participant_id)!.state, 'joined');
  assert.ok(bodiesIn(h, c.participant_id, id).includes('opinions on the new schema?'));
  h.engine.stop();
});

test('review #2: the queue expiry of a never-issued local invitation does not end a group a Grok member joined (AP4)', async () => {
  const h = await harness();
  const a = h.engine.registerLocal({ name: 'alice' }); const c = h.engine.registerLocal({ name: 'carol' });
  const bot = h.engine.createBot({ name: 'researcher', bot_id: 'b1', token_hash: 'x' });
  h.engine.setLocalLive(c.participant_id, false); // never opens: no invitation is ever issued
  const { id } = await startGroup(h, a, [c, { participant_id: bot.id, epoch: 0, address: 'grok:researcher' }]);
  assert.equal(h.store.member(id, bot.id)!.state, 'joined');
  assert.equal(h.store.conversation(id)!.invite_issued_at, null);
  await h.clock.advance(7 * 24 * 60 * 60_000 + 2 * 60_000);
  await h.idle();
  const conv = h.store.conversation(id)!;
  assert.equal(conv.state, 'active', `ended as ${conv.end_reason}`);
  assert.equal(h.store.member(id, c.participant_id)!.state, 'declined');
  assert.ok(h.grok.inbox(bot.id).some((i) => i.messages.some((m) => m.body === 'opinions on the new schema?')));
  const started = h.fake.inbox(a.participant_id).flatMap((i) => i.notices).find((n) => n.code === 'group_started')!;
  assert.match(started.text, /fake:carol did not join/);
  // with nobody joined, the same expiry still ends the group
  const d = h.engine.registerLocal({ name: 'dave' }); h.engine.setLocalLive(d.participant_id, false);
  const e = h.engine.registerLocal({ name: 'erin' }); h.engine.setLocalLive(e.participant_id, false); // carol is in her cooldown (§8.3)
  const g2 = await startGroup(h, a, [e, d]);
  await h.clock.advance(7 * 24 * 60 * 60_000 + 2 * 60_000);
  await h.idle();
  assert.equal(h.store.conversation(g2.id)!.state, 'ended');
  h.engine.stop();
});

test('review #3: a member leaving while a send to it waits gives the sender a normal result', async () => {
  const h = await harness();
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' }); const c = h.engine.registerLocal({ name: 'carol' });
  const id = await openGroup(h, a, [b, c]);
  // carol's next delivery hangs, so the one after it waits (accepted, not in flight)
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  h.fake.nextOutcome(async (_i, to) => { if (to.participant_id === c.participant_id) await gate; return { status: 'delivered' }; });
  h.fake.setParticipantOutcome(c.participant_id, async () => { await gate; return { status: 'delivered' }; });
  const toC = (): number => h.store.deliveriesOf(id).filter((d) => d.participant_id === c.participant_id).length;
  const before = toC();
  const pA = h.tool(a, 'bridge_send', { conversation_id: id, body: 'a: first' });
  await h.fake.waitFor(() => toC() === before + 1);
  const pB = h.tool(b, 'bridge_send', { conversation_id: id, body: 'b: second' });
  await h.fake.waitFor(() => toC() === before + 2);
  const t0 = Date.now();
  assert.equal((await h.tool(c, 'bridge_end_conversation', { conversation_id: id })).status, 'delivered');
  const rB = await pB;
  assert.ok(sent(rB), JSON.stringify(rB));
  assert.ok(Date.now() - t0 < 1500, 'the dropped delivery wakes the sender (no wait for the delivery timeout)');
  assert.equal(h.store.member(id, c.participant_id)!.state, 'left');
  release(); h.fake.setParticipantOutcome(c.participant_id, null);
  assert.ok(sent(await pA));
  await h.idle();
  assert.ok(!bodiesIn(h, c.participant_id, id).includes('b: second'), 'nothing more reaches a member who left');
  h.engine.stop();
});

test('review #4: a message the loop guard holds is not in other members\' transcripts until the initiator resumes', async () => {
  const h = await harness();
  await h.setPolicy('limits.group_pause_after', '2');
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' }); const c = h.engine.registerLocal({ name: 'carol' });
  const id = await openGroup(h, a, [b, c]);
  await h.tool(b, 'bridge_send', { conversation_id: id, body: 'b1' });
  await h.tool(c, 'bridge_send', { conversation_id: id, body: 'c1' });
  assert.equal((await h.tool(b, 'bridge_send', { conversation_id: id, body: 'HELD b2' })).status, 'queued');
  await h.idle();
  const bodies = async (w: Who): Promise<string[]> => ((await h.tool(w, 'bridge_get_transcript', { conversation_id: id })).data as { messages: Array<{ body: string }> }).messages.map((m) => m.body);
  assert.ok(!(await bodies(c)).includes('HELD b2'), 'a member does not read a held message');
  assert.ok(!(await bodies(a)).includes('HELD b2'), 'nor does the initiator before it resumes');
  assert.ok((await bodies(b)).includes('HELD b2'), 'its sender sees it');
  assert.ok(sent(await h.tool(a, 'bridge_send', { conversation_id: id, body: 'go on' })));
  await h.idle();
  assert.ok((await bodies(c)).includes('HELD b2'), 'after resume it is in the transcript');
  h.engine.stop();
});

test('review #5: in a group, a Grok member that does not reply triggers the 25-min hint and the no-reply notice for its sender', async () => {
  const MIN = 60_000;
  // start; bob accepts; the first message is handed off to the bot (the bot joins by itself)
  const h2 = await harness();
  const a2 = h2.engine.registerLocal({ name: 'alice' }); const b2 = h2.engine.registerLocal({ name: 'bob' });
  const bot2 = h2.engine.createBot({ name: 'researcher', bot_id: 'b1', token_hash: 'x' });
  const g2: Caller = { participant_id: bot2.id, epoch: 0 };
  h2.grok.setOutcome(() => ({ status: 'handed_off' }));
  const { id: cid } = await startGroup(h2, a2, [b2, { ...g2, address: 'grok:researcher' }]);
  const { text: _t, ...fb } = groupInvite(h2, b2.participant_id);
  await h2.tool(b2, 'bridge_confirm', fb);
  await h2.idle();
  assert.equal(h2.store.conversation(cid)!.state, 'active');
  const codesA = (): string[] => codesIn(h2, a2.participant_id, cid);
  await h2.clock.advance(26 * MIN); await h2.idle();
  assert.ok(codesA().includes('grok_waiting'), 'the 25-min hint reaches the sender');
  assert.ok(!codesIn(h2, b2.participant_id, cid).includes('grok_waiting'), 'not the other members');
  await h2.clock.advance(35 * MIN); await h2.idle();
  assert.equal(codesA().filter((x) => x === 'no_reply').length, 1, 'the no-reply notice at 1 h');
  const n = h2.fake.inbox(a2.participant_id).flatMap((i) => i.notices).find((x) => x.code === 'no_reply')!;
  assert.match(n.text, /grok:researcher has not replied for 60 minutes/);
  // bob writes; the bot replies in time: no notice for bob
  await h2.tool(b2, 'bridge_send', { conversation_id: cid, body: 'bob: anything?' });
  await h2.idle();
  await h2.clock.advance(5 * MIN);
  assert.ok(sent(await h2.tool(g2, 'bridge_send', { conversation_id: cid, body: 'grok: yes' })));
  await h2.clock.advance(70 * MIN); await h2.idle();
  assert.ok(!codesIn(h2, b2.participant_id, cid).includes('grok_waiting'));
  assert.ok(!codesIn(h2, b2.participant_id, cid).includes('no_reply'));
  h2.engine.stop();
});
