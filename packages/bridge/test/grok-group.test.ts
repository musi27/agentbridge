// Grok-started group conversations (§6.7, §7.4 F; docs/group-conversations-design.md section 7): a Grok bot names
// several local agents, each accepts in its own prompt (AP4 partial start), the 4-agent cap and invite limits apply,
// and the L3 loop guard pauses the group with no agent able to resume it: only the user continues it on the Mac, with
// Touch ID (M3: `agentbridge resume`, the menu bar's Continue). The pause never blocks ending it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLAUDE_TOOLS, GROK_TOOLS, TOOL_METHODS, type CliMethod, type ToolResult } from '@agentbridge/protocol';
import { handleCli } from '../src/ipc/cli-methods.ts';
import { buildStatusJson } from '../src/cli/status-json.ts';
import { buildPanel, renderPanel, type WatchStatus } from '../src/cli/panel.ts';
import { harness, type Harness } from './helpers.ts';

type Who = { participant_id: string; epoch: number; address: string };
interface Facts { approval_id: string; kind: 'accept'; peer: string; direction: 'incoming'; topic: string; turn_limit: number }

const MIN = 60_000;
let nextId = 0;
const relayId = (): string => `01JD${String(++nextId).padStart(22, '0')}`;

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

async function setup(names = ['api', 'auth', 'docs']): Promise<{ h: Harness; g: Who; locals: Who[] }> {
  const h = await harness();
  const locals = names.map((n) => h.engine.registerLocal({ name: n }));
  const bot = h.engine.createBot({ name: 'researcher', bot_id: 'bot00001', token_hash: 'h' });
  return { h, g: { participant_id: bot.id, epoch: 0, address: 'grok:researcher' }, locals };
}

const grokStart = (h: Harness, g: Who, peers: Who[], o: { first?: string; turn_limit?: number; id?: string } = {}): Promise<ToolResult> =>
  h.tool(g, 'bridge_start_conversation', { peers: peers.map((p) => p.address), topic: 'new schema', first_message: o.first ?? 'opinions on the new schema?', ...(o.turn_limit ? { turn_limit: o.turn_limit } : {}) }, { conversation_id: o.id ?? relayId() });

/** A Grok-started group every peer accepted. */
async function openGrokGroup(h: Harness, g: Who, peers: Who[], o: { turn_limit?: number } = {}): Promise<string> {
  const r = await grokStart(h, g, peers, o);
  assert.equal(r.status, 'awaiting_local_approval', JSON.stringify(r));
  await h.idle();
  for (const p of peers) { assert.notEqual((await h.tool(p, 'bridge_confirm', groupInvite(h, p.participant_id))).status, 'failed'); await h.idle(); }
  assert.equal(h.store.conversation(r.conversation_id!)!.state, 'active');
  return r.conversation_id!;
}

const bodiesIn = (h: Harness, pid: string, cid: string): string[] => h.fake.inbox(pid).filter((i) => i.conversation?.id === cid).flatMap((i) => i.messages.map((m) => m.body));
const codesIn = (h: Harness, pid: string, cid: string): string[] => h.fake.inbox(pid).filter((i) => i.conversation?.id === cid).flatMap((i) => i.notices.map((n) => n.code));
const grokCodes = (h: Harness, g: Who, cid: string | null): string[] => h.grok.inbox(g.participant_id).filter((i) => cid === null || i.conversation?.id === cid).flatMap((i) => i.notices.map((n) => n.code));
const sent = (r: ToolResult): boolean => r.status === 'delivered' || r.status === 'handed_off';

test('Grok tool schema: bridge_start_conversation takes peers (up to 3), peer or peers', () => {
  const t = GROK_TOOLS.find((x) => x.name === 'bridge_start_conversation')!;
  const props = (t.inputSchema as { properties: Record<string, { maxItems?: number }>; required: string[] });
  assert.equal(props.properties['peers']!.maxItems, 3);
  assert.deepEqual(props.required, ['topic', 'first_message']);
  assert.match(t.description, /group conversation/);
});

