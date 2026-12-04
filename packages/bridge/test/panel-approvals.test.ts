// Approving and declining from AgentBridge.app (TODO item 39, SPEC §7.3): who is told, what the session's own prompt gets
// when it is answered afterwards, and what needs Touch ID.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CliMethod } from '@agentbridge/protocol';
import { handleCli } from '../src/ipc/cli-methods.ts';
import { harness, lastInvite, openConversation, type Harness } from './helpers.ts';

const cli = (h: Harness, m: string, p: unknown) => handleCli({ engine: h.engine }, m as CliMethod, p);
const approve = (h: Harness, id: string) => cli(h, 'cli.approve', { approval_id: id, via: 'menu_bar' });
const decline = (h: Harness, id: string) => cli(h, 'cli.decline', { approval_id: id });
const notices = (h: Harness, pid: string, code: string) => h.fake.inbox(pid).flatMap((i) => i.notices).filter((n) => n.code === code).map((n) => n.text);
async function pair() {
  const h = await harness();
  const a = h.engine.registerLocal({ name: 'alice' }); const b = h.engine.registerLocal({ name: 'bob' });
  return { h, a, b };
}
const start = (h: Harness, a: Parameters<Harness['tool']>[0], peer: string) => h.tool(a, 'bridge_start_conversation', { peer, topic: 'secret topic', first_message: 'hello' });

test('start approved in the menu bar: Touch ID names both sides, the session is told, its own late answers do no harm', async () => {
  const { h, a, b } = await pair();
  const r = await start(h, a, b.address);
  const out = await approve(h, r.approval!.approval_id);
  assert.equal(out.error, undefined);
  const id = (out.result as { conversation_id: string }).conversation_id;
  assert.deepEqual(h.presence.reasons, [`approve a conversation between ${a.address} and ${b.address}, up to ${r.approval!.turn_limit} turns`]);
  assert.equal(h.store.member(id, a.participant_id)!.approved_via, 'menu_bar');
  await h.idle();
  assert.match(notices(h, a.participant_id, 'approval_answered')[0]!, /The user approved your request .* It starts once the invitation is accepted/);

  // Yes in the session's own prompt afterwards: the same conversation, not a failure or a second one
  const yes = await h.tool(a, 'bridge_confirm', r.approval);
  assert.deepEqual([yes.status, yes.conversation_id], ['awaiting_local_approval', id]);
  assert.match(yes.hint!, /already approved/);
  // No afterwards: the first answer counts, and the agent is told so
  const no = await h.tool(a, 'bridge_cancel', { approval_id: r.approval!.approval_id });
  assert.deepEqual([no.status, no.conversation_id], ['failed', id]);
  assert.match(no.hint!, /took effect before this No/);
  assert.equal(h.store.conversations().length, 1);
  // nobody else's session gets that result, nor do changed facts
  assert.equal((await h.tool(b, 'bridge_confirm', r.approval)).reason, 'unknown_approval');
  assert.equal((await h.tool(a, 'bridge_confirm', { ...r.approval, turn_limit: 99 })).reason, 'unknown_approval');
  h.engine.stop();
});

test('answered in the session first: the menu bar says so, without a Touch ID dialog', async () => {
  const { h, a, b } = await pair();
  const r = await start(h, a, b.address);
  await h.tool(a, 'bridge_confirm', r.approval);
  for (const f of [approve, decline]) assert.match((await f(h, r.approval!.approval_id)).error!.message, /already answered or has expired/);
  assert.deepEqual(h.presence.reasons, []);
  h.engine.stop();
});

test('decline needs no Touch ID; the session that asked is told, and its own prompt then reads declined', async () => {
  const { h, a, b } = await pair();
  const r = await start(h, a, b.address);
  h.presence.answer = { ok: false, code: 'cancelled' } as typeof h.presence.answer;
  assert.equal((await decline(h, r.approval!.approval_id)).error, undefined);
  assert.deepEqual(h.presence.reasons, []);
  await h.idle();
  assert.match(notices(h, a.participant_id, 'approval_answered')[0]!, /declined your request to start/);
  assert.equal((await h.tool(a, 'bridge_confirm', r.approval)).status, 'declined');
  assert.equal((await h.tool(a, 'bridge_cancel', { approval_id: r.approval!.approval_id })).status, 'declined');
  assert.equal(h.store.conversations().length, 0);
  h.engine.stop();
});

test('an invitation: approved → its first message follows; declined → the inviter hears, the invited session is not woken', async () => {
  const { h, a, b } = await pair();
  await h.tool(a, 'bridge_confirm', (await start(h, a, b.address)).approval); await h.idle();
  const inv = lastInvite(h, b.participant_id);
  assert.equal((await approve(h, inv.approval_id)).error, undefined); await h.idle();
  const last = h.fake.inbox(b.participant_id).at(-1)!;
  assert.equal(last.messages[0]!.body, 'hello');
  assert.match(last.notices.map((n) => n.text).join(), /The user accepted the invitation/);
  assert.equal((await h.tool(b, 'bridge_confirm', inv)).status, 'delivered');
  h.engine.stop();

  const two = await pair();
  await two.h.tool(two.a, 'bridge_confirm', (await start(two.h, two.a, two.b.address)).approval); await two.h.idle();
  const before = two.h.fake.inbox(two.b.participant_id).length;
  assert.equal((await decline(two.h, lastInvite(two.h, two.b.participant_id).approval_id)).error, undefined); await two.h.idle();
  assert.equal(notices(two.h, two.a.participant_id, 'declined').length, 1);
  assert.equal(two.h.fake.inbox(two.b.participant_id).length, before);
  two.h.engine.stop();
});

