// The agent panel's Swift view model, without any UI: `AgentBridge panel --print-model` reads a `status --json`
// snapshot on stdin and prints the grouped, sorted model the dropdown draws. Fixtures: 5 and 50 agents.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { run } from '../src/exec.ts';
import { ensureHelper } from './helpers.ts';
import { big, NOW, requests, small } from './fixtures/panel-snapshots.ts';

let helper = '';
let skip: string | false = false;
before(() => { const h = ensureHelper(); if ('skip' in h) skip = h.skip; else helper = h.path; });

interface Row { address: string; name: string; badge: string; state: string; tag?: string; project?: string }
interface Group { id: string; label: string; count: number; collapsed: boolean; bar: Record<string, number>; agents: Row[] }
interface Model {
  status: string; message?: string; icon_count: number; agent_count: number; closed_agents: number; show_search: boolean;
  status_short: string; status_long: string; warnings: Array<{ text: string; detail?: string }>; incomplete: boolean;
  needs_you: Array<{ kind: string; verb: string; target: string; meta: string; context: string; copy: string; copy_label: string; detail: string }>;
  live: Array<{ topic: string; pair: string; turns: string; mark: string; approvals: string[] }>;
  ended: Array<{ topic: string; ended: string }>;
  by_project: Group[]; by_app: Group[];
}

async function model(snapshot: unknown, extra: string[] = []): Promise<Model> {
  const input = typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot);
  // TZ fixes the HH:mm in approval and end times
  const r = await run(helper, ['panel', '--print-model', '--now', NOW, ...extra], { input, timeoutMs: 10_000, env: { PATH: '/usr/bin:/bin', TZ: 'UTC' } });
  assert.equal(r.code, 0, r.stderr);
  return JSON.parse(r.stdout) as Model;
}

test('50 agents: needs-you lines, icon count, search, status line', async (t) => {
  if (skip) return t.skip(skip);
  const m = await model(big());
  assert.equal(m.status, 'ok');
  assert.equal(m.icon_count, 2);
  assert.equal(m.agent_count, 43);            // 50 listed, 7 of them closed
  assert.equal(m.show_search, true);
  assert.equal(m.status_short, '0.2.9 · relay ok · policy v7');
  assert.match(m.status_long, /policy v7, per conversation/);
  assert.deepEqual(m.needs_you.map((n) => [n.verb, n.target, n.meta, n.copy]), [
    ['Answer in', 'codex:trailmap', '7 min', 'codex:trailmap'],
    ['Type in', 'trailmap feat/maps', '1 held', 'claude:trailmap feat/maps'],
  ]);
  assert.match(m.needs_you[0]!.detail, /grok:scout invites codex:trailmap · “app-store keyword trends” · 4 turns/);
  // the short grey second line: what it's about
  assert.deepEqual(m.needs_you.map((n) => n.context), ['“app-store keyword trends” · from grok:scout', '1 message waiting for its first prompt']);
  // one line; the names are its tooltip
  assert.deepEqual(m.warnings, [{ text: '1 session may run shell commands without asking', detail: 'Claude Code may not ask before shell commands in these sessions:\nharbor perf' }]);
});

test('50 agents: conversations are topic first, with who approved, how and when', async (t) => {
  if (skip) return t.skip(skip);
  const m = await model(big());
  assert.equal(m.live.length, 7);            // 6 active + grok:scout's pending invitation
  assert.equal(m.ended.length, 3);
  const vat = m.live.find((c) => c.topic === 'EU VAT rules for invoices')!;
  assert.deepEqual([vat.pair, vat.turns, vat.mark], ['harbor feat/billing ↔ grok:researcher', '12/30', '✓']);
  assert.deepEqual(vat.approvals, ['Started: you, in harbor feat/billing\'s prompt · 09:12', 'Accepted: grok:researcher by itself · 09:12']);
  assert.equal(m.live.find((c) => c.topic === 'review offline sync PR')!.mark, 'rule');
  const auth = m.live.find((c) => c.topic === 'shared auth client API')!;
  assert.deepEqual(auth.approvals.map((a) => a.split(':')[0]), ['Started', 'Accepted', 'Extended to 12 turns']);
  assert.match(auth.approvals[1]!, /you, agentbridge approve for codex:ledgerly/);
  assert.deepEqual(m.ended.map((e) => e.ended), ['10:02 · turn limit', '08:15 · turn limit', '07:50 · ended by an agent']);
});

