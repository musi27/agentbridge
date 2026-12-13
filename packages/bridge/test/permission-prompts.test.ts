// 0.4.7: a session waiting at its own permission prompt shows as a read-only "Needs you" row (core/permission-prompts.ts).
// It clears when the prompt is answered or the session moves on, with no hook for the answer itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LIMITS } from '@agentbridge/protocol';
import { PermissionPrompts, PROMPT_SUMMARY_CHARS, subagentTranscript } from '../src/core/permission-prompts.ts';
import { buildPanel, renderPanel, type WatchStatus } from '../src/cli/panel.ts';
import { buildStatusJson, type NeedsPermissionPrompt, type StatusSnapshot } from '../src/cli/status-json.ts';
import { main } from '../src/cli/main.ts';
import { fixtureStatus, NOW } from './fixtures/panel-status.ts';
import { ipcHarness, cleanup, FakePlugin, hookEvent, sid } from './ipc-helpers.ts';

const T0 = Date.now();
const at = (s: number): string => new Date(T0 + s * 1000).toISOString();
const toolUse = (s: number, id = 'b', sidechain = false): object => ({ type: 'assistant', timestamp: at(s), ...(sidechain ? { isSidechain: true } : {}), message: { content: [{ type: 'tool_use', id, name: 'Bash' }] } });
const toolResult = (s: number, id = 'b', sidechain = false): object => ({ type: 'user', timestamp: at(s), ...(sidechain ? { isSidechain: true } : {}), message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'CANARY-OUTPUT' }] } });
const interrupted = (s: number): object => ({ type: 'user', timestamp: at(s), message: { content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] } });
const codex = (s: number, type: string, call_id = 'c'): object => ({ type: 'response_item', timestamp: at(s), payload: { type, call_id } });

function setup(codexHost = false): { p: PermissionPrompts; file: string; add: (...l: object[]) => void; get: (s: number, idle?: boolean) => unknown; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'ab-prompt-')); const file = join(dir, 't.jsonl'); writeFileSync(file, '');
  const p = new PermissionPrompts();
  p.set(1, 's', { tool: 'Bash', summary: 'npm test', asked_at: T0 }, T0 + 200, file, codexHost);
  return {
    p, file, add: (...l) => appendFileSync(file, l.map((x) => `${JSON.stringify(x)}\n`).join('')),
    get: (s, idle = false) => p.get(1, 's', T0 + s * 1000, idle),
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}
const row = { tool: 'Bash', summary: 'npm test', since: T0 }; // a shell command's row: program names only

test('Claude Code: the row stays while the tool call waits; a result or an interrupt after the prompt clears it', () => {
  for (const end of [toolResult, interrupted]) {
    const x = setup();
    try {
      x.add(toolUse(-1)); assert.deepEqual(x.get(5), row); // the tool call that asks
      x.add({ type: 'system', timestamp: at(6), content: 'hook output' }); assert.deepEqual(x.get(7), row); // not a step
      x.add(end(8)); assert.equal(x.get(9), null);
      assert.equal(x.get(10), null); // gone for good
    } finally { x.done(); }
  }
});

test('an earlier tool result (a call answered before this prompt) does not clear it', () => {
  const x = setup();
  try { x.add(toolResult(-2), toolUse(-1)); assert.deepEqual(x.get(3), row); } finally { x.done(); }
});

test('Codex: a tool output after the prompt clears it; the call itself does not', () => {
  const x = setup(true);
  try {
    x.add(codex(-1, 'function_call')); assert.deepEqual(x.get(2), row);
    x.add(codex(3, 'function_call_output')); assert.equal(x.get(4), null);
  } finally { x.done(); }
});

