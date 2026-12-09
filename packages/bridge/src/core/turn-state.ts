// Is an agent working (a turn runs) or idle? The prompt and Stop hooks say so (§10), but not always: no hook runs when the
// user interrupts a turn or it ends in an error, and a turn can go on after Stop (another plugin's Stop hook blocks it) or
// start without a prompt (a `!` command). So the end of the session's transcript is checked too. Only the kind and time of
// its last step are taken from it, never text.
import { closeSync, openSync, readSync, statSync } from 'node:fs';
import { LIMITS } from '@agentbridge/protocol';

export type TurnPhase = 'working' | 'idle';
export interface TurnState { state: TurnPhase; since: number }
/** `run`: the agent did something; `tool`: it called a tool that hasn't answered yet; `end`: the turn was cut short or ended. */
export interface Step { kind: 'run' | 'tool' | 'end'; at: number }
/** `at`: the last thing that set the state. `since` can be older: a prompt sent while a turn runs doesn't restart its time. */
interface Entry extends TurnState { at: number; transcript: string | null; size: number; step: Step | null }

const TAIL_BYTES = 64 * 1024;
const INTERRUPTED = new Set(['[Request interrupted by user]', '[Request interrupted by user for tool use]']);

interface Block { type?: unknown; text?: unknown; id?: unknown; tool_use_id?: unknown }
interface Line { type?: unknown; timestamp?: unknown; isSidechain?: unknown; isApiErrorMessage?: unknown; message?: { content?: unknown; model?: unknown } | null; payload?: { type?: unknown; call_id?: unknown } | null }

/** `codexTools`: also read Codex's tool calls and their outputs (`response_item`), for permission prompts (0.4.7). */
function stepKind(r: Line, codexTools = false, sidechain = false): Step['kind'] | null {
  if (codexTools && r.type === 'response_item') {
    const t = r.payload?.type;
    return t === 'function_call' || t === 'custom_tool_call' ? 'tool' : t === 'function_call_output' || t === 'custom_tool_call_output' ? 'run' : null;
  }
  if (r.type === 'event_msg') { // Codex; a turn that fails writes task_complete and runs no Stop hook
    const t = r.payload?.type;
    return t === 'task_started' ? 'run' : t === 'turn_aborted' || t === 'task_complete' ? 'end' : null;
  }
  if (r.isSidechain === true && !sidechain) return null; // a subagent's
  const c = r.message?.content; const blocks = (Array.isArray(c) ? c : []) as Array<Block | null>;
  if (r.type === 'assistant') {
    if (r.isApiErrorMessage === true) return 'end';
    return r.message?.model === '<synthetic>' ? null : blocks.some((b) => b?.type === 'tool_use') ? 'tool' : 'run';
  }
  if (r.type !== 'user') return null;
  // prompts and local commands (/cost, ! ls) say nothing about a turn
  if (blocks.some((b) => typeof b?.text === 'string' && INTERRUPTED.has(b.text))) return 'end';
  return blocks.some((b) => b?.type === 'tool_result') ? 'run' : null;
}

/**
 * The last step in a transcript, or null when its tail has none. The formats are undocumented: a changed one only means
 * that the hooks alone decide, and that a turn cut short looks like it still runs until `turnSilentMs`.
 */
export function lastStep(path: string, codexTools = false): Step | null {
  let fd: number | null = null;
  try {
    const size = statSync(path).size; const len = Math.min(size, TAIL_BYTES); const buf = Buffer.alloc(len);
    fd = openSync(path, 'r'); readSync(fd, buf, 0, len, size - len);
    for (const text of buf.toString('utf8').split('\n').reverse()) {
      let r: Line; try { r = JSON.parse(text) as Line; } catch { continue; } // empty, or cut by the tail window
      const kind = r && stepKind(r, codexTools); if (!kind) continue;
      const at = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN;
      return Number.isNaN(at) ? null : { kind, at };
    }
  } catch { /* no transcript */ } finally { if (fd !== null) try { closeSync(fd); } catch { /* ignore */ } }
  return null;
}

/** A transcript's tail for a permission prompt (0.4.7): the time of its last step, and how many tool calls in it have
 *  no result yet. A call that waits at a prompt has none, so `open` > 0 means a prompt may still wait even when another
 *  call (run in parallel) answered later. A turn cut short or ended closes every call. Only kinds, ids and times are
 *  read, never text. `sidechain`: a subagent's own transcript, whose lines are all marked as one. */