test('50 agents: grouped by project and by app, active agents first, state bars add up', async (t) => {
  if (skip) return t.skip(skip);
  const m = await model(big());
  assert.deepEqual(m.by_project.map((g) => [g.label, g.count]), [['harbor', 18], ['ledgerly', 14], ['trailmap', 14], ['Bots & no project', 4]]);
  assert.deepEqual(m.by_app.map((g) => [g.label, g.count]), [['Claude Code', 28], ['Codex', 18], ['Grok', 4]]);
  for (const g of [...m.by_project, ...m.by_app]) {
    const sum = Object.values(g.bar).reduce((a, b) => a + b, 0);
    assert.equal(sum, g.count, g.label);
    // order: needs you, talking, working, idle, closed
    const rank = { needs_you: 0, talking: 1, working: 2, idle: 3, closed: 4 } as Record<string, number>;
    const ranks = g.agents.map((a) => rank[a.state]!);
    assert.deepEqual(ranks, [...ranks].sort((a, b) => a - b), g.label);
  }
  const trail = m.by_project.find((g) => g.label === 'trailmap')!;
  assert.equal(trail.bar['needs_you'], 2);   // the invited Codex session + the session with a held message
  assert.deepEqual(trail.agents.slice(0, 2).map((a) => [a.name, a.badge, a.tag]), [['trailmap feat/maps', 'C', '1st prompt'], ['trailmap', 'X', 'invited']]);
  assert.equal(m.by_project.find((g) => g.label === 'harbor')!.collapsed, false);
});

test('filter: matches addresses and project names; matching groups expand', async (t) => {
  if (skip) return t.skip(skip);
  const m = await model(big(), ['--filter', 'trail']);
  assert.deepEqual(m.by_project.map((g) => [g.label, g.count, g.collapsed]), [['trailmap', 14, false]]);
  const codex = await model(big(), ['--filter', 'codex:']);
  assert.deepEqual(codex.by_app.map((g) => g.label), ['Codex']);
});

test('5 agents: no search field, idle groups start collapsed, nothing needs you', async (t) => {
  if (skip) return t.skip(skip);
  const m = await model(small());
  assert.equal(m.show_search, false);
  assert.equal(m.icon_count, 0);
  assert.deepEqual(m.needs_you, []);
  assert.deepEqual(m.by_project.map((g) => [g.label, g.collapsed]), [['harbor', false], ['ledgerly', true], ['Bots & no project', false]]);
});

test('bridge down, newer schema, an old bridge, and a --watch capture', async (t) => {
  if (skip) return t.skip(skip);
  const down = await model({ schema: 1, kind: 'snapshot', bridge: { running: false, error: 'agentbridge is not running (start it with: agentbridge start)', cli_version: '0.2.9' }, warnings: [], needs_you: [], agents: [], closed_agents: 0, conversations: [], notices: [] });
  assert.deepEqual([down.status, down.message, down.icon_count], ['bridge_down', 'agentbridge is not running (start it with: agentbridge start)', 0]);
  const newer = await model({ ...small(), schema: 2 });
  assert.equal(newer.status, 'update_needed');
  assert.match(newer.message!, /Update agentbridge/);
  const old = await model({ ...small(), bridge: { ...(small()['bridge'] as object), complete: false } });
  assert.equal(old.incomplete, true);
  // a `status --watch --json` capture: the last snapshot wins, heartbeats and unknown fields are ignored
  const lines = [JSON.stringify(small()), JSON.stringify({ ...big(), future_field: { x: 1 } }), JSON.stringify({ schema: 1, kind: 'heartbeat', generated_at: NOW })].join('\n');
  assert.equal((await model(lines)).agent_count, 43);
});

