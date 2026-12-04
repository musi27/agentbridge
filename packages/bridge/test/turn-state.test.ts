// Working or idle (core/turn-state.ts): a turn that ends without a Stop hook is found in the transcript.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LIMITS } from '@agentbridge/protocol';
import { TurnStates } from '../src/core/turn-state.ts';

const T0 = Date.now();
const at = (s: number): string => new Date(T0 + s * 1000).toISOString();
const user = (s: number, content: unknown, extra = {}): object => ({ type: 'user', timestamp: at(s), message: { role: 'user', content }, ...extra });
const answer = (s: number, extra = {}): object => ({ type: 'assistant', timestamp: at(s), message: { content: [{ type: 'text', text: 'x' }] }, ...extra });
const interrupted = (s: number, extra = {}): object => user(s, [{ type: 'text', text: '[Request interrupted by user]' }], extra);

function setup(): { t: TurnStates; add: (...lines: object[]) => void; get: (s: number) => unknown; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'ab-turn-')); const file = join(dir, 't.jsonl'); writeFileSync(file, '');
  const t = new TurnStates(); t.set(1, 's', 'working', T0, file);
  return {
    t, add: (...lines) => { appendFileSync(file, lines.map((l) => `${JSON.stringify(l)}\n`).join('')); utimesSync(file, T0 / 1000, T0 / 1000); },
    get: (s) => t.get(1, 's', T0 + s * 1000), done: () => rmSync(dir, { recursive: true, force: true }),
  };
}
const working = { state: 'working', since: T0 };
const idle = (s: number): object => ({ state: 'idle', since: T0 + s * 1000 });

test('Claude Code: an interrupt or an API error ends the turn; later steps mean it goes on', () => {
  const x = setup();
  try {
    x.add(interrupted(-1), user(0, 'hello'), answer(2)); assert.deepEqual(x.get(3), working); // the interrupt was an earlier turn's
    x.add(interrupted(4), { type: 'last-prompt' }); assert.deepEqual(x.get(5), idle(4));
    x.add(answer(6)); assert.deepEqual(x.get(7), { state: 'working', since: T0 + 6000 });
    x.add(answer(8, { isApiErrorMessage: true })); assert.deepEqual(x.get(9), idle(8));
    x.add(answer(10, { isSidechain: true })); assert.deepEqual(x.get(12), idle(8)); // a subagent's
    x.add(user(13, [{ type: 'tool_result' }])); assert.deepEqual(x.get(14), { state: 'working', since: T0 + 13_000 });
    x.add(interrupted(15, { isSidechain: true }), user(16, '[Request interrupted by user]')); assert.equal((x.get(17) as { state: string }).state, 'working'); // a subagent's; typed by the user
  } finally { x.done(); }
});

test('local commands after an interrupt do not make an idle agent work; a turn they start does', () => {
  const x = setup();
  try {
    x.add(answer(1), interrupted(2)); assert.deepEqual(x.get(3), idle(2));
    x.add(user(4, '<bash-input>ls</bash-input>'), user(4, '<bash-stdout>a</bash-stdout><bash-stderr></bash-stderr>'), user(5, '<command-name>/model</command-name>'),
      user(5, '<local-command-stdout>ok</local-command-stdout>'), user(5, [{ type: 'text', text: 'Caveat' }], { isMeta: true }), answer(6, { message: { model: '<synthetic>', content: [{ type: 'text', text: 'No response requested.' }] } }));
    assert.deepEqual(x.get(7), idle(2));
    x.add(answer(8)); assert.deepEqual(x.get(9), { state: 'working', since: T0 + 8000 }); // `!` commands can: no prompt hook runs
    x.t.set(1, 's', 'idle', T0 + 10_000, null); assert.deepEqual(x.get(11), idle(10)); // its Stop hook; the transcript stays known
  } finally { x.done(); }
});

test('after Stop: the final answer is older, so the agent is idle; newer steps mean another Stop hook kept it going', () => {
  const x = setup();
  try {
    x.add(answer(4)); x.t.set(1, 's', 'idle', T0 + 5000, null); assert.deepEqual(x.get(6), idle(5));
    x.add(user(5, 'Stop hook feedback', { isMeta: true }), answer(7, { message: { content: [{ type: 'tool_use' }] } })); assert.deepEqual(x.get(8), { state: 'working', since: T0 + 7000 });
    x.t.set(1, 's', 'idle', T0 + 9000, null); assert.deepEqual(x.get(10), idle(9));
  } finally { x.done(); }
});

test('Codex: turn_aborted and task_complete (a failed turn runs no Stop hook) end the turn', () => {
  for (const end of ['turn_aborted', 'task_complete']) {
    const x = setup();
    try {
      const ev = (s: number, type: string): object => ({ timestamp: at(s), type: 'event_msg', payload: { type } });
      x.add(ev(-1, 'task_complete'), ev(0, 'task_started'), ev(1, 'token_count')); assert.deepEqual(x.get(2), working);
      x.add(ev(3, end)); assert.deepEqual(x.get(4), idle(3));
    } finally { x.done(); }
  }
});

test('a prompt sent while a turn runs keeps its time; one after an interrupt, or after a prompt taken back, starts anew', () => {
  const x = setup();
  try {
    x.add(user(0, 'hello'), answer(2)); x.t.set(1, 's', 'working', T0 + 60_000, null); assert.deepEqual(x.get(61), working);
    x.add(answer(62), interrupted(63), user(64, 'next')); x.t.set(1, 's', 'working', T0 + 64_100, null);
    assert.deepEqual(x.get(65), { state: 'working', since: T0 + 64_100 });
    x.t.set(1, 's', 'working', T0 + 90_000, null); assert.deepEqual(x.get(91), { state: 'working', since: T0 + 90_000 }); // nothing happened since
  } finally { x.done(); }
});

test('a transcript that stopped growing clears a working state, later while a tool call waits (a permission prompt)', () => {
  const x = setup();
  try {
    const s = LIMITS.turnSilentMs / 1000;
    x.add(user(0, 'hello'), answer(1, { message: { content: [{ type: 'tool_use' }] } })); assert.deepEqual(x.get(s + 60), working);
    assert.equal((x.get(LIMITS.turnToolMs / 1000 + 60) as { state: string }).state, 'idle');
  } finally { x.done(); }
  const y = setup();
  try {
    const s = LIMITS.turnSilentMs / 1000;
    y.add(user(0, 'hello'), answer(1)); assert.deepEqual(y.get(s - 5), working); assert.equal((y.get(s + 5) as { state: string }).state, 'idle');
  } finally { y.done(); }
});

test('states belong to one process and session; gone processes are forgotten', () => {
  const t = new TurnStates();
  t.set(1, 'a', 'idle', T0, null); t.set(1, 'b', 'working', T0 + 1, null); t.set(2, 'a', 'working', T0, null);
  assert.equal(t.get(1, 'a', T0)!.state, 'idle'); assert.equal(t.get(3, 'a', T0), null);
  assert.equal(t.get(1, null, T0)!.state, 'working'); // session id unknown: the latest
  t.prune(new Set([1]), T0 + 10);
  assert.equal(t.get(2, 'a', T0), null); assert.ok(t.get(1, 'a', T0));
});
