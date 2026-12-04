// `agentbridge demo`: the scripted conversation on the real engine. Also run on Linux and Windows in CI.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeClock, systemClock } from '../src/clock.ts';
import { runDemo, type DemoIo } from '../src/cli/demo.ts';
import { openDemoWindow, type DemoWindow } from '../src/cli/demo-window.ts';
import { notRunning, type StatusSnapshot } from '../src/cli/status-json.ts';
import { main, needsMac } from '../src/cli/main.ts';

/** A home with existing agentbridge data, and an empty temp folder: everything the demo could touch by default. */
function sandbox(t: TestContext): { home: string; data: string; tmp: string } {
  const root = mkdtempSync(join(tmpdir(), 'ab-demo-test-'));
  const home = join(root, 'home'); const data = join(home, '.agentbridge'); const tmp = join(root, 'tmp');
  mkdirSync(data, { recursive: true }); mkdirSync(tmp);
  writeFileSync(join(data, 'agentbridge.db'), 'real data');
  const saved = { ...process.env };
  Object.assign(process.env, { HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp });
  delete process.env['AGENTBRIDGE_HOME'];
  assert.equal(homedir(), home); assert.equal(tmpdir(), tmp);
  t.after(() => { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); rmSync(root, { recursive: true, force: true }); });
  return { home, data, tmp };
}

function untouched(s: ReturnType<typeof sandbox>, mtime: number): void {
  assert.deepEqual(readdirSync(s.home), ['.agentbridge']);
  assert.deepEqual(readdirSync(s.data), ['agentbridge.db']);
  assert.equal(readFileSync(join(s.data, 'agentbridge.db'), 'utf8'), 'real data');
  assert.equal(statSync(s.data).mtimeMs, mtime);
  assert.deepEqual(readdirSync(s.tmp), [], 'the temporary folder is gone');
}

/** Runs the demo in a sandbox and checks afterwards that it left nothing behind. */
async function run(t: TestContext, o: Partial<DemoIo> & { onPrint?: (line: string) => void } = {}): Promise<{ out: string; code: number | null; error: Error | null; asked: string[] }> {
  const s = sandbox(t); const mtime = statSync(s.data).mtimeMs;
  const lines: string[] = []; const asked: string[] = [];
  let code: number | null = null; let error: Error | null = null;
  const { onPrint, ask, ...rest } = o;
  try {
    code = await runDemo({
      print: (l) => { lines.push(l); onPrint?.(l); }, signal: new AbortController().signal, pauseMs: 0, platform: 'darwin', clock: systemClock, ...rest,
      ask: async (q, signal) => { asked.push(q); assert.equal(readdirSync(s.tmp).length, 1, 'the demo data is in the temporary folder'); return ask ? ask(q, signal) : 'y'; },
    });
  } catch (e) { error = e as Error; }
  untouched(s, mtime);
  return { out: lines.join('\n'), code, error, asked };
}

test('demo: one approval, the whole conversation, the install steps', async (t) => {
  const r = await run(t);
  assert.equal(r.error, null); assert.equal(r.code, 0); assert.equal(r.asked.length, 1);
  assert.match(r.out, /Three scripted agents/);
  assert.match(r.out, /claude:checkout-api wants to start a group with\ncodex:web-shop and grok:researcher/);
  assert.deepEqual(r.out.match(/^\S+:\S+ {2}\d+\/30$/gm), ['claude:checkout-api  1/30', 'codex:web-shop  2/30', 'grok:researcher  3/30', 'codex:web-shop  4/30']);
  assert.match(r.out, /in its own prompt, or in the menu bar\nwith Touch ID/);
  assert.match(r.out, /Try it with your own agents \(macOS\):\n {2}npm install -g @musi27\/agentbridge\n {2}agentbridge init/);
});

test('demo: anything but yes declines, and no message is sent', async (t) => {
  for (const answer of ['n', '', 'yep?']) await t.test(JSON.stringify(answer), async (t2) => {
    const r = await run(t2, { ask: async () => answer });
    assert.equal(r.code, 0);
    assert.match(r.out, /Declined\. No message was sent\./);
    assert.doesNotMatch(r.out, /\/30$/m); assert.doesNotMatch(r.out, /Your yes/);
    assert.match(r.out, /Touch ID/); assert.match(r.out, /agentbridge init/);
  });
});

test('demo: a yes hours later still works (real approvals expire after 10 minutes)', async (t) => {
  const clock = new FakeClock();
  const r = await run(t, { clock, ask: async () => { await clock.advance(23 * 3600_000); return 'y'; } });
  assert.equal(r.error, null); assert.equal(r.code, 0); assert.match(r.out, /Conversation ended\./);
});

test('demo: Ctrl-C at the prompt and between messages cleans up', async (t) => {
  await t.test('at the prompt', async (t2) => {
    const c = new AbortController();
    const r = await run(t2, { signal: c.signal, ask: async (_q, s) => { c.abort(); s.throwIfAborted(); return 'y'; } });
    assert.equal(r.code, 130); assert.match(r.out, /Demo stopped\.$/);
  });
  await t.test('between messages', async (t2) => {
    const c = new AbortController();
    const r = await run(t2, { signal: c.signal, pauseMs: 60_000, onPrint: (l) => { if (l.includes('1/30')) setImmediate(() => c.abort()); } });
    assert.equal(r.code, 130); assert.doesNotMatch(r.out, /2\/30/);
  });
});

test('demo: an error cleans up too', async (t) => {
  const r = await run(t, { ask: async () => { throw new Error('boom'); } });
  assert.equal(r.error?.message, 'boom');
});