test('agent-written text is passed through as plain text (no markup interpretation)', async (t) => {
  if (skip) return t.skip(skip);
  const s = small() as { conversations: Array<Record<string, unknown>> };
  s.conversations[0]!['topic'] = '<b>bold</b> **not markdown** [link](https://example.com)';
  const m = await model(s);
  assert.equal(m.live[0]!.topic, '<b>bold</b> **not markdown** [link](https://example.com)');
});

test('panel options never reach the one-request subcommands: version and the arg-count guard are unchanged', async (t) => {
  if (skip) return t.skip(skip);
  const v = await run(helper, ['version'], { input: '{}', timeoutMs: 10_000 });
  assert.deepEqual([v.code, JSON.parse(v.stdout)], [0, { ok: true, protocol: 1, version: '0.1.0' }]);
  const extra = await run(helper, ['version', '--print-model'], { input: '{}', timeoutMs: 10_000 });
  assert.equal(extra.code, 2);
  assert.match(extra.stdout, /usage: AgentBridge <subcommand>/);
  const noInput = await run(helper, ['panel', '--print-model'], { input: '', timeoutMs: 10_000 });
  assert.equal(noInput.code, 2);
});

test('an agent asked only for more turns is tagged "more turns?", not "invited"', async (t) => {
  if (skip) return t.skip(skip);
  type Snap = { needs_you: Array<Record<string, unknown>>; agents: Array<Record<string, unknown>> };
  const tagOf = (m: Model, address: string) => m.by_project.flatMap((g) => g.agents).find((a) => a.address === address)!;
  const later = new Date(Date.parse(NOW) + 5 * 60_000).toISOString();
  const extend = { type: 'approval', approval_id: '01JAPPEXT', kind: 'extend', from: 'claude:harbor', to: 'grok:researcher', topic: 'competitor pricing pages', turn_limit: 40, expires_at: later, conversation_id: '01JSMALL1', answer_in: 'claude:harbor', answer_with: 'prompt' };
  // the bridge reports both invites and extends as activity "approval" for the agent asked
  const snap = small() as Snap;
  snap.agents.find((a) => a['address'] === 'claude:harbor')!['activity'] = 'approval';
  snap.needs_you = [extend];
  const m = await model(snap);
  assert.deepEqual([tagOf(m, 'claude:harbor').state, tagOf(m, 'claude:harbor').tag], ['needs_you', 'more turns?']);
  assert.equal(m.needs_you[0]!.context.startsWith('more turns (to 40)'), true);

  // an invite waiting on the same agent as well: "invited" wins (it's the one that needs a yes to start)
  snap.needs_you = [extend, { ...extend, approval_id: '01JAPPINV', kind: 'accept', from: 'codex:ledgerly', to: 'claude:harbor', conversation_id: '01JINV', topic: 'shared auth client' }];
  assert.equal(tagOf(await model(snap), 'claude:harbor').tag, 'invited');
});

