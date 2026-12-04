// `agentbridge demo`: a scripted group conversation on the real engine, so anyone can see agentbridge work without
// agents, accounts or setup. Everything lives in a temporary folder that is removed afterwards. It must never touch
// ~/.agentbridge, LaunchAgents, the keychain, a running bridge or the relay: no resolvePaths, no IPC, no presence check.
// On a Mac the agent window shows the same conversation (demo-window.ts); without it the terminal does everything.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Adapter, ApprovalFacts, ToolResult } from '@agentbridge/protocol';
import { systemClock, type Clock } from '../clock.ts';
import { openDatabase } from '../db/db.ts';
import { Store } from '../db/store.ts';
import { MemorySecretStore, PolicyStore } from '../policy/integrity.ts';
import { applySetting } from '../policy/policy.ts';
import { Engine, isEngineError, type Caller } from '../core/engine.ts';
import { handleCli } from '../ipc/cli-methods.ts';
import { BRIDGE_VERSION } from '../version.ts';
import type { WatchStatus } from './panel.ts';
import { buildStatusJson, type StatusSnapshot } from './status-json.ts';
import { openDemoWindow, type DemoWindow } from './demo-window.ts';

export interface DemoIo {
  print(line: string): void;
  /** One typed line; '' when the input closes. Rejects when `signal` aborts. */
  ask(question: string, signal: AbortSignal): Promise<string>;
  signal: AbortSignal;
  /** Opens the agent window; null (or absent) when there is none, and the terminal is enough. */
  openWindow?(first: StatusSnapshot, signal: AbortSignal): Promise<DemoWindow | null>;
  /** Reading time between messages. */
  pauseMs: number;
  platform: NodeJS.Platform;
  clock: Clock;
}

const TOPIC = 'Refunds fail since Tuesday';
const FIRST = 'Refunds fail: "amount must be a whole number".\nweb-shop, what are you sending?';
const REPLIES: ReadonlyArray<{ from: 'codex' | 'grok'; body: string }> = [
  { from: 'codex', body: '19.99. Since Tuesday we send dollars, not cents.\nI\'ll multiply by 100.' },
  { from: 'grok', body: 'Round it too. In JavaScript, 19.99 * 100 is\n1998.9999999999998.' },
  { from: 'codex', body: 'Good catch. Rounded, and added a test for it.' },
];

const INTRO = `agentbridge demo
Three scripted agents, the real agentbridge engine.
Nothing is installed or saved.
`;

const closing = (approved: boolean, platform: NodeJS.Platform): string => `${approved ? `Your yes answered for Claude Code and Codex. For real,
each one asks you: in its own prompt, or in the menu bar
with Touch ID. Your Grok bot joins without asking.` : `For real, Claude Code and Codex each ask you: in their
own prompt, or in the menu bar with Touch ID. Your Grok
bot joins without asking.`}

${platform === 'darwin' ? 'Try it with your own agents (macOS):' : `Your own agents need a Mac for now. Linux and Windows
are planned. On a Mac:`}
  npm install -g @musi27/agentbridge
  agentbridge init
  agentbridge add codex
  agentbridge add grok`;

/** The scripted Grok bot's inbox: accepts every delivery and remembers which message to answer. */
class DemoGrok implements Adapter {
  readonly agent = 'grok' as const;
  replyTo: string | null = null;
  describe(): ReturnType<Adapter['describe']> { return { name: 'demo-grok', version: '1', agent: 'grok' }; }
  capabilities(): ReturnType<Adapter['capabilities']> { return { receive: 'memory', native_confirm: false, delivery_confirmable: true }; }
  async deliver(item: Parameters<Adapter['deliver']>[0]): ReturnType<Adapter['deliver']> { this.replyTo = item.reply_to ?? this.replyTo; return { status: 'delivered' }; }
  async doctor(): ReturnType<Adapter['doctor']> { return []; }
}