test('parallel calls: another call answering after the prompt does not clear it; the asking call answering does', () => {
  let x = setup();
  try {
    x.add(toolUse(-2, 'read'), toolUse(-1, 'bash')); assert.deepEqual(x.get(2), row);
    x.add(toolResult(3, 'read')); assert.deepEqual(x.get(4), row); // a Read run alongside: the Bash call still waits
    x.add(toolResult(5, 'bash')); assert.equal(x.get(6), null);
  } finally { x.done(); }
  x = setup(true);
  try {
    x.add(codex(-2, 'function_call', 'c1'), codex(-1, 'custom_tool_call', 'c2')); assert.deepEqual(x.get(2), row);
    x.add(codex(3, 'function_call_output', 'c1')); assert.deepEqual(x.get(4), row);
    x.add(codex(5, 'custom_tool_call_output', 'c2')); assert.equal(x.get(6), null);
  } finally { x.done(); }
  x = setup(); // an interrupt closes every call
  try { x.add(toolUse(-2, 'r'), toolUse(-1, 'b'), interrupted(3)); assert.equal(x.get(4), null); } finally { x.done(); }
});

test('a subagent\'s prompt: its own row, checked against its own transcript, kept when the main turn ends', () => {
  const x = setup();
  const sub = subagentTranscript(x.file, 'a1b2')!;
  assert.equal(sub, `${x.file.slice(0, -'.jsonl'.length)}/subagents/agent-a1b2.jsonl`);
  assert.equal(subagentTranscript(x.file, '../x'), null);
  mkdirSync(join(sub, '..'), { recursive: true }); writeFileSync(sub, `${JSON.stringify(toolUse(-1, 's1', true))}\n`);
  const subRow = { tool: 'Bash', summary: 'mkdir (+ args)', since: T0 + 100 };
  try {
    x.p.set(1, 's', { tool: 'Bash', summary: 'mkdir ../out', asked_at: T0 + 100 }, T0 + 200, x.file, false, 'a1b2');
    assert.deepEqual(x.get(1), row); // the longest-waiting row of the session: the main agent's
    x.p.delete(1, 's'); // the main agent's next hook event (Stop)
    assert.deepEqual(x.get(2, true), subRow); // the main turn is idle: the subagent still waits
    x.add(toolUse(3, 'm'), toolResult(4, 'm')); assert.deepEqual(x.get(5, true), subRow); // the main transcript moves on
    appendFileSync(sub, `${JSON.stringify(toolResult(6, 's1', true))}\n`); assert.equal(x.get(7, true), null);
    x.p.set(1, 's', { tool: 'Bash', summary: 'x', asked_at: T0 }, T0, x.file, false, 'bad/id'); assert.equal(x.get(8), null);
    x.p.set(1, 's', { tool: 'Bash', summary: 'x', asked_at: T0 + 9000 }, T0 + 9000, x.file, false, 'a1b2');
    x.p.delete(1, 's', true); assert.equal(x.get(10), null); // the session started again or ended
  } finally { x.done(); }
});

test('idle turn, timeout fallback, gone process, explicit clear', () => {
  let x = setup();
  try { assert.equal(x.get(1, true), null); } finally { x.done(); }
  x = setup();
  try { assert.deepEqual(x.get(60), row); assert.equal(x.p.get(1, 's', T0 + LIMITS.turnToolMs + 1000, false), null); } finally { x.done(); }
  x = setup();
  try { x.p.prune(new Set([2])); assert.equal(x.get(1), null); } finally { x.done(); }
  x = setup();
  try { x.p.delete(1, 's'); assert.equal(x.get(1), null); } finally { x.done(); }
  x = setup(); // unknown session id: the process's latest prompt
  try { assert.deepEqual(x.p.get(1, null, T0 + 1000, false), row); assert.equal(x.p.get(9, null, T0 + 1000, false), null); } finally { x.done(); }
});

test('the hook is not trusted: text cleaned again and capped; a wild asked_at is replaced by the bridge clock', () => {
  const p = new PermissionPrompts();
  p.set(1, 's', { tool: 'Ba‮sh\u001b[2J', summary: `rm ​-rf ${'y'.repeat(900)}`, asked_at: 0 }, T0, null, false);
  const r = p.get(1, 's', T0 + 1, false)!;
  assert.equal(r.tool, 'Bash');
  assert.equal(r.summary, 'rm (+ args)');
  assert.equal(r.since, T0);
  p.set(1, 's', { tool: 'Edit', summary: `notes-${'y'.repeat(900)}`, asked_at: 0 }, T0, null, false);
  assert.equal([...p.get(1, 's', T0 + 1, false)!.summary].length, PROMPT_SUMMARY_CHARS);
});