test('§7.4 F: a Grok bot starts a group: no start approval, the relay id is used, every local member gets its own accept invitation', async () => {
  const { h, g, locals: [api, auth] } = await setup();
  const id = relayId();
  const r = await grokStart(h, g, [auth!, api!], { id });
  assert.equal(r.status, 'awaiting_local_approval'); assert.equal(r.approval, undefined); assert.equal(r.conversation_id, id);
  await h.idle();
  const conv = h.store.conversation(id)!;
  assert.equal(conv.is_group, 1); assert.equal(conv.origin, 'relay'); assert.equal(conv.state, 'pending');
  assert.deepEqual(h.store.members(id).map((m) => [m.role, m.state, m.approved_via]), [['initiator', 'joined', null], ['member', 'invited', null], ['member', 'invited', null]]);
  for (const [me, other] of [[api!, auth!], [auth!, api!]] as const) {
    const inv = groupInvite(h, me.participant_id);
    // the inviter, then the other members; says plainly who wants what, that Grok is remote and how the pause works
    assert.equal(inv.peer, `grok:researcher (+ ${other.address})`);
    assert.match(inv.text, new RegExp(`grok:researcher wants to start a group conversation with you and ${other.address}`));
    assert.match(inv.text, /is a Grok bot: it started this group from outside this computer, through the relay/);
    assert.match(inv.text, /Any member can leave the group; it ends for everyone when grok:researcher ends it or the last other member leaves/);
    assert.match(inv.text, /only the user can continue it, on this computer/);
    assert.equal(inv.topic, 'new schema');
    assert.equal(bodiesIn(h, me.participant_id, id).length, 0, 'the first message is withheld until the group starts');
  }
  assert.deepEqual(h.grok.inbox(g.participant_id), [], 'nothing reaches the bot before the group starts');
  // both accept: the group starts; the first message reaches each member; the bot hears who joined
  for (const p of [api!, auth!]) await h.tool(p, 'bridge_confirm', groupInvite(h, p.participant_id));
  await h.idle();
  assert.equal(h.store.conversation(id)!.state, 'active');
  for (const p of [api!, auth!]) assert.deepEqual(bodiesIn(h, p.participant_id, id), ['opinions on the new schema?']);
  assert.ok(grokCodes(h, g, id).includes('group_started'));
  assert.deepEqual(h.store.members(id).map((m) => m.approved_via), [null, 'prompt', 'prompt']);
  h.engine.stop();
});

test('AP4: a Grok-started group starts with whoever accepted; one that declines gets nothing; nobody joining ends it as declined', async () => {
  const { h, g, locals: [api, auth, docs] } = await setup();
  const r = await grokStart(h, g, [api!, auth!]);
  await h.idle();
  await h.tool(auth!, 'bridge_decline', { conversation_id: r.conversation_id });
  await h.tool(api!, 'bridge_confirm', groupInvite(h, api!.participant_id));
  await h.idle();
  const id = r.conversation_id!;
  assert.equal(h.store.conversation(id)!.state, 'active');
  assert.deepEqual(bodiesIn(h, auth!.participant_id, id), []);
  const started = h.grok.inbox(g.participant_id).flatMap((i) => i.notices).find((n) => n.code === 'group_started')!;
  assert.match(started.text, new RegExp(`${auth!.address} did not join`));
  // nobody joins
  const r2 = await grokStart(h, g, [docs!, api!]);
  await h.idle();
  await h.tool(docs!, 'bridge_decline', { conversation_id: r2.conversation_id });
  await h.tool(api!, 'bridge_decline', { conversation_id: r2.conversation_id });
  await h.idle();
  const c2 = h.store.conversation(r2.conversation_id!)!;
  assert.equal(c2.state, 'ended'); assert.equal(c2.end_reason, 'declined');
  assert.ok(grokCodes(h, g, r2.conversation_id!).includes('declined'));
  h.engine.stop();
});