test('more turns: approved raises the limit, declined leaves it; the session that asked is told both times', async () => {
  const { h, a, b } = await pair();
  const id = await openConversation(h, a, b, { turn_limit: 10 });
  const one = await h.tool(a, 'bridge_extend_conversation', { conversation_id: id, add_turns: 5 });
  await approve(h, one.approval!.approval_id); await h.idle();
  assert.equal(h.store.conversation(id)!.turn_limit, 15);
  const two = await h.tool(a, 'bridge_extend_conversation', { conversation_id: id, add_turns: 5 });
  await decline(h, two.approval!.approval_id); await h.idle();
  assert.equal(h.store.conversation(id)!.turn_limit, 15);
  const n = notices(h, a.participant_id, 'approval_answered');
  assert.match(n[0]!, /The turn limit is now 15/); assert.match(n[1]!, /declined your request for more turns/);
  h.engine.stop();
});

test('a failed Touch ID changes nothing; a request that expires while the dialog is open is not approved', async () => {
  const { h, a, b } = await pair();
  const r = await start(h, a, b.address); const id = r.approval!.approval_id;
  h.presence.answer = { ok: false, code: 'cancelled' } as typeof h.presence.answer;
  assert.equal((await approve(h, id)).error!.code, 'unauthenticated');
  assert.ok(h.engine.approvals.get(id));
  h.presence.check = async () => { await h.clock.advance(11 * 60_000); return { ok: true, method: 'biometric_or_password' }; };
  assert.match((await approve(h, id)).error!.message, /expired/);
  assert.equal(h.store.conversations().length, 0);
  h.engine.stop();
});

test('a closed session: approve is refused before Touch ID, decline still works', async () => {
  const { h, a, b } = await pair();
  const r = await start(h, a, b.address); const id = r.approval!.approval_id;
  h.store.updateParticipant(a.participant_id, { state: 'closed' });
  assert.match((await approve(h, id)).error!.message, /is closed/);
  assert.deepEqual(h.presence.reasons, []);
  assert.equal((await decline(h, id)).error, undefined);
  h.engine.stop();
});

test('with the panel running the user is asked there first; the session can still ask, and asks by itself once the panel is gone', async () => {
  const { h, a, b } = await pair();
  const watch = () => cli(h, 'cli.status', { watch: true, panel_approves: true });
  await watch();
  const r = await start(h, a, b.address);
  assert.equal(r.status, 'awaiting_local_approval');
  assert.match(r.hint!, /in the menu bar.*Do not call bridge_confirm unless the user asks/);
  // the user asked to answer in the session: its own prompt works as ever
  assert.equal((await h.tool(a, 'bridge_confirm', r.approval)).status, 'awaiting_local_approval'); await h.idle();
  assert.match(notices(h, b.participant_id, 'invite')[0]!, /can answer this invitation in AgentBridge, in the menu bar.*to accept, call bridge_confirm/);
  assert.equal((await h.tool(b, 'bridge_confirm', lastInvite(h, b.participant_id))).status, 'delivered');
  await h.clock.advance(16_000);
  const c = h.engine.registerLocal({ name: 'carol' });
  assert.equal((await start(h, a, c.address)).status, 'pending_approval');
  h.engine.stop();
});

test('a program that claims to be the panel gets nothing approved, and no agent tool approves', async () => {
  const { h, a, b } = await pair();
  await cli(h, 'cli.status', { watch: true, panel_approves: true });
  const r = await start(h, a, b.address);
  h.presence.answer = { ok: false, code: 'cancelled' } as typeof h.presence.answer;
  assert.equal((await approve(h, r.approval!.approval_id)).error!.code, 'unauthenticated');
  assert.equal(h.store.conversations().length, 0);
  // another session can't answer it, whatever it passes
  assert.equal((await h.tool(b, 'bridge_confirm', r.approval)).status, 'failed');
  assert.equal(h.store.conversations().length, 0);
  h.engine.stop();
});

test('a dontAsk session, which has no prompt of its own, is sent to the menu bar too', async () => {
  const { h, a, b } = await pair();
  h.store.updateParticipant(a.participant_id, { permission_mode: 'dontAsk' });
  await cli(h, 'cli.status', { watch: true, panel_approves: true });
  const r = await start(h, a, b.address);
  assert.match(r.hint!, /in the menu bar/);
  assert.doesNotMatch(r.hint!, /bridge_confirm/);
  assert.match(r.hint!, /or in a terminal with: agentbridge approve/);
  h.engine.stop();
});