test('a shell row shows program names only, also when an older hook sends the whole command', () => {
  const rk = 'r' + 'k_live_' + 'A1b2C3d4'.repeat(3); // fake, split for secret scanners
  const p = new PermissionPrompts();
  for (const [tool, command, want] of [
    ['Bash', 'curl -u admin:hunter2 https://api.example.com', 'curl (+ args)'],
    ['Bash', `STRIPE=${rk} node pay.js`, 'node (+ args)'],
    ['shell', 'export DB_PASS=hunter2', 'export (+ args)'],
    ['exec_command', 'echo hunter2 | sudo -S ls', 'echo | sudo ls (+ args)'],
    ['Bash', 'aws configure set aws_secret_access_key wJalrXUtnFEMI', 'aws configure (+ args)'],
    ['Bash', 'git diff (+ args)', 'git diff (+ args)'], // what a current hook sends: unchanged
  ] as const) {
    p.set(1, 's', { tool, summary: command, asked_at: T0 }, T0, null, false);
    assert.equal(p.get(1, 's', T0 + 1, false)!.summary, want, command);
  }
  // other tools keep their text, with secret-looking values masked
  p.set(1, 's', { tool: 'WebSearch', summary: 'docs PASS=hunter2', asked_at: T0 }, T0, null, false);
  assert.equal(p.get(1, 's', T0 + 1, false)!.summary, 'docs PASS=•••');
});

function withPrompt(): WatchStatus {
  const s = fixtureStatus();
  const p = s.participants.find((x) => x.address === 'claude:agentbridge')!;
  p.place = 'claude_app:local_1f0c2d3e-0000-4000-8000-000000000000';
  p.prompt = { tool: 'Bash', summary: 'git push --force /Users/someone/private/repo', since: new Date(NOW - 125_000).toISOString() };
  return s;
}

test('status json: a permission_prompt row, read-only (no actions), with the open-session target and no local path', () => {
  const j = buildStatusJson(withPrompt(), { cliVersion: '0.2.3', nowMs: NOW });
  const rows = j.needs_you.filter((n) => n.type === 'permission_prompt') as NeedsPermissionPrompt[];
  assert.deepEqual(rows, [{ type: 'permission_prompt', agent: 'claude:agentbridge', tool: 'Bash', summary: 'git push --force …/repo', waiting_since: new Date(NOW - 125_000).toISOString(), open: { app: 'claude_app', id: 'local_1f0c2d3e-0000-4000-8000-000000000000' } }]);
  assert.ok(!('actions' in rows[0]!));
  // after approvals and paused groups, before held messages
  const types = j.needs_you.map((n) => n.type);
  assert.ok(types.indexOf('permission_prompt') > types.lastIndexOf('approval'));
  assert.ok(types.indexOf('permission_prompt') < types.indexOf('held_messages'));
});

test('terminal panel: the prompt row says where to answer and how long it has waited', () => {
  const lines = renderPanel(buildPanel(withPrompt(), { cliVersion: '0.2.3', nowMs: NOW }), { width: 200 });
  const i = lines.findIndex((l) => l.includes('asks to use Bash'));
  assert.ok(i > 0, lines.join('\n'));
  assert.match(lines[i]!, /claude:agentbridge asks to use Bash: git push --force \/Users\/someone\/private\/repo {3}\(waiting 2m\)/);
  assert.match(lines[i + 1]!, /answer in claude:agentbridge itself/);
});