/** A scripted local session: registers the way the real plugin does, with an in-memory connection instead of a socket. */
async function session(engine: Engine, host: 'claude' | 'codex', pid: number, cwd: string): Promise<Caller & { address: string }> {
  engine.sessionEvent({ event: 'start', claude_pid: pid, session_id: `demo-${host}`, source: 'startup', cwd, permission_mode: 'default' });
  const r = await engine.registerSession(
    { claude_pid: pid, host, tag_nonce: `de3000${pid}0`, plugin_version: 'demo', cwd, ...(host === 'claude' ? { inbox: { socket: 'demo', token: 'demo' } } : {}) },
    { connId: host, close: () => {}, link: { deliver: async (posts) => posts.map((p) => ({ post_id: p.post_id, ok: true })) } },
  );
  if (isEngineError(r)) throw new Error(r.error.message);
  return r;
}

function ok(r: ToolResult): ToolResult {
  if (r.status === 'failed') throw new Error(`the demo conversation failed (${r.reason}${r.hint ? `: ${r.hint}` : ''})`);
  return r;
}

/** The answer, from the terminal or the window's buttons, whichever comes first. */
async function allowed(io: DemoIo, window: DemoWindow | null): Promise<boolean> {
  const question = 'Allow this conversation? [y/N] ';
  const isYes = (a: string): boolean => /^y(es)?$/i.test(a.trim());
  if (!window) { const a = await io.ask(question, io.signal); io.print(''); return isYes(a); }
  const clicked = new AbortController();
  const typed = io.ask(question, AbortSignal.any([io.signal, clicked.signal]));
  try {
    const a = await Promise.race([typed, window.answer]);
    if (typeof a === 'string') { io.print(''); return isYes(a); }
    io.print(`${a ? 'Approved' : 'Declined'} in the window.\n`); // ends the question's line
    return a;
  } finally { clicked.abort(); typed.catch(() => {}); }
}

async function converse(dir: string, io: DemoIo): Promise<void> {
  const db = openDatabase(join(dir, 'demo.db'));
  const store = new Store(db);
  const grokBox = new DemoGrok();
  const policy = new PolicyStore(store, new MemorySecretStore());
  const engine = new Engine({
    store, policy, clock: io.clock, adapters: { grok: grokBox }, registerWaitMs: 0,
    notifier: { notify: async () => {} }, presence: { check: async () => ({ ok: false, code: 'unavailable' }) },
  });
  let window: DemoWindow | null = null;
  /** What `agentbridge status --json` would print for this engine. */
  const status = async (): Promise<StatusSnapshot> => {
    const r = await handleCli({ engine }, 'cli.status', { watch: true });
    if (r.error) throw new Error(r.error.message);
    const s = buildStatusJson(r.result as WatchStatus, { cliVersion: BRIDGE_VERSION, nowMs: io.clock.now() });
    // messages held until the bot has answered the one before need nobody here
    return { ...s, needs_you: s.needs_you.filter((n) => n.type === 'approval') };
  };
  try {
    await engine.start();
    // someone may leave the question open: approvals in this engine last the longest the policy allows, not 10 minutes
    await policy.set(applySetting(policy.policy(), 'approval.timeout', '24h'));
    const claude = await session(engine, 'claude', 1, join(dir, 'checkout-api'));
    const codex = await session(engine, 'codex', 2, join(dir, 'web-shop'));
    const bot = engine.createBot({ name: 'researcher', bot_id: 'demo', token_hash: 'demo' });
    const callers: Record<'codex' | 'grok', Caller> = { codex, grok: { participant_id: bot.id, epoch: bot.epoch } };

    const start = ok(await engine.callTool(claude, 'tool.bridge_start_conversation', { peers: [codex.address, `grok:${bot.name}`], topic: TOPIC, first_message: FIRST }));
    const facts = start.approval as ApprovalFacts;
    io.print(`${claude.address} wants to start a group with\n${facts.peer.replace(', ', ' and ')}\n\n  topic       ${facts.topic}\n  turn limit  ${facts.turn_limit}, shared\n`);
    window = await io.openWindow?.(await status(), io.signal) ?? null;
    io.signal.throwIfAborted();
    if (window) io.print('Click Approve in the AgentBridge window, or answer here.');
    if (!await allowed(io, window)) { io.print(`Declined. No message was sent.\n\n${closing(false, io.platform)}`); return; }

    // the one yes answers both prompts: Claude Code's (start) and Codex's (accept)
    const id = ok(await engine.callTool(claude, 'tool.bridge_confirm', facts)).conversation_id!;
    const invite = engine.approvals.all().find((a) => a.participant_id === codex.participant_id);
    if (!invite) throw new Error('the demo invitation did not arrive');
    ok(await engine.callTool(codex, 'tool.bridge_confirm', invite.facts));

    // print what the engine recorded, not the script
    const show = async (): Promise<void> => {
      const m = store.messages(id).at(-1)!; const from = store.participant(m.from_id!)!;
      io.print(`${from.agent}:${from.name}  ${m.turn}/${facts.turn_limit}\n${m.body.replace(/^/gm, '  ')}\n`);
      window?.update(await status());
      await sleep(io.pauseMs, undefined, { signal: io.signal });
    };
    await show();
    for (const r of REPLIES) {
      ok(await engine.callTool(callers[r.from], 'tool.bridge_send', { conversation_id: id, body: r.body, ...(r.from === 'grok' ? { in_reply_to: grokBox.replyTo } : {}) }));
      await show();
    }
    ok(await engine.callTool(claude, 'tool.bridge_end_conversation', { conversation_id: id }));
    window?.update(await status());
    io.print(`Conversation ended.\n\n${closing(true, io.platform)}`);
    if (window?.isOpen()) {
      const done = new AbortController();
      const typed = io.ask('\nPress Return to close the window. ', AbortSignal.any([io.signal, done.signal]));
      try { if (await Promise.race([typed, window.closed]) === undefined) io.print(''); } finally { done.abort(); typed.catch(() => {}); }
    }
  } finally { await window?.close(); engine.stop(); await engine.pipeline.idle(); db.close(); }
}