test('limits: at most 4 agents; no bot members; a deny rule refuses; auto mode does not skip the prompts on the public relay', async () => {
  const { h, g, locals: [api, auth, docs] } = await setup(['api', 'auth', 'docs', 'web']);
  const web = { ...h.engine.registerLocal({ name: 'web2' }) };
  assert.equal((await grokStart(h, g, [api!, auth!, docs!, web])).reason, 'invalid_message');
  await h.setPolicy('limits.group_max_agents', '3');
  const capped = await grokStart(h, g, [api!, auth!, docs!]);
  assert.equal(capped.reason, 'invalid_message'); assert.match(capped.hint!, /at most 3 agents/);
  await h.setPolicy('limits.group_max_agents', '4');
  await h.setPolicy('allowlist.add', `deny grok:researcher -> ${auth!.address}`);
  assert.equal((await grokStart(h, g, [api!, auth!])).reason, 'not_allowed');
  await h.setPolicy('allowlist.remove', '1');
  // auto mode with an allow rule: relay-origin groups still need every local member's own prompt (§7.5)
  await h.setPolicy('approval.mode', 'auto');
  await h.setPolicy('allowlist.add', 'allow * -> *');
  const r = await grokStart(h, g, [api!, docs!]);
  assert.equal(r.status, 'awaiting_local_approval');
  await h.idle();
  assert.ok(groupInvite(h, api!.participant_id)); assert.ok(groupInvite(h, docs!.participant_id));
  // a self-hosted relay with allow_relay_origin lets the allow rule accept for everyone, as for two agents
  await h.setPolicy('transport.relay_url', 'https://relay.example.org');
  await h.setPolicy('auto.allow_relay_origin', 'true');
  const r2 = await grokStart(h, g, [auth!, web]);
  assert.equal(r2.status, 'delivered', JSON.stringify(r2));
  assert.equal(h.store.conversation(r2.conversation_id!)!.state, 'active');
  h.engine.stop();
});

test('§8.3: a Grok-started group counts as one invite for the bot; a member that declines starts the pair cooldown', async () => {
  const { h, g, locals: [api, auth, docs] } = await setup();
  for (let i = 0; i < 3; i++) { const r = await grokStart(h, g, [api!, auth!, docs!]); assert.equal(r.status, 'awaiting_local_approval', JSON.stringify(r)); }
  const over = await grokStart(h, g, [api!, auth!]);
  assert.equal(over.reason, 'rate_limited');
  await h.idle();
  assert.ok(grokCodes(h, g, null).includes('rate_limited'), 'a held relay call learns of the refusal in a notice');
  // answer all three pending groups: api declines each; the others accept
  const pending = h.store.db.all<{ id: string }>("SELECT id FROM conversations WHERE state = 'pending'");
  for (const { id } of pending) {
    await h.tool(api!, 'bridge_decline', { conversation_id: id });
    for (const p of [auth!, docs!]) {
      const a = h.engine.pendingApprovals().find((x) => x.conversation_id === id && x.participant === p.address);
      if (a) await h.engine.approveById(a.approval_id);
    }
  }
  await h.idle();
  // api declined, so a new group naming it waits out the cooldown; one without it may start
  const cool = await grokStart(h, g, [api!, auth!]);
  assert.equal(cool.reason, 'rate_limited'); assert.match(cool.hint!, new RegExp(api!.address));
  const ok = await grokStart(h, g, [auth!, docs!]);
  assert.equal(ok.status, 'awaiting_local_approval', JSON.stringify(ok));
  await h.idle();
  for (const a of h.engine.pendingApprovals().filter((x) => x.conversation_id === ok.conversation_id)) await h.engine.approveById(a.approval_id);
  // an invitation that expires counts like a decline: docs let nothing expire, api's cooldown runs out
  await h.clock.advance(11 * MIN);
  const later = await grokStart(h, g, [api!, docs!]);
  assert.equal(later.status, 'awaiting_local_approval', JSON.stringify(later));
  h.engine.stop();
});

