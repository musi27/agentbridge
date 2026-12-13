// 0.4.7: the PermissionRequest hook reports a session's own permission prompt to the bridge, read-only. It never answers
// (stdout stays empty, exit code 0, never 2: Codex reads 2 as "deny"), never reports agentbridge's own tools, and never
// holds the host up (Codex waits for it before showing its prompt).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IPC_METHODS } from '@agentbridge/protocol';
import { buildSessionEvent, runHook } from '../src/hook.ts';
import { isOwnTool, notPrefixMatcher, OWN_TOOL_PREFIXES, promptSummary, toolLabel, PROMPT_SUMMARY_CHARS } from '../src/prompt-summary.ts';
import { TOOL_NAME_PREFIX } from '../src/version.ts';
import { FakeBridge, tempDir } from './helpers.ts';

const here = dirname(fileURLToPath(import.meta.url));
const HOOK_BUNDLE = resolve(here, '..', 'plugin', 'runtime', 'hook.mjs');
const SID = '01a235f2-0000-7000-8000-000000000001';
const base = { session_id: SID, transcript_path: '/tmp/t.jsonl', cwd: '/work/proj', permission_mode: 'default', hook_event_name: 'PermissionRequest' };

test('PermissionRequest -> prompt event with the tool and a short summary, never the full input', () => {
  const p = buildSessionEvent({ ...base, tool_name: 'Bash', tool_input: { command: 'npm test -- --watch', description: 'run the tests' } }, 7, 'claude', 1_000);
  assert.deepEqual(p, { event: 'prompt', claude_pid: 7, session_id: SID, permission_mode: 'default', transcript_path: '/tmp/t.jsonl', cwd: '/work/proj', permission_prompt: { tool: 'Bash', summary: 'npm test (+ args)', asked_at: 1_000 } });
  IPC_METHODS.session_event.params.parse(p);
  const w = buildSessionEvent({ ...base, tool_name: 'Write', tool_input: { file_path: '/Users/someone/proj/src/secret-plan.md', content: 'TOP SECRET BODY' } }, 7, 'claude', 1_000);
  assert.deepEqual(w?.permission_prompt, { tool: 'Write', summary: 'secret-plan.md', asked_at: 1_000 });
  assert.ok(!JSON.stringify(w).includes('TOP SECRET'));
  // a subagent's prompt carries its id (the bridge reads that subagent's transcript); a malformed id is left out
  const s = buildSessionEvent({ ...base, agent_id: 'a1d47d60a2bcbab39', tool_name: 'Bash', tool_input: { command: 'ls' } }, 7, 'claude', 1_000);
  assert.deepEqual(s?.permission_prompt, { tool: 'Bash', summary: 'ls', asked_at: 1_000, agent_id: 'a1d47d60a2bcbab39' });
  IPC_METHODS.session_event.params.parse(s);
  assert.equal(buildSessionEvent({ ...base, agent_id: '../../x', tool_name: 'Bash', tool_input: {} }, 7)?.permission_prompt?.agent_id, undefined);
});

test("agentbridge's own tools (bridge_confirm) are never reported, in Claude Code or Codex", () => {
  for (const tool of [`${TOOL_NAME_PREFIX}bridge_confirm`, 'mcp__plugin_agentbridge_agentbridge__bridge_send', 'mcp__agentbridge__bridge_confirm']) {
    assert.ok(isOwnTool(tool), tool);
    assert.equal(buildSessionEvent({ ...base, tool_name: tool, tool_input: {} }, 7), null, tool);
  }
  assert.equal(buildSessionEvent({ ...base, tool_input: {} }, 7), null); // no tool name
  assert.equal(isOwnTool('mcp__agentbridge_fake__x'), false);
});