const panel = (h: Harness) => cli(h, 'cli.status', { watch: true, panel_approves: true });

test('the panel stops while a request waits there: its session is told to ask after all, once', async () => {
  const { h, a, b } = await pair();
  await panel(h);
  const r = await start(h, a, b.address);
  await h.clock.advance(10_000); await panel(h); await h.clock.advance(10_000); await h.idle();
  assert.equal(notices(h, a.participant_id, 'approval_ask_here').length, 0); // still running
  await h.clock.advance(6_000); await h.idle();
  const [n, ...more] = notices(h, a.participant_id, 'approval_ask_here');
  assert.match(n!, new RegExp(`no longer be answered in the menu bar.*call bridge_confirm with: approval_id=${r.approval!.approval_id}, kind=start`));
  assert.doesNotMatch(n!, /secret topic/);
  await h.clock.advance(60_000); await h.idle();
  assert.deepEqual([more.length, notices(h, a.participant_id, 'approval_ask_here').length], [0, 1]);
  assert.equal((await h.tool(a, 'bridge_confirm', r.approval)).status, 'awaiting_local_approval');
  h.engine.stop();
});

test('the panel stops after the request was answered: nobody is told to ask again', async () => {
  const { h, a, b } = await pair();
  await panel(h);
  await decline(h, (await start(h, a, b.address)).approval!.approval_id);
  await h.clock.advance(16_000); await h.idle();
  assert.equal(notices(h, a.participant_id, 'approval_ask_here').length, 0);
  h.engine.stop();
});

test('a group invitee accepted for in the menu bar hears it at once, not when the group starts', async () => {
  const { h, a, b } = await pair();
  const c = h.engine.registerLocal({ name: 'carol' });
  const r = await h.tool(a, 'bridge_start_conversation', { peers: [b.address, c.address], topic: 'secret topic', first_message: 'hello' });
  await h.tool(a, 'bridge_confirm', r.approval); await h.idle();
  const inviteOf = (pid: string): string => h.engine.approvals.find((x) => x.participant_id === pid)!.facts.approval_id;
  await approve(h, inviteOf(b.participant_id)); await h.idle();
  assert.match(notices(h, b.participant_id, 'accepted')[0]!, /The group starts when every invited member has answered/);
  // the last one to be accepted for starts the group: its first message says so, no extra notice
  await approve(h, inviteOf(c.participant_id)); await h.idle();
  assert.equal(notices(h, c.participant_id, 'accepted').length, 0);
  h.engine.stop();
});

test('an approved invitation that fails, or a group one that expires, is reported to the invited session', async () => {
  const { h, a, b } = await pair();
  await h.tool(a, 'bridge_confirm', (await start(h, a, b.address)).approval); await h.idle();
  const inv = lastInvite(h, b.participant_id);
  h.store.updateConversation(h.store.conversations()[0]!.id, { state: 'ended' });
  assert.equal((await approve(h, inv.approval_id)).error!.code, 'conversation_ended'); await h.idle();
  assert.match(notices(h, b.participant_id, 'approval_answered')[0]!, /The user approved the invitation from .*, but it failed \(conversation ended\)/);
  h.engine.stop();

  const two = await pair(); const c = two.h.engine.registerLocal({ name: 'carol' });
  const r = await two.h.tool(two.a, 'bridge_start_conversation', { peers: [two.b.address, c.address], topic: 't', first_message: 'hello' });
  await two.h.tool(two.a, 'bridge_confirm', r.approval); await two.h.idle();
  await two.h.clock.advance(11 * 60_000); await two.h.idle();
  assert.match(notices(two.h, two.b.participant_id, 'approval_expired')[0]!, /The invitation from .* expired/);
  two.h.engine.stop();
});

test('a late No to approved extra turns says the new limit applies, and does not ask about ending', async () => {
  const { h, a, b } = await pair();
  const id = await openConversation(h, a, b, { turn_limit: 10 });
  const r = await h.tool(a, 'bridge_extend_conversation', { conversation_id: id, add_turns: 5 });
  await approve(h, r.approval!.approval_id);
  const no = await h.tool(a, 'bridge_cancel', { approval_id: r.approval!.approval_id });
  assert.match(no.hint!, /The turn limit is already 15/);
  assert.doesNotMatch(no.hint!, /end the conversation/);
  h.engine.stop();
});

test('an invitation to a dontAsk session names the menu bar and the terminal, never bridge_confirm', async () => {
  for (const running of [true, false]) {
    const { h, a, b } = await pair();
    h.store.updateParticipant(b.participant_id, { permission_mode: 'dontAsk' });
    const r = await start(h, a, b.address);
    if (running) await panel(h);
    await h.tool(a, 'bridge_confirm', r.approval); await h.idle();
    const text = notices(h, b.participant_id, 'invite')[0]!;
    assert.doesNotMatch(text, /bridge_confirm/);
    assert.match(text, /in a terminal with: agentbridge approve [0-9A-Z]{26}/);
    assert.equal(/in the menu bar/.test(text), running);
    h.engine.stop();
  }
});