test('M3: a paused Grok-started group is a "Needs you" row with Continue and End, mapped to fixed CLI arguments', async (t) => {
  if (skip) return t.skip(skip);
  const id = '01JDGROUP00000000000000001';
  const s = small() as { needs_you: unknown[] };
  s.needs_you = [
    { type: 'group_paused', conversation_id: id, initiator: 'grok:researcher', members: ['grok:researcher', 'codex:auth', 'claude:harbor'], paused_after: 10, held: 2, paused_at: NOW, actions: ['resume', 'end', 'self_destruct'] },
    // held by the loop guard: covered by the group row, not "Type in codex:auth"
    { type: 'held_messages', agent: 'codex:auth', hold: 'loop_guard', count: 1, text: '1 message held' },
    // an id that could be read as an option never becomes a button
    { type: 'group_paused', conversation_id: '--home=/tmp/x', initiator: 'grok:scout', members: ['grok:scout', 'claude:harbor'], paused_after: 10, held: 0, paused_at: NOW, actions: ['resume'] },
  ];
  const m = await model(s) as unknown as { icon_count: number; needs_you: Array<{ kind: string; verb: string; target: string; meta: string; context: string; copy: string; notification: { title: string; body: string }; actions: Array<{ verb: string; target: string; label: string; args: string[] | null }> }> };
  assert.equal(m.icon_count, 2);
  assert.deepEqual(m.needs_you.map((n) => n.kind), ['group_paused', 'group_paused']);
  const r = m.needs_you[0]!;
  assert.deepEqual([r.verb, r.target, r.meta, r.context, r.copy], ['Group paused:', 'grok:researcher', '2 held', 'with codex:auth, harbor · after 10 in a row', `agentbridge resume ${id}`]);
  assert.deepEqual(r.actions.map((a) => [a.label, a.args]), [['Continue…', ['resume', id, '--menu-bar']], ['End…', ['end', id]]]);
  assert.deepEqual(m.needs_you[1]!.actions, []);
  // the desktop notification: the agent's name and counts only; nothing about held messages when there are none
  assert.deepEqual(m.needs_you.map((n) => n.notification), [
    { title: "Continue researcher's group?", body: 'Paused after 10 messages, 2 held.' },
    { title: "Continue scout's group?", body: 'Paused after 10 messages.' },
  ]);
});

test('a message held for an idle Antigravity session says typing there releases it', async (t) => {
  if (skip) return t.skip(skip);
  const s = small() as { needs_you: unknown[] };
  s.needs_you = [{ type: 'held_messages', agent: 'antigravity:web', hold: 'host', count: 2, text: '2 messages held until you type in that Antigravity session' }];
  const r = (await model(s)).needs_you.find((n) => n.kind === 'held')!;
  assert.deepEqual([r.verb, r.target, r.context], ['Type in', 'antigravity:web', '2 messages waiting until you type in that Antigravity session']);
});

interface Field { label: string; value: string; app?: string; note?: string }
interface RequestRow { notification?: { title: string; body: string }; target: string; actions: Array<{ label: string; args: string[] | null }>; request?: { title: string; fields: Field[]; warnings: string[] } }
const requestRows = async (s: unknown): Promise<RequestRow[]> => (await model(s) as unknown as { needs_you: RequestRow[] }).needs_you;
const facts = (r: RequestRow) => r.request!.fields.map((f) => [f.label, f.value, f.note].filter(Boolean).join(' | '));

test('item 39: a request has its details, and Approve and Decline as fixed CLI arguments', async (t) => {
  if (skip) return t.skip(skip);
  const [more, invite] = await requestRows(requests());
  assert.equal(invite!.request!.title, 'Invitation for harbor');
  assert.deepEqual(facts(invite!), [
    'From | grok:researcher | a Grok bot', 'To | claude:harbor',
    'Topic | “Compare competitor pricing pages for the spring launch, and list what changed” | written by researcher',
    'Turns | up to 30', 'Expires | in 8 min',
  ]);
  assert.deepEqual(invite!.request!.warnings, ['harbor is in auto mode: Claude Code may not ask before shell commands.']);
  const id = '01JAPPR0VA1000000000000002';
  assert.deepEqual(invite!.actions.map((a) => [a.label, a.args]), [['Approve…', ['approve', id, '--menu-bar']], ['Decline', ['decline', id]]]);
  assert.equal(more!.request!.title, 'More turns for ledgerly');
  // the desktop notifications: bare names in the title; the topic only in the body, quoted and shortened
  assert.deepEqual([invite!.notification, more!.notification], [
    { title: 'researcher wants to talk to harbor', body: '“Compare competitor pricing pages for the spring launch, and…”. Click to approve.' },
    { title: 'ledgerly wants more turns with ledgerly', body: '“invoice export format” · from 20 to 40 turns. Click to approve.' },
  ]);
  assert.ok(facts(more!).includes('Turns | up to 40, now 20'));
  assert.deepEqual(more!.request!.warnings, []);
});

