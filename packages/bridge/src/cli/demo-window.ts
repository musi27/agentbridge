// The agent window of `agentbridge demo` (macOS): `AgentBridge panel --demo`, a process apart from the person's own panel.
// It reads status lines on stdin and prints `ready`, then `approve <id>` or `decline <id>` when a button is clicked.
// It quits when its stdin ends, so it can't outlive the demo.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { StatusSnapshot } from './status-json.ts';

export interface DemoWindow {
  update(s: StatusSnapshot): void;
  /** Resolves when Approve (true) or Decline (false) is clicked; never, if neither is. */
  readonly answer: Promise<boolean>;
  /** Resolves when the window is gone, whoever closed it. */
  readonly closed: Promise<void>;
  isOpen(): boolean;
  close(): Promise<void>;
}

/** How long the window may take to appear; after that the demo goes on in the terminal alone. */
const OPEN_MS = 8000;
const CLOSE_MS = 2000;

/** Opens the window on a first snapshot. Null when it can't open here (no helper, no graphical session, too slow). */
export async function openDemoWindow(command: readonly [string, ...string[]], first: StatusSnapshot, signal: AbortSignal, openMs = OPEN_MS): Promise<DemoWindow | null> {
  const [file, ...args] = command;
  const child = spawn(file, args, { stdio: ['pipe', 'pipe', 'ignore'], env: { PATH: '/usr/bin:/bin' } });
  let open = true;
  const closed = new Promise<void>((resolve) => {
    const gone = (): void => { open = false; resolve(); };
    child.once('exit', gone); child.once('error', gone);
  });
  child.stdin.on('error', () => {}); // closed between two updates
  let ready!: () => void; const isReady = new Promise<true>((r) => { ready = () => r(true); });
  let answered!: (yes: boolean) => void; const answer = new Promise<boolean>((r) => { answered = r; });
  createInterface({ input: child.stdout }).on('line', (l) => {
    const verb = l.split(' ')[0];
    if (verb === 'ready') ready();
    else if (verb === 'approve' || verb === 'decline') answered(verb === 'approve');
  });
  const update = (s: StatusSnapshot): void => { if (open) child.stdin.write(`${JSON.stringify(s)}\n`); };
  const close = async (): Promise<void> => {
    child.stdin.end();
    const late = setTimeout(() => child.kill('SIGKILL'), CLOSE_MS);
    await closed;
    clearTimeout(late);
  };
  update(first);
  let timer: NodeJS.Timeout | undefined; let onAbort: (() => void) | undefined;
  const gaveUp = new Promise<false>((r) => {
    timer = setTimeout(() => r(false), openMs);
    onAbort = () => r(false);
    if (signal.aborted) r(false); else signal.addEventListener('abort', onAbort, { once: true });
  });
  const up = await Promise.race([isReady, closed.then(() => false as const), gaveUp]);
  clearTimeout(timer); signal.removeEventListener('abort', onAbort!);
  if (up) return { update, answer, closed, isOpen: () => open, close };
  await close();
  return null;
}
