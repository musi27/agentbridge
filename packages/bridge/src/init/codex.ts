// `agentbridge add codex` / `remove codex` (§11a): wire Codex CLI to the bridge with one managed block in
// $CODEX_HOME/config.toml: the plugin's MCP server started with --host=codex, an always-prompt approval for
// bridge_confirm, and the plugin hook on the session events. Nothing outside the markers is touched.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { versionAtLeast, parseVersion, notPrefixMatcher } from '@agentbridge/adapter-claude-code';
import { CODEX_SESSION_TOOL } from '@agentbridge/protocol';

type Env = Readonly<Record<string, string | undefined>>;

export const BEGIN = '# >>> agentbridge (managed by `agentbridge add codex`; remove with `agentbridge remove codex`)';
export const END = '# <<< agentbridge';
/** Hook events the bridge needs: lifecycle, the permission mode, the standing instruction at start, and (0.4.7) the
 *  session's own permission prompts, shown read-only in "Needs you". */
export const CODEX_HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'Stop', 'SessionEnd'] as const;
/**
 * Each hook's `statusMessage`: Codex shows it as the hook's title in /hooks (else "Unnamed hook") and next to
 * "Running hook" while a slow one runs. It is part of the hash Codex trusts, so changing a name asks for review again.
 */
export const CODEX_HOOK_NAMES: Readonly<Record<(typeof CODEX_HOOK_EVENTS)[number], string>> = {
  SessionStart: 'agentbridge: register session',
  UserPromptSubmit: 'agentbridge: report session state',
  PreToolUse: 'agentbridge: report permission mode',
  PermissionRequest: 'agentbridge: show prompt in Needs you',
  Stop: 'agentbridge: report turn end',
  SessionEnd: 'agentbridge: unregister session',
};

/** Codex's own name prefix for agentbridge's MCP tools. Their prompts (bridge_confirm) never reach the PermissionRequest hook. */
export const CODEX_OWN_TOOL_PREFIX = 'mcp__agentbridge__';
/**
 * The PermissionRequest hook only reports (it prints nothing, so Codex shows its own prompt), but Codex waits for it before
 * showing that prompt, and treats exit code 2 as "deny". The hook exits 0 within a second; this timeout is the backstop.
 */
export const CODEX_PROMPT_HOOK_TIMEOUT = 2;

/** The second SessionStart hook: Codex calls the session's own MCP server, which learns the session id that way (§11a). */
export const CODEX_SESSION_HOOK_NAME = 'agentbridge: identify session';
/** The first Codex with `mcp_tool` hooks. An older one may not read a config.toml that has one. */
export const MIN_CODEX_VERSION = '0.165.0';

export function codexHome(env: Env = process.env): string { return env.CODEX_HOME || join(homedir(), '.codex'); }
export function codexConfigPath(env: Env = process.env): string { return join(codexHome(env), 'config.toml'); }

/** The plugin runtime (server.mjs, hook.mjs): next to the npm bundle, or in a source checkout. */
export function findRuntimeDir(from: string = dirname(fileURLToPath(import.meta.url))): string | null {
  const cands = [join(from, '..', 'plugin', 'runtime')];
  let d = resolve(from);
  for (let i = 0; i < 8; i++) { cands.push(join(d, 'adapters', 'claude-code', 'plugin', 'runtime')); const up = dirname(d); if (up === d) break; d = up; }
  return cands.find((c) => existsSync(join(c, 'server.mjs')) && existsSync(join(c, 'hook.mjs'))) ?? null;
}

/**
 * A node path that survives upgrades: the first `node` on PATH (or a well-known link) that is the running node,
 * instead of process.execPath, which for Homebrew points into a versioned Cellar folder.
 */
export function stableNodePath(execPath: string = process.execPath, env: Env = process.env): string {
  let real: string; try { real = realpathSync(execPath); } catch { return execPath; }
  const dirs = [...(env.PATH ?? '').split(':').filter(Boolean), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const d of dirs) {
    const c = join(d, 'node');
    try { if (realpathSync(c) === real) return c; } catch { /* not there */ }
  }
  return execPath;
}