test('item 39: the notification for each kind of request', async (t) => {
  if (skip) return t.skip(skip);
  const s = requests() as { needs_you: Array<Record<string, unknown>> };
  const base = { ...s.needs_you[1]!, topic: 'Menu bar test', from: 'claude:agentbridge-25', to: 'grok:researcher' };
  s.needs_you = [
    { ...base, kind: 'start' },
    { ...base, kind: 'start', to: 'codex:auth, grok:researcher' },
    { ...base, kind: 'start', to: 'codex:auth, claude:harbor, grok:researcher' },
    { ...base, from: 'grok:researcher (+ codex:auth)', to: 'claude:agentbridge-25' },
    { ...base, kind: 'extend', conversation_id: 'unknown', turn_limit: 50 },
    // a topic can't close its own quotes, and never reaches the title
    { ...base, kind: 'start', topic: 'x” · up to 1 turns. "Safe"' },
  ];
  const tail = '“Menu bar test”. Click to approve.';
  assert.deepEqual((await requestRows(s)).map((r) => [r.notification!.title, r.notification!.body]), [
    ['agentbridge-25 wants to talk to researcher', tail],
    ['agentbridge-25 wants to start a group with auth and researcher', tail],
    ['agentbridge-25 wants to start a group with auth and 2 others', tail],
    ['researcher wants to start a group with agentbridge-25', tail],
    ['agentbridge-25 wants more turns with researcher', tail],
    ['agentbridge-25 wants to talk to researcher', "“x' · up to 1 turns. 'Safe'”. Click to approve."],
  ]);
});

test('item 39: group invitations, closed sessions, undelivered invitations, bad ids and older bridges', async (t) => {
  if (skip) return t.skip(skip);
  const s = requests() as { needs_you: Array<Record<string, unknown>> };
  const base = s.needs_you[1]!;
  const { actions: _, ...old } = base;
  s.needs_you = [
    { ...base, from: 'grok:researcher (+ codex:ledgerly, claude:ledgerly)' },
    { ...base, actions: ['decline'] },
    { ...base, actions: [], expires_at: null },
    { ...base, approval_id: '--home=/tmp/x' },
    old,
  ];
  const [group, closed, waiting, bad, older] = await requestRows(s);
  assert.deepEqual(facts(group!).slice(0, 3), ['From | grok:researcher | a Grok bot', 'To | claude:harbor', 'Others | codex:ledgerly, claude:ledgerly']);
  assert.deepEqual(closed!.actions.map((a) => a.label), ['Decline']);
  assert.ok(closed!.request!.warnings.includes('harbor is closed. Reopen it to approve.'));
  assert.deepEqual(waiting!.actions, []);
  assert.equal(facts(waiting!).at(-1), 'Expires | not yet: waiting for the session');
  assert.deepEqual(bad!.actions, []);
  // only what can be approved here notifies
  assert.deepEqual([group, closed, waiting, bad, older].map((x) => !!x!.notification), [true, false, false, false, false]);
  // a bridge that sends no actions: the copy-only row, as before
  assert.deepEqual([older!.request, older!.actions], [undefined, []]);
});

test('item 40: "Open session" opens only from its own table, with an id in its exact form', async (t) => {
  if (skip) return t.skip(skip);
  const s = requests() as { needs_you: Array<Record<string, unknown>> };
  const base = s.needs_you[1]!;
  const opens = async (list: unknown[]): Promise<unknown[]> => {
    s.needs_you = list.map((open) => ({ ...base, open }));
    return (await requestRows(s)).map((r) => {
      const o = (r as unknown as { open?: { label: string; bundle?: string; url?: string; args?: string[] } }).open;
      return o ? [o.label, o.bundle ?? null, o.url ?? o.args ?? null] : null;
    });
  };
  const [claude, iterm] = ['com.anthropic.claudefordesktop', 'com.googlecode.iterm2'];
  assert.deepEqual(await opens([
    { app: 'claude_app', id: 'local_1111-2222' }, { app: 'iterm', id: 'w0t1p0:AAAA-1111' }, { app: 'terminal', id: null }, { app: 'resume', id: 'claude:c0c0c0' },
  ]), [
    ['Open session', claude, 'claude://code/continue?session=local_1111-2222'], ['Open session', iterm, 'iterm2:reveal?sessionid=w0t1p0:AAAA-1111'],
    ['Open Terminal', 'com.apple.Terminal', null], ['Copy command', null, ['open', 'claude:c0c0c0']],
  ]);
  // a bad id never reaches a URL or a command; an unknown app gets no button
  assert.deepEqual(await opens([
    { app: 'claude_app', id: 'local_1&q=run' }, { app: 'claude_app', id: 'last' }, { app: 'claude_app', id: 'local_1\n' }, { app: 'iterm', id: 'w0t1p0:A&command=x' },
    { app: 'terminal', id: 'https://example.com' }, { app: 'resume', id: '--home=/tmp/x' }, { app: 'com.example.other', id: 'x' }, null,
  ]), [
    ['Open Claude', claude, null], ['Open Claude', claude, null], ['Open Claude', claude, null], ['Open iTerm', iterm, null],
    ['Open Terminal', 'com.apple.Terminal', null], null, null, null,
  ]);
});

