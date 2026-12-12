// Manual check for Antigravity's IDE (and desktop app). Starts a real bridge on a temp root with a fake peer
// `fake:echo` that accepts every invite and answers every message, and writes a scratch workspace whose `.agents/`
// loads the plugin runtime as MCP server and hooks, pointed at the temp socket. The owner opens that folder in the app
// and talks to its agent; this script logs what the bridge sees. ~/.gemini and ~/.agentbridge are not touched.
//
//   node --conditions=agentbridge-source packages/bridge/scripts/desktop-check-antigravity.ts
// Stop it by creating <root>/stop (the path is printed), or with Ctrl-C.
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, realpathSync, appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeAdapter } from '@agentbridge/adapter-fake';
import { MemorySecretStore } from '../src/policy/integrity.ts';
import { startBridge } from '../src/service.ts';
import { antigravityHooks, antigravityServer } from '../src/init/antigravity.ts';
import { RecordingNotifier, ScriptedPresence } from '../test/helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));
const runtime = resolve(here, '..', '..', '..', 'adapters', 'claude-code', 'plugin', 'runtime');
const root = mkdtempSync('/tmp/abag-app-'); const work = join(realpathSync('/tmp'), `agentbridge-app-check-${root.slice(-6)}`);
const logFile = join(root, 'check.log');
const log = (s: string): void => { const line = `${new Date().toISOString().slice(11, 19)} ${s}`; console.log(line); appendFileSync(logFile, line + '\n'); };

const fake = new FakeAdapter();
const svc = await startBridge({ root, secrets: new MemorySecretStore(), presence: new ScriptedPresence(), notifier: new RecordingNotifier(), adapters: { fake }, inboundReader: () => 'accept' });
const echo = svc.engine.registerLocal({ name: 'echo' });
const sock = svc.paths.socket;

const viaEnv = `/usr/bin/env AGENTBRIDGE_SOCKET=${sock} ${process.execPath}`;
const server = antigravityServer('/usr/bin/env', runtime);
server['args'] = [`AGENTBRIDGE_SOCKET=${sock}`, process.execPath, ...(server['args'] as string[])];
mkdirSync(join(work, '.agents'), { recursive: true });
writeFileSync(join(work, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { agentbridge: server } }, null, 1));
writeFileSync(join(work, '.agents', 'hooks.json'), JSON.stringify({ agentbridge: antigravityHooks(viaEnv, runtime) }, null, 1));
writeFileSync(join(work, 'README.md'), '# agentbridge desktop check\n\nScratch folder for a manual test. Safe to delete.\n');
log(`bridge on ${sock}; peer ${echo.address}`);
log(`workspace: ${work}`);
log(`log: ${logFile}; stop: touch ${join(root, 'stop')}`);

const argsOf = (pid: number): string => { try { return execFileSync('ps', ['-o', 'args=', '-p', String(pid)], { encoding: 'utf8' }).trim(); } catch { return '?'; } };
const ppidOf = (pid: number): number => { try { return Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim()); } catch { return 0; } };
const seen = new Map<string, string>(); let handled = 0; let replies = 0;
const say = (key: string, text: string): void => { if (seen.get(key) !== text) { seen.set(key, text); log(text); } };

while (!existsSync(join(root, 'stop'))) {
  for (const p of svc.store.participants().filter((x) => x.agent === 'antigravity')) {
    const pid = p.claude_pid;
    say(`p:${p.id}`, `participant antigravity:${p.name} session_id=${p.session_id ?? '-'} mode=${p.permission_mode ?? '-'}${pid ? ` pid=${pid} parent=${argsOf(ppidOf(pid)).slice(0, 160)}` : ''}`);
  }
  for (const c of svc.store.conversations()) {
    say(`c:${c.id}`, `conversation ${c.id} state=${c.state}`);
    for (const m of svc.store.messages(c.id, { kinds: ['message'] })) say(`m:${m.id}`, `message ${m.id} "${m.body.slice(0, 60)}" status=${m.status}`);
  }
  const items = fake.inbox(echo.participant_id);
  for (const item of items.slice(handled)) {
    for (const n of item.notices) {
      log(`fake:echo notice ${n.code}`);
      if (n.code !== 'invite') continue;
      const text = n.parts.map((x) => x.text).join('\n');
      const facts = { approval_id: /approval_id=([0-9A-Z]{26})/.exec(text)![1]!, kind: 'accept', peer: /peer=([a-z]+:[A-Za-z0-9_-]+)/.exec(text)![1]!, direction: 'incoming', topic: n.parts.find((x) => x.kind === 'untrusted')!.text, turn_limit: Number(/turn_limit=(\d+)/.exec(text)![1]) };
      log(`fake:echo accepts: ${(await svc.engine.callTool(echo, 'tool.bridge_confirm', facts)).status}`);
    }
    for (const m of item.messages) {
      log(`fake:echo got "${m.body.slice(0, 80)}"; replying in 15 s`);
      const conv = item.conversation!.id;
      setTimeout(() => {
        replies += 1;
        void svc.engine.callTool(echo, 'tool.bridge_send', { conversation_id: conv, body: `PONG-${replies}: echo got "${m.body.slice(0, 40)}".` })
          .then((r) => log(`fake:echo reply ${replies}: ${r.status}${r.hint ? ` (${r.hint})` : ''}`));
      }, 15_000);
    }
  }
  handled = items.length;
  await new Promise((r) => setTimeout(r, 1000));
}
log('stopping');
await svc.stop();
process.exit(0);
