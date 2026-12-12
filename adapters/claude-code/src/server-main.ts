// Entry point of the plugin's MCP stdio server (bundled to plugin/runtime/server.mjs).
// stdout carries MCP only; diagnostics go to stderr (Claude Code keeps it in its MCP logs).
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { newNonce } from '@agentbridge/protocol';
import { BridgeClient } from './bridge-client.ts';
import { CodexQueuePoster, codexBinary, hostFrom } from './codex.ts';
import { createMcpServer } from './mcp-server.ts';
import { ConversationLinks } from './sessions.ts';
import { bridgeSocketPath } from './paths.ts';
import { runsIn, sessionPlace } from './place.ts';
import { PLUGIN_VERSION } from './version.ts';

const log = (msg: string): void => { process.stderr.write(`[agentbridge] ${msg}\n`); };
const env = process.env;
const nonce = newNonce(); // fresh per process (§8.1)
const host = hostFrom(process.argv, env);
const inbox = host === 'claude' && env.CLAUDE_CODE_MESSAGING_SOCKET && env.CLAUDE_CODE_MESSAGING_TOKEN
  ? { socket: env.CLAUDE_CODE_MESSAGING_SOCKET, token: env.CLAUDE_CODE_MESSAGING_TOKEN }
  : null;
if (host === 'claude' && !inbox) log('CLAUDE_CODE_MESSAGING_SOCKET/TOKEN not set: cannot register with the bridge');

// The MCP server is a direct child of `claude` (M0 V3) or `codex` (§11a), so the parent PID is the host process. Plain
// `codex` sessions share one host process; there Codex's calls say which session this is (BridgeClient.useSession).
const clientFor = (tagNonce: string, session?: string): BridgeClient => new BridgeClient({
  socketPath: bridgeSocketPath(env), claudePid: process.ppid, tagNonce, inbox,
  ...(host === 'codex' ? { codex: new CodexQueuePoster(codexBinary(process.ppid, env)) } : {}),
  // Antigravity (§11b): its hooks fetch deliveries from the bridge, so this server never posts
  ...(host === 'antigravity' ? { codex: { post: () => Promise.reject(new Error('Antigravity sessions receive through hooks')) }, host: 'antigravity' as const } : {}),
  ...(session ? { session } : {}),
  pluginVersion: PLUGIN_VERSION, cwd: process.cwd(), log,
  ...(host === 'claude' ? { place: sessionPlace(env, host, runsIn(process.ppid)) } : {}),
});
const client = clientFor(nonce);
// Antigravity: every further conversation of this process (an `agy --hub` serves a whole folder) gets its own link
const others = host === 'antigravity' ? new ConversationLinks((session, tagNonce) => clientFor(tagNonce, session)) : undefined;
const server = createMcpServer({ nonce, version: PLUGIN_VERSION, caller: client, host, ...(others ? { others } : {}) });

let exiting = false;
const shutdown = (): void => {
  if (exiting) return;
  exiting = true;
  client.stop();
  others?.stop();
  void server.close().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
};
process.stdin.on('end', shutdown);
process.stdin.on('close', shutdown);
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, shutdown);

await server.connect(new StdioServerTransport());
client.start();