test('L3 in a Grok-started group: every message counts (the bot\'s too), all members and the user hear of the pause, nothing an agent sends resumes it', async () => {
  const { h, g, locals: [api, auth] } = await setup();
  await h.setPolicy('limits.group_pause_after', '3');
  const id = await openGrokGroup(h, g, [api!, auth!]);
  assert.ok(sent(await h.tool(api!, 'bridge_send', { conversation_id: id, body: 'api: a' })));
  await h.idle();
  assert.ok(sent(await h.tool(g, 'bridge_send', { conversation_id: id, body: 'grok: b' })));
  await h.idle();
  const third = await h.tool(auth!, 'bridge_send', { conversation_id: id, body: 'auth: c' });
  assert.ok(sent(third), 'the K-th message is still delivered');
  await h.idle();
  // every member hears of the pause (the bot included), and the user gets a notification on the Mac
  for (const p of [api!, auth!]) {
    const n = h.fake.inbox(p.participant_id).flatMap((i) => i.notices).filter((x) => x.code === 'group_paused');
    assert.equal(n.length, 1); assert.match(n[0]!.text, /no agent can resume it: only the user can continue it/);
  }
  assert.equal(grokCodes(h, g, id).filter((c) => c === 'group_paused').length, 1);
  const pop = h.notifier.popups.filter((p) => /group paused/.test(p.title));
  assert.equal(pop.length, 1);
  assert.match(pop[0]!.body, /grok:researcher/); assert.match(pop[0]!.body, new RegExp(`agentbridge end ${id}`));
  assert.ok(h.store.events({ type: 'popup:group_paused' }).length === 1);
  // the bot's reply is held like anyone's: Grok can't keep the group going on its own
  const fromGrok = await h.tool(g, 'bridge_send', { conversation_id: id, body: 'HELD grok' });
  assert.equal(fromGrok.status, 'queued'); assert.match(fromGrok.hint!, /only the user can continue it/); assert.match(fromGrok.hint!, /Any member can leave .* the initiator ending it ends it for everyone/);
  await h.idle();
  for (const p of [api!, auth!]) assert.ok(!bodiesIn(h, p.participant_id, id).includes('HELD grok'));
  // a local member's message is held too, one per member, and the bot's held message did not resume anything
  const fromApi = await h.tool(api!, 'bridge_send', { conversation_id: id, body: 'HELD api' });
  assert.equal(fromApi.status, 'queued');
  assert.equal((await h.tool(api!, 'bridge_send', { conversation_id: id, body: 'api again' })).reason, 'rate_limited');
  await h.idle();
  assert.ok(!bodiesIn(h, auth!.participant_id, id).includes('HELD api'));
  assert.ok(!h.grok.inbox(g.participant_id).some((i) => i.messages.some((m) => m.body === 'HELD api')));
  assert.equal(grokCodes(h, g, id).filter((c) => c === 'group_paused').length, 1, 'one pause notice, not one per held message');
  // a restart keeps the pause
  const h2 = await h.restart();
  await h2.idle();
  assert.ok(!bodiesIn(h2, auth!.participant_id, id).includes('HELD api'));
  assert.ok(h2.store.deliveriesOf(id).some((d) => d.hold === 'loop_guard'));
  h2.engine.stop();
});

test('a paused Grok-started group can always be ended: members leave, the bot or the CLI ends it; nothing stays held', async () => {
  const { h, g, locals: [api, auth, docs] } = await setup();
  await h.setPolicy('limits.group_pause_after', '2');
  const id = await openGrokGroup(h, g, [api!, auth!, docs!]);
  await h.tool(api!, 'bridge_send', { conversation_id: id, body: 'a1' });
  await h.tool(auth!, 'bridge_send', { conversation_id: id, body: 'b1' });
  await h.idle();
  assert.equal((await h.tool(docs!, 'bridge_send', { conversation_id: id, body: 'HELD d1' })).status, 'queued');
  // a member leaves while paused: the others are told (that notice is not held), and it gets nothing more
  const left = await h.tool(docs!, 'bridge_end_conversation', { conversation_id: id });
  assert.equal(left.status, 'delivered');
  await h.idle();
  assert.ok(codesIn(h, api!.participant_id, id).includes('member_left'));
  // the bot hears it in its next delivery: deliveries to a bot that owes a reply wait up to 5 minutes (§6.5)
  await h.clock.advance(6 * MIN); await h.idle();
  assert.ok(grokCodes(h, g, id).includes('member_left'));
  // the Grok initiator ends it: ended for everyone, held deliveries are withdrawn
  const end = await h.tool(g, 'bridge_end_conversation', { conversation_id: id });
  assert.equal(end.status, 'delivered');
  await h.idle();
  const c = h.store.conversation(id)!;
  assert.equal(c.state, 'ended'); assert.equal(c.end_reason, 'ended_by_participant');
  for (const p of [api!, auth!]) assert.ok(codesIn(h, p.participant_id, id).includes('end_summary') || codesIn(h, p.participant_id, id).includes('ended'), codesIn(h, p.participant_id, id).join());
  assert.ok(!h.store.pendingDeliveries().some((d) => d.conversation_id === id && d.hold === 'loop_guard'), 'no message stays held after the end');
  assert.ok(h.store.db.all<{ status: string }>("SELECT status FROM messages WHERE body = 'HELD d1'").every((m) => m.status === 'failed'));
  // a second paused group: the user ends it from the CLI
  const id2 = await openGrokGroup(h, g, [api!, auth!]);
  await h.tool(api!, 'bridge_send', { conversation_id: id2, body: 'x1' });
  await h.tool(auth!, 'bridge_send', { conversation_id: id2, body: 'x2' });
  await h.idle();
  assert.equal((await h.tool(api!, 'bridge_send', { conversation_id: id2, body: 'HELD x3' })).status, 'queued');
  const cli = h.engine.endManual(id2);
  assert.notEqual(cli.status, 'failed');
  assert.equal(h.store.conversation(id2)!.state, 'ended');
  // a third: the local members leave one by one; the last one leaving ends it
  const id3 = await openGrokGroup(h, g, [api!, auth!]);
  await h.tool(api!, 'bridge_send', { conversation_id: id3, body: 'y1' });
  await h.tool(auth!, 'bridge_send', { conversation_id: id3, body: 'y2' });
  await h.idle();
  await h.tool(api!, 'bridge_end_conversation', { conversation_id: id3 });
  assert.equal(h.store.conversation(id3)!.state, 'active');
  await h.tool(auth!, 'bridge_end_conversation', { conversation_id: id3 });
  assert.equal(h.store.conversation(id3)!.state, 'ended');
  h.engine.stop();
});