test('the matchers keep our tools out without lookahead (Codex matches with Rust regex)', () => {
  const hooks = JSON.parse(readFileSync(resolve(here, '..', 'plugin', 'hooks', 'hooks.json'), 'utf8')) as { hooks: Record<string, Array<{ matcher?: string; hooks: Array<{ timeout: number }> }>> };
  const claude = hooks.hooks['PermissionRequest']![0]!;
  assert.equal(claude.matcher, notPrefixMatcher(OWN_TOOL_PREFIXES[0]));
  assert.ok(claude.hooks[0]!.timeout <= 2);
  for (const prefix of OWN_TOOL_PREFIXES) {
    const m = notPrefixMatcher(prefix);
    assert.ok(!/\(\?[=!<]/.test(m), 'no lookaround');
    const re = new RegExp(m);
    for (const own of [`${prefix}bridge_confirm`, `${prefix}x`]) assert.equal(re.test(own), false, `${m} must not match ${own}`);
    for (const other of ['Bash', 'Edit', 'apply_patch', 'WebFetch', 'mcp__github__create_issue', 'mcp__plugin_vercel_vercel__deploy', 'mcp__agentbridge_other__x']) assert.ok(re.test(other), `${prefix}: ${other}`);
  }
});

test('summaries: programs of commands, files, patches, hosts; MCP arguments are never shown', () => {
  assert.equal(promptSummary('Bash', { command: 'git push\\\n  --force' }), 'git push (+ args)');
  assert.equal(promptSummary('Bash', { command: ['git', 'status'] }), 'git status'); // Codex can send argv
  assert.equal(promptSummary('shell', { command: ['bash', '-lc', 'cd /work/proj && npm run build'] }), 'cd && npm run (+ args)'); // argv running a script
  assert.equal(promptSummary('exec_command', { cmd: 'ls -la' }), 'ls (+ args)');
  assert.equal(promptSummary('Edit', { file_path: '/a/b/c.ts', old_string: 'x', new_string: 'y' }), 'c.ts');
  assert.equal(promptSummary('apply_patch', { command: '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-x\n+y\n*** Add File: docs/b.md\n+hello\n*** End Patch' }), 'a.ts, b.md');
  assert.equal(promptSummary('WebFetch', { url: 'https://example.com/path?q=secret' }), 'example.com');
  assert.equal(promptSummary('WebFetch', { url: 'not a url' }), '');
  assert.equal(promptSummary('mcp__github__create_issue', { title: 'private stuff' }), '');
  assert.equal(promptSummary('Bash', {}), '');
  assert.equal(promptSummary('Bash', null), '');
  assert.equal(toolLabel('mcp__plugin_vercel_vercel__deploy'), 'vercel: deploy');
  assert.equal(toolLabel('mcp__github__create_issue'), 'github: create_issue');
});

test('shell commands show program names only: no argument, assignment or piped value reaches the row', () => {
  // fake values, split so secret scanners don't flag this file
  const rk = 'r' + 'k_live_' + 'A1b2C3d4'.repeat(3); const awsSecret = 'wJalr' + 'XUtnFEMI/K7MDENG/bPxRfiCY';
  const cases: Array<[string, string]> = [
    ['curl -u admin:hunter2 https://api.example.com', 'curl (+ args)'],
    [`STRIPE=${rk} node pay.js`, 'node (+ args)'],
    ['export DB_PASS=hunter2', 'export (+ args)'],
    ['echo hunter2 | sudo -S ls', 'echo | sudo ls (+ args)'],
    [`aws configure set aws_secret_access_key ${awsSecret}`, 'aws configure (+ args)'],
    ['psql postgres://bob:pw@db/x', 'psql (+ args)'],
    ['curl -H "X-Api-Key: abc123" https://api.example.com', 'curl (+ args)'],
    ['mysql -ppw shop', 'mysql (+ args)'],
    ['gh auth login --with-token < token.txt', 'gh auth (+ args)'],
  ];
  for (const [command, want] of cases) {
    const got = promptSummary('Bash', { command });
    assert.equal(got, want, command);
    for (const secret of ['hunter2', rk, awsSecret, 'abc123', 'pw@', 'token.txt']) assert.ok(!got.includes(secret), `${command} leaks ${secret}`);
  }
  // here-document bodies and command substitutions are never shown
  assert.equal(promptSummary('Bash', { command: 'cat <<EOF > .env\nAPI=hunter2\nEOF\nls' }), 'cat; ls (+ args)');
  assert.equal(promptSummary('Bash', { command: '$(cat key.txt) --go' }), '');
});

test('summaries are untrusted: escapes, controls, bidi, zero-width and fullwidth look-alikes cleaned, length capped', () => {
  assert.equal(promptSummary('Bash', { command: 'echo \u001b[31mred\u001b[0m ‮evil​ \u0007bell' }), 'echo (+ args)');
  assert.equal(promptSummary('Bash', { command: 'ｒｍ -rf /tmp/x' }), '');  // a fullwidth program name is not a plain one
  assert.equal(promptSummary('Bash', { command: 'ls' }), 'ls');
  assert.equal(promptSummary('WebSearch', { query: 'docs ‮evil​ with api_key=hunter2' }), 'docs evil with api_key=•••');
  const long = promptSummary('WebSearch', { query: 'x'.repeat(10_000) });
  assert.equal([...long].length, PROMPT_SUMMARY_CHARS);
  assert.ok(long.endsWith('…'));
  assert.ok([...promptSummary('Bash', { command: Array.from({ length: 50 }, (_, n) => `prog${n}`).join(' && ') })].length <= PROMPT_SUMMARY_CHARS);
});

test('runHook: a prompt is reported and the output stays empty (no decision); the bridge is never started', async (t) => {
  const { dir, cleanup } = tempDir(); t.after(cleanup);
  const bridge = await new FakeBridge(join(dir, 'b.sock')).listen(); t.after(() => bridge.close());
  let started = false;
  const deps = { env: { AGENTBRIDGE_SOCKET: bridge.path }, ppid: 99, eventTimeoutMs: 10_000, askedAt: 5_000, findCli: () => '/x', startBridge: () => { started = true; return true; } };
  assert.equal(await runHook(JSON.stringify({ ...base, tool_name: 'Bash', tool_input: { command: 'make' } }), deps), '');
  assert.deepEqual(bridge.calls('session_event').map((c) => c.params), [{ event: 'prompt', claude_pid: 99, session_id: SID, permission_mode: 'default', transcript_path: '/tmp/t.jsonl', cwd: '/work/proj', permission_prompt: { tool: 'Bash', summary: 'make', asked_at: 5_000 } }]);
  // our own prompt: nothing is sent at all
  assert.equal(await runHook(JSON.stringify({ ...base, tool_name: 'mcp__agentbridge__bridge_confirm', tool_input: {} }), { ...deps, host: 'codex' }), '');
  assert.equal(bridge.calls('session_event').length, 1);
  // bridge down: silent, and no attempt to start it
  assert.equal(await runHook(JSON.stringify({ ...base, tool_name: 'Bash', tool_input: { command: 'make' } }), { ...deps, env: { AGENTBRIDGE_SOCKET: join(dir, 'none.sock') } }), '');
  assert.equal(started, false);
});

function runBundle(stdin: string, env: Record<string, string>, args: string[] = []): Promise<{ code: number | null; stdout: string; ms: number }> {
  return new Promise((res) => {
    const t0 = Date.now();
    const p = spawn(process.execPath, [HOOK_BUNDLE, ...args], { env: { PATH: process.env.PATH ?? '', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    p.stdout.on('data', (d) => { stdout += d; });
    p.on('close', (code) => res({ code, stdout, ms: Date.now() - t0 }));
    p.stdin.end(stdin);
  });
}

test('bundled hook, Codex: a bridge that never answers cannot hold the prompt back; exit 0, no output', async (t) => {
  const { dir, cleanup } = tempDir(); t.after(cleanup);
  const net = await import('node:net');
  const silent = net.createServer(() => {}); const silentPath = join(dir, 's.sock');
  await new Promise<void>((r) => silent.listen(silentPath, () => r())); t.after(() => silent.close());
  const input = JSON.stringify({ ...base, turn_id: 'x', tool_name: 'Bash', tool_input: { command: 'make' } });
  const r = await runBundle(input, { AGENTBRIDGE_SOCKET: silentPath }, ['--host=codex']);
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  // well under Codex's 2 s hook timeout (the 900 ms hard stop, not the 5.5 s one a Codex SessionStart gets); loose for loaded CI
  assert.ok(r.ms < 1900, `took ${r.ms} ms`);
});

test('bundled hook: reports a prompt to a live bridge with an empty stdout', async (t) => {
  const { dir, cleanup } = tempDir(); t.after(cleanup);
  const bridge = await new FakeBridge(join(dir, 'b.sock')).listen(); t.after(() => bridge.close());
  const r = await runBundle(JSON.stringify({ ...base, tool_name: 'Bash', tool_input: { command: 'npm publish' } }), { AGENTBRIDGE_SOCKET: bridge.path });
  assert.equal(r.code, 0);
  assert.equal(r.stdout, '');
  const ev = bridge.calls('session_event')[0]!.params as { event: string; permission_prompt: { tool: string; summary: string; asked_at: number } };
  assert.equal(ev.event, 'prompt');
  assert.deepEqual([ev.permission_prompt.tool, ev.permission_prompt.summary], ['Bash', 'npm publish']);
  assert.ok(Math.abs(ev.permission_prompt.asked_at - Date.now()) < 60_000);
});