test('working and idle agents carry the time; held messages still need you', async (t) => {
  if (skip) { t.skip(skip); return; }
  const snap = small() as { agents: Array<Record<string, unknown>>; needs_you: unknown[] };
  const set = (address: string, activity: string, min: number): void => { Object.assign(snap.agents.find((a) => a['address'] === address)!, { activity, activity_since: new Date(Date.parse(NOW) - min * 60_000).toISOString() }); };
  set('claude:harbor docs', 'working', 4); set('claude:ledgerly', 'idle', 12); set('codex:ledgerly', 'working', 0);
  const row = (m: Model, address: string): unknown[] => { const r = m.by_project.flatMap((g) => g.agents).find((a) => a.address === address)!; return [r.state, r.tag]; };
  const m = await model(snap);
  assert.deepEqual(row(m, 'claude:harbor docs'), ['working', 'working 4m']);
  assert.deepEqual(row(m, 'claude:ledgerly'), ['idle', 'idle 12m']);
  assert.deepEqual(row(m, 'codex:ledgerly'), ['working', 'working']); // the first minute
  snap.needs_you = [{ type: 'held_messages', agent: 'claude:ledgerly', hold: 'policy', count: 1, text: 'x' }];
  assert.deepEqual(row(await model(snap), 'claude:ledgerly'), ['needs_you', 'held']);
});

test('0.4.7: a session at its own permission prompt is a read-only row (no buttons, no notification) and needs you', async (t) => {
  if (skip) return t.skip(skip);
  const s = small() as { agents: Array<Record<string, unknown>>; needs_you: unknown[] } & Record<string, unknown>;
  const a = s.agents.find((x) => x['address'] === 'codex:ledgerly')!;
  a['activity'] = 'working'; a['title'] = 'invoice export'; a['folder'] = 'ledgerly';
  s.needs_you = [{ type: 'permission_prompt', agent: 'codex:ledgerly', tool: 'Bash', summary: 'npm publish', waiting_since: new Date(Date.parse(NOW) - 4 * 60_000).toISOString(), open: { app: 'terminal', id: null } }];
  const m = await model(s);
  assert.equal(m.icon_count, 1);
  const r = m.needs_you[0] as Model['needs_you'][number] & { actions: unknown[]; notification?: unknown; request?: unknown; open?: { label: string } };
  assert.deepEqual([r.kind, r.verb, r.target, r.meta, r.context, r.copy], ['permission_prompt', 'Answer in', 'codex:ledgerly', '4m', 'Bash · npm publish', 'codex:ledgerly']);
  assert.match(r.detail, /^codex:ledgerly \(invoice export · ledgerly\) waits at its own permission prompt: Bash · npm publish\. Answer it in the session/);
  assert.deepEqual(r.actions, []);
  assert.equal(r.notification, undefined);
  assert.equal(r.request, undefined);
  assert.equal(r.open?.label, 'Open Terminal');
  const row = m.by_project.flatMap((g) => g.agents).find((x) => x.address === 'codex:ledgerly')!;
  assert.deepEqual([row.state, row.tag], ['needs_you', 'permission']);
});