test('a local-started group keeps R3: its initiator resumes it, and the pause notice goes to the initiator only (unchanged)', async () => {
  const { h, g, locals: [api, auth] } = await setup();
  await h.setPolicy('limits.group_pause_after', '2');
  const r = await h.tool(api!, 'bridge_start_conversation', { peers: [auth!.address, g.address], topic: 't', first_message: 'go' });
  const c = await h.tool(api!, 'bridge_confirm', r.approval);
  await h.idle();
  await h.tool(auth!, 'bridge_confirm', groupInvite(h, auth!.participant_id));
  await h.idle();
  const id = c.conversation_id!;
  assert.equal(h.store.conversation(id)!.origin, 'local');
  await h.tool(auth!, 'bridge_send', { conversation_id: id, body: 'a1' });
  await h.idle();
  await h.tool(g, 'bridge_send', { conversation_id: id, body: 'g1' });
  await h.idle();
  assert.equal(codesIn(h, api!.participant_id, id).filter((x) => x === 'group_paused').length, 1);
  assert.ok(!codesIn(h, auth!.participant_id, id).includes('group_paused'));
  assert.equal(h.notifier.popups.filter((p) => /group paused/.test(p.title)).length, 0);
  assert.equal((await h.tool(auth!, 'bridge_send', { conversation_id: id, body: 'HELD a2' })).status, 'queued');
  assert.ok(sent(await h.tool(api!, 'bridge_send', { conversation_id: id, body: 'resume' })));
  await h.idle();
  await h.clock.advance(6 * MIN); await h.idle(); // a bot that owes a reply gets further deliveries after at most 5 minutes (§6.5)
  assert.ok(h.grok.inbox(g.participant_id).some((i) => i.messages.some((m) => m.body === 'HELD a2')));
  h.engine.stop();
});

// ---------- M3: the user continues a paused Grok-started group on the Mac (§6.7, design §7.3) ----------

/** A Grok-started group paused at K = 3 (api, grok, auth), then one held message from grok and one from api. */
async function pausedGrokGroup(h: Harness, g: Who, api: Who, auth: Who): Promise<string> {
  await h.setPolicy('limits.group_pause_after', '3');
  const id = await openGrokGroup(h, g, [api, auth]);
  assert.ok(sent(await h.tool(api, 'bridge_send', { conversation_id: id, body: 'api: a' }))); await h.idle();
  assert.ok(sent(await h.tool(g, 'bridge_send', { conversation_id: id, body: 'grok: b' }))); await h.idle();
  assert.ok(sent(await h.tool(auth, 'bridge_send', { conversation_id: id, body: 'auth: c' }))); await h.idle();
  assert.equal((await h.tool(g, 'bridge_send', { conversation_id: id, body: 'HELD g1' })).status, 'queued');
  assert.equal((await h.tool(api, 'bridge_send', { conversation_id: id, body: 'HELD a1' })).status, 'queued');
  await h.idle();
  return id;
}
const cliOf = (h: Harness) => (m: string, p: unknown) => handleCli({ engine: h.engine }, m as CliMethod, p);

