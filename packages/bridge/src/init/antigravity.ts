// `agentbridge add antigravity` / `remove antigravity` (§11b): wire Google Antigravity (the `agy` CLI, the IDE and
// the desktop app) to the bridge with two managed entries in ~/.gemini/config: the `agentbridge` MCP server in
// mcp_config.json, and a hook set named `agentbridge` in hooks.json. Every other key in both files is kept as it is.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { versionAtLeast, parseVersion } from '@agentbridge/adapter-claude-code';
import { LIMITS } from '@agentbridge/protocol';
import { findRuntimeDir, stableNodePath } from './codex.ts';

type Env = Readonly<Record<string, string | undefined>>;

/** The key agentbridge owns in mcp_config.json `mcpServers` and at the top of hooks.json. */
export const ANTIGRAVITY_KEY = 'agentbridge';
/** The first agy whose hooks and MCP metadata agentbridge was tested with (docs/antigravity-research.md). */
export const MIN_AGY_VERSION = '1.5.30';
/** Hook events: register and inject the standing instruction, the approval gate, deliveries while working and at a turn's end. */
export const ANTIGRAVITY_HOOK_EVENTS = ['SessionStart', 'PreToolUse', 'PreInvocation', 'Stop'] as const;
/** PreToolUse runs only for agentbridge's tools: eager (`mcp_agentbridge_…`) and lazy (`call_mcp_tool`) calls. */
export const ANTIGRAVITY_TOOL_MATCHER = '^(mcp_agentbridge_|call_mcp_tool$)';

export function geminiConfigDir(env: Env = process.env): string { return join(env.HOME || homedir(), '.gemini', 'config'); }
export function antigravityPaths(env: Env = process.env): { mcp: string; hooks: string } {
  const d = geminiConfigDir(env);
  return { mcp: join(d, 'mcp_config.json'), hooks: join(d, 'hooks.json') };
}

/**
 * Our mcp_config.json entry: the plugin server with --host=antigravity. Every tool stays lazy (called through
 * `call_mcp_tool`): the IDE runs no PreToolUse hook for an eager MCP tool, so an eager bridge_confirm would get
 * Antigravity's generic prompt instead of agentbridge's, and the bridge would refuse it (§11b).
 */
export function antigravityServer(nodePath: string, runtimeDir: string): Record<string, unknown> {
  return { command: nodePath, args: [join(runtimeDir, 'server.mjs'), '--host=antigravity'] };
}

/** Our hooks.json entry. Stop may wait for a reply (LIMITS.antigravityReplyWaitMs), so its timeout leaves room for that. */
export function antigravityHooks(nodePath: string, runtimeDir: string): Record<string, unknown> {
  const command = `${nodePath} ${join(runtimeDir, 'hook.mjs')} --host=antigravity`;
  const h = (timeout: number): Record<string, unknown> => ({ type: 'command', command, timeout });
  return {
    SessionStart: [h(10)],
    PreToolUse: [{ matcher: ANTIGRAVITY_TOOL_MATCHER, hooks: [h(5)] }],
    PreInvocation: [h(5)],
    Stop: [h(Math.ceil(LIMITS.antigravityReplyWaitMs / 1000) + 30)],
  };
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === 'object' && !Array.isArray(v);

/** A JSON object file, or {} when there is none. Throws on anything else, so a hand-edited file is never overwritten. */
function readObject(path: string): { text: string; obj: Json } {
  if (!existsSync(path)) return { text: '', obj: {} };
  const text = readFileSync(path, 'utf8');
  if (!text.trim()) return { text, obj: {} };
  let v: unknown;
  try { v = JSON.parse(text); } catch { throw new Error(`${path} is not valid JSON; fix it and run this again`); }
  if (!isObj(v)) throw new Error(`${path} is not a JSON object; fix it and run this again`);
  return { text, obj: v };
}

function writeAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.agentbridge-${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 }); renameSync(tmp, path);
}

/** Write `next` if it differs; back the file up once before agentbridge first changes it. */
function save(path: string, before: string, next: Json): boolean {
  const text = `${JSON.stringify(next, null, 2)}\n`;
  if (text === before) return false;
  if (before && !existsSync(`${path}.agentbridge-backup`)) writeFileSync(`${path}.agentbridge-backup`, before, { mode: 0o600 });
  writeAtomic(path, text);
  return true;
}

function agyVersion(env: Env): string | null {
  for (const bin of ['agy', join(env.HOME || homedir(), '.local', 'bin', 'agy')]) {
    try { return execFileSync(bin, ['--version'], { env: env as NodeJS.ProcessEnv, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }); } catch { /* next */ }
  }
  return null;
}

export interface AntigravitySetupResult { ok: boolean; changed: boolean; path: string; message: string }

