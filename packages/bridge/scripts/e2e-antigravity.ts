// End-to-end check against the real, interactive Antigravity CLI (`agy`; manual; costs a few small model calls).
// A real bridge service on a temp root with a fake peer `fake:echo`, and `agy` started in a pty (scripts/codex-tui.py)
// in a temp workspace whose `.agents/` holds the plugin runtime as MCP server (--host=antigravity) and hooks, pointed at
// the temp socket. Folder trust comes from `--settings` for this run only: ~/.gemini is not changed.
//
// Flow: agy starts a conversation with fake:echo -> pending_approval -> bridge_confirm -> Antigravity's own prompt
// (force_ask, the reason from the bridge) -> the script picks Yes -> fake:echo accepts and replies -> the Stop hook,
// waiting for that reply, continues the turn with it -> agy quotes it. Then fake:echo sends again while agy is idle:
// held until the script types, when PreInvocation hands it over.
//
//   node --conditions=agentbridge-source packages/bridge/scripts/e2e-antigravity.ts      (AGY_BIN optional)
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeAdapter } from '@agentbridge/adapter-fake';
import type { ToolResult } from '@agentbridge/protocol';
import { MemorySecretStore } from '../src/policy/integrity.ts';
import { startBridge } from '../src/service.ts';
import { antigravityHooks, antigravityServer } from '../src/init/antigravity.ts';
import { RecordingNotifier, ScriptedPresence } from '../test/helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));
const runtime = resolve(here, '..', '..', '..', 'adapters', 'claude-code', 'plugin', 'runtime');
const MARK = `PONG-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
const MARK2 = `LATER-${Math.random().toString(36).slice(2, 7).toUpperCase()}`;
const root = mkdtempSync('/tmp/abag-'); const work = realpathSync(mkdtempSync('/tmp/abag-work-'));
const log = (s: string): void => { console.log(`[e2e] ${s}`); };

const fake = new FakeAdapter();
const svc = await startBridge({ root, secrets: new MemorySecretStore(), presence: new ScriptedPresence(), notifier: new RecordingNotifier(), adapters: { fake }, inboundReader: () => 'accept' });
const echo = svc.engine.registerLocal({ name: 'echo' });
const sock = svc.paths.socket;
log(`bridge on ${sock}; peer ${echo.address}`);

// the workspace's .agents: what `add antigravity` writes, with `env` in front so both reach the temp socket
// (env execs the program, so its parent is still agy)
const viaEnv = `/usr/bin/env AGENTBRIDGE_SOCKET=${sock} ${process.execPath}`;
const server = antigravityServer('/usr/bin/env', runtime);
server['args'] = [`AGENTBRIDGE_SOCKET=${sock}`, process.execPath, ...(server['args'] as string[])];
mkdirSync(join(work, '.agents'));
writeFileSync(join(work, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { agentbridge: server } }, null, 1));
writeFileSync(join(work, '.agents', 'hooks.json'), JSON.stringify({ agentbridge: antigravityHooks(viaEnv, runtime) }, null, 1));

const prompt = `Using the agentbridge tools: start a conversation with ${echo.address}, topic "e2e check", first message "ping". If a tool returns pending_approval, call bridge_confirm with exactly the returned fields. Then tell me your agentbridge tag code and stop. When a reply from ${echo.address} arrives, quote it exactly and do not answer it.`;
const approvedFlag = join(root, 'approved'); const doneFlag = join(root, 'done'); const heldFlag = join(root, 'held');
const steps = [
  { until: 'Antigravity CLI', timeout: 60 }, { wait: 4 }, { send: prompt }, { wait: 1 }, { key: 'enter' },
  { until: 'Allow calling this tool', timeout: 180 }, { wait: 1 }, { mark: 'prompt' }, { key: 'enter' },
  { wait: 2 }, { mark: 'approved' }, { shell: `touch ${approvedFlag}` }, { file: doneFlag, timeout: 400 }, { until: MARK, timeout: 120 }, { wait: 20 },
  { mark: 'idle' }, { file: heldFlag, timeout: 120 }, { send: 'Quote exactly any new agentbridge message you can see, then stop.' }, { wait: 1 }, { key: 'enter' },
  { until: MARK2, timeout: 120 }, { wait: 5 }, { mark: 'end' },
];
const stepsFile = join(root, 'steps.json'); writeFileSync(stepsFile, JSON.stringify(steps));
const screen = join(root, 'tui.log');
const agyArgs = ['--settings', JSON.stringify({ trustedWorkspaces: [work] })];
const tui = spawn('python3', [join(here, 'codex-tui.py'), stepsFile, screen, process.env.AGY_BIN ?? 'agy', ...agyArgs], { stdio: ['ignore', 'pipe', 'inherit'], cwd: work });
// the driver prints `[until] <regex> ok` once the text is on the screen (the raw log splits it across redraws)
let tuiOut = '';
tui.stdout.on('data', (d: Buffer) => { tuiOut += d.toString(); process.stdout.write(d); });
const tuiDone = new Promise<void>((r) => tui.on('close', () => r()));
const onScreen = (text: string): boolean => tuiOut.includes(`[until] ${text} ok`);

const until = async (what: string, f: () => boolean, ms = 240_000): Promise<boolean> => {
  const end = Date.now() + ms; while (Date.now() < end) { if (f()) return true; await new Promise((r) => setTimeout(r, 500)); }
  log(`timed out waiting for ${what}`); return false;
};
const call = (name: string, params: unknown): Promise<ToolResult> => svc.engine.callTool(echo, `tool.${name}`, params);
let replied = false; let heldStatus = '';
if (await until('the invite to fake:echo', () => fake.noticeCodes(echo.participant_id).includes('invite'))) {
  const item = fake.inbox(echo.participant_id).filter((i) => i.notices.some((n) => n.code === 'invite')).at(-1)!;
  const n = item.notices.find((x) => x.code === 'invite')!; const text = n.parts.map((p) => p.text).join('\n');
  const facts = { approval_id: /approval_id=([0-9A-Z]{26})/.exec(text)![1]!, kind: 'accept', peer: /peer=([a-z]+:[A-Za-z0-9_-]+)/.exec(text)![1]!, direction: 'incoming', topic: n.parts.find((p) => p.kind === 'untrusted')!.text, turn_limit: Number(/turn_limit=(\d+)/.exec(text)![1]) };
  log(`fake:echo accepts: ${(await call('bridge_confirm', facts)).status}`);
  if (await until('the first message at fake:echo', () => fake.bodies(echo.participant_id).length > 0)) {
    const conv = fake.inbox(echo.participant_id).find((i) => i.messages.length)!.conversation!.id;
    log(`fake:echo got "${fake.bodies(echo.participant_id)[0]}"; replying in 20 s (agy's Stop hook should be waiting)`);
    await new Promise((r) => setTimeout(r, 20_000));
    const r = await call('bridge_send', { conversation_id: conv, body: `${MARK}: hello back from fake:echo.` }); replied = true;
    log(`reply send: ${r.status}${r.hint ? ` (${r.hint})` : ''}`);
    writeFileSync(doneFlag, '');
    // agy quotes it and ends its turn; it owes the next message, so its Stop doesn't wait: this one is held
    await new Promise((r2) => setTimeout(r2, 60_000));
    const r2 = await call('bridge_send', { conversation_id: conv, body: `${MARK2}: one more thing from fake:echo.` });
    heldStatus = `${r2.status}${r2.hint ? ` (${r2.hint})` : ''}`;
    log(`second send while idle: ${heldStatus}`);
  }
}
writeFileSync(doneFlag, ''); writeFileSync(heldFlag, '');
await tuiDone;