/** A window that records what it is shown. */
function fakeWindow(answer?: boolean): { seen: StatusSnapshot[]; shut: () => void; open: NonNullable<DemoIo['openWindow']> } {
  const seen: StatusSnapshot[] = []; let isOpen = true;
  let shut!: () => void; const closed = new Promise<void>((r) => { shut = () => { isOpen = false; r(); }; });
  const w: DemoWindow = { update: (s) => { seen.push(s); }, answer: answer === undefined ? new Promise(() => {}) : Promise.resolve(answer), closed, isOpen: () => isOpen, close: async () => shut() };
  return { seen, shut, open: async (first) => { seen.push(first); return w; } };
}
/** A terminal nobody types in: the question ends only when the demo withdraws it. */
const silent: DemoIo['ask'] = (q, signal) => new Promise((resolve, reject) => {
  if (q.includes('Return')) resolve(''); else signal.addEventListener('abort', () => reject(signal.reason as Error));
});

test('demo: Approve in the window starts the conversation, and the window follows it', async (t) => {
  const w = fakeWindow(true);
  const r = await run(t, { openWindow: w.open, ask: silent });
  assert.equal(r.error, null); assert.equal(r.code, 0);
  assert.match(r.out, /Approved in the window\./); assert.match(r.out, /Conversation ended\./);
  assert.deepEqual(r.asked, ['Allow this conversation? [y/N] ', '\nPress Return to close the window. ']);
  const need = w.seen[0]!.needs_you[0]!;
  assert.ok(need.type === 'approval' && need.kind === 'start'); assert.deepEqual(need.actions, ['approve', 'decline']);
  // one yes answers both prompts: the window never asks again
  assert.deepEqual(w.seen.slice(1).map((s) => [s.needs_you.length, s.conversations[0]?.state, s.conversations[0]?.turns.used]), [[0, 'active', 1], [0, 'active', 2], [0, 'active', 3], [0, 'active', 4], [0, 'ended', 4]]);
  assert.ok(w.seen.every((s) => !JSON.stringify(s).includes('19.99')), 'no message text');
});

test('demo: Decline in the window, a typed yes, a closed window and no window', async (t) => {
  await t.test('decline', async (t2) => {
    const r = await run(t2, { openWindow: fakeWindow(false).open, ask: silent });
    assert.equal(r.code, 0); assert.match(r.out, /Declined in the window\./); assert.match(r.out, /No message was sent/); assert.equal(r.asked.length, 1);
  });
  await t.test('typed yes', async (t2) => {
    const r = await run(t2, { openWindow: fakeWindow().open });
    assert.equal(r.code, 0); assert.match(r.out, /Conversation ended\./); assert.equal(r.asked.length, 2);
  });
  await t.test('closed early: the terminal goes on', async (t2) => {
    const w = fakeWindow();
    const r = await run(t2, { openWindow: w.open, ask: async () => { w.shut(); return 'y'; } });
    assert.equal(r.code, 0); assert.match(r.out, /Conversation ended\./); assert.equal(r.asked.length, 1);
  });
  await t.test("can't open", async (t2) => {
    const r = await run(t2, { openWindow: async () => null });
    assert.equal(r.code, 0); assert.doesNotMatch(r.out, /window/); assert.equal(r.asked.length, 1);
  });
});

test('demo window: the helper process', async (t) => {
  const snap = notRunning('x', { cliVersion: '0', nowMs: 0 }); const never = new AbortController().signal;
  const helper = (code: string): [string, ...string[]] => [process.execPath, '-e', code];
  await t.test('ready, a click, and it ends when the demo closes it', async () => {
    const w = await openDemoWindow(helper(`process.stdin.once('data', () => console.log('ready\\napprove ab-1')).on('end', () => process.exit(0))`), snap, never);
    assert.ok(w); assert.equal(await w.answer, true); assert.equal(w.isOpen(), true);
    await w.close(); assert.equal(w.isOpen(), false); w.update(snap);
  });
  await t.test('missing, crashing, too slow or interrupted: no window', async () => {
    assert.equal(await openDemoWindow(['/nonexistent/AgentBridge'], snap, never), null);
    assert.equal(await openDemoWindow(helper('process.exit(1)'), snap, never), null);
    const hang = helper(`process.stdin.on('end', () => process.exit(0)).resume()`);
    assert.equal(await openDemoWindow(hang, snap, never, 300), null);
    assert.equal(await openDemoWindow(hang, snap, AbortSignal.timeout(300)), null);
  });
});

test('demo: without a terminal it says so and starts nothing', (t) => {
  const s = sandbox(t); const mtime = statSync(s.data).mtimeMs;
  const cli = fileURLToPath(new URL('../src/cli/main.ts', import.meta.url));
  const r = spawnSync(process.execPath, ['--conditions=agentbridge-source', cli, 'demo'], { encoding: 'utf8', input: 'y\n' });
  assert.equal(r.status, 1); assert.equal(r.stdout, ''); assert.match(r.stderr, /needs a terminal/);
  untouched(s, mtime);
});

test('demo: takes no options', async () => {
  const err: string[] = [];
  assert.equal(await main(['demo', '--home', 'x'], () => {}, (l) => err.push(l)), 2);
  assert.match(err.join(), /usage: agentbridge demo/);
});

test('on Linux and Windows only the demo runs', async (t) => {
  assert.equal(needsMac('init', 'darwin'), null);
  for (const p of ['linux', 'win32'] as const) { assert.equal(needsMac('demo', p), null); assert.match(needsMac('init', p)!, /only on macOS.*agentbridge demo/); }
  const r = await run(t, { platform: 'linux' });
  assert.match(r.out, /need a Mac for now/); assert.equal(r.code, 0);
});
