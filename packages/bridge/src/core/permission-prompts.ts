// A Claude Code or Codex session waiting at its own permission prompt (0.4.7): a read-only row in "Needs you". The
// PermissionRequest hook reports the prompt and never answers it; the user answers in the session. In memory only: a
// bridge restart forgets every row, and nothing here is written to the database or a log.
//
// No hook runs when the prompt is answered (no PostToolUse is registered, and it would only run once the tool ends) or
// dismissed with Esc, so a row clears when:
// - the session sends another hook event (a prompt, the end of the turn, an agentbridge tool, the session's end);
// - its transcript has a newer step than the prompt and no tool call in its tail is still without a result (the tool
//   ran, or was refused or interrupted). Calls run in parallel: one that answers while another waits at the prompt
//   doesn't clear it. Only kinds, ids and times of steps are read, never text;
// - the turn is idle (the turn state saw an interrupt, an error or a Stop);
// - the session's process is gone, or the row is older than LIMITS.turnToolMs (fallback).
// Known gap: an approved tool's row stays until the tool ends. Claude Code writes nothing between "yes" and the tool's
// result (checked on 2.1.336), so an approved 3-minute command keeps its row for 3 minutes; Codex's exec writes its
// output at most ~10 s after "yes" (0.171.0).
//
// A subagent's prompt (Claude Code sends its agent_id) is its own row, checked against the subagent's transcript: the
// main turn may have ended (Stop) while a background subagent still waits, so Stop, a new prompt from the user and the
// idle turn don't clear it. Its own transcript, the session's start or end, the process and the fallback do.
import { LIMITS, sanitizePromptText, shellSummary, SHELL_PROMPT_TOOLS } from '@agentbridge/protocol';
import { statSync } from 'node:fs';
import { callState, type Calls } from './turn-state.ts';

/** The tool's name and the summary: the hook caps them already; cleaned again here, because the hook is not trusted.
 *  For a shell tool the summary is cut to program names again (`shellSummary`). */
export const PROMPT_TOOL_CHARS = 60;
export const PROMPT_SUMMARY_CHARS = 160;
/** A hook's `asked_at` within this window of the bridge's own clock is used as the prompt's time; otherwise now. */
const ASKED_AT_SLACK_MS = 30_000;
const AGENT_ID = /^[A-Za-z0-9_-]{1,64}$/;

export interface PermissionPrompt { tool: string; summary: string; since: number }
interface Entry extends PermissionPrompt { transcript: string | null; codex: boolean; agent: string; size: number; calls: Calls | null }

/** Claude Code keeps a subagent's transcript next to the session's: `<session>.jsonl` → `<session>/subagents/agent-<id>.jsonl`. */
export function subagentTranscript(transcript: string | null, agent: string): string | null {
  return transcript && transcript.endsWith('.jsonl') && AGENT_ID.test(agent) ? `${transcript.slice(0, -'.jsonl'.length)}/subagents/agent-${agent}.jsonl` : null;
}

export class PermissionPrompts {
  private readonly entries = new Map<string, Entry>();
  private key(pid: number, session: string, agent = ''): string { return `${pid}:${session}:${agent}`; }

  /** `agent`: a subagent's id, '' for the session's main agent. */
  set(pid: number, session: string, p: { tool: string; summary: string; asked_at: number }, now: number, transcript: string | null, codex: boolean, agent = ''): void {
    if (agent && !AGENT_ID.test(agent)) return;
    const since = Math.abs(now - p.asked_at) <= ASKED_AT_SLACK_MS ? Math.min(now, p.asked_at) : now;
    const tool = sanitizePromptText(p.tool, PROMPT_TOOL_CHARS) || '?';
    // a shell tool's row shows program names only, also when an older hook sent the whole command (§7.3)
    const summary = SHELL_PROMPT_TOOLS.has(tool) ? shellSummary(p.summary, PROMPT_SUMMARY_CHARS) : sanitizePromptText(p.summary, PROMPT_SUMMARY_CHARS);
    this.entries.set(this.key(pid, session, agent), {
      tool, summary,
      since, transcript: agent ? subagentTranscript(transcript, agent) : transcript, codex, agent, size: -1, calls: null,
    });
  }

  /** The session's main-agent row; with `subagents`, its subagents' rows too (the session started again or ended). */
  delete(pid: number, session: string, subagents = false): void {
    if (!subagents) { this.entries.delete(this.key(pid, session)); return; }
    const prefix = `${pid}:${session}:`;
    for (const k of this.entries.keys()) if (k.startsWith(prefix)) this.entries.delete(k);
  }

  /** Forget the sessions of processes that are gone. */
  prune(livePids: ReadonlySet<number>): void {
    for (const k of this.entries.keys()) if (!livePids.has(Number(k.slice(0, k.indexOf(':'))))) this.entries.delete(k);
  }

  /** The longest-waiting prompt of one session (its main agent or a subagent), or null. `session` null (the bridge
   *  missed its SessionStart): any of the process's. `idle`: the turn state says no main turn runs. */
  get(pid: number, session: string | null, now: number, idle: boolean): PermissionPrompt | null {
    const prefix = session !== null ? `${pid}:${session}:` : `${pid}:`;
    let best: Entry | null = null;
    for (const [k, e] of [...this.entries]) {
      if (!k.startsWith(prefix)) continue;
      if ((idle && !e.agent) || now - e.since > LIMITS.turnToolMs || this.movedOn(e)) { this.entries.delete(k); continue; }
      if (!best || e.since < best.since) best = e;
    }
    return best && { tool: best.tool, summary: best.summary, since: best.since };
  }

  private movedOn(e: Entry): boolean {
    if (!e.transcript) return false;
    try {
      const size = statSync(e.transcript).size;
      if (size !== e.size) { e.size = size; e.calls = callState(e.transcript, e.codex, !!e.agent); }
    } catch { return false; }
    return !!e.calls && e.calls.at > e.since && e.calls.open === 0;
  }
}