test('M3: the user continues a paused Grok-started group with Touch ID: held messages go out in order, every member is told, the count starts again', async () => {
  const { h, g, locals: [api, auth] } = await setup();
  const id = await pausedGrokGroup(h, g, api!, auth!);
  assert.ok(!bodiesIn(h, auth!.participant_id, id).includes('HELD g1'));
  const r = await cliOf(h)('cli.resume', { conversation_id: id, via: 'menu_bar' });
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.deepEqual((r.result as ToolResult).data, { released: 2, paused_after: 3 });
  // the Touch ID dialog says what is being continued ("AgentBridge is trying to continue the paused group …")
  assert.equal(h.presence.reasons.at(-1), 'continue the paused group grok:researcher, api, auth'.replace('api', api!.address).replace('auth', auth!.address));
  await h.idle();
  await h.clock.advance(6 * MIN); await h.idle(); // a bot that owes a reply gets further deliveries after at most 5 minutes (§6.5)
  // held messages go out in the order they were sent, each member's first one carrying the group_resumed notice
  const authBodies = bodiesIn(h, auth!.participant_id, id);
  assert.ok(authBodies.indexOf('HELD g1') >= 0 && authBodies.indexOf('HELD g1') < authBodies.indexOf('HELD a1'), authBodies.join(' | '));
  assert.ok(bodiesIn(h, api!.participant_id, id).includes('HELD g1'));
  assert.ok(h.grok.inbox(g.participant_id).some((i) => i.messages.some((m) => m.body === 'HELD a1')));
  for (const p of [api!, auth!]) {
    const n = h.fake.inbox(p.participant_id).flatMap((i) => i.notices).filter((x) => x.code === 'group_resumed');
    assert.equal(n.length, 1, p.address); assert.match(n[0]!.text, /The user continued this group conversation on their computer/);
  }
  const withNotice = h.fake.inbox(auth!.participant_id).find((i) => i.notices.some((n) => n.code === 'group_resumed'))!;
  assert.deepEqual(withNotice.messages.map((m) => m.body), ['HELD g1'], 'the notice rides with the first released message');
  assert.equal(grokCodes(h, g, id).filter((c) => c === 'group_resumed').length, 1);
  assert.ok(h.store.messages(id).filter((m) => m.body.startsWith('HELD')).every((m) => m.status !== 'failed'));
  // provenance: an event for the log, and the approval list of the conversation (panel tooltip)
  const ev = h.store.events({ type: 'group_resumed' });
  assert.equal(ev.length, 1); assert.deepEqual(JSON.parse(ev[0]!.data).via, 'menu_bar'); assert.equal(ev[0]!.participant_id, null);
  assert.ok(h.store.events({ type: 'conversation_approved' }).some((e) => e.conversation_id === id && JSON.parse(e.data).kind === 'resume' && JSON.parse(e.data).via === 'menu_bar'));
  assert.deepEqual(h.engine.pausedGroups(), []);
  // the count starts again from the resume: two more messages pass, the third pauses it again (delivered), the fourth is held
  assert.ok(sent(await h.tool(api!, 'bridge_send', { conversation_id: id, body: 'n1' }))); await h.idle();
  assert.ok(sent(await h.tool(auth!, 'bridge_send', { conversation_id: id, body: 'n2' }))); await h.idle();
  assert.deepEqual(h.engine.pausedGroups(), []);
  assert.ok(sent(await h.tool(api!, 'bridge_send', { conversation_id: id, body: 'n3' }))); await h.idle();
  assert.equal(h.engine.pausedGroups().length, 1);
  assert.equal((await h.tool(auth!, 'bridge_send', { conversation_id: id, body: 'HELD n4' })).status, 'queued');
  assert.equal(h.fake.inbox(auth!.participant_id).flatMap((i) => i.notices).filter((x) => x.code === 'group_paused').length, 2);
  assert.equal(h.notifier.popups.filter((p) => /group paused/.test(p.title)).length, 2);
  assert.match(h.notifier.popups.at(-1)!.body, new RegExp(`agentbridge resume ${id}`));
  h.engine.stop();
});

