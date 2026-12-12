// Where a session runs, so "Open session" in AgentBridge.app can bring it to the front: `<app>` or `<app>:<id>`.
import { execFileSync } from 'node:child_process';

type Env = Readonly<Record<string, string | undefined>>;

const BY_TERM_PROGRAM: Record<string, string> = { 'iTerm.app': 'iterm', Apple_Terminal: 'terminal', ghostty: 'ghostty', WarpTerminal: 'warp' };
const BY_BUNDLE: Record<string, string> = {
  'com.googlecode.iterm2': 'iterm', 'com.apple.Terminal': 'terminal', 'com.mitchellh.ghostty': 'ghostty', 'dev.warp.Warp-Stable': 'warp',
  'com.microsoft.VSCode': 'vscode', 'com.todesktop.230313mzl4w4u92': 'cursor',
};

/** Where the host process itself runs. Null: in the background, for example started by another session's tool call. */
export type RunsIn = 'terminal' | 'claude_app' | null;

/** Programs inherit the variables of whatever started them, so a variable counts only when the session itself runs in
 *  that terminal (it has a tty, and no other terminal or tmux in between) or was started by the Claude app itself. */
export function sessionPlace(env: Env, host: 'claude' | 'codex' | 'antigravity', runs: RunsIn): string | undefined {
  if (runs === 'claude_app') return host === 'claude' && env.CLAUDE_CODE_HOST_SESSION_ID ? `claude_app:${env.CLAUDE_CODE_HOST_SESSION_ID}` : undefined;
  if (runs !== 'terminal') return undefined;
  const program = env.TERM_PROGRAM ?? '';
  const bundleId = env.__CFBundleIdentifier;
  const bundle = BY_BUNDLE[bundleId ?? ''];
  if (program === 'tmux') return bundle;
  // Editors built on VS Code also say "vscode"; only the bundle id tells them apart. VS Code started from a terminal keeps that terminal's.
  if (program === 'vscode') return bundleId && !bundle ? undefined : bundle === 'cursor' ? bundle : 'vscode';
  if (program === 'iTerm.app' && !env.TMUX && env.ITERM_SESSION_ID) return `iterm:${env.ITERM_SESSION_ID}`;
  return BY_TERM_PROGRAM[program]; // the bridge checks its form (PLACE_RE)
}

const ps = (field: string, pid: number | string): string => execFileSync('/bin/ps', ['-o', `${field}=`, '-p', String(pid)], { encoding: 'utf8', timeout: 1000 }).trim();

export function runsIn(pid: number, read: typeof ps = ps): RunsIn {
  try {
    if (/^tty/.test(read('tty', pid))) return 'terminal';
    // case matters: Claude Code's own binary is in a `claude.app`
    return /\/Claude\.app\/Contents\/(Helpers\/disclaimer|MacOS\/Claude)$/.test(read('comm', read('ppid', pid))) ? 'claude_app' : null;
  } catch { return null; }
}
