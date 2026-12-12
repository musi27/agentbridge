// Entry point of the plugin hooks (bundled to plugin/runtime/hook.mjs). Always exits 0.
import { CODEX_START_TIMEOUT_MS, CONFIRM_CHECK_TIMEOUT_MS, STOP_TAKE_TIMEOUT_MS, runHook } from './hook.ts';

// AGENTBRIDGE_HOOK_TIMING=1: report on stderr at exit how long the hook's own code ran (from this module starting to
// exit) and how long Node took to boot before that. Tests check the former against the < 1 s budget: Node's start-up
// is outside the hook's control and can take seconds on a heavily loaded machine.
const started = performance.now();
const timing = process.env.AGENTBRIDGE_HOOK_TIMING === '1';
const exit = (): never => {
  if (timing) process.stderr.write(`agentbridge-hook-ms=${Math.round(performance.now() - started)} boot-ms=${Math.round(started)}\n`);
  process.exit(0);
};

const host = process.argv.includes('--host=codex') ? 'codex' : process.argv.includes('--host=antigravity') ? 'antigravity' : 'claude';
// never hold the host up, whatever happens; a Codex or Antigravity SessionStart may wait for the standing instruction
// (§11a, §11b), and an Antigravity Stop hook for a reply its session expects (§11b)
let hardStop = setTimeout(exit, host !== 'claude' ? CODEX_START_TIMEOUT_MS + 1500 : 900);
let stdin = '';
try {
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) stdin += chunk as string;
  // only a Codex SessionStart may wait long; Codex holds its own permission prompt until a PermissionRequest hook exits
  if (host === 'codex' && !/"hook_event_name"\s*:\s*"SessionStart"/.test(stdin)) { clearTimeout(hardStop); hardStop = setTimeout(exit, 900); }
  if (host === 'antigravity') {
    const ev = /"hookEventName"\s*:\s*"(\w+)"/.exec(stdin)?.[1];
    const budget = ev === 'Stop' ? STOP_TAKE_TIMEOUT_MS + 2000 : ev === 'SessionStart' ? CODEX_START_TIMEOUT_MS + 1500 : ev === 'PreToolUse' ? CONFIRM_CHECK_TIMEOUT_MS + 500 : 1500;
    clearTimeout(hardStop); hardStop = setTimeout(exit, budget);
  }
  // the process started when the host asked: a prompt answered at once is newer than this in the transcript
  const out = await runHook(stdin, { host, askedAt: performance.timeOrigin });
  if (out) process.stdout.write(out + '\n');
} catch {
  // swallow: hooks must not fail the session
}
clearTimeout(hardStop);
exit();