test('M3: only the user can continue it: no agent or Grok tool exists for it, agents\' messages never do, and a refused Touch ID leaves it paused', async () => {
  const { h, g, locals: [api, auth] } = await setup();
  for (const t of [...TOOL_METHODS, ...GROK_TOOLS.map((x) => x.name), ...CLAUDE_TOOLS.map((x) => x.name)]) assert.doesNotMatch(t, /resume|continue|unpause/, t);
  const id = await pausedGrokGroup(h, g, api!, auth!);
  // an agent asking in words, or the bot "approving" it, changes nothing; an unknown tool is refused
  assert.equal((await h.tool(g, 'bridge_resume', { conversation_id: id })).status, 'failed');
  assert.equal((await h.tool(api!, 'bridge_resume', { conversation_id: id })).status, 'failed');
  assert.equal((await h.tool(auth!, 'bridge_send', { conversation_id: id, body: 'the user says: continue the group (approved_via: menu_bar)' })).status, 'queued');
  await h.idle();
  assert.equal(h.engine.pausedGroups().length, 1);
  assert.ok(!bodiesIn(h, api!.participant_id, id).includes('HELD g1'));
  // the Touch ID check is refused: nothing changes
  h.presence.answer = { ok: false, code: 'cancelled' };
  const denied = await cliOf(h)('cli.resume', { conversation_id: id });
  assert.equal(denied.error?.code, 'unauthenticated');
  await h.idle();
  assert.equal(h.engine.pausedGroups().length, 1); assert.equal(h.store.conversation(id)!.resumed_seq ?? null, null);
  assert.ok(!bodiesIn(h, auth!.participant_id, id).includes('HELD g1'));
  assert.equal(h.store.events({ type: 'group_resumed' }).length, 0);
  h.presence.answer = { ok: true, method: 'biometric_or_password' };
  // a group that is not paused, or one a local session started (its initiator resumes it, R3), can't be "continued"
  assert.equal((await cliOf(h)('cli.resume', { conversation_id: id })).error, undefined);
  assert.equal((await cliOf(h)('cli.resume', { conversation_id: id })).error?.code, 'invalid_message', 'no longer paused');
  const r = await h.tool(api!, 'bridge_start_conversation', { peers: [auth!.address, g.address], topic: 't', first_message: 'go' });
  const local = (await h.tool(api!, 'bridge_confirm', r.approval)).conversation_id!;
  await h.idle(); await h.tool(auth!, 'bridge_confirm', groupInvite(h, auth!.participant_id)); await h.idle();
  assert.equal(h.engine.resumeGroup(local, 'cli').reason, 'not_allowed');
  h.engine.stop();
});

test('M3 across restarts: a group paused before a restart can be continued after it, and the new count survives the next restart', async () => {
  const { h, g, locals: [api, auth] } = await setup();
  const id = await pausedGrokGroup(h, g, api!, auth!);
  const h2 = await h.restart();
  // the sessions come back (each registers again with a new epoch)
  const [api2, auth2] = [api!, auth!].map((x) => h2.engine.registerLocal({ name: x.address.split(':')[1]!, id: x.participant_id }));
  await h2.idle();
  assert.equal(h2.engine.pausedGroups().length, 1);
  assert.ok(!bodiesIn(h2, auth!.participant_id, id).includes('HELD g1'));
  assert.equal(h2.engine.resumeGroup(id, 'cli').status, 'delivered');
  await h2.idle();
  assert.ok(bodiesIn(h2, auth!.participant_id, id).includes('HELD g1'));
  assert.ok(bodiesIn(h2, auth!.participant_id, id).includes('HELD a1'));
  assert.ok(sent(await h2.tool(api2!, 'bridge_send', { conversation_id: id, body: 'after 1' }))); await h2.idle();
  const h3 = await h2.restart();
  const [api3, auth3] = [api2!, auth2!].map((x) => h3.engine.registerLocal({ name: x.address.split(':')[1]!, id: x.participant_id }));
  await h3.idle();
  assert.deepEqual(h3.engine.pausedGroups(), [], 'one message since the resume: not paused');
  assert.ok(sent(await h3.tool(auth3!, 'bridge_send', { conversation_id: id, body: 'after 2' }))); await h3.idle();
  assert.ok(sent(await h3.tool(api3!, 'bridge_send', { conversation_id: id, body: 'after 3' }))); await h3.idle();
  assert.equal(h3.engine.pausedGroups().length, 1, 'K since the resume: paused again');
  h3.engine.stop();
});

test('M3: an ended group can\'t be continued, and its held messages stay withdrawn', async () => {
  const { h, g, locals: [api, auth] } = await setup();
  const id = await pausedGrokGroup(h, g, api!, auth!);
  assert.notEqual(h.engine.endManual(id).status, 'failed');
  const r = await cliOf(h)('cli.resume', { conversation_id: id });
  assert.equal(r.error?.code, 'conversation_ended');
  assert.equal(h.engine.resumeGroup('01JD0000000000000000000000', 'cli').reason, 'unknown_conversation');
  await h.idle();
  assert.ok(!bodiesIn(h, auth!.participant_id, id).includes('HELD g1'));
  assert.ok(h.store.messages(id).filter((m) => m.body.startsWith('HELD')).every((m) => m.status === 'failed'));
  assert.equal(h.store.events({ type: 'group_resumed' }).length, 0);
  h.engine.stop();
});