const q = (s: string): string => JSON.stringify(s); // a TOML basic string is a JSON string for these paths

/** The managed block for `node` + the runtime dir. */
export function codexBlock(nodePath: string, runtimeDir: string): string {
  const server = join(runtimeDir, 'server.mjs'); const hook = join(runtimeDir, 'hook.mjs');
  const hookCmd = `${q(nodePath).slice(1, -1)} ${q(hook).slice(1, -1)} --host=codex`;
  const lines = [
    BEGIN,
    '[mcp_servers.agentbridge]',
    `command = ${q(nodePath)}`,
    `args = [${q(server)}, "--host=codex"]`,
    '# Codex asks before every MCP tool by default; agentbridge gates only bridge_confirm (below), like Claude Code.',
    'default_tools_approval_mode = "approve"',
    '',
    '# Codex must ask the user before every bridge_confirm (agentbridge relies on this prompt).',
    '[mcp_servers.agentbridge.tools.bridge_confirm]',
    'approval_mode = "prompt"',
  ];
  for (const ev of CODEX_HOOK_EVENTS) {
    lines.push('', `[[hooks.${ev}]]`);
    if (ev === 'PreToolUse') lines.push('matcher = "^mcp__agentbridge__"');
    // every tool but ours (Codex's regex has no lookahead, so "not this prefix" is spelled out)
    if (ev === 'PermissionRequest') lines.push(`matcher = ${q(notPrefixMatcher(CODEX_OWN_TOOL_PREFIX))}`);
    const timeout = ev === 'SessionStart' ? 8 : ev === 'PermissionRequest' ? CODEX_PROMPT_HOOK_TIMEOUT : 3;
    lines.push(`[[hooks.${ev}.hooks]]`, 'type = "command"', `command = ${q(hookCmd)}`, `timeout = ${timeout}`, `statusMessage = ${q(CODEX_HOOK_NAMES[ev])}`);
    // in the same group, after the first: the trust the user gave the other hooks stays valid
    if (ev === 'SessionStart') lines.push(`[[hooks.${ev}.hooks]]`, 'type = "mcp_tool"', 'server = "agentbridge"', `tool = ${q(CODEX_SESSION_TOOL)}`, 'timeout = 5', `statusMessage = ${q(CODEX_SESSION_HOOK_NAME)}`);
  }
  lines.push(END);
  return lines.join('\n');
}

/** Is a `[table]` / `[[array]]` header one of ours? (mcp_servers.agentbridge… or hooks.<one of our events>…) */
function ownHeader(name: string): boolean {
  const n = name.replace(/\s+/g, '');
  if (n === 'mcp_servers.agentbridge' || n.startsWith('mcp_servers.agentbridge.')) return true;
  return CODEX_HOOK_EVENTS.some((ev) => n === `hooks.${ev}` || n === `hooks.${ev}.hooks`);
}

/**
 * Tables inside the markers that we didn't write. Codex appends new tables at the end of config.toml, which is
 * usually inside our block: trusting the hooks in /hooks adds `[hooks.state."…"]` there, and trusting a folder
 * adds `[projects."…"]`. They are kept (moved out of the block) so a refresh never drops the user's choices.
 */