test('over ipc: a prompt event makes a row; the next hook event from the session clears it; another session is unaffected', async () => {
  const h = await ipcHarness();
  const work = mkdtempSync('/tmp/ab-prompt-ipc-');
  try {
    await FakePlugin.connect(h, 100, { cwd: join(work) });
    await FakePlugin.connect(h, 200, { cwd: join(work) });
    const transcript = join(work, 'a.jsonl'); writeFileSync(transcript, `${JSON.stringify(toolUse(0))}\n`);
    await hookEvent(h, { event: 'start', claude_pid: 100, session_id: sid('a'), source: 'startup', transcript_path: transcript });
    await hookEvent(h, { event: 'start', claude_pid: 200, session_id: sid('b'), source: 'startup' });
    await hookEvent(h, { event: 'state', claude_pid: 100, session_id: sid('a'), permission_mode: 'default', phase: 'working', transcript_path: transcript });
    const status = async (): Promise<StatusSnapshot> => { const out: string[] = []; assert.equal(await main(['status', '--json', '--home', h.root], (s) => out.push(s), () => {}), 0); return JSON.parse(out.join('\n')) as StatusSnapshot; };
    const prompts = async (): Promise<NeedsPermissionPrompt[]> => (await status()).needs_you.filter((n) => n.type === 'permission_prompt') as NeedsPermissionPrompt[];
    assert.deepEqual(await prompts(), []);

    // what the bundled hook sends; the summary of a hostile command is cleaned again by the bridge
    await hookEvent(h, { event: 'prompt', claude_pid: 100, session_id: sid('a'), permission_mode: 'default', transcript_path: transcript, permission_prompt: { tool: 'Bash', summary: 'make deploy \u001b[31mNOW‮', asked_at: Date.now() } });
    const [r] = await prompts();
    assert.equal(r?.tool, 'Bash'); assert.equal(r?.summary, 'make (+ args)');
    const agent = r!.agent;
    assert.equal((await status()).agents.find((a) => a.address === agent)?.activity, 'working');
    // nothing about it is stored: not in the database's events
    assert.ok(!JSON.stringify(h.svc.store.recentPopups(50)).includes('make deploy'));

    // the other session's events don't touch it
    await hookEvent(h, { event: 'state', claude_pid: 200, session_id: sid('b'), permission_mode: 'default', phase: 'idle' });
    assert.equal((await prompts()).length, 1);
    // its own next event (here: the turn ends) clears it
    await hookEvent(h, { event: 'state', claude_pid: 100, session_id: sid('a'), permission_mode: 'default', phase: 'idle' });
    assert.deepEqual(await prompts(), []);

    // answered (a tool result lands in the transcript) without any other hook event
    await hookEvent(h, { event: 'state', claude_pid: 100, session_id: sid('a'), permission_mode: 'default', phase: 'working', transcript_path: transcript });
    await hookEvent(h, { event: 'prompt', claude_pid: 100, session_id: sid('a'), transcript_path: transcript, permission_prompt: { tool: 'Edit', summary: 'a.ts', asked_at: Date.now() - 50 } });
    assert.equal((await prompts()).length, 1);
    appendFileSync(transcript, `${JSON.stringify({ type: 'user', timestamp: new Date(Date.now() + 10).toISOString(), message: { content: [{ type: 'tool_result', tool_use_id: 'b' }] } })}\n`);
    assert.deepEqual(await prompts(), []);

    // a background subagent's prompt survives the main turn's end; the session's end clears it
    await hookEvent(h, { event: 'prompt', claude_pid: 100, session_id: sid('a'), transcript_path: transcript, permission_prompt: { tool: 'Bash', summary: 'mkdir ../out', asked_at: Date.now(), agent_id: 'a1d47d60' } });
    await hookEvent(h, { event: 'state', claude_pid: 100, session_id: sid('a'), permission_mode: 'default', phase: 'idle' });
    assert.equal((await prompts())[0]?.summary, 'mkdir (+ args)');
    await hookEvent(h, { event: 'end', claude_pid: 100, session_id: sid('a') });
    assert.deepEqual(await prompts(), []);
    const badAgent = await hookEvent(h, { event: 'prompt', claude_pid: 100, session_id: sid('a'), permission_prompt: { tool: 'Bash', summary: '', asked_at: 1, agent_id: '../x' } }).catch((e: Error) => e);
    assert.ok(badAgent instanceof Error);

    // an old field set (pre-0.4.7 bridge would reject it; this one validates it)
    const bad = await hookEvent(h, { event: 'prompt', claude_pid: 100, session_id: sid('a'), permission_prompt: { tool: 'x'.repeat(500), summary: '', asked_at: 1 } }).catch((e: Error) => e);
    assert.ok(bad instanceof Error);
  } finally { await h.stop(); cleanup(h); rmSync(work, { recursive: true, force: true }); }
});