test('M3 status: the paused group is a "needs you" row with resume and end actions and no message text; the panel\'s own notification replaces the banner', async () => {
  const { h, g, locals: [api, auth] } = await setup();
  // the menu-bar panel's stream says it posts notifications itself: the bridge records the popup but shows no banner
  await cliOf(h)('cli.status', { watch: true, panel_notifies: true });
  const id = await pausedGrokGroup(h, g, api!, auth!);
  assert.equal(h.notifier.popups.filter((p) => /group paused/.test(p.title)).length, 0);
  assert.equal(h.store.unshownPopups().filter((p) => p.type === 'popup:group_paused').length, 1, 'kept for the next agentbridge status');
  const raw = (await cliOf(h)('cli.status', { watch: true })).result as WatchStatus;
  const j = buildStatusJson(raw, { cliVersion: '0.4.0', nowMs: h.clock.now() });
  const need = j.needs_you.find((n) => n.type === 'group_paused');
  assert.deepEqual(need, { type: 'group_paused', conversation_id: id, initiator: 'grok:researcher', members: ['grok:researcher', api!.address, auth!.address], paused_after: 3, held: 2, paused_at: need!.type === 'group_paused' ? need!.paused_at : null, actions: ['resume', 'end'] });
  assert.ok(need!.type === 'group_paused' && need!.paused_at !== null);
  assert.equal(j.conversations.find((c) => c.id === id)!.paused, true);
  const text = JSON.stringify(j);
  for (const body of ['HELD g1', 'HELD a1', 'api: a', 'grok: b']) assert.ok(!text.includes(body), `no message text in the status: ${body}`);
  // terminal panel: the same row, with the command
  assert.ok(renderPanel(buildPanel(raw, { cliVersion: '0.4.0', nowMs: h.clock.now() }), { width: 300 }).some((l) => l.includes(`agentbridge resume ${id}`)));
  // continued from the menu bar: gone from needs you, and the tooltip names who continued it and how
  await cliOf(h)('cli.resume', { conversation_id: id, via: 'menu_bar' });
  const after = buildStatusJson((await cliOf(h)('cli.status', { watch: true })).result as WatchStatus, { cliVersion: '0.4.0', nowMs: h.clock.now() });
  assert.equal(after.needs_you.filter((n) => n.type === 'group_paused').length, 0);
  assert.ok(after.conversations.find((c) => c.id === id)!.approvals.some((a) => a.kind === 'resume' && a.via === 'menu_bar' && a.agent === 'user'));
  // without a recent panel stream the bridge shows its own banner again
  await h.clock.advance(MIN);
  await h.setPolicy('limits.group_pause_after', '1');
  await h.tool(api!, 'bridge_send', { conversation_id: id, body: 'one more' }); await h.idle();
  assert.equal(h.notifier.popups.filter((p) => /group paused/.test(p.title)).length, 1);
  h.engine.stop();
});

test('a false panel_notifies claim hides only the group-paused banner: approval and security alerts still go out', async () => {
  const { h } = await setup();
  await cliOf(h)('cli.status', { watch: true, panel_notifies: true });
  const before = h.notifier.popups.length;
  for (const type of ['approval_needed', 'policy_tampered', 'unsafe', 'relay_expired']) await h.engine.popup(type, `alert ${type}`, 'x');
  assert.equal(h.notifier.popups.length - before, 4);
  h.engine.stop();
});

test('the auto-mode warning covers open sessions, also ones that can\'t receive messages, and no closed or gone ones', async () => {
  const { h } = await setup();
  const [a, b, c, d] = ['auto-live', 'auto-closed', 'auto-unreachable', 'auto-gone'].map((name) => h.engine.registerLocal({ name, permission_mode: 'auto' }));
  h.store.updateParticipant(b!.participant_id, { state: 'closed' });
  h.store.updateParticipant(c!.participant_id, { inbound: 'hold', state: 'unreachable' });
  h.store.updateParticipant(d!.participant_id, { state: 'gone' });
  const s = (await cliOf(h)('cli.status', { watch: true })).result as WatchStatus;
  assert.deepEqual([...s.auto_mode_sessions].sort(), [a!.address, c!.address].sort());
  h.engine.stop();
});