export interface Calls { at: number; open: number }
export function callState(path: string, codexTools: boolean, sidechain = false): Calls | null {
  let fd: number | null = null; let at: number | null = null; const open = new Set<string>();
  try {
    const size = statSync(path).size; const len = Math.min(size, TAIL_BYTES); const buf = Buffer.alloc(len);
    fd = openSync(path, 'r'); readSync(fd, buf, 0, len, size - len);
    for (const text of buf.toString('utf8').split('\n')) {
      let r: Line; try { r = JSON.parse(text) as Line; } catch { continue; } // empty, or cut by the tail window
      const kind = r && stepKind(r, codexTools, sidechain); if (!kind) continue;
      if (kind === 'end') open.clear();
      else if (r.type === 'response_item') {
        const id = r.payload?.call_id; if (typeof id === 'string') { if (kind === 'tool') open.add(id); else open.delete(id); }
      } else {
        const c = r.message?.content;
        for (const b of (Array.isArray(c) ? c : []) as Array<Block | null>) {
          if (b?.type === 'tool_use' && typeof b.id === 'string') open.add(b.id);
          else if (b?.type === 'tool_result' && typeof b.tool_use_id === 'string') open.delete(b.tool_use_id);
        }
      }
      const t = typeof r.timestamp === 'string' ? Date.parse(r.timestamp) : NaN; if (!Number.isNaN(t)) at = t;
    }
  } catch { /* no transcript */ } finally { if (fd !== null) try { closeSync(fd); } catch { /* ignore */ } }
  return at === null ? null : { at, open: open.size };
}

/** Turn states by host process and session, so an event never marks the same session in another terminal. In memory only. */
export class TurnStates {
  private readonly entries = new Map<string, Entry>();
  private key(pid: number, session: string): string { return `${pid}:${session}`; }

  set(pid: number, session: string, state: TurnPhase, now: number, transcript: string | null): void {
    const old = this.entries.get(this.key(pid, session));
    let since = now;
    if (old && state === 'working') {
      this.refresh(old, now);
      // still running, and it did something since its own prompt (one taken back with Esc leaves no trace)
      if (old.state === 'working' && old.step && old.step.at >= old.at) since = old.since;
    }
    this.entries.set(this.key(pid, session), { state, since, at: now, transcript: transcript ?? old?.transcript ?? null, size: -1, step: null });
  }

  delete(pid: number, session: string): void { this.entries.delete(this.key(pid, session)); }

  /** Forget the sessions of processes that are gone. */
  prune(livePids: ReadonlySet<number>, before: number): void {
    for (const [k, e] of this.entries) if (e.at < before && !livePids.has(Number(k.slice(0, k.indexOf(':'))))) this.entries.delete(k);
  }

  /** `session` null (the bridge missed its SessionStart): the process's latest one. */
  get(pid: number, session: string | null, now: number): TurnState | null {
    const e = session !== null ? this.entries.get(this.key(pid, session))
      : [...this.entries].filter(([k]) => k.startsWith(`${pid}:`)).map(([, x]) => x).sort((x, y) => y.at - x.at)[0];
    if (!e) return null;
    this.refresh(e, now);
    return { state: e.state, since: e.since };
  }

  /** Let the transcript correct what the hooks said. The host waits for its hooks, so a turn's steps are newer than its prompt's
   *  event, and older than its Stop event unless the turn goes on. */
  private refresh(e: Entry, now: number): void {
    let last = e.at;
    if (e.transcript) try {
      const st = statSync(e.transcript);
      last = Math.max(last, st.mtimeMs);
      if (st.size !== e.size) { e.size = st.size; e.step = lastStep(e.transcript); }
    } catch { /* not written yet */ }
    const s = e.step;
    const to = (state: TurnPhase, at: number): void => { e.state = state; e.since = e.at = Math.round(at); };
    if (s && s.at > e.at && (s.kind === 'end') === (e.state === 'working')) to(s.kind === 'end' ? 'idle' : 'working', s.at);
    // a tool that hasn't answered can wait long: a permission prompt, or a subagent
    if (e.state === 'working' && now - last > (s?.kind === 'tool' && s.at >= e.at ? LIMITS.turnToolMs : LIMITS.turnSilentMs)) to('idle', last);
  }
}