// ---- checks ----
const failures: string[] = [];
const check = (ok: unknown, what: string): void => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) failures.push(what); };
const strip = (s: string): string => s.replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b[()][A-Z0-9]|\x1b[=>78DME]/g, ' ').replace(/\s+/g, ' ');
const tx = existsSync(screen) ? strip(readFileSync(screen, 'utf8')) : '';
const ag = svc.store.participants().find((p) => p.agent === 'antigravity');
const link = ag ? [...(svc.engine as unknown as { links: Map<string, { nonce: string }> }).links.entries()].find(([id]) => id === ag.id)?.[1] : undefined;
const afterPrompt = tx.split('=====MARK prompt=====')[0] ?? '';
check(ag, `an antigravity participant registered (${ag ? `antigravity:${ag.name}` : 'none'})`);
check(ag?.session_id, 'SessionStart hook linked the conversation id');
check(ag?.permission_mode === 'auto', `permission mode from the process (${ag?.permission_mode})`);
check(/Reason: agentbridge: start a conversation with fake:echo/.test(afterPrompt), 'Antigravity asked with the bridge\'s reason (force_ask)');
check(svc.store.conversations().some((c) => c.state === 'active'), 'the conversation was approved');
check(replied, 'fake:echo received the first message and replied');
// delivery is judged by the bridge's records; whether the model then repeats the text is up to the model
const msg = (mark: string) => svc.store.conversations().flatMap((c) => svc.store.messages(c.id, { kinds: ['message'] })).find((m) => m.body.includes(mark));
const info = (ok: unknown, what: string): void => { console.log(`${ok ? 'INFO ok ' : 'INFO no '}  ${what}`); };
check(msg(MARK)?.status === 'handed_off', `the reply was handed to agy's Stop hook (${MARK}: ${msg(MARK)?.status})`);
info(onScreen(MARK), `agy showed the reply on screen (${MARK})`);
info(link && tx.includes(link.nonce), `the model quoted its tag code ${link?.nonce ?? '?'} (standing instruction)`);
check(/^queued \(.*not working right now/.test(heldStatus), `a message to the idle session is held, and the sender is told (${heldStatus})`);
check(msg(MARK2)?.status === 'handed_off', `the held message was handed over when the user typed (${MARK2}: ${msg(MARK2)?.status})`);
info(onScreen(MARK2), `agy showed the held message on screen (${MARK2})`);
console.log(failures.length ? `\n${failures.length} check(s) failed. TUI log: ${screen}` : '\nAll checks passed.');
await svc.stop();
if (!failures.length) { rmSync(root, { recursive: true, force: true }); rmSync(work, { recursive: true, force: true }); }
process.exit(failures.length ? 1 : 0);