export function addAntigravity(o: { env?: Env; nodePath?: string; runtimeDir?: string | null; version?: string | null } = {}): AntigravitySetupResult {
  const env = o.env ?? process.env;
  const p = antigravityPaths(env);
  const dir = dirname(p.mcp);
  const runtime = o.runtimeDir === undefined ? findRuntimeDir() : o.runtimeDir;
  if (!runtime) return { ok: false, changed: false, path: dir, message: 'could not find the agentbridge plugin runtime (server.mjs, hook.mjs); reinstall agentbridge' };
  const version = o.version === undefined ? agyVersion(env) : o.version;
  if (version && parseVersion(version) && !versionAtLeast(version, MIN_AGY_VERSION)) return { ok: false, changed: false, path: dir, message: `agentbridge needs Antigravity CLI ${MIN_AGY_VERSION} or later (this is ${version.trim()}); update it with \`agy update\` and run \`agentbridge add antigravity\` again` };
  let mcp: { text: string; obj: Json }; let hooks: { text: string; obj: Json };
  try { mcp = readObject(p.mcp); hooks = readObject(p.hooks); } catch (e) { return { ok: false, changed: false, path: dir, message: (e as Error).message }; }
  const servers = mcp.obj['mcpServers'] ?? {};
  if (!isObj(servers)) return { ok: false, changed: false, path: p.mcp, message: `${p.mcp} has an "mcpServers" that is not an object; fix it and run this again` };
  const node = o.nodePath ?? stableNodePath(process.execPath, env);
  const a = save(p.mcp, mcp.text, { ...mcp.obj, mcpServers: { ...servers, [ANTIGRAVITY_KEY]: antigravityServer(node, runtime) } });
  const b = save(p.hooks, hooks.text, { ...hooks.obj, [ANTIGRAVITY_KEY]: antigravityHooks(node, runtime) });
  return a || b ? { ok: true, changed: true, path: dir, message: `added agentbridge to ${p.mcp} and ${p.hooks}` } : { ok: true, changed: false, path: dir, message: `${dir} is already set up` };
}

export function removeAntigravity(o: { env?: Env } = {}): AntigravitySetupResult {
  const p = antigravityPaths(o.env ?? process.env);
  const dir = dirname(p.mcp);
  let mcp: { text: string; obj: Json }; let hooks: { text: string; obj: Json };
  try { mcp = readObject(p.mcp); hooks = readObject(p.hooks); } catch (e) { return { ok: false, changed: false, path: dir, message: (e as Error).message }; }
  let changed = false;
  const servers = mcp.obj['mcpServers'];
  if (isObj(servers) && ANTIGRAVITY_KEY in servers) {
    const { [ANTIGRAVITY_KEY]: _s, ...rest } = servers;
    changed = save(p.mcp, mcp.text, { ...mcp.obj, mcpServers: rest }) || changed;
  }
  if (ANTIGRAVITY_KEY in hooks.obj) {
    const { [ANTIGRAVITY_KEY]: _h, ...rest } = hooks.obj;
    changed = save(p.hooks, hooks.text, rest) || changed;
  }
  return changed ? { ok: true, changed, path: dir, message: `removed agentbridge from ${p.mcp} and ${p.hooks}` } : { ok: true, changed, path: dir, message: `agentbridge is not in ${dir}` };
}

/** Is agentbridge set up for Antigravity (both entries present)? null: the files can't be read. */
export function antigravityConfigured(env: Env = process.env): boolean | null {
  const p = antigravityPaths(env);
  try {
    const servers = readObject(p.mcp).obj['mcpServers'];
    return isObj(servers) && ANTIGRAVITY_KEY in servers && ANTIGRAVITY_KEY in readObject(p.hooks).obj;
  } catch { return null; }
}

/** What the user still has to do after `add antigravity`. */
export const ANTIGRAVITY_NEXT_STEPS = [
  'Next:',
  '  1. Start a new Antigravity session (agy in a terminal, or a new conversation in the app). Sessions that were already open keep the old setup.',
  '  2. Keep permission prompts on (the default). With --dangerously-skip-permissions or Tool Permission "always-proceed",',
  '     the session cannot approve conversations itself: approve them in the menu bar or with `agentbridge approve <id>`.',
  'A message for an Antigravity session that is not working waits until you next type in it.',
];

/**
 * `agentbridge doctor` (§11b): when `add antigravity` set things up, do both entries still point at files that exist,
 * and does the CLI's own setting still let sessions ask before bridge_confirm? null: not set up (no check).
 */
export function antigravityDoctor(env: Env = process.env, exists: (p: string) => boolean = existsSync): { id: string; ok: boolean; detail: string; fix?: string } | null {
  const conf = antigravityConfigured(env);
  if (conf === false) return null;
  const p = antigravityPaths(env);
  if (conf === null) return { id: 'antigravity', ok: false, detail: `cannot read ${p.mcp} or ${p.hooks} (not JSON)`, fix: 'fix the file, then agentbridge add antigravity' };
  const server = (readObject(p.mcp).obj['mcpServers'] as Json)[ANTIGRAVITY_KEY];
  const s = isObj(server) ? server : {};
  const args = Array.isArray(s['args']) ? s['args'] : [];
  const missing = [s['command'], args[0]].filter((f): f is string => typeof f === 'string' && !exists(f));
  if (typeof s['command'] !== 'string' || typeof args[0] !== 'string' || missing.length) {
    return { id: 'antigravity', ok: false, detail: `Antigravity setup points at files that are gone${missing.length ? ` (${missing.join(', ')})` : ''}`, fix: 'agentbridge add antigravity' };
  }
  // the CLI's settings (antigravity-cli) and the IDE's and desktop app's (antigravity, their --app_data_dir)
  for (const [dirName, who] of [['antigravity-cli', 'Antigravity CLI'], ['antigravity', 'Antigravity IDE and desktop app']] as const) {
    let mode: string | undefined;
    try { mode = JSON.parse(readFileSync(join(env.HOME || homedir(), '.gemini', dirName, 'settings.json'), 'utf8')).toolPermission; } catch { /* default */ }
    if (mode === 'always-proceed') return { id: 'antigravity', ok: false, detail: `${who}: Tool Permission is "always-proceed", so their sessions cannot approve conversations themselves`, fix: `set toolPermission in ~/.gemini/${dirName}/settings.json to a setting that asks (in agy: /config → Tool Permission)` };
  }
  return { id: 'antigravity', ok: true, detail: `Antigravity: agentbridge set up in ${dirname(p.mcp)}` };
}