/** Runs the demo. Exit code: 0 (also when declined), 130 when interrupted. Throws on errors; the folder is removed either way. */
export async function runDemo(io: DemoIo): Promise<number> {
  const dir = mkdtempSync(join(tmpdir(), 'agentbridge-demo-'));
  try {
    io.print(INTRO);
    await converse(dir, io);
    return 0;
  } catch (e) {
    if (!io.signal.aborted) throw e;
    io.print('\nDemo stopped.');
    return 130;
  } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); }
}

function askTerminal(question: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  // terminal: false keeps the terminal's own line editing, so Ctrl-C arrives as a normal SIGINT
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: false });
  return new Promise<string>((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason as Error), { once: true });
    rl.once('close', () => resolve('')); // Ctrl-D
    rl.on('error', reject); // the terminal window closed
    rl.question(question, resolve);
  }).finally(() => rl.close());
}

/** `agentbridge demo` in a terminal. */
export async function demoCommand(print: (s: string) => void, printErr: (s: string) => void): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    printErr('agentbridge demo asks you to approve a conversation, so it needs a terminal.\nRun it yourself in one: npx @musi27/agentbridge demo');
    return 1;
  }
  const stop = new AbortController();
  const onSignal = (): void => stop.abort();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const s of signals) process.on(s, onSignal);
  // A closed terminal window also fails reads and writes: stop and clean up instead of crashing on them. (stderr too:
  // Node opens it on first use, and that blocks forever once the terminal is gone.)
  for (const s of [process.stdin, process.stdout, process.stderr]) s.on('error', onSignal);
  // over SSH a window would open on the other Mac's screen
  const windowed = process.platform === 'darwin' && !process.env['SSH_CONNECTION'];
  const openWindow: DemoIo['openWindow'] = async (first, signal) => {
    const { DEFAULT_HELPER_PATH } = await import('@agentbridge/presence');
    return openDemoWindow([DEFAULT_HELPER_PATH, 'panel', '--demo'], first, signal);
  };
  try { return await runDemo({ print, ask: askTerminal, signal: stop.signal, pauseMs: 2500, platform: process.platform, clock: systemClock, ...(windowed ? { openWindow } : {}) }); }
  finally { for (const s of signals) process.off(s, onSignal); }
}