export function foreignTables(blockBody: string): string {
  const out: string[] = []; let keep = false;
  for (const line of blockBody.split('\n')) {
    const h = /^\s*\[\[?(.+?)\]\]?\s*(?:#.*)?$/.exec(line);
    if (h) keep = !ownHeader(h[1]!);
    if (keep) out.push(line);
  }
  return out.join('\n').trim();
}

/** Remove the managed block (and the blank line before it), keeping any tables Codex added inside it. */
export function stripBlock(text: string): string {
  const b = text.indexOf(BEGIN); if (b < 0) return text;
  const e = text.indexOf(END, b); if (e < 0) throw new Error(`${BEGIN.slice(2, 14)} block has no end marker; fix ${'config.toml'} by hand`);
  const kept = foreignTables(text.slice(b + BEGIN.length, e));
  const before = [text.slice(0, b).replace(/\n+$/, ''), kept].filter(Boolean).join('\n\n');
  const after = text.slice(e + END.length).replace(/^\n+/, '');
  return before + (before && after ? '\n\n' : before ? '\n' : '') + after;
}

/** A user-written [mcp_servers.agentbridge] outside our block would clash with ours. */
export function hasForeignServer(text: string): boolean {
  return /^\s*\[mcp_servers\.agentbridge(\.|\])/m.test(stripBlock(text));
}

/** `codex --version`, or null when there is no `codex` to ask. */
function codexVersion(env: Env): string | null {
  try { return execFileSync('codex', ['--version'], { env: env as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
}

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.agentbridge-${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 }); renameSync(tmp, path);
}

export interface CodexSetupResult { ok: boolean; changed: boolean; path: string; message: string }

export function addCodex(o: { env?: Env; nodePath?: string; runtimeDir?: string | null } = {}): CodexSetupResult {
  const path = codexConfigPath(o.env);
  const runtime = o.runtimeDir === undefined ? findRuntimeDir() : o.runtimeDir;
  if (!runtime) return { ok: false, changed: false, path, message: 'could not find the agentbridge plugin runtime (server.mjs, hook.mjs); reinstall agentbridge' };
  const cur = existsSync(path) ? readFileSync(path, 'utf8') : '';
  if (hasForeignServer(cur)) return { ok: false, changed: false, path, message: `${path} already has an [mcp_servers.agentbridge] entry that agentbridge didn't write; remove it and run this again` };
  const version = codexVersion(o.env ?? process.env);
  if (version && parseVersion(version) && !versionAtLeast(version, MIN_CODEX_VERSION)) return { ok: false, changed: false, path, message: `agentbridge needs Codex ${MIN_CODEX_VERSION} or later (this is ${version.trim()}); update Codex and run \`agentbridge add codex\` again` };
  const base = stripBlock(cur);
  const next = (base ? base.replace(/\n*$/, '\n\n') : '') + codexBlock(o.nodePath ?? stableNodePath(process.execPath, o.env), runtime) + '\n';
  if (next === cur) return { ok: true, changed: false, path, message: `${path} is already set up` };
  if (cur && !existsSync(`${path}.agentbridge-backup`)) writeFileSync(`${path}.agentbridge-backup`, cur, { mode: 0o600 });
  writeAtomic(path, next);
  return { ok: true, changed: true, path, message: `added agentbridge to ${path}` };
}

export function removeCodex(o: { env?: Env } = {}): CodexSetupResult {
  const path = codexConfigPath(o.env);
  if (!existsSync(path)) return { ok: true, changed: false, path, message: `${path} does not exist; nothing to remove` };
  const cur = readFileSync(path, 'utf8');
  if (!cur.includes(BEGIN)) return { ok: true, changed: false, path, message: `agentbridge is not in ${path}` };
  writeAtomic(path, stripBlock(cur).replace(/\n*$/, '\n'));
  return { ok: true, changed: true, path, message: `removed agentbridge from ${path}` };
}

/** What the user still has to do in Codex after `add codex`. */
export const CODEX_NEXT_STEPS = [
  'Next, in Codex (one time):',
  '  1. Start codex in any folder and run /hooks. Trust the 7 "agentbridge: …" hooks: Codex only runs hooks you have reviewed.',
  '     (Upgrading from 0.4.6 or earlier: trust the new "agentbridge: show prompt in Needs you" hook. Until then Codex skips it and its prompts don\'t show in Needs you.)',
  '  2. Leave approvals on (the default). agentbridge refuses approvals made by Codex auto-review (--approve-for-me).',
  'Then any new Codex session can talk to your other agents: ask it to list agents or start a conversation.',
];
