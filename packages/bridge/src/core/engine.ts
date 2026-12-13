// The bridge engine: the single sequencer and source of truth (§4.1). Tool calls, approvals, conversation state,
// notices and deliveries all go through here. Transport layers (IPC, relay) authenticate callers and pass a Caller.
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { basename } from 'node:path';
import {
  LIMITS, NONCE_RE, escapeNonce, renderStandingInstruction, toolParams, sanitizeBody, sanitizeLabel, slugifyName, ulid, shortId, AUTO_MODE_WARNING, zConversationSummary, zUlid, groupPeerLabel,
  sameFacts, type Adapter, type AgentType, type ApprovalFacts, type ConversationSummary, type EndReason, type Notifier, type OutboundItem,
  type OutboundMessage, type OutboundNotice, type ParticipantLink, type ParticipantRef, type PermissionMode, type PresenceChecker,
  type Reason, type ToolMethod, type ToolResult, type Origin,
} from '@agentbridge/protocol';
import { z } from 'zod';
import type { Clock, TimerHandle } from '../clock.ts';
import type { ConversationRow, DeliveryRow, Inbound, MemberRow, MessageRow, ParticipantRow, Store } from '../db/store.ts';
import { decide, type AllowDecision } from '../policy/allowlist.ts';
import { DEFAULT_POLICY, isSelfHostedRelay, rulesOf, type Policy } from '../policy/policy.ts';
import type { PolicyStore } from '../policy/integrity.ts';
import { Pipeline, type Gate, type Settled } from '../delivery/pipeline.ts';
import { ClaudeLinkAdapter } from '../delivery/claude-adapter.ts';
import { AntigravityAdapter } from '../delivery/antigravity-adapter.ts';
import { ApprovalStore, type Approval, type StartContext } from './approvals.ts';
import * as N from './notices.ts';
import { readSessionTitle, sessionBaseName } from './session-label.ts';
import { TurnStates, type TurnPhase, type TurnState } from './turn-state.ts';
import { PermissionPrompts, type PermissionPrompt } from './permission-prompts.ts';
import { projectRoot } from './project.ts';
import {
  canConfirm, canSend, checkExtend, checkInviteLimits, nextTurn, recipientMode, requesterMode, resolveAddress, resolveTurnLimit,
  transition, uniqueName, COOLDOWN_END_REASONS,
} from './rules.ts';

export { BRIDGE_VERSION } from '../version.ts';
const LOCAL_AGENTS: ReadonlySet<AgentType> = new Set(['claude', 'codex', 'antigravity', 'fake']);
/** Local sessions linked by an MCP server child process; they need a live link to receive (§10, §11a). */
const isHost = (a: AgentType): boolean => a === 'claude' || a === 'codex' || a === 'antigravity';
type Host = 'claude' | 'codex' | 'antigravity';
const isLocal = (p: ParticipantRow): boolean => LOCAL_AGENTS.has(p.agent);
const address = (p: ParticipantRow): string => `${p.agent}:${p.name}`;
/** A group conversation (§6.7): members in conversation_members; its messages (to_id NULL) go to every member who joined. */
const isGroup = (c: ConversationRow): boolean => c.is_group === 1;
const byAddress = (x: ParticipantRow, y: ParticipantRow): number => (address(x) < address(y) ? -1 : address(x) > address(y) ? 1 : 0);
const FINAL_FAILED: ReadonlySet<string> = new Set(['failed', 'expired']);
/** A participant's folder and its project (git repository root), set together so the root is computed once. */
const cwdPatch = (cwd: string): { cwd: string; project_root: string } => ({ cwd, project_root: projectRoot(cwd) });
/**
 * How an approval took effect (agent panel provenance): `prompt` = bridge_confirm, answered in the agent's own
 * permission prompt; `cli` = `agentbridge approve` (Touch ID); `allow_rule` = an auto allow rule matched (no human
 * prompt); `bot` = a Grok bot invitee accepts by itself.
 */
export type ApprovalVia = 'prompt' | 'cli' | 'allow_rule' | 'bot' | 'menu_bar';

export interface Caller { participant_id: string; epoch: number }
export interface CallOptions { conversation_id?: string; resultBytes?: number }
/** Default read-result budget: what fits in an IPC frame (§10). */
const IPC_RESULT_BYTES = 200 * 1024;
/** Room kept for the ToolResult envelope (status, ids, hint) around paged data. */
const RESULT_ENVELOPE_BYTES = 1024;
/** Most messages / notices one merged Grok delivery carries (C1: keeps every delivery packable as stubs). */
export const GROK_MERGE_MAX_MESSAGES = 10;
export const GROK_MERGE_MAX_NOTICES = 8;
const zGetMessages = z.object({ conversation_id: zUlid, after_seq: z.number().int().min(0).optional() });

export interface EngineOptions {
  store: Store;
  policy: PolicyStore;
  clock: Clock;
  notifier: Notifier;
  presence: PresenceChecker;
  /** Adapters by agent type. Claude deliveries always go through the built-in link adapter. */
  adapters?: Partial<Record<AgentType, Adapter>>;
  /** Effective crossSessionInbound for a session's cwd (§11.3). Default: accept. */
  inboundReader?: (cwd: string | null) => Inbound;
  transcriptExists?: (path: string) => boolean;
  /** How long a tool call waits for its delivery to settle before answering `queued` (default 15 s). */
  deliveryWaitMs?: number;
  /** How long register_session waits for the SessionStart hook's session_event (default 3 s). */
  registerWaitMs?: number;
  log?: (line: string) => void;
  onStopRequested?: () => void;
}

/**
 * What tells sessions apart when hooks and MCP servers are matched (§10, §11a): the host's pid, or the session id when
 * the host is a shared Codex server, which is the parent of every session's processes.
 */
export type SessionKey = number | string;
const keyOf = (x: { claude_pid: number; shared_session?: string | undefined }): SessionKey => x.shared_session ?? x.claude_pid;
/** A shared server's pid is never stored: no later lookup by pid may find the session. */
const pidOf = (k: SessionKey): number | null => (typeof k === 'number' ? k : null);

interface LinkEntry { link: ParticipantLink; epoch: number; nonce: string; connId: string; claude_pid: number; key: SessionKey; close: () => void; replace: (reason: string) => void }
/** A transport connection offered to registerSession/reconnectSession. */
export interface ConnHandle {
  connId: string; link: ParticipantLink; close: () => void;
  /** False once the socket closed (it may close while registration awaits). */
  isOpen?: () => boolean;
  /** Tell the client a newer registration replaced it (IPC `replaced` event), then close. */
  replace?: (reason: string) => void;
}
const entryFor = (c: ConnHandle, x: { epoch: number; nonce: string; claude_pid: number; key: SessionKey }): LinkEntry =>
  ({ link: c.link, epoch: x.epoch, nonce: x.nonce, connId: c.connId, claude_pid: x.claude_pid, key: x.key, close: c.close, replace: c.replace ?? (() => c.close()) });
interface PidInfo { session_id: string; source: string; transcript_path: string | null; cwd: string | null; at: number; permission_mode?: PermissionMode; place?: string }

export type EngineError = { error: { code: Reason | 'unauthenticated' | 'method_not_found' | 'internal'; message: string } };
const err = (code: EngineError['error']['code'], message: string): EngineError => ({ error: { code, message } });
export const isEngineError = (x: unknown): x is EngineError => typeof x === 'object' && x !== null && 'error' in x;

const fail = (reason: Reason, extra: Partial<ToolResult> = {}): ToolResult => ({ status: 'failed', reason, ...extra });
const MUTATING: ReadonlySet<string> = new Set(['tool.bridge_start_conversation', 'tool.bridge_confirm', 'tool.bridge_send', 'tool.bridge_extend_conversation', 'tool.bridge_decline', 'tool.bridge_end_conversation', 'tool.bridge_cancel']);
const IDEMPOTENT: ReadonlySet<string> = new Set(['tool.bridge_start_conversation', 'tool.bridge_send']);

/**
 * Popup types where the user must act (§9.1): shown *and* kept for the next `agentbridge status`
 * until listed there. Others are informational and only need to be shown.
 * relay_disconnected is reserved for the relay (M2).
 */
export const MUST_ACT_POPUPS: ReadonlySet<string> = new Set([
  'group_paused', 'approval_needed', 'approval_expired', 'queue_expired', 'grok_delivery_failed', 'policy_tampered', 'relay_disconnected', 'unreachable',
  'relay_cap_reached', 'relay_expired',
]);

export class Engine {
  readonly store: Store;
  readonly policyStore: PolicyStore;
  readonly clock: Clock;
  readonly approvals: ApprovalStore;
  readonly pipeline: Pipeline;
  private readonly notifier: Notifier;
  private readonly presence: PresenceChecker;
  private readonly adapters: Partial<Record<AgentType, Adapter>>;
  private readonly claudeAdapter: ClaudeLinkAdapter;
  private readonly antigravityAdapter = new AntigravityAdapter();
  /** Antigravity (§11b): approvals whose bridge_confirm prompt agentbridge's PreToolUse hook asked for, by approval id. */
  private readonly antigravityAsked = new Map<string, { participant_id: string; at: number }>();
  private readonly inboundReader: (cwd: string | null) => Inbound;
  private readonly transcriptExists: (path: string) => boolean;
  private readonly deliveryWaitMs: number;
  private readonly registerWaitMs: number;
  private readonly logLine: (line: string) => void;
  private readonly onStopRequested: () => void;

  private readonly links = new Map<string, LinkEntry>();
  private readonly secrets = new Map<string, { participant_id: string; claude_pid: number; key: SessionKey; nonce: string; epoch: number }>();
  private readonly pidInfo = new Map<SessionKey, PidInfo>();
  private readonly turns = new TurnStates();
  /** Sessions waiting at their own permission prompt (0.4.7): read-only "Needs you" rows, in memory only. */
  private readonly prompts = new PermissionPrompts();
  private readonly pidWaiters = new Map<SessionKey, Array<() => void>>();
  private readonly linkWaiters = new Map<SessionKey, Array<() => void>>();
  private readonly localEpochs = new Map<string, number>();
  private readonly idemInFlight = new Map<string, Promise<ToolResult>>();
  private readonly dedup = new Map<string, { at: number; peerSeq: number; result: ToolResult }>();
  private readonly confirmed = new Map<string, { at: number; caller: string; facts: ApprovalFacts; result: ToolResult }>();
  /** Approvals answered outside the session (menu bar, CLI): what its own prompt gets if it is answered afterwards. */
  private readonly answered = new Map<string, { at: number; caller: string; facts: ApprovalFacts; result: Promise<ToolResult> | null }>();
  /** Grok bots awaiting a reply (§6.5), keyed `<conversation id>|<bot participant id>` (a group may hold several bots). */
  private readonly grokAwaiting = new Map<string, { since: number; timer: TimerHandle }>();
  /** Groups: the 25-min hint and the no-reply notice per Grok member (`conv|bot`), from hand-off until that bot posts. */
  private readonly groupWaitTimers = new Map<string, TimerHandle[]>();
  private readonly rideAlong = new Map<string, OutboundNotice[]>();
  private readonly convTimers = new Map<string, TimerHandle[]>();
  private readonly syncWaits = new Set<string>();
  private readonly popupOnce = new Set<string>();
  private readonly unknownModeTimers = new Map<string, TimerHandle>();
  private readonly titleChecked = new Map<string, { at: number; path: string; size: number }>();
  private sweepTimer: TimerHandle | null = null;
  private started = false;
  private stopped = false;

  constructor(o: EngineOptions) {
    this.store = o.store; this.policyStore = o.policy; this.clock = o.clock; this.notifier = o.notifier; this.presence = o.presence;
    this.adapters = o.adapters ?? {};
    this.inboundReader = o.inboundReader ?? (() => 'accept');
    this.transcriptExists = o.transcriptExists ?? existsSync;
    this.deliveryWaitMs = o.deliveryWaitMs ?? 15_000;
    this.registerWaitMs = o.registerWaitMs ?? 3_000;
    this.logLine = o.log ?? (() => {});
    this.onStopRequested = o.onStopRequested ?? (() => {});
    this.claudeAdapter = new ClaudeLinkAdapter((pid) => this.links.get(pid)?.link ?? null);
    this.approvals = new ApprovalStore({ clock: this.clock, timeoutMs: () => this.policyOrDefault().approval.timeout_ms, onExpire: (a) => this.onApprovalExpired(a) });
    this.pipeline = new Pipeline({
      store: this.store, clock: this.clock,
      hooks: {
        gate: (d, p) => this.gate(d, p),
        adapterFor: (p) => this.adapterFor(p.agent),
        refFor: (p) => this.refFor(p),
        onSettled: (d, s, prev) => this.onSettled(d, s, prev),
        onError: (where, e) => this.event('error', 'internal_error', { where, error: String((e as Error)?.stack ?? e).slice(0, 500) }),
      },
    });
  }

  // =====================================================================================================
  // lifecycle
  // =====================================================================================================

  /** Load policy, recover from a restart (§7.3: pending approvals dropped, requesters notified), resume timers. */
  async start(): Promise<void> {
    const ps = await this.policyStore.load();
    if (!ps.ok) {
      this.event('error', 'policy_tampered', { reason: ps.reason, detail: ps.detail });
      await this.popup('policy_tampered', 'agentbridge stopped all conversations', `Policy integrity check failed (${ps.reason}). Run: agentbridge config verify`);
    }
    const now = this.clock.now();
    this.store.tx(() => {
      for (const p of this.store.participants()) if (LOCAL_AGENTS.has(p.agent) && (p.state === 'live' || p.state === 'unreachable')) this.store.updateParticipant(p.id, { state: 'closed', updated_at: now });
      // participants from before the project column (migration 4): compute their project once
      for (const p of this.store.participants()) if (p.cwd && !p.project_root) this.store.updateParticipant(p.id, { project_root: projectRoot(p.cwd) });
    });
    this.recoverApprovals();
    this.checkGone();
    for (const c of this.store.conversations('active')) this.scheduleConvTimers(c);
    this.started = true;
    this.sweep();
    this.pipeline.kickAll();
  }

  stop(): void {
    this.started = false; this.stopped = true;
    this.clock.clearTimeout(this.sweepTimer); this.sweepTimer = null;
    this.clock.clearTimeout(this.panelGoneTimer);
    for (const ts of this.convTimers.values()) for (const t of ts) this.clock.clearTimeout(t);
    this.convTimers.clear();
    for (const ts of this.groupWaitTimers.values()) for (const t of ts) this.clock.clearTimeout(t);
    this.groupWaitTimers.clear();
    for (const g of this.grokAwaiting.values()) this.clock.clearTimeout(g.timer);
    this.grokAwaiting.clear();
    for (const t of this.unknownModeTimers.values()) this.clock.clearTimeout(t);
    this.unknownModeTimers.clear();
    this.approvals.clear();
    this.pipeline.stop();
    for (const l of this.links.values()) { try { l.close(); } catch { /* closing */ } }
    this.links.clear();
  }

  /** Periodic: queue expiry, invite expiry, gone participants, idempotency purge. */
  sweep(): void {
    if (!this.started) return;
    this.clock.clearTimeout(this.sweepTimer);
    const now = this.clock.now();
    this.pipeline.sweep();
    const pol = this.policyOrDefault();
    for (const c of this.store.conversations('pending')) {
      if (!isGroup(c) && c.invite_issued_at === null && c.created_at + pol.queue.expiry_ms <= now) this.endConversation(c, 'invite_expired', null);
      else if (isGroup(c) && c.created_at + pol.queue.expiry_ms <= now) {
        // a group member whose session never opened to see its invitation: it does not join (AP4). The group starts
        // with whoever joined, and ends only when nobody did (startGroupIfReady), even if no invitation was ever issued.
        for (const m of this.store.members(c.id)) if (m.role === 'member' && m.state === 'invited' && !this.groupInviteApproval(c.id, m.participant_id)) this.memberDeclined(c, m.participant_id, 'expired');
      }
    }
    this.checkGone();
    this.turns.prune(new Set([...this.links.values()].map((l) => l.claude_pid)), now - 10 * 60_000);
    this.prompts.prune(new Set([...this.links.values()].map((l) => l.claude_pid)));
    this.store.purgeIdem(now - LIMITS.idempotencyTtlMs);
    for (const [k, v] of this.dedup) if (now - v.at > LIMITS.grokDedupWindowMs) this.dedup.delete(k);
    for (const [k, v] of this.confirmed) if (now - v.at > LIMITS.approvalTimeoutMs) this.confirmed.delete(k);
    for (const id of this.onPanel) if (!this.approvals.get(id)) this.onPanel.delete(id);
    for (const [k, v] of this.answered) if (now - v.at > LIMITS.approvalTimeoutMs) this.answered.delete(k);
    this.sweepTimer = this.clock.setTimeout(() => this.sweep(), 60_000);
  }

  private policyOrDefault(): Policy {
    const s = this.policyStore.current();
    return s.ok ? s.policy : DEFAULT_POLICY; // fallback only drives timers while integrity failed (activity is refused)
  }
  private policyOk(): boolean { return this.policyStore.current().ok; }

  // =====================================================================================================
  // participants, registration, session events (§5, §10)
  // =====================================================================================================

  /** In-process participant (fake adapter, tests). Each call is a new registration epoch. */
  registerLocal(o: { agent?: 'fake' | 'claude'; name: string; cwd?: string; permission_mode?: PermissionMode; id?: string }): Caller & { address: string } {
    const agent = o.agent ?? 'fake'; const now = this.clock.now();
    let p = o.id ? this.store.participant(o.id) : undefined;
    if (!p) {
      const taken = new Set(this.store.participants().filter((x) => x.agent === agent && x.state !== 'gone').map((x) => x.name));
      p = this.newParticipant(agent, uniqueName(slugifyName(o.name), taken), o.name, o.cwd ?? null);
    }
    const epoch = p.epoch + 1;
    this.store.updateParticipant(p.id, { epoch, state: 'live', permission_mode: o.permission_mode ?? 'default', updated_at: now, ...(o.cwd && o.cwd !== p.cwd ? cwdPatch(o.cwd) : {}) });
    this.localEpochs.set(p.id, epoch);
    this.reissueStaleInvites(p.id, epoch);
    this.afterLive(p.id);
    return { participant_id: p.id, epoch, address: `${agent}:${p.name}` };
  }

  setLocalLive(participantId: string, live: boolean): void {
    this.store.updateParticipant(participantId, { state: live ? 'live' : 'closed', updated_at: this.clock.now() });
    if (live) this.afterLive(participantId);
  }

  setPermissionMode(participantId: string, mode: PermissionMode): void {
    const p = this.store.participant(participantId); if (!p || p.permission_mode === mode) return;
    this.store.updateParticipant(participantId, { permission_mode: mode, updated_at: this.clock.now() });
    this.event('info', 'permission_mode', { mode }, participantId);
    if (mode !== 'unknown') { this.clearUnknownModeTimer(participantId); this.afterLive(participantId); }
  }

  /** Grok bot participant (setup itself lives in `agentbridge add grok`, M2). */
  createBot(o: { name: string; bot_id: string; token_hash: string }): ParticipantRow {
    const taken = new Set(this.store.participants().filter((x) => x.agent === 'grok' && x.state !== 'gone').map((x) => x.name));
    const p = this.newParticipant('grok', uniqueName(slugifyName(o.name), taken), o.name, null, 'live', o.bot_id);
    this.store.insertBot({ bot_id: o.bot_id, participant_id: p.id, token_hash: o.token_hash, created_at: this.clock.now(), revoked_at: null });
    return p;
  }

  /** `agentbridge revoke grok:<name>`: the new token's hash replaces the old one at once (§12.6). */
  rotateBotToken(botId: string, tokenHash: string): void {
    const b = this.store.bot(botId); if (!b) throw new Error(`unknown bot ${botId}`);
    this.store.updateBot(botId, { token_hash: tokenHash, revoked_at: null });
    this.event('warning', 'bot_token_rotated', { bot_id: botId }, b.participant_id);
  }

  private newParticipant(agent: AgentType, name: string, display: string, cwd: string | null, state: ParticipantRow['state'] = 'closed', botId: string | null = null): ParticipantRow {
    const now = this.clock.now();
    const p: ParticipantRow = {
      id: ulid(now), agent, name, display_name: sanitizeLabel(display, LIMITS.nameChars) || name, title: null, cwd, project_root: cwd ? projectRoot(cwd) : null, claude_pid: null, session_id: null, transcript_path: null,
      permission_mode: agent === 'grok' ? 'default' : 'unknown', inbound: 'accept', state, epoch: 0, bot_id: botId, created_at: now, updated_at: now,
    };
    this.store.insertParticipant(p);
    this.event('info', 'participant_created', { address: `${agent}:${name}` }, p.id);
    return p;
  }

  /** The participant binding of a live connection (follows adoption and epoch changes). */
  bindingFor(connId: string): Caller | null {
    for (const [pid, l] of this.links) if (l.connId === connId) return { participant_id: pid, epoch: l.epoch };
    return null;
  }

  /** Is `connId` the current live connection of this participant? (One live connection per participant, §10.) */
  isCurrentConnection(participantId: string, connId: string): boolean { return this.links.get(participantId)?.connId === connId; }

  private participantFor(key: SessionKey): ParticipantRow | undefined {
    for (const [id, l] of this.links) if (l.key === key) return this.store.participant(id);
    return typeof key === 'number' ? this.store.participantByPid(key) : undefined;
  }

  /** Hook → bridge (§10). The IPC layer has already checked the peer is a child of claude_pid (best effort). */
  sessionEvent(e: { event: 'start' | 'end' | 'state' | 'prompt'; host?: Host | undefined; claude_pid: number; shared_session?: string | undefined; session_id: string; source?: string | undefined; permission_mode?: PermissionMode | undefined; phase?: TurnPhase | undefined; transcript_path?: string | undefined; cwd?: string | undefined; place?: string | undefined; permission_prompt?: { tool: string; summary: string; asked_at: number; agent_id?: string | undefined } | undefined }): void {
    const now = this.clock.now(); const key = keyOf(e);
    // a permission prompt waits (read-only row); any other event from the session means it was answered or left. A
    // background subagent's prompt can outlive the main turn: only the session's start or end clears it here.
    if (e.event === 'prompt' && e.permission_prompt) {
      const transcript = e.transcript_path ?? this.turnTranscript(key, e.session_id); const agent = e.permission_prompt.agent_id ?? '';
      this.prompts.set(e.claude_pid, e.session_id, e.permission_prompt, now, transcript, e.host === 'codex', agent);
      if (!agent) this.turns.set(e.claude_pid, e.session_id, 'working', now, transcript); // a prompt means a turn runs
    } else this.prompts.delete(e.claude_pid, e.session_id, e.event !== 'state');
    if (e.event === 'end') this.turns.delete(e.claude_pid, e.session_id);
    // compacting can happen inside a turn; every other start means no turn runs yet
    else if (e.phase || (e.event === 'start' && e.source !== 'compact')) this.turns.set(e.claude_pid, e.session_id, e.phase ?? 'idle', now, e.transcript_path ?? null);
    if (e.event === 'start') {
      const source = e.source ?? 'startup';
      // Codex reports the mode at SessionStart, often before its MCP server registers: keep it for registration
      this.pidInfo.set(key, { session_id: e.session_id, source, transcript_path: e.transcript_path ?? null, cwd: e.cwd ?? null, at: now, ...(e.permission_mode ? { permission_mode: e.permission_mode } : {}), ...(e.place ? { place: e.place } : {}) });
      const linked = this.participantFor(key);
      // on a shared server the MCP server names its session itself, so there is nothing to match here
      const known = typeof key === 'number' ? this.store.session(e.session_id) : undefined;
      // `--resume` while the session still runs in another terminal: keep both; the new process is its own participant
      const elsewhere = source === 'resume' && !!known && this.liveElsewhere(known.participant_id, key);
      if (elsewhere) {
        this.event('warning', 'resume_while_live', { session_id: e.session_id }, known.participant_id);
        if (linked) this.store.updateParticipant(linked.id, { session_id: e.session_id, claude_pid: pidOf(key), ...(e.transcript_path ? { transcript_path: e.transcript_path } : {}) });
      } else {
        if (source === 'resume' && known && linked && known.participant_id !== linked.id) this.adopt(linked.id, known.participant_id);
        const target = source === 'resume' && known ? this.store.participant(known.participant_id) : linked;
        if (target) this.linkSession(target, key, e.session_id, source, e.transcript_path ?? null, e.cwd ?? null);
      }
      const ws = this.pidWaiters.get(key); if (ws) { this.pidWaiters.delete(key); for (const w of ws) w(); }
    }
    // a server that registers later gets the latest mode, not the one the session started with
    const info = this.pidInfo.get(key);
    if (info && info.session_id === e.session_id && e.permission_mode) info.permission_mode = e.permission_mode;
    if (e.event === 'end' && typeof key === 'string') this.pidInfo.delete(key);
    const own = this.participantFor(key);
    // the session id's owner, unless it runs in another terminal: that one has its own mode
    const p = own ?? (() => { const s = this.store.session(e.session_id); return s && !this.liveElsewhere(s.participant_id, key) ? this.store.participant(s.participant_id) : undefined; })();
    if (!p) return;
    if (e.event === 'end') {
      // early hint only; MCP disconnect is authoritative
      if (p.state === 'live') this.store.updateParticipant(p.id, { state: 'closed', updated_at: now });
      this.event('info', 'session_end_hint', {}, p.id);
    } else if (e.event === 'start' && this.links.has(p.id) && p.state === 'closed') {
      this.store.updateParticipant(p.id, { state: p.inbound === 'accept' ? 'live' : 'unreachable', updated_at: now });
      this.afterLive(p.id);
    }
    // never on the session id's owner: after a resume that may still run in another terminal
    if (e.place && own) this.store.updateParticipant(own.id, { place: e.place });
    if (e.permission_mode) this.setPermissionMode(p.id, e.permission_mode);
    if (e.transcript_path && e.transcript_path !== p.transcript_path) this.store.updateParticipant(p.id, { transcript_path: e.transcript_path });
    const tp = e.transcript_path ?? p.transcript_path; if (tp) this.refreshTitle(p.id, tp);
  }

  /** Working or idle, for the agent panel; null when unknown (a bot, not connected, or no hook event since the bridge started). */
  turnOf(p: ParticipantRow): TurnState | null {
    const l = this.links.get(p.id);
    return l ? this.turns.get(l.claude_pid, p.session_id, this.clock.now()) : null;
  }

  /** The permission prompt this session waits at, for "Needs you" (read-only; the user answers in the session). */
  promptOf(p: ParticipantRow): PermissionPrompt | null {
    const l = this.links.get(p.id);
    if (!l || p.state === 'closed' || p.state === 'gone') return null;
    const turn = this.turns.get(l.claude_pid, p.session_id, this.clock.now());
    return this.prompts.get(l.claude_pid, p.session_id, this.clock.now(), turn?.state === 'idle');
  }

  private turnTranscript(key: SessionKey, session: string): string | null {
    const info = this.pidInfo.get(key);
    if (info && info.session_id === session && info.transcript_path) return info.transcript_path;
    return this.store.session(session)?.transcript_path ?? null;
  }

  private linkSession(p: ParticipantRow, key: SessionKey, sessionId: string, source: string, transcript: string | null, cwd: string | null): void {
    const now = this.clock.now();
    const prev = p.session_id && p.session_id !== sessionId ? p.session_id : null;
    this.store.upsertSession({ session_id: sessionId, participant_id: p.id, claude_pid: pidOf(key), source, transcript_path: transcript, cwd, linked_from: prev, created_at: now, last_seen_at: now });
    this.store.updateParticipant(p.id, { session_id: sessionId, claude_pid: pidOf(key), updated_at: now, ...(transcript ? { transcript_path: transcript } : {}), ...(cwd && !p.cwd ? cwdPatch(cwd) : {}) });
    if (prev) this.event('info', 'session_linked', { from: prev, to: sessionId, source }, p.id);
  }

  /** A provisional participant (MCP registered before the resume hook) folds into the resumed one. */
  private adopt(provisionalId: string, targetId: string): void {
    const prov = this.store.participant(provisionalId); const target = this.store.participant(targetId);
    if (!prov || !target) return;
    if (this.store.conversationsOf(provisionalId).length > 0) { this.event('warning', 'adopt_skipped', { provisional: provisionalId }, targetId); return; }
    const l = this.links.get(provisionalId);
    const targetLink = this.links.get(targetId);
    if (targetLink && l && targetLink.connId !== l.connId) {
      // never leave a live-but-unbound connection behind (callers avoid this case via liveElsewhere)
      this.links.delete(targetId);
      try { targetLink.replace('this session was resumed in another Claude Code process'); } catch { /* closed */ }
    }
    this.store.tx(() => { this.store.moveSessions(provisionalId, targetId); this.store.deleteParticipant(provisionalId); });
    if (l) {
      const epoch = Math.max(target.epoch, prov.epoch) + 1;
      this.links.delete(provisionalId); this.links.set(targetId, { ...l, epoch });
      for (const [s, v] of this.secrets) if (v.participant_id === provisionalId) this.secrets.set(s, { ...v, participant_id: targetId, epoch });
      this.store.updateParticipant(targetId, { epoch, state: target.inbound === 'accept' ? 'live' : 'unreachable', claude_pid: pidOf(l.key), place: prov.place ?? null, updated_at: this.clock.now() });
      this.afterLive(targetId);
    }
    this.event('info', 'participant_adopted', { provisional: provisionalId }, targetId);
  }

  /** Plugin MCP server → bridge (§10 step 2). Returns the binding for this connection. */
  async registerSession(r: { claude_pid: number; shared_session?: string | undefined; host?: Host | undefined; tag_nonce: string; inbox?: { socket: string; token: string } | undefined; plugin_version: string; cwd?: string | undefined; place?: string | undefined },
    conn: ConnHandle): Promise<{ participant_id: string; address: string; epoch: number; session_secret: string } | EngineError> {
    const open = (): boolean => !this.stopped && (conn.isOpen ? conn.isOpen() : true);
    const key = keyOf(r);
    const alreadyLinked = [...this.links.values()].some((l) => l.key === key);
    if (!r.shared_session && !alreadyLinked && !this.pidInfo.has(key) && this.registerWaitMs > 0) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, this.registerWaitMs); t.unref?.();
        const list = this.pidWaiters.get(key) ?? []; list.push(() => { clearTimeout(t); resolve(); }); this.pidWaiters.set(key, list);
      });
    }
    // the connection may have closed while we waited: never let a dead registration displace a live one
    if (!open()) return err('unauthenticated', 'connection closed during registration');
    const host = r.host ?? 'claude';
    if (host === 'claude' && !r.inbox) return err('invalid_message', 'Claude Code registrations need the session inbox');
    let p = this.findForRegistration(key, r.cwd);
    if (p && p.agent !== host) p = undefined; // a reused pid from another host never inherits a participant
    const seen = this.pidInfo.get(key);
    // a shared Antigravity process serves conversations in many folders (the desktop app's runs in /): the
    // conversation's own folder, from its SessionStart hook, names it
    const cwd = (host === 'antigravity' && r.shared_session ? seen?.cwd ?? r.cwd : r.cwd ?? seen?.cwd) ?? null;
    const info = seen ?? (r.shared_session ? { session_id: r.shared_session, source: 'startup', transcript_path: null, cwd, at: this.clock.now() } : undefined);
    if (!p) {
      const taken = new Set(this.store.participants().filter((x) => x.agent === host && x.state !== 'gone').map((x) => x.name));
      // address = folder + branch, fixed for the session's life; Claude Code's title is only a label (refreshTitle)
      const base = sessionBaseName(cwd);
      p = this.newParticipant(host, uniqueName(base, taken), cwd ? basename(cwd) : 'session', cwd);
    }
    const now = this.clock.now();
    const epoch = p.epoch + 1;
    const inbound = this.inboundReader(cwd ?? p.cwd);
    const old = this.links.get(p.id);
    if (old && old.connId !== conn.connId) { this.links.delete(p.id); try { old.replace('a newer registration for this session replaced this connection'); } catch { /* already closed */ } }
    for (const [s, v] of this.secrets) if (v.participant_id === p.id) this.secrets.delete(s);
    const secret = randomBytes(32).toString('base64url');
    this.secrets.set(secret, { participant_id: p.id, claude_pid: r.claude_pid, key, nonce: r.tag_nonce, epoch });
    this.links.set(p.id, entryFor(conn, { epoch, nonce: r.tag_nonce, claude_pid: r.claude_pid, key }));
    this.store.updateParticipant(p.id, { epoch, claude_pid: pidOf(key), inbound, state: inbound === 'accept' ? 'live' : 'unreachable', updated_at: now, ...(cwd && !p.cwd ? cwdPatch(cwd) : {}) });
    // Codex reports its place with SessionStart, which a restarted bridge hasn't seen: then the stored one stays
    if (host === 'claude' || info) this.store.updateParticipant(p.id, { place: (host === 'claude' ? r.place : info?.place) ?? null });
    if (info) {
      const owner = this.store.session(info.session_id)?.participant_id;
      // a session id still live in another Claude process stays linked there (`--resume` in a second terminal)
      if (owner && owner !== p.id && this.liveElsewhere(owner, key)) this.store.updateParticipant(p.id, { session_id: info.session_id, ...(info.transcript_path ? { transcript_path: info.transcript_path } : {}) });
      else this.linkSession(this.store.participant(p.id)!, key, info.session_id, info.source, info.transcript_path, info.cwd);
    }
    if (info?.permission_mode) this.setPermissionMode(p.id, info.permission_mode);
    this.reissueStaleInvites(p.id, epoch);
    this.event('info', 'registered', { epoch, plugin_version: r.plugin_version, host }, p.id);
    const ws = this.linkWaiters.get(key); if (ws) { this.linkWaiters.delete(key); for (const w of ws) w(); }
    if (inbound !== 'accept') {
      void this.popupOncePer(`unreachable:${p.id}`, 'agentbridge cannot reach a Claude session', `${address(p)}: crossSessionInbound is "${inbound}". Set it to "accept" in Claude Code settings so agentbridge messages arrive.`);
    }
    this.afterLive(p.id);
    return { participant_id: p.id, address: address(this.store.participant(p.id)!), epoch, session_secret: secret };
  }

  /** Is this participant live on a connection from another Claude process? */
  private liveElsewhere(participantId: string, key: SessionKey): boolean {
    const l = this.links.get(participantId);
    return !!l && l.key !== key && (this.store.participant(participantId)?.state ?? 'closed') !== 'gone';
  }

  private findForRegistration(key: SessionKey, cwd: string | undefined): ParticipantRow | undefined {
    const linked = [...this.links.entries()].find(([, l]) => l.key === key);
    if (linked) return this.store.participant(linked[0]);
    if (typeof key === 'string') {
      const s = this.store.session(key); const p = s && !this.liveElsewhere(s.participant_id, key) ? this.store.participant(s.participant_id) : undefined;
      // up to 0.4.5, sessions on a shared server were filed under each other's agents: another folder is another agent
      return p && p.cwd === (cwd ?? null) ? p : undefined;
    }
    const pid = key;
    const info = this.pidInfo.get(pid);
    if (info) {
      if (info.source === 'fork') return undefined; // fork → new participant (§10)
      const s = this.store.session(info.session_id);
      if (s && this.liveElsewhere(s.participant_id, pid)) return undefined; // `--resume` of a session still running elsewhere → own participant
      if (s) return this.store.participant(s.participant_id); // resume/compact/known session
      if (info.source === 'clear') return this.store.participantByPid(pid); // /clear: same Claude process
      return undefined; // startup with a new session id (a reused PID must not inherit an old participant)
    }
    // No hook event seen (e.g. the bridge restarted under a running session): same Claude process, same participant.
    return this.store.participantByPid(pid);
  }

  /** Accept approvals bound to an older epoch can no longer be confirmed: withdraw them so afterLive re-issues the invite. */
  private reissueStaleInvites(participantId: string, epoch: number): void {
    for (const a of this.approvals.all()) {
      if (a.participant_id !== participantId || a.epoch === epoch || a.context.kind !== 'accept') continue;
      const convId = a.context.conversation_id;
      this.approvals.resolve(a.facts.approval_id, 'cancelled');
      this.event('info', 'approval_resolved', { approval_id: a.facts.approval_id, state: 'cancelled', why: 'reregistered' }, participantId, convId);
      for (const [did, aid] of this.inviteDeliveries) if (aid === a.facts.approval_id) { this.inviteDeliveries.delete(did); this.store.db.run("DELETE FROM deliveries WHERE id = ? AND state IN ('accepted','queued','held_by_host')", did); }
      const c = this.store.conversation(convId);
      if (c && c.state === 'pending') this.store.updateConversation(convId, { invite_issued_at: null });
    }
  }

  /** Reconnect with the in-memory session secret (same epoch, §10). */
  reconnectSession(r: { participant_id: string; session_secret: string; claude_pid: number }, conn: ConnHandle):
  { participant_id: string; address: string; epoch: number; session_secret: string } | EngineError {
    const s = this.secrets.get(r.session_secret);
    if (!s || s.claude_pid !== r.claude_pid) return err('unauthenticated', 'unknown session secret; register again');
    const p = this.store.participant(s.participant_id);
    if (!p || p.state === 'gone') return err('unauthenticated', 'unknown participant; register again');
    const cur = this.links.get(p.id);
    // a newer registration for this participant supersedes this secret
    if (p.epoch !== s.epoch) return err('unauthenticated', 'superseded by a newer registration; register again');
    if (conn.isOpen && !conn.isOpen()) return err('unauthenticated', 'connection closed');
    if (cur && cur.connId !== conn.connId) { try { cur.replace('a reconnect for this session replaced this connection'); } catch { /* closed */ } }
    this.links.set(p.id, entryFor(conn, { epoch: s.epoch, nonce: s.nonce, claude_pid: r.claude_pid, key: s.key }));
    const epoch = s.epoch;
    this.store.updateParticipant(p.id, { state: p.inbound === 'accept' ? 'live' : 'unreachable', updated_at: this.clock.now() });
    this.event('info', 'reconnected', { epoch }, p.id);
    this.afterLive(p.id);
    return { participant_id: p.id, address: address(p), epoch, session_secret: r.session_secret };
  }

  /** The connection closed: authoritative liveness (§10). */
  connectionClosed(connId: string): void {
    if (this.stopped) return;
    for (const [pid, l] of this.links) {
      if (l.connId !== connId) continue;
      this.links.delete(pid);
      const p = this.store.participant(pid);
      if (p && p.state !== 'gone') this.store.updateParticipant(pid, { state: 'closed', updated_at: this.clock.now() });
      this.event('info', 'disconnected', {}, pid);
    }
  }

  private afterLive(participantId: string): void {
    if (!this.started) return;
    for (const c of this.store.conversationsOf(participantId)) {
      if (c.state !== 'pending') continue;
      if (isGroup(c)) { const p = this.store.participant(participantId); if (p) this.tryIssueGroupInvite(c, p); }
      else if (c.invitee_id === participantId && c.invite_issued_at === null) this.tryIssueInvite(c);
    }
    void this.pipeline.kick(participantId);
  }

  private checkGone(): void {
    for (const p of this.store.participants()) {
      if (!isHost(p.agent) || p.state !== 'closed' || !p.transcript_path || this.transcriptExists(p.transcript_path)) continue;
      this.store.updateParticipant(p.id, { state: 'gone', updated_at: this.clock.now() });
      this.event('info', 'participant_gone', {}, p.id);
      for (const c of this.store.conversationsOf(p.id)) if (c.state !== 'ended') this.participantGoneFrom(c, p.id);
      for (const d of this.store.pendingDeliveries(p.id)) this.pipeline.settle(d, { state: 'failed', reason: 'recipient_gone' });
    }
  }

  /**
   * Codex SessionStart hook (§11a): the standing instruction with this session's tag code. The MCP server owns the
   * code, so wait briefly for it to register if the hook got here first. Undefined if it never does.
   */
  async standingInstructionFor(key: SessionKey, waitMs: number = LIMITS.codexContextWaitMs, host: 'codex' | 'antigravity' = 'codex'): Promise<string | undefined> {
    const find = (): LinkEntry | undefined => [...this.links.values()].find((l) => l.key === key);
    if (!find() && waitMs > 0 && !this.stopped) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, waitMs); t.unref?.();
        const list = this.linkWaiters.get(key) ?? []; list.push(() => { clearTimeout(t); resolve(); }); this.linkWaiters.set(key, list);
      });
    }
    const l = find();
    return l && NONCE_RE.test(l.nonce) ? renderStandingInstruction(l.nonce, host) : undefined;
  }

  /**
   * Antigravity hook (§11b): hand over what waits for this session. At `stop`, if the session waits for a reply in one
   * of its conversations, keep the hook waiting (up to LIMITS.antigravityReplyWaitMs) so the reply starts a new turn.
   */
  async takeDeliveries(key: SessionKey, sessionId: string, phase: 'invocation' | 'stop', o: { waitMs?: number; alive?: () => boolean } = {}): Promise<string[]> {
    const waitMs = o.waitMs ?? LIMITS.antigravityReplyWaitMs;
    const p = this.participantFor(key);
    if (!p || p.agent !== 'antigravity' || (p.session_id && p.session_id !== sessionId) || !this.links.has(p.id)) return [];
    const puller = this.antigravityAdapter.attach(p.id, o.alive);
    try {
      await this.pipeline.kick(p.id);
      if (!puller.texts.length && phase === 'stop' && waitMs > 0 && this.awaitsReply(p.id)) {
        const link = this.links.get(p.id);
        await puller.waitForText(waitMs, () => this.stopped || this.links.get(p.id) !== link || !this.awaitsReply(p.id));
        if (puller.texts.length) await this.pipeline.kick(p.id); // whatever else arrived with it, in order
      }
      return puller.texts;
    } finally { this.antigravityAdapter.detach(p.id, puller); }
  }

  /** Does this participant wait for another agent's reply in an active conversation? */
  private awaitsReply(participantId: string): boolean {
    return this.store.conversationsOf(participantId).some((c) => {
      if (c.state !== 'active') return false;
      if (!isGroup(c)) return !!c.waiting_on && c.waiting_on !== participantId;
      // a group has no waiting_on: it waits if this session wrote the latest message
      const last = this.store.messages(c.id, { limit: 1, kinds: ['message'] }).at(-1);
      return last?.from_id === participantId;
    });
  }

  /**
   * Antigravity PreToolUse hook for bridge_confirm (§11b): the prompt's text, from the approval as issued, and whether
   * Antigravity will really ask. `unsafe` (from the IPC layer): why it would not (skip-permissions, always-proceed).
   */
  confirmCheck(key: SessionKey, sessionId: string, approvalId: string, unsafe: string | null): { decision: 'force_ask' | 'deny'; reason: string } {
    const p = this.participantFor(key);
    const a = this.approvals.get(approvalId);
    if (!p || p.agent !== 'antigravity' || (p.session_id && p.session_id !== sessionId) || !a || a.participant_id !== p.id) {
      return { decision: 'deny', reason: 'agentbridge: this session has no pending approval with that id. Call bridge_confirm only with the fields agentbridge gave you.' };
    }
    if (unsafe) {
      this.event('warning', 'confirm_refused', { approval_id: approvalId, reason: 'host_refused', why: 'antigravity_unsafe' }, p.id);
      return { decision: 'deny', reason: N.antigravityUnsafeReason(approvalId, unsafe) };
    }
    // forget approvals that were answered elsewhere, declined, cancelled or expired
    for (const id of this.antigravityAsked.keys()) if (!this.approvals.get(id)) this.antigravityAsked.delete(id);
    this.antigravityAsked.set(approvalId, { participant_id: p.id, at: this.clock.now() });
    return { decision: 'force_ask', reason: N.antigravityPromptReason(a.facts) };
  }

  /**
   * An Antigravity IDE or desktop-app conversation (a shared hub, linked by its conversation id): its auto-run settings
   * such as Turbo are out of the bridge's sight, so it approves only in the menu bar or with the CLI (§11b).
   */
  private antigravityHub(p: ParticipantRow): boolean {
    return p.agent === 'antigravity' && typeof this.links.get(p.id)?.key === 'string';
  }

  private refFor(p: ParticipantRow): ParticipantRef {
    const nonce = this.links.get(p.id)?.nonce;
    return { participant_id: p.id, address: address(p), agent: p.agent, ...(nonce ? { tag_nonce: nonce } : {}), ...((p.agent === 'codex' || p.agent === 'antigravity') && p.session_id ? { session_id: p.session_id } : {}) };
  }

  /** A Claude sender's own tag code never enters stored text, so a leaked code can't be echoed back as a genuine tag. */
  private escapeOwnNonce(p: ParticipantRow, text: string): string {
    const nonce = isHost(p.agent) ? this.links.get(p.id)?.nonce : undefined;
    return nonce && NONCE_RE.test(nonce) ? escapeNonce(text, nonce) : text;
  }

  private epochOf(participantId: string): number { return this.links.get(participantId)?.epoch ?? this.localEpochs.get(participantId) ?? -1; }

  // =====================================================================================================
  // tool calls (§11.4, §12.3)
  // =====================================================================================================

  /**
   * `opts.conversation_id`: relay-allocated id for Grok starts (§13.3). `opts.resultBytes`: size budget for read results
   * (bridge_get_messages, bridge_get_transcript, bridge_list_conversations); the relay link passes LIMITS.relayResultBytes.
   */
  async callTool(caller: Caller, method: string, raw: unknown, opts: CallOptions = {}): Promise<ToolResult> {
    const p = this.store.participant(caller.participant_id);
    if (!p || p.state === 'gone') return fail('not_participant', { hint: 'unknown caller' });
    if (isLocal(p) && this.epochOf(p.id) !== caller.epoch) return fail('not_participant', { hint: 'stale registration; reconnect' });
    if (method === 'tool.bridge_get_messages') return this.getMessages(p, raw, opts.resultBytes);
    const schema = (toolParams as Record<string, z.ZodType>)[method];
    if (!schema) return fail('invalid_message', { hint: `unknown tool ${method}` });
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      const tooLarge = parsed.error.issues.some((i) => i.message === 'too_large');
      return fail(tooLarge ? 'too_large' : 'invalid_message', { hint: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 300) });
    }
    const params = parsed.data as Record<string, unknown>;
    if (MUTATING.has(method) && !this.policyOk()) return fail('policy_tampered', { hint: 'agentbridge stopped all conversations: run agentbridge config verify' });

    const key = typeof params['idempotency_key'] === 'string' ? params['idempotency_key'] : null;
    if (key && IDEMPOTENT.has(method)) {
      const hit = this.store.idem(p.id, caller.epoch, key);
      if (hit && hit.method === method && this.clock.now() - hit.created_at < LIMITS.idempotencyTtlMs) return JSON.parse(hit.result) as ToolResult;
    }
    if (!key || !IDEMPOTENT.has(method)) return this.dispatch(p, caller, method as ToolMethod, params, opts, key);
    // a retry that arrives while the first call is still running shares its result (§6.4)
    const flightKey = `${p.id}|${caller.epoch}|${method}|${key}`;
    const running = this.idemInFlight.get(flightKey);
    if (running) return running;
    const pending = this.dispatch(p, caller, method as ToolMethod, params, opts, key)
      .then((result) => { this.store.putIdem(p.id, caller.epoch, key, method, JSON.stringify(result), this.clock.now()); return result; })
      .finally(() => this.idemInFlight.delete(flightKey));
    this.idemInFlight.set(flightKey, pending);
    return pending;
  }

  private async dispatch(p: ParticipantRow, caller: Caller, method: ToolMethod, a: Record<string, unknown>, opts: CallOptions, key: string | null): Promise<ToolResult> {
    switch (method) {
      case 'tool.bridge_list_agents': return this.listAgents(p);
      case 'tool.bridge_start_conversation': return this.startConversation(p, caller, a as z.infer<(typeof toolParams)['tool.bridge_start_conversation']>, opts, key);
      case 'tool.bridge_confirm': return this.confirm(p, caller, a as ApprovalFacts);
      case 'tool.bridge_cancel': return this.cancel(p, caller, a['approval_id'] as string);
      case 'tool.bridge_decline': return this.decline(p, a['conversation_id'] as string);
      case 'tool.bridge_send': return this.send(p, a as z.infer<(typeof toolParams)['tool.bridge_send']>, key);
      case 'tool.bridge_extend_conversation': return this.extend(p, caller, a['conversation_id'] as string, a['add_turns'] as number);
      case 'tool.bridge_end_conversation': return this.endByParticipant(p, a['conversation_id'] as string);
      case 'tool.bridge_list_conversations': return this.listConversations(p, opts.resultBytes);
      case 'tool.bridge_get_transcript': return this.transcript(p, a['conversation_id'] as string, a['before_seq'] as number | undefined, a['limit'] as number | undefined, opts.resultBytes);
    }
  }

  private listAgents(p: ParticipantRow): ToolResult {
    const local = isLocal(p);
    if (!local && this.policyOrDefault().discovery.relay === 'none') return { status: 'delivered', data: [] };
    // A local caller also sees its own entry, marked self: true and listed first, so two sessions in one folder
    // (claude:x, claude:x-2) can tell which address is theirs. Relay (Grok) callers keep the list without themselves.
    const rows = this.store.participants().filter((x) => x.state !== 'gone' && (x.id !== p.id || local))
      .sort((x, y) => Number(y.id === p.id) - Number(x.id === p.id));
    return { status: 'delivered', data: rows.map((x) => ({ address: address(x), ...(x.id === p.id ? { self: true } : {}), ...(x.title ? { title: x.title } : {}), state: x.state, ...(local ? { short_id: shortId(x.id), ...(x.cwd ? { folder: basename(x.cwd) } : {}) } : {}) })) };
  }

  private participantView(): Array<{ id: string; agent: AgentType; name: string; state: string; cwd: string | null }> {
    return this.store.participants().map((x) => ({ id: x.id, agent: x.agent, name: x.name, state: x.state, cwd: x.cwd }));
  }

  private allowDecision(from: ParticipantRow, to: ParticipantRow, origin: Origin): AllowDecision {
    const pol = this.policyOrDefault();
    const autoPermitted = origin === 'local' || (isSelfHostedRelay(pol) && pol.auto.allow_relay_origin);
    const local = isLocal(from) ? from : isLocal(to) ? to : null;
    return decide(rulesOf(pol), pol.approval.mode, { from: address(from), to: address(to), cwd: local?.cwd ?? null }, autoPermitted);
  }

  private inviteLimits(from: ParticipantRow, to: ParticipantRow): ReturnType<typeof checkInviteLimits> {
    const pol = this.policyOrDefault(); const now = this.clock.now();
    const pair = this.store.db.get<{ t: number | null }>(
      `SELECT max(ended_at) AS t FROM conversations WHERE ((initiator_id = ? AND invitee_id = ?) OR (initiator_id = ? AND invitee_id = ?)) AND end_reason IN (${COOLDOWN_END_REASONS.map(() => '?').join(',')}) AND (invite_issued_at IS NOT NULL OR end_reason = 'invite_expired')`, // only invites a human saw (or that expired) count
      from.id, to.id, to.id, from.id, ...COOLDOWN_END_REASONS);
    // a group member who declined (or let its invitation expire) starts the same cooldown for its pair with the
    // initiator, though the group itself may start without it (AP4) and so never ends as declined (§8.3)
    const member = this.store.db.get<{ t: number | null }>(
      `SELECT max(e.ts) AS t FROM events e JOIN conversations c ON c.id = e.conversation_id WHERE e.type = 'member_declined'
        AND json_extract(e.data, '$.why') IN ('declined', 'expired') AND ((e.participant_id = ? AND c.initiator_id = ?) OR (e.participant_id = ? AND c.initiator_id = ?))`,
      to.id, from.id, from.id, to.id);
    const last = Math.max(pair?.t ?? -Infinity, member?.t ?? -Infinity);
    return checkInviteLimits({
      pendingByRequester: this.store.countPendingInvites({ initiator: from.id }),
      pendingForTarget: this.store.countPendingInvites({ invitee: to.id }),
      lastPairRefusalAt: Number.isFinite(last) ? last : null,
    }, pol.invites, now);
  }

  private async startConversation(p: ParticipantRow, caller: Caller, a: z.infer<(typeof toolParams)['tool.bridge_start_conversation']>, opts: CallOptions, key: string | null): Promise<ToolResult> {
    const pol = this.policyOrDefault();
    const origin: Origin = isLocal(p) ? 'local' : 'relay';
    if (isLocal(p)) {
      const m = requesterMode(p.permission_mode, pol.delivery.allow_bypass_sessions);
      if (!m.ok) { await this.popup('unsafe', 'agentbridge refused a conversation', `${address(p)} runs in bypassPermissions mode and cannot start conversations.`); return fail(m.reason!); }
    }
    const peers = a.peers ? [...new Set(a.peers)] : null;
    if (peers && peers.length > 1) return this.startGroup(p, caller, { ...a, peers }, opts, key);
    const res = resolveAddress(this.participantView(), a.peer ?? peers![0]!, { local: isLocal(p), excludeId: p.id });
    if (!res.ok) return fail(res.reason, res.candidates ? { candidates: res.candidates } : {});
    const to = this.store.participant(res.id)!;
    if (to.agent === 'grok' && p.agent === 'grok') return fail('not_allowed', { hint: 'Grok bots cannot start conversations with each other' });
    const topic = this.escapeOwnNonce(p, sanitizeLabel(a.topic, LIMITS.topicChars));
    if (!topic) return fail('invalid_message', { hint: 'topic is empty after sanitising' });
    const turnLimit = resolveTurnLimit(a.turn_limit, pol.limits.turns);
    if (turnLimit === null) return fail('invalid_message', { hint: `turn_limit must be 1..${LIMITS.turnLimitMax}` });
    if (a.continues) {
      const old = this.store.conversation(a.continues);
      if (!old) return fail('unknown_conversation');
      if (!this.partOf(old, p.id)) return fail('not_participant');
      if (old.state !== 'ended') return fail('invalid_message', { hint: 'continues must name an ended conversation' });
    }
    if (opts.conversation_id && this.store.conversation(opts.conversation_id)) return fail('invalid_message', { hint: 'duplicate conversation id' });
    const decision = this.allowDecision(p, to, origin);
    if (decision.kind === 'deny') { this.event('info', 'not_allowed', { rule: decision.rule.text }, p.id); return fail('not_allowed'); }
    const lim = this.inviteLimits(p, to);
    if (!lim.ok) {
      this.event('info', 'rate_limited', { hint: lim.hint }, p.id);
      if (!isLocal(p)) this.notify(p.id, null, N.refusedNotice('rate_limited', address(to), lim.hint));
      return fail('rate_limited', { hint: lim.hint });
    }
    if (isLocal(to)) {
      const rm = recipientMode(to.permission_mode, pol.delivery.allow_bypass_sessions);
      if (!rm.ok && rm.reason) return fail(rm.reason);
    }
    const ctx: StartContext = { kind: 'start', recipient_id: to.id, topic, first_message: this.escapeOwnNonce(p, sanitizeBody(a.first_message)), turn_limit: turnLimit, continues: a.continues ?? null, ...(key ? { idempotency: { epoch: caller.epoch, key } } : {}) };
    if (isLocal(p) && decision.kind === 'approval') {
      const appr = this.approvals.issue({ kind: 'start', participant_id: p.id, epoch: caller.epoch, peer: address(to), topic, turn_limit: turnLimit, context: ctx });
      this.event('info', 'approval_issued', { approval_id: appr.facts.approval_id, kind: 'start', peer: address(to) }, p.id);
      return this.approvalResult(p, appr);
    }
    return this.createConversation(p, to, ctx, origin, decision.kind === 'auto', opts.conversation_id);
  }

  /** Conversation enters `pending` (§6.2) after any initiator-side approval. */
  private async createConversation(from: ParticipantRow, to: ParticipantRow, ctx: StartContext, origin: Origin, auto: boolean, id?: string): Promise<ToolResult> {
    const now = this.clock.now(); const pol = this.policyOrDefault();
    const c: ConversationRow = {
      id: id ?? ulid(now), initiator_id: from.id, invitee_id: to.id, topic: ctx.topic, state: 'pending', end_reason: null, turn_count: 0, turn_limit: ctx.turn_limit,
      effective_mode: auto ? 'auto' : 'per_conversation', origin, continues: ctx.continues, first_message_id: null, invite_issued_at: null,
      waiting_on: null, waiting_since: null, waiting_notified: 0, grok_hint_sent: 0, queued: 0, created_at: now, updated_at: now, ended_at: null,
    };
    const first: MessageRow = {
      id: ulid(now), conversation_id: c.id, seq: 1, turn: 1, from_id: from.id, to_id: to.id, kind: 'message', body: ctx.first_message, in_reply_to: null,
      reply_expected: 1, notice_code: null, notice_severity: null, status: 'accepted', reason: null, replied_by: null, created_at: now,
    };
    c.first_message_id = first.id;
    const bot = to.agent === 'grok';
    this.store.tx(() => {
      this.store.insertConversation(c); this.store.insertMessage(first);
      // two agents keep their member rows in step as well (status, invite limits); the rules still use initiator/invitee
      this.store.insertMember({ conversation_id: c.id, participant_id: from.id, role: 'initiator', state: 'joined', approved_via: auto ? 'allow_rule' : isLocal(from) ? 'prompt' : null, joined_at: now, left_at: null });
      this.store.insertMember({ conversation_id: c.id, participant_id: to.id, role: 'member', state: bot || auto ? 'joined' : 'invited', approved_via: bot ? 'bot' : auto ? 'allow_rule' : null, joined_at: bot || auto ? now : null, left_at: null });
    });
    this.event('info', 'conversation_created', { origin, auto, peer: address(to) }, from.id, c.id);
    if (auto) this.event('info', 'conversation_approved', { kind: 'start', via: 'allow_rule' satisfies ApprovalVia }, from.id, c.id);
    else if (to.agent === 'grok') this.event('info', 'conversation_approved', { kind: 'accept', via: 'bot' satisfies ApprovalVia }, to.id, c.id);
    // Grok invitees auto-accept (§7.4 A3); auto allow match skips the accept approval (§7.4 B5).
    if (to.agent === 'grok' || auto) {
      if (isLocal(to) && auto) this.addRideAlong(c.id, to.id, N.autoAcceptedNotice(address(from), c.topic, c.turn_limit));
      return this.activate(this.store.conversation(c.id)!, true);
    }
    const r = this.tryIssueInvite(this.store.conversation(c.id)!);
    const fresh = this.store.conversation(c.id)!;
    if (r === 'unreachable') return { status: 'queued', reason: 'recipient_unreachable', conversation_id: c.id };
    if (r === 'refused') return fail('recipient_unsafe_mode', { conversation_id: c.id });
    if (fresh.invite_issued_at === null && this.store.participant(to.id)!.state !== 'live') {
      await this.popupOncePer(`approval_needed:${c.id}`, 'agentbridge: invitation queued', `${address(to)} is closed. Reopen it to see the invitation: agentbridge open ${address(to)}`);
      return { status: 'queued', conversation_id: c.id, hint: `${address(to)} is closed${this.liveSiblingsHint(to, from)}; the invitation waits up to ${Math.round(pol.queue.expiry_ms / 86_400_000)} days` };
    }
    return { status: 'awaiting_local_approval', conversation_id: c.id };
  }

  /**
   * "; claude:x-2 is live": other live sessions in the closed participant's folder (addresses only; e2e run 1).
   * A relay (Grok) caller gets it only when discovery.relay = names, like bridge_list_agents (§12.3).
   */
  private liveSiblingsHint(to: ParticipantRow, from: ParticipantRow): string {
    if (!to.cwd) return '';
    if (!isLocal(from) && this.policyOrDefault().discovery.relay === 'none') return '';
    const live = this.store.participants().filter((x) => x.id !== to.id && x.agent === to.agent && x.cwd === to.cwd && x.state === 'live').map(address);
    return live.length ? `; ${live.slice(0, 3).join(', ')} ${live.length === 1 ? 'is' : 'are'} live` : '';
  }

  /** Issue the accept approval and post the invite when the invitee is live and its mode is known (§7.4 B3). */
  private tryIssueInvite(c: ConversationRow): 'issued' | 'held' | 'unreachable' | 'refused' {
    if (c.state !== 'pending' || c.invite_issued_at !== null) return 'held';
    const to = this.store.participant(c.invitee_id); const from = this.store.participant(c.initiator_id);
    if (!to || !from) return 'held';
    if (!this.policyOk()) return 'held';
    if (to.inbound !== 'accept') { this.store.updateConversation(c.id, { queued: 1 }); return 'unreachable'; }
    if (to.state !== 'live' || (isHost(to.agent) && !this.links.has(to.id))) { this.store.updateConversation(c.id, { queued: 1 }); return 'held'; }
    const pol = this.policyOrDefault();
    const rm = recipientMode(to.permission_mode, pol.delivery.allow_bypass_sessions);
    if (rm.hold) return 'held';
    if (!rm.ok) {
      this.endConversation(c, 'declined', null, { initiatorNotice: N.unsafeModeNotice(address(to), 'recipient') });
      void this.popup('unsafe', 'agentbridge refused a conversation', `${address(to)} runs in bypassPermissions mode and cannot accept conversations.`);
      return 'refused';
    }
    const epoch = this.epochOf(to.id);
    const appr = this.approvals.issue({ kind: 'accept', participant_id: to.id, epoch, peer: address(from), topic: c.topic, turn_limit: c.turn_limit, context: { kind: 'accept', conversation_id: c.id }, startTimer: false });
    this.event('info', 'approval_issued', { approval_id: appr.facts.approval_id, kind: 'accept', peer: address(from), conversation_id: c.id }, to.id, c.id);
    const now = this.clock.now();
    this.store.updateConversation(c.id, { invite_issued_at: now, queued: 0, updated_at: now });
    const notice = N.inviteNotice({ facts: appr.facts, conversationId: c.id, autoModeWarning: to.permission_mode === 'auto', dontAsk: !canConfirm(to.permission_mode), hub: this.antigravityHub(to), codex: to.agent === 'codex', menuBar: this.leftToPanel(appr.facts.approval_id) });
    const d = this.pipeline.enqueue({
      participant_id: to.id, conversation_id: c.id, message_ids: [],
      item: { conversation: this.header(this.store.conversation(c.id)!, to.id), messages: [], notices: [notice], reply_to: null },
      expires_at: now + pol.queue.expiry_ms,
    });
    this.inviteDeliveries.set(d.id, appr.facts.approval_id);
    void this.pipeline.kick(to.id);
    return 'issued';
  }
  private readonly inviteDeliveries = new Map<string, string>();

  /** pending → active, then deliver first_message as turn 1. */
  private async activate(c: ConversationRow, wait: boolean): Promise<ToolResult> {
    const t = transition(c.state, { type: 'accept' });
    if (!t.ok) return fail(t.reason, { conversation_id: c.id });
    const now = this.clock.now();
    this.store.updateConversation(c.id, { state: 'active', turn_count: 1, updated_at: now });
    const first = c.first_message_id ? this.store.message(c.first_message_id) : undefined;
    const conv = this.store.conversation(c.id)!;
    this.event('info', 'conversation_active', {}, null, c.id);
    if (!first) return { status: 'delivered', conversation_id: c.id };
    if (first.to_id !== null) this.setWaiting(conv, first.to_id);
    const res = await this.deliverMessage(this.store.conversation(c.id)!, first, wait);
    return { ...res, conversation_id: c.id, message_id: first.id };
  }

  /**
   * What a request that needs approval returns. With the menu-bar panel running, the user answers there: an agent that
   * called bridge_confirm at once would leave its own prompt open, and nothing can close that from outside. The facts
   * stay in the result, so the user can still ask to answer in the session.
   */
  private approvalResult(p: ParticipantRow, a: Approval, conversationId?: string): ToolResult {
    const id = a.facts.approval_id; const menuBar = this.leftToPanel(id); const can = canConfirm(p.permission_mode); const hub = this.antigravityHub(p);
    return {
      status: menuBar ? 'awaiting_local_approval' : 'pending_approval', approval: a.facts,
      ...(conversationId ? { conversation_id: conversationId } : {}),
      ...(p.permission_mode === 'auto' ? { warning: AUTO_MODE_WARNING } : {}),
      ...(menuBar ? { hint: N.menuBarHint(id, can && !hub, p.agent === 'codex', hub) } : !can || hub ? { hint: N.dontAskHint(id, false, hub) } : {}),
    };
  }

  /** The answer given outside the session, if this caller's approval got one. */
  private answerFor(p: ParticipantRow, caller: Caller, id: string): { facts: ApprovalFacts; result: Promise<ToolResult> | null } | undefined {
    const x = this.answered.get(id);
    return x && !this.approvals.get(id) && x.caller === `${p.id}|${caller.epoch}` ? x : undefined;
  }

  private async confirm(p: ParticipantRow, caller: Caller, facts: ApprovalFacts): Promise<ToolResult> {
    const prev = this.confirmed.get(facts.approval_id);
    if (prev && prev.caller === `${p.id}|${caller.epoch}` && JSON.stringify(prev.facts) === JSON.stringify(facts)) return prev.result;
    const done = this.answerFor(p, caller, facts.approval_id);
    if (done && sameFacts(done.facts, facts)) {
      if (!done.result) return { status: 'declined', hint: N.ALREADY_DECLINED };
      const r = await done.result;
      return r.status === 'failed' ? r : { ...r, hint: [N.ALREADY_APPROVED, r.hint].filter(Boolean).join(' ') };
    }
    const chk = this.approvals.check(caller, facts);
    if (!chk.ok) {
      this.event('warning', 'confirm_refused', { approval_id: facts.approval_id, reason: chk.reason }, p.id);
      return fail(chk.reason, chk.reason === 'approval_mismatch' ? { hint: 'The confirmed facts differ from the approval as issued. Ask the user to approve the facts exactly as issued, or cancel.' } : {});
    }
    if (!canConfirm(p.permission_mode)) return fail('approval_unavailable', { hint: N.dontAskHint(facts.approval_id) });
    if (this.antigravityHub(p)) return fail('host_refused', { hint: N.dontAskHint(facts.approval_id, false, true) });
    if (p.agent === 'antigravity') {
      // Antigravity asks only because agentbridge's PreToolUse hook said force_ask (§11b): without that record the call
      // may have run with no prompt (hook missing or disabled, a setting that skips prompts). Fail closed.
      const asked = this.antigravityAsked.get(facts.approval_id);
      if (!asked || asked.participant_id !== p.id || this.clock.now() - asked.at > LIMITS.approvalTimeoutMs) {
        this.event('warning', 'confirm_refused', { approval_id: facts.approval_id, reason: 'host_refused', why: 'antigravity_not_asked' }, p.id);
        return fail('host_refused', { hint: N.antigravityNotAskedHint(facts.approval_id) });
      }
    }
    const result = await this.resolveApproval(chk.approval, 'confirmed', 'prompt');
    if (!this.approvals.get(facts.approval_id)) this.antigravityAsked.delete(facts.approval_id);
    // remember the result for retries only once the approval is gone (a refusal leaves it confirmable)
    if (!this.approvals.get(facts.approval_id)) this.confirmed.set(facts.approval_id, { at: this.clock.now(), caller: `${p.id}|${caller.epoch}`, facts, result });
    return result;
  }

  /** Mode check for start/accept approvals at confirm time (requester/acceptor and recipient). */
  private unsafeAtConfirm(a: Approval): Reason | null {
    const allow = this.policyOrDefault().delivery.allow_bypass_sessions;
    const ctx = a.context;
    if (ctx.kind === 'extend') return null;
    const self = this.store.participant(a.participant_id);
    if (self && isLocal(self) && !requesterMode(self.permission_mode, allow).ok) return 'requester_unsafe_mode';
    const otherIds = ctx.kind === 'start' ? ctx.member_ids ?? [ctx.recipient_id] : [this.store.conversation(ctx.conversation_id)?.initiator_id];
    for (const otherId of otherIds) {
      const other = otherId ? this.store.participant(otherId) : undefined;
      if (other && isLocal(other)) { const m = recipientMode(other.permission_mode, allow); if (!m.ok && !m.hold) return 'recipient_unsafe_mode'; }
    }
    return null;
  }

  /**
   * Apply a confirmed approval (bridge_confirm in the agent's own prompt = `prompt`, `agentbridge approve` = `cli`).
   * Each approval that takes effect is logged as `conversation_approved` (kind, via; never the topic) for the panel.
   */
  private async resolveApproval(a: Approval, how: 'confirmed', via: ApprovalVia): Promise<ToolResult> {
    const r = await this.applyApproval(a, how, via);
    const convId = a.context.kind === 'start' ? (r.status !== 'failed' ? (r as { conversation_id?: string }).conversation_id : undefined) : r.status !== 'failed' ? a.context.conversation_id : undefined;
    if (convId) this.event('info', 'conversation_approved', { kind: a.context.kind, via, approval_id: a.facts.approval_id, ...(a.context.kind === 'extend' ? { turn_limit: a.context.new_limit } : {}) }, a.participant_id, convId);
    return r;
  }

  private async applyApproval(a: Approval, how: 'confirmed', via: ApprovalVia): Promise<ToolResult> {
    // §8.4 at confirm time: a session may have switched to bypassPermissions since the approval was issued.
    // Refuse before any state change; the approval stays issued in case the mode is switched back.
    const unsafe = this.unsafeAtConfirm(a);
    if (unsafe) {
      this.event('warning', 'confirm_refused', { approval_id: a.facts.approval_id, reason: unsafe }, a.participant_id);
      void this.popup('unsafe', 'agentbridge refused an approval', 'A session involved runs in bypassPermissions mode.');
      return fail(unsafe);
    }
    this.approvals.resolve(a.facts.approval_id, how);
    this.event('info', 'approval_resolved', { approval_id: a.facts.approval_id, state: how }, a.participant_id);
    const ctx = a.context;
    if (ctx.kind === 'start' && ctx.member_ids) return this.applyGroupStart(a, ctx, via);
    if (ctx.kind === 'start') {
      const from = this.store.participant(a.participant_id); const to = this.store.participant(ctx.recipient_id);
      if (!from || !to || to.state === 'gone') return fail('recipient_gone');
      const decision = this.allowDecision(from, to, 'local');
      if (decision.kind === 'deny') return fail('not_allowed');
      const lim = this.inviteLimits(from, to);
      if (!lim.ok) return fail('rate_limited', { hint: lim.hint });
      const r = await this.createConversation(from, to, ctx, 'local', false);
      const cid = (r as { conversation_id?: string }).conversation_id;
      if (cid && via !== 'prompt') this.store.updateMember(cid, from.id, { approved_via: via });
      return r;
    }
    const c = this.store.conversation(ctx.conversation_id);
    if (!c) return fail('unknown_conversation');
    if (ctx.kind === 'accept') {
      if (c.state !== 'pending') return fail(c.state === 'ended' ? 'conversation_ended' : 'invalid_message', { conversation_id: c.id });
      if (isGroup(c)) return this.groupMemberAccepted(c, a.participant_id, via);
      this.store.updateMember(c.id, c.invitee_id, { state: 'joined', approved_via: via, joined_at: this.clock.now() });
      const invitee = this.store.participant(c.invitee_id)!;
      if (via !== 'prompt') this.addRideAlong(c.id, invitee.id, N.acceptedOutsideNotice(address(this.store.participant(c.initiator_id)!)));
      this.addRideAlong(c.id, c.initiator_id, N.acceptedNotice(address(invitee)));
      return this.activate(c, true);
    }
    const chk = checkExtend(c, ctx.new_limit - c.turn_limit);
    if (!chk.ok) return fail(chk.reason, { conversation_id: c.id, ...(chk.hint ? { hint: chk.hint } : {}) });
    this.store.updateConversation(c.id, { turn_limit: ctx.new_limit, updated_at: this.clock.now() });
    const requester = this.store.participant(a.participant_id)!;
    const others = isGroup(c) ? this.joinedMembers(c).filter((x) => x.id !== requester.id).map((x) => x.id) : [c.initiator_id === requester.id ? c.invitee_id : c.initiator_id];
    const conv = this.store.conversation(c.id)!;
    for (const other of others) this.notify(other, conv, N.extendedNotice(address(requester), ctx.new_limit));
    this.event('info', 'extended', { turn_limit: ctx.new_limit }, requester.id, c.id);
    return { status: 'delivered', conversation_id: c.id, data: { turn_limit: ctx.new_limit } };
  }

  private async cancel(p: ParticipantRow, caller: Caller, approvalId: string): Promise<ToolResult> {
    const done = this.answerFor(p, caller, approvalId);
    if (done) {
      const r = done.result ? await done.result : null;
      if (!r) return { status: 'declined' };
      // the first answer counts: a later No doesn't undo it, but the agent must not report it as declined
      if (r.status !== 'failed') return fail('unknown_approval', { hint: N.approvedBeforeNo(done.facts), ...(r.conversation_id ? { conversation_id: r.conversation_id } : {}) });
    }
    const a = this.approvals.get(approvalId);
    if (!a || a.participant_id !== p.id || a.epoch !== caller.epoch) return fail('unknown_approval');
    if (!canConfirm(p.permission_mode)) {
      // dontAsk: Claude Code denied the prompt without asking; keep the approval for `agentbridge approve` (§8.4).
      return fail('approval_unavailable', { hint: N.dontAskHint(approvalId) });
    }
    this.rejectApproval(a, 'cancelled');
    return { status: 'declined', ...(a.context.kind !== 'start' ? { conversation_id: a.context.conversation_id } : {}) };
  }

  /** Cancel/decline an approval (bridge_cancel, `agentbridge decline`). Accept → conversation declined. */
  private rejectApproval(a: Approval, state: 'cancelled' | 'declined'): void {
    this.approvals.resolve(a.facts.approval_id, state);
    this.event('info', 'approval_resolved', { approval_id: a.facts.approval_id, state }, a.participant_id);
    if (a.context.kind === 'accept') {
      const c = this.store.conversation(a.context.conversation_id);
      if (c && c.state === 'pending') { if (isGroup(c)) this.memberDeclined(c, a.participant_id, 'declined'); else this.endConversation(c, 'declined', a.participant_id); }
    }
  }

  private decline(p: ParticipantRow, conversationId: string): ToolResult {
    const c = this.store.conversation(conversationId);
    if (!c) return fail('unknown_conversation');
    if (isGroup(c)) {
      const m = this.store.member(c.id, p.id);
      if (!m || m.role !== 'member') return fail('not_participant');
      if (c.state === 'ended') return fail('conversation_ended', { conversation_id: c.id });
      if (m.state !== 'invited') return fail('invalid_message', { conversation_id: c.id, hint: 'only pending invitations can be declined; use bridge_end_conversation to leave' });
      this.memberDeclined(c, p.id, 'declined');
      return { status: 'declined', conversation_id: c.id };
    }
    if (c.invitee_id !== p.id) return fail('not_participant');
    if (c.state === 'ended') return fail('conversation_ended', { conversation_id: c.id });
    if (c.state !== 'pending') return fail('invalid_message', { conversation_id: c.id, hint: 'only pending invitations can be declined; use bridge_end_conversation' });
    const a = this.approvals.find((x) => x.context.kind === 'accept' && x.context.conversation_id === c.id);
    if (a) { this.approvals.resolve(a.facts.approval_id, 'declined'); this.event('info', 'approval_resolved', { approval_id: a.facts.approval_id, state: 'declined' }, p.id); }
    this.endConversation(c, 'declined', p.id);
    return { status: 'declined', conversation_id: c.id };
  }

  private async send(p: ParticipantRow, a: z.infer<(typeof toolParams)['tool.bridge_send']>, key: string | null): Promise<ToolResult> {
    const c = this.store.conversation(a.conversation_id);
    if (!c) return fail('unknown_conversation');
    if (isGroup(c)) return this.sendGroup(p, c, a, key);
    if (c.initiator_id !== p.id && c.invitee_id !== p.id) return fail('not_participant');
    const peerId = c.initiator_id === p.id ? c.invitee_id : c.initiator_id;
    const body = this.escapeOwnNonce(p, sanitizeBody(a.body));
    // Grok calls without a key: dedupe (caller, conversation, body hash) for 120 s if no peer message arrived since (§6.4).
    let dedupKey: string | null = null; let peerSeq = 0;
    if (p.agent === 'grok' && !key) {
      peerSeq = this.store.db.get<{ s: number | null }>('SELECT max(seq) AS s FROM messages WHERE conversation_id = ? AND from_id = ?', c.id, peerId)?.s ?? 0;
      dedupKey = `${p.id}|${c.id}|${createHash('sha256').update(body).digest('hex')}`;
      const hit = this.dedup.get(dedupKey);
      if (hit && this.clock.now() - hit.at <= LIMITS.grokDedupWindowMs && hit.peerSeq === peerSeq) return hit.result;
    }
    const can = canSend(c);
    if (!can.ok) return fail(can.reason, { conversation_id: c.id, ...(can.reason === 'invalid_message' ? { hint: 'the conversation has not been accepted yet' } : {}) });
    let target: MessageRow | undefined;
    if (p.agent === 'grok') {
      // One Grok reply per local message it was delivered (§6.5).
      // An explicit in_reply_to may name a message whose delivery has not settled yet: the run can call back before the
      // webhook answer is processed, or after an ambiguous network error that did start a run (§12.4 retries).
      target = a.in_reply_to ? this.store.message(a.in_reply_to)
        : this.store.db.get<MessageRow>("SELECT * FROM messages WHERE conversation_id = ? AND to_id = ? AND kind = 'message' AND status IN ('handed_off','delivered') ORDER BY seq DESC LIMIT 1", c.id, p.id);
      if (!target || target.conversation_id !== c.id || target.to_id !== p.id || target.replied_by || !this.postedTo(target, p.id)) {
        return fail('duplicate_reply', { conversation_id: c.id, hint: 'you already replied to that message; wait for the next delivery' });
      }
    } else if (a.in_reply_to) {
      const r = this.store.message(a.in_reply_to);
      if (!r || r.conversation_id !== c.id) return fail('invalid_message', { hint: 'in_reply_to is not a message in this conversation' });
    }
    const now = this.clock.now();
    // turn_count counts consumed turns (a failed delivery refunds one); turn numbers are labels and never reused
    const { turn: count, reachesLimit } = nextTurn(c);
    const turn = this.maxTurn(c.id) + 1;
    const m: MessageRow = {
      id: ulid(now), conversation_id: c.id, seq: 0, turn, from_id: p.id, to_id: peerId, kind: 'message', body, in_reply_to: a.in_reply_to ?? target?.id ?? null,
      reply_expected: a.reply_expected === false ? 0 : 1, notice_code: null, notice_severity: null, status: 'accepted', reason: null, replied_by: null, created_at: now,
    };
    this.store.tx(() => {
      m.seq = this.store.nextSeq(c.id);
      this.store.insertMessage(m);
      this.store.updateConversation(c.id, { turn_count: count, updated_at: now });
      if (target && p.agent === 'grok') this.store.updateMessage(target.id, { replied_by: m.id });
    });
    if (p.agent === 'grok') this.clearGrokAwaiting(c.id, p.id);
    const conv = this.store.conversation(c.id)!;
    if (conv.waiting_on === p.id) this.clearWaiting(conv);
    if (m.reply_expected) this.setWaiting(this.store.conversation(c.id)!, peerId);
    this.event('info', 'message_accepted', { turn, count, seq: m.seq, reaches_limit: reachesLimit }, p.id, c.id);
    const res = await this.deliverMessage(this.store.conversation(c.id)!, m, true);
    const out: ToolResult = { ...res, conversation_id: c.id, message_id: m.id };
    if (dedupKey) this.dedup.set(dedupKey, { at: now, peerSeq, result: out });
    return out;
  }

  /** Enqueue a message delivery (merging into a pending Grok delivery, §6.5) and wait for its first outcome. */
  private async deliverMessage(c: ConversationRow, m: MessageRow, wait: boolean): Promise<ToolResult> {
    if (m.to_id === null) return this.deliverGroupMessage(c, m, wait);
    const to = this.store.participant(m.to_id)!; const from = this.store.participant(m.from_id)!;
    const om: OutboundMessage = { message_id: m.id, seq: m.seq, ...(m.turn !== null ? { turn: m.turn } : {}), from_address: address(from), body: m.body, ...(m.in_reply_to ? { in_reply_to: m.in_reply_to } : {}), created_at: new Date(m.created_at).toISOString() };
    const d = this.enqueueFor(to, c, { messages: [om], notices: this.takeRideAlong(c.id, to.id), reply_to: m.reply_expected ? m.id : null }, [m.id]);
    if (!wait) { void this.pipeline.kick(to.id); return { status: 'queued' }; }
    this.syncWaits.add(d.id);
    let row: DeliveryRow | undefined;
    try {
      const p = this.pipeline.waitFor(d.id, this.deliveryWaitMs);
      void this.pipeline.kick(to.id);
      row = await p;
    } finally { this.syncWaits.delete(d.id); }
    if (!row) return { status: 'queued', hint: 'the delivery was withdrawn (the conversation ended)' };
    return this.statusOf(row, to);
  }

  private statusOf(row: DeliveryRow, to: ParticipantRow): ToolResult {
    switch (row.state) {
      case 'handed_off': case 'delivered': return { status: row.state };
      case 'failed': return { status: 'failed', reason: row.reason ?? 'host_refused', ...(row.hint ? { hint: row.hint } : {}) };
      case 'expired': return { status: 'expired', reason: 'queue_expired' };
      case 'accepted': return { status: 'queued', hint: 'delivery in progress' };
      default:
        if (row.hold === 'unreachable') return { status: 'queued', reason: 'recipient_unreachable' };
        if (row.hold === 'closed') return { status: 'queued', hint: `${address(to)} is closed; it will be delivered when it reopens (agentbridge open ${address(to)})` };
        if (row.hold === 'unknown_mode') return { status: 'queued', hint: N.unknownModeHint(address(to)) };
        if (row.hold === 'host') return { status: 'queued', hint: N.heldUntilTypedHint(address(to)) };
        if (row.hold === 'serialized') return { status: 'queued', hint: 'held until the peer replies to the previous delivery' };
        if (row.hold === 'cap') return { status: 'queued', hint: 'held: hourly delivery cap for this bot reached' };
        if (row.hold === 'loop_guard' && row.conversation_id) { const c = this.store.conversation(row.conversation_id); return { status: 'queued', hint: c ? this.loopGuardHintFor(c) : N.loopGuardHint('the initiator') }; }
        return { status: 'queued', ...(row.reason ? { reason: row.reason } : {}) };
    }
  }

  private enqueueFor(to: ParticipantRow, c: ConversationRow | null, part: { messages: OutboundMessage[]; notices: OutboundNotice[]; reply_to: string | null }, messageIds: string[], o: { noMerge?: boolean } = {}): DeliveryRow {
    const now = this.clock.now();
    // a message the loop guard holds never merges with one it doesn't, either way (§6.7)
    if (to.agent === 'grok' && c && !o.noMerge) {
      // merge into a waiting delivery (§6.5), but never beyond GROK_MERGE_MAX_MESSAGES: a long hold must not grow one delivery
      // without bound (packing degrades to stubs; past the cap a new delivery queues behind it instead)
      const target = this.store.pendingDeliveries(to.id).find((d) => d.conversation_id === c.id && d.attempts === 0 && d.hold !== 'retry' && d.hold !== 'loop_guard' && !this.inviteDeliveries.has(d.id) && !this.pipeline.isInFlight(d.id)
        && (JSON.parse(d.item) as OutboundItem).messages.length + part.messages.length <= GROK_MERGE_MAX_MESSAGES
        && (JSON.parse(d.item) as OutboundItem).notices.length + part.notices.length <= GROK_MERGE_MAX_NOTICES);
      if (target) {
        const item = JSON.parse(target.item) as OutboundItem;
        item.messages.push(...part.messages); item.notices.push(...part.notices);
        if (part.reply_to) item.reply_to = part.reply_to;
        item.conversation = this.header(this.store.conversation(c.id)!, to.id);
        const ids = [...(JSON.parse(target.message_ids) as string[]), ...messageIds];
        this.store.updateDelivery(target.id, { item: JSON.stringify(item), message_ids: JSON.stringify(ids), updated_at: now });
        return this.store.delivery(target.id)!;
      }
    }
    return this.pipeline.enqueue({
      participant_id: to.id, conversation_id: c?.id ?? null, message_ids: messageIds,
      item: { ...(c ? { conversation: this.header(c, to.id) } : {}), ...part }, expires_at: now + this.policyOrDefault().queue.expiry_ms,
    });
  }

  /** Header turn/limit shift by refunded turns, so they match the (never reused) message turn numbers. */
  private header(c: ConversationRow, forId: string): NonNullable<OutboundItem['conversation']> {
    if (isGroup(c)) {
      // a group: the members who joined (initiator first); "peer" is the initiator, or for the initiator the first other member
      const joined = this.joinedMembers(c);
      const peer = forId === c.initiator_id ? joined.find((x) => x.id !== forId) ?? joined[0] : joined.find((x) => x.id === c.initiator_id) ?? this.store.participant(c.initiator_id);
      const r = this.refunds(c.id);
      return { id: c.id, topic: c.topic, peer_address: peer ? address(peer) : 'unknown:unknown', turn: c.turn_count + r, turn_limit: c.turn_limit + r, state: c.state, members: joined.map(address) };
    }
    const peer = this.store.participant(c.initiator_id === forId ? c.invitee_id : c.initiator_id);
    const r = this.refunds(c.id);
    return { id: c.id, topic: c.topic, peer_address: peer ? address(peer) : 'unknown:unknown', turn: c.turn_count + r, turn_limit: c.turn_limit + r, state: c.state };
  }
  private maxTurn(convId: string): number {
    return this.store.db.get<{ t: number | null }>("SELECT max(turn) AS t FROM messages WHERE conversation_id = ? AND kind = 'message'", convId)?.t ?? 0;
  }
  /** Turns given back after permanently failed or expired deliveries (§6.5). */
  private refunds(convId: string): number {
    return this.store.db.get<{ n: number }>("SELECT count(*) AS n FROM messages WHERE conversation_id = ? AND kind = 'message' AND turn IS NOT NULL AND status IN ('failed','expired')", convId)?.n ?? 0;
  }

  private extend(p: ParticipantRow, caller: Caller, conversationId: string, add: number): ToolResult {
    if (!isLocal(p)) return fail('invalid_message', { hint: 'only local participants can extend a conversation' });
    const c = this.store.conversation(conversationId);
    if (!c) return fail('unknown_conversation');
    if (isGroup(c) ? this.store.member(c.id, p.id)?.state !== 'joined' : c.initiator_id !== p.id && c.invitee_id !== p.id) return fail('not_participant');
    const chk = checkExtend(c, add);
    if (!chk.ok) return fail(chk.reason, { conversation_id: c.id, ...(chk.hint ? { hint: chk.hint } : {}) });
    // a group's extend names every other member who joined (one confirm raises the limit for all of them)
    const peerLabel = isGroup(c) ? this.peerLabel(this.joinedMembers(c).filter((x) => x.id !== p.id)) : address(this.store.participant(c.initiator_id === p.id ? c.invitee_id : c.initiator_id)!);
    const appr = this.approvals.issue({ kind: 'extend', participant_id: p.id, epoch: caller.epoch, peer: peerLabel, topic: c.topic, turn_limit: chk.newLimit, context: { kind: 'extend', conversation_id: c.id, new_limit: chk.newLimit } });
    this.event('info', 'approval_issued', { approval_id: appr.facts.approval_id, kind: 'extend', conversation_id: c.id }, p.id, c.id);
    return this.approvalResult(p, appr, c.id);
  }

  private endByParticipant(p: ParticipantRow, conversationId: string): ToolResult {
    const c = this.store.conversation(conversationId);
    if (!c) return fail('unknown_conversation');
    if (isGroup(c) && c.initiator_id !== p.id) {
      // a member's end means it leaves (or, while invited, declines); the last member leaving ends the group
      const m = this.store.member(c.id, p.id);
      if (!m || m.state === 'declined') return fail('not_participant');
      if (c.state === 'ended' || m.state === 'left') return fail('conversation_ended', { conversation_id: c.id });
      if (m.state === 'invited') { this.memberDeclined(c, p.id, 'declined'); return { status: 'declined', conversation_id: c.id }; }
      const ended = this.memberLeave(c, p.id, 'left');
      return { status: 'delivered', conversation_id: c.id, data: ended ? { left: true, ended: true, summary: ended.text } : { left: true } };
    }
    if (c.initiator_id !== p.id && c.invitee_id !== p.id) return fail('not_participant');
    if (c.state === 'ended') return fail('conversation_ended', { conversation_id: c.id });
    const summary = this.endConversation(c, 'ended_by_participant', p.id);
    return { status: 'delivered', conversation_id: c.id, ...(summary ? { data: { summary: summary.text } } : {}) };
  }

  private transcript(p: ParticipantRow, conversationId: string, beforeSeq?: number, limit?: number, budget?: number): ToolResult {
    const c = this.store.conversation(conversationId);
    if (!c) return fail('unknown_conversation');
    if (!this.canRead(c, p.id)) return fail('not_participant');
    return { status: 'delivered', conversation_id: c.id, data: this.transcriptPage(c, p.id, beforeSeq, limit, budget) };
  }

  /** Own conversations; with a size budget (relay), the newest that fit, with a hint when older ones were left out. */
  private listConversations(p: ParticipantRow, budget?: number): ToolResult {
    const all = this.store.conversationsOf(p.id).filter((c) => !isGroup(c) || this.canRead(c, p.id)).map((c) => this.summary(c, p.id));
    if (budget === undefined) return { status: 'delivered', data: all };
    const room = budget - RESULT_ENVELOPE_BYTES; const out: ConversationSummary[] = []; let used = 2;
    for (let i = all.length - 1; i >= 0; i--) {
      const n = Buffer.byteLength(JSON.stringify(all[i]), 'utf8') + 1;
      if (used + n > room) break;
      used += n; out.unshift(all[i]!);
    }
    return { status: 'delivered', data: out, ...(out.length < all.length ? { hint: `showing the ${out.length} most recent of ${all.length} conversations` } : {}) };
  }

  /** A transcript page, newest last, trimmed to fit `budget` bytes (default: an IPC frame); older messages via before_seq. */
  transcriptPage(c: ConversationRow, viewerId: string | null, beforeSeq?: number, limit?: number, budgetBytes?: number): { conversation: ConversationSummary | null; messages: unknown[]; next_before_seq: number | null } {
    const names = new Map(this.store.participants().map((x) => [x.id, address(x)]));
    // a member who left reads only what it sent or was delivered while it was in the group
    const left = !!viewerId && isGroup(c) && this.store.member(c.id, viewerId)?.state === 'left';
    const reached = left ? new Set(this.store.deliveriesOf(c.id).filter((d) => d.participant_id === viewerId).flatMap((d) => JSON.parse(d.message_ids) as string[])) : null;
    let msgs = this.store.messages(c.id, { ...(beforeSeq !== undefined ? { beforeSeq } : {}), limit: limit ?? 50, kinds: ['message'] })
      .filter((m) => c.state !== 'pending' || viewerId === null || m.from_id === viewerId)
      .filter((m) => !reached || m.from_id === viewerId || reached.has(m.id))
      // L3: a message the loop guard holds reaches no member until the initiator writes; its sender (and the owner) see it
      .filter((m) => viewerId === null || m.from_id === viewerId || !this.loopHeld(c, m))
      // a Grok viewer never sees inbound messages it has not been sent yet (held, serialized, capped)
      .filter((m) => viewerId === null || m.from_id === viewerId || (m.to_id !== null && m.to_id !== viewerId) || this.store.participant(viewerId)?.agent !== 'grok' || this.postedTo(m, viewerId));
    const view = (m: MessageRow): Record<string, unknown> => ({ message_id: m.id, seq: m.seq, turn: m.turn, from: names.get(m.from_id) ?? 'unknown', body: m.body, status: m.status, ...(m.in_reply_to ? { in_reply_to: m.in_reply_to } : {}), created_at: new Date(m.created_at).toISOString() });
    const budget = (budgetBytes ?? IPC_RESULT_BYTES) - RESULT_ENVELOPE_BYTES; let used = 0; const out: Record<string, unknown>[] = [];
    for (let i = msgs.length - 1; i >= 0; i--) {
      const v = view(msgs[i]!); const n = Buffer.byteLength(JSON.stringify(v), 'utf8');
      if (out.length > 0 && used + n > budget) break;
      used += n; out.unshift(v);
    }
    msgs = msgs.slice(msgs.length - out.length);
    const first = msgs[0];
    const more = first ? this.store.messages(c.id, { beforeSeq: first.seq, limit: 1, kinds: ['message'] }).length > 0 : false;
    return { conversation: viewerId ? this.summary(c, viewerId) : null, messages: out, next_before_seq: more && first ? first.seq : null };
  }

  /**
   * Grok-only `bridge_get_messages` (§12.3): full text of messages after `after_seq`; by default those of the latest
   * delivery to this bot that carried messages. Only messages the bot sent or that reached it (handed off / delivered)
   * are shown, so held (serialized) messages arrive with their own delivery. Paged by size: `next_after_seq` is set
   * when more remain.
   */
  private getMessages(p: ParticipantRow, raw: unknown, budgetBytes?: number): ToolResult {
    const parsed = zGetMessages.safeParse(raw);
    if (!parsed.success) return fail('invalid_message', { hint: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 300) });
    const c = this.store.conversation(parsed.data.conversation_id);
    if (!c) return fail('unknown_conversation');
    if (!this.canRead(c, p.id)) return fail('not_participant');
    let after = parsed.data.after_seq;
    if (after === undefined) {
      // the latest delivery = the handed-off delivery to this bot carrying the newest message (seq is the total order)
      let latest: number[] | null = null;
      for (const d of this.store.deliveriesOf(c.id)) {
        if (d.participant_id !== p.id || (d.state !== 'handed_off' && d.state !== 'delivered')) continue;
        const seqs = (JSON.parse(d.message_ids) as string[]).map((id) => this.store.message(id)?.seq).filter((x): x is number => x !== undefined);
        if (seqs.length && (!latest || Math.max(...seqs) > Math.max(...latest))) latest = seqs;
      }
      if (!latest) return { status: 'delivered', conversation_id: c.id, data: { messages: [], next_after_seq: null }, hint: 'no messages have been delivered to you in this conversation yet' };
      after = Math.min(...latest) - 1;
    }
    const names = new Map(this.store.participants().map((x) => [x.id, address(x)]));
    const visible = this.store.messages(c.id, { afterSeq: after, kinds: ['message'] })
      .filter((m) => m.from_id === p.id ? !['failed', 'expired'].includes(m.status) : this.postedTo(m, p.id));
    const budget = (budgetBytes ?? IPC_RESULT_BYTES) - RESULT_ENVELOPE_BYTES;
    const out: Array<Record<string, unknown>> = []; let used = 0;
    for (const m of visible) {
      const v = { message_id: m.id, seq: m.seq, ...(m.turn !== null ? { turn: m.turn } : {}), from: names.get(m.from_id) ?? 'unknown', body: m.body, ...(m.in_reply_to ? { in_reply_to: m.in_reply_to } : {}), created_at: new Date(m.created_at).toISOString() };
      const n = Buffer.byteLength(JSON.stringify(v), 'utf8') + 1;
      if (out.length > 0 && used + n > budget) break; // always at least one (bodies are <= 32 KB)
      used += n; out.push(v);
    }
    const more = out.length < visible.length;
    return { status: 'delivered', conversation_id: c.id, data: { messages: out, next_after_seq: more ? (out.at(-1)!['seq'] as number) : null } };
  }

  /**
   * Has this message been sent to the (Grok) recipient? Handed off / delivered, or carried by a delivery that was POSTed at
   * least once (an ambiguous network error may still have started a run). Messages still held are not.
   */
  private postedTo(m: MessageRow, recipientId: string): boolean {
    if (m.to_id === null) {
      // group message: per recipient, from that recipient's own delivery
      if (m.from_id === recipientId) return false;
      return this.store.deliveriesOf(m.conversation_id).some((d) => d.participant_id === recipientId && (d.state === 'handed_off' || d.state === 'delivered' || (d.attempts >= 1 && !FINAL_FAILED.has(d.state))) && (JSON.parse(d.message_ids) as string[]).includes(m.id));
    }
    if (m.to_id !== recipientId || m.status === 'failed' || m.status === 'expired') return false;
    if (m.status === 'handed_off' || m.status === 'delivered') return true;
    return this.store.deliveriesOf(m.conversation_id).some((d) => d.participant_id === recipientId && d.attempts >= 1 && (JSON.parse(d.message_ids) as string[]).includes(m.id));
  }

  summary(c: ConversationRow, forId: string): ConversationSummary {
    const group = isGroup(c);
    const peer = group ? (() => { const h = this.header(c, forId); return h.peer_address; })() : (() => { const x = this.store.participant(c.initiator_id === forId ? c.invitee_id : c.initiator_id); return x ? address(x) : 'fake:unknown'; })();
    return zConversationSummary.parse({
      id: c.id, peer, topic: c.topic, state: c.state, ...(c.end_reason ? { end_reason: c.end_reason } : {}),
      turn_count: c.turn_count, turn_limit: c.turn_limit, origin: c.origin, initiator: c.initiator_id === forId,
      ...(group ? { members: this.store.members(c.id).filter((m) => m.state === 'joined' || m.state === 'left').map((m) => this.store.participant(m.participant_id)).filter((x): x is ParticipantRow => !!x).map(address) } : {}),
      ...(c.waiting_on ? { waiting_on: c.waiting_on === forId ? 'me' : 'peer' } : {}), ...(c.queued ? { queued: true } : {}),
      created_at: new Date(c.created_at).toISOString(), updated_at: new Date(c.updated_at).toISOString(),
    });
  }

  // =====================================================================================================
  // group conversations (§6.7, §7.4 E): one conversation, up to group_max_agents members, every message to every member
  // =====================================================================================================

  /** Is this participant part of the conversation? Two agents: initiator or invitee. A group: any member row. */
  private partOf(c: ConversationRow, pid: string): boolean {
    return isGroup(c) ? !!this.store.member(c.id, pid) : c.initiator_id === pid || c.invitee_id === pid;
  }
  /** May it read the conversation? A group member who declined may not; one who left reads up to when it left. */
  private canRead(c: ConversationRow, pid: string): boolean {
    if (!isGroup(c)) return c.initiator_id === pid || c.invitee_id === pid;
    const m = this.store.member(c.id, pid);
    return !!m && m.state !== 'declined';
  }
  /** Members who joined and haven't left, the initiator first. */
  private joinedMembers(c: ConversationRow): ParticipantRow[] {
    return this.store.members(c.id).filter((m) => m.state === 'joined').map((m) => this.store.participant(m.participant_id)).filter((x): x is ParticipantRow => !!x);
  }
  /** Members as an approval names them (N4): sorted full addresses, or `<agent>:<short id>` past what Codex shows. */
  private peerLabel(members: readonly ParticipantRow[], lead?: ParticipantRow): string {
    const f = (x: ParticipantRow): { full: string; short: string } => ({ full: address(x), short: `${x.agent}:${shortId(x.id)}` });
    return groupPeerLabel([...members].sort(byAddress).map(f), lead ? f(lead) : undefined);
  }
  private groupInviteApproval(convId: string, pid: string): Approval | undefined {
    return this.approvals.find((a) => a.context.kind === 'accept' && a.context.conversation_id === convId && a.participant_id === pid);
  }

  /**
   * A group start (§7.4 E). From a local session: one `start` approval for the group, unless an allow rule covers every
   * member. From a Grok bot over the relay (§7.4 F): no start approval (the relay allocated the id); every local member
   * accepts in its own prompt, as when a Grok bot starts a two-agent conversation.
   */
  private async startGroup(p: ParticipantRow, caller: Caller, a: z.infer<(typeof toolParams)['tool.bridge_start_conversation']> & { peers: string[] }, opts: CallOptions, key: string | null): Promise<ToolResult> {
    const pol = this.policyOrDefault();
    const local = isLocal(p); const origin: Origin = local ? 'local' : 'relay';
    const max = pol.limits.group_max_agents;
    if (a.peers.length + 1 > max) return fail('invalid_message', { hint: `a group conversation has at most ${max} agents, you included` });
    const to: ParticipantRow[] = [];
    for (const addr of a.peers) {
      const res = resolveAddress(this.participantView(), addr, { local, excludeId: p.id });
      if (!res.ok) return fail(res.reason, { hint: `peers: ${addr}`, ...(res.candidates ? { candidates: res.candidates } : {}) });
      if (to.some((x) => x.id === res.id)) return fail('invalid_message', { hint: `peers: ${addr} is listed twice` });
      const m = this.store.participant(res.id)!;
      if (!local && m.agent === 'grok') return fail('not_allowed', { hint: 'Grok bots cannot start conversations with each other' });
      to.push(m);
    }
    to.sort(byAddress);
    const topic = this.escapeOwnNonce(p, sanitizeLabel(a.topic, LIMITS.topicChars));
    if (!topic) return fail('invalid_message', { hint: 'topic is empty after sanitising' });
    const turnLimit = resolveTurnLimit(a.turn_limit, pol.limits.turns);
    if (turnLimit === null) return fail('invalid_message', { hint: `turn_limit must be 1..${LIMITS.turnLimitMax}` });
    if (a.continues) {
      const old = this.store.conversation(a.continues);
      if (!old) return fail('unknown_conversation');
      if (!this.partOf(old, p.id)) return fail('not_participant');
      if (old.state !== 'ended') return fail('invalid_message', { hint: 'continues must name an ended conversation' });
    }
    if (opts.conversation_id && this.store.conversation(opts.conversation_id)) return fail('invalid_message', { hint: 'duplicate conversation id' });
    const checked = this.checkGroupMembers(p, to, origin);
    if (checked.fail) {
      // a Grok call may have waited at the relay: tell the bot in a notice too, as for a two-agent start
      if (!local && checked.fail.reason === 'rate_limited') this.notify(p.id, null, N.refusedNotice('rate_limited', this.peerLabel(to), checked.fail.hint ?? ''));
      return checked.fail;
    }
    const ctx: StartContext = { kind: 'start', recipient_id: to[0]!.id, member_ids: to.map((x) => x.id), topic, first_message: this.escapeOwnNonce(p, sanitizeBody(a.first_message)), turn_limit: turnLimit, continues: a.continues ?? null, ...(key ? { idempotency: { epoch: caller.epoch, key } } : {}) };
    if (local && !checked.auto) {
      const peer = this.peerLabel(to);
      const appr = this.approvals.issue({ kind: 'start', participant_id: p.id, epoch: caller.epoch, peer, topic, turn_limit: turnLimit, context: ctx });
      this.event('info', 'approval_issued', { approval_id: appr.facts.approval_id, kind: 'start', peer, group: true }, p.id);
      return this.approvalResult(p, appr);
    }
    return this.createGroupConversation(p, to, ctx, checked.auto ? 'allow_rule' : null, origin, opts.conversation_id);
  }

  /**
   * Policy for every pair initiator → member (§7.5): a deny on any refuses the group; it skips approvals only when an
   * allow rule matches every member (for a relay origin, only where §7.5 lets auto mode apply). Invite limits and
   * modes per member.
   */
  private checkGroupMembers(p: ParticipantRow, to: readonly ParticipantRow[], origin: Origin): { fail?: ToolResult; auto: boolean } {
    const pol = this.policyOrDefault();
    let auto = true;
    for (const m of to) {
      if (m.state === 'gone') return { fail: fail('recipient_gone', { hint: address(m) }), auto };
      const d = this.allowDecision(p, m, origin);
      if (d.kind === 'deny') { this.event('info', 'not_allowed', { rule: d.rule.text }, p.id); return { fail: fail('not_allowed', { hint: `not allowed with ${address(m)}` }), auto }; }
      if (d.kind !== 'auto') auto = false;
      const lim = this.inviteLimits(p, m);
      if (!lim.ok) { this.event('info', 'rate_limited', { hint: lim.hint }, p.id); return { fail: fail('rate_limited', { hint: `${address(m)}: ${lim.hint}` }), auto }; }
      if (isLocal(m)) { const rm = recipientMode(m.permission_mode, pol.delivery.allow_bypass_sessions); if (!rm.ok && rm.reason) return { fail: fail(rm.reason, { hint: address(m) }), auto }; }
    }
    return { auto };
  }

  private async applyGroupStart(a: Approval, ctx: StartContext, via: ApprovalVia): Promise<ToolResult> {
    const from = this.store.participant(a.participant_id);
    const to = (ctx.member_ids ?? []).map((id) => this.store.participant(id));
    if (!from || to.some((x) => !x)) return fail('recipient_gone');
    const checked = this.checkGroupMembers(from, to as ParticipantRow[], 'local');
    if (checked.fail) return checked.fail;
    return this.createGroupConversation(from, to as ParticipantRow[], ctx, via, 'local');
  }

  /**
   * The group enters `pending`; Grok members join at once (§7.4 A3), local members get an accept invitation each.
   * `via` is how the initiator's side was approved: null for a Grok initiator without an allow rule (§7.4 F).
   */
  private async createGroupConversation(from: ParticipantRow, to: readonly ParticipantRow[], ctx: StartContext, via: ApprovalVia | null, origin: Origin, id?: string): Promise<ToolResult> {
    const now = this.clock.now(); const auto = via === 'allow_rule';
    const c: ConversationRow = {
      id: id ?? ulid(now), initiator_id: from.id, invitee_id: to[0]!.id, topic: ctx.topic, state: 'pending', end_reason: null, turn_count: 0, turn_limit: ctx.turn_limit,
      effective_mode: auto ? 'auto' : 'per_conversation', origin, continues: ctx.continues, first_message_id: null, invite_issued_at: null,
      waiting_on: null, waiting_since: null, waiting_notified: 0, grok_hint_sent: 0, queued: 0, created_at: now, updated_at: now, ended_at: null, is_group: 1,
    };
    const first: MessageRow = {
      id: ulid(now), conversation_id: c.id, seq: 1, turn: 1, from_id: from.id, to_id: null, kind: 'message', body: ctx.first_message, in_reply_to: null,
      reply_expected: 1, notice_code: null, notice_severity: null, status: 'accepted', reason: null, replied_by: null, created_at: now,
    };
    c.first_message_id = first.id;
    this.store.tx(() => {
      this.store.insertConversation(c); this.store.insertMessage(first);
      this.store.insertMember({ conversation_id: c.id, participant_id: from.id, role: 'initiator', state: 'joined', approved_via: via, joined_at: now, left_at: null });
      for (const m of to) {
        const joins = m.agent === 'grok' || auto;
        this.store.insertMember({ conversation_id: c.id, participant_id: m.id, role: 'member', state: joins ? 'joined' : 'invited', approved_via: m.agent === 'grok' ? 'bot' : auto ? 'allow_rule' : null, joined_at: joins ? now : null, left_at: null });
      }
    });
    this.event('info', 'conversation_created', { origin, auto, group: true, peer: this.peerLabel(to) }, from.id, c.id);
    if (auto) this.event('info', 'conversation_approved', { kind: 'start', via: 'allow_rule' satisfies ApprovalVia }, from.id, c.id);
    for (const m of to) {
      if (m.agent === 'grok') this.event('info', 'conversation_approved', { kind: 'accept', via: 'bot' satisfies ApprovalVia }, m.id, c.id);
      else if (auto) this.event('info', 'conversation_approved', { kind: 'accept', via: 'allow_rule' satisfies ApprovalVia }, m.id, c.id);
    }
    const started = await this.startGroupIfReady(this.store.conversation(c.id)!, true);
    if (started) return started;
    for (const m of to) this.tryIssueGroupInvite(this.store.conversation(c.id)!, m);
    const closed = to.filter((m) => this.store.member(c.id, m.id)?.state === 'invited' && !this.groupInviteApproval(c.id, m.id)).map(address);
    if (closed.length && origin === 'relay') await this.popupOncePer(`approval_needed:${c.id}`, 'agentbridge: invitation queued', `${closed.join(', ')} ${closed.length === 1 ? 'is' : 'are'} closed. Reopen ${closed.length === 1 ? 'it' : 'them'} to see the group invitation from ${address(from)}.`);
    return { status: 'awaiting_local_approval', conversation_id: c.id, hint: `the group starts when every invited member has answered${closed.length ? `; ${closed.join(', ')} ${closed.length === 1 ? 'is' : 'are'} closed, and the invitation waits until ${closed.length === 1 ? 'it opens' : 'they open'}` : ''}` };
  }

  /** One local member's accept invitation, when its session is live and its mode known (as tryIssueInvite for two agents). */
  private tryIssueGroupInvite(c0: ConversationRow, to0: ParticipantRow): 'issued' | 'held' | 'refused' {
    const c = this.store.conversation(c0.id); const to = this.store.participant(to0.id);
    if (!c || !to || c.state !== 'pending' || !isLocal(to)) return 'held';
    if (this.store.member(c.id, to.id)?.state !== 'invited' || this.groupInviteApproval(c.id, to.id)) return 'held';
    if (!this.policyOk()) return 'held';
    if (to.inbound !== 'accept' || to.state !== 'live' || (isHost(to.agent) && !this.links.has(to.id))) { this.store.updateConversation(c.id, { queued: 1 }); return 'held'; }
    const pol = this.policyOrDefault();
    const rm = recipientMode(to.permission_mode, pol.delivery.allow_bypass_sessions);
    if (rm.hold) return 'held';
    if (!rm.ok) {
      this.memberDeclined(c, to.id, 'unsafe');
      void this.popup('unsafe', 'agentbridge refused a conversation', `${address(to)} runs in bypassPermissions mode and cannot accept conversations.`);
      return 'refused';
    }
    const from = this.store.participant(c.initiator_id)!;
    const others = this.store.members(c.id).filter((m) => m.role === 'member' && m.participant_id !== to.id && (m.state === 'invited' || m.state === 'joined'))
      .map((m) => this.store.participant(m.participant_id)).filter((x): x is ParticipantRow => !!x).sort(byAddress);
    const peer = this.peerLabel(others, from);
    const appr = this.approvals.issue({ kind: 'accept', participant_id: to.id, epoch: this.epochOf(to.id), peer, topic: c.topic, turn_limit: c.turn_limit, context: { kind: 'accept', conversation_id: c.id }, startTimer: false });
    this.event('info', 'approval_issued', { approval_id: appr.facts.approval_id, kind: 'accept', peer, conversation_id: c.id }, to.id, c.id);
    const now = this.clock.now();
    this.store.updateConversation(c.id, { invite_issued_at: c.invite_issued_at ?? now, queued: 0, updated_at: now });
    const notice = N.inviteNotice({ facts: appr.facts, conversationId: c.id, autoModeWarning: to.permission_mode === 'auto', dontAsk: !canConfirm(to.permission_mode), hub: this.antigravityHub(to), codex: to.agent === 'codex', menuBar: this.leftToPanel(appr.facts.approval_id), group: { inviter: address(from), others: others.map(address), ...(c.origin === 'relay' ? { remotePauseAfter: pol.limits.group_pause_after } : {}) } });
    const d = this.pipeline.enqueue({
      participant_id: to.id, conversation_id: c.id, message_ids: [],
      item: { conversation: this.header(this.store.conversation(c.id)!, to.id), messages: [], notices: [notice], reply_to: null },
      expires_at: now + pol.queue.expiry_ms,
    });
    this.inviteDeliveries.set(d.id, appr.facts.approval_id);
    void this.pipeline.kick(to.id);
    return 'issued';
  }

  private async groupMemberAccepted(c: ConversationRow, pid: string, via: ApprovalVia): Promise<ToolResult> {
    this.store.updateMember(c.id, pid, { state: 'joined', approved_via: via, joined_at: this.clock.now() });
    this.event('info', 'member_joined', {}, pid, c.id);
    const started = await this.startGroupIfReady(this.store.conversation(c.id)!, true);
    // answered outside the session, and others still have to: it would hear nothing until the group starts
    if (!started && via !== 'prompt' && this.store.conversation(c.id)?.state === 'pending') this.notify(pid, c, N.acceptedOutsideNotice(address(this.store.participant(c.initiator_id)!), true));
    return started ?? { status: 'awaiting_local_approval', conversation_id: c.id, hint: 'you joined; the group starts when every invited member has answered' };
  }

  /** An invited member does not join (declined, its invitation expired, or its mode is unsafe). */
  private memberDeclined(c: ConversationRow, pid: string, why: 'declined' | 'expired' | 'unsafe'): void {
    const m = this.store.member(c.id, pid);
    if (!m || m.state !== 'invited') return;
    this.store.updateMember(c.id, pid, { state: 'declined' });
    const a = this.groupInviteApproval(c.id, pid);
    if (a) { this.approvals.resolve(a.facts.approval_id, 'cancelled'); this.event('info', 'approval_resolved', { approval_id: a.facts.approval_id, state: 'cancelled', why }, pid, c.id); }
    for (const d of this.store.deliveriesOf(c.id)) {
      if (d.participant_id !== pid || !['accepted', 'queued', 'held_by_host'].includes(d.state) || this.pipeline.isInFlight(d.id)) continue;
      this.inviteDeliveries.delete(d.id); this.pipeline.drop(d.id);
    }
    this.event('info', 'member_declined', { why }, pid, c.id);
    void this.startGroupIfReady(this.store.conversation(c.id)!, false);
  }

  /**
   * AP4: once no member is still invited, the group starts with whoever joined (the initiator hears who didn't), or
   * ends when nobody did. Returns the first message's delivery result when it started.
   */
  private async startGroupIfReady(c0: ConversationRow, wait: boolean): Promise<ToolResult | null> {
    const c = this.store.conversation(c0.id);
    if (!c || c.state !== 'pending') return null;
    const ms = this.store.members(c.id).filter((m) => m.role === 'member');
    if (ms.some((m) => m.state === 'invited')) return null;
    const name = (m: MemberRow): string => { const x = this.store.participant(m.participant_id); return x ? address(x) : 'unknown:unknown'; };
    const joined = ms.filter((m) => m.state === 'joined'); const declined = ms.filter((m) => m.state !== 'joined');
    if (!joined.length) { this.endConversation(c, 'declined', null, { initiatorNotice: N.groupDeclinedNotice(declined.map(name)) }); return null; }
    const init = this.store.participant(c.initiator_id)!;
    const all = [address(init), ...joined.map(name)];
    for (const m of joined) this.addRideAlong(c.id, m.participant_id, N.groupWelcomeNotice(address(init), all, m.approved_via === 'allow_rule'));
    this.notify(init.id, c, N.groupStartedNotice(joined.map(name), declined.map(name)));
    this.event('info', 'group_started', { joined: joined.length, declined: declined.length }, init.id, c.id);
    return this.activate(c, wait);
  }

  /** A member leaves (its end, or it is gone). The last member leaving ends the group. Returns the end summary if it ended. */
  private memberLeave(c: ConversationRow, pid: string, why: 'left' | 'gone'): OutboundNotice | null {
    const now = this.clock.now();
    this.store.updateMember(c.id, pid, { state: 'left', left_at: now });
    // nothing more reaches it: drop what still waits for it in this conversation
    for (const d of this.store.pendingDeliveries(pid)) if (d.conversation_id === c.id && !this.pipeline.isInFlight(d.id)) this.pipeline.drop(d.id);
    for (const a of this.approvals.all()) if (a.participant_id === pid && a.context.kind !== 'start' && a.context.conversation_id === c.id) { this.approvals.resolve(a.facts.approval_id, 'cancelled'); this.event('info', 'approval_resolved', { approval_id: a.facts.approval_id, state: 'cancelled', why: 'left' }, pid, c.id); }
    this.clearGrokAwaiting(c.id, pid); this.clearGroupWait(c.id, pid);
    this.event('info', 'member_left', { why }, pid, c.id);
    const rest = this.joinedMembers(c);
    if (!rest.some((x) => x.id !== c.initiator_id)) return this.endConversation(c, why === 'gone' ? 'participant_gone' : 'ended_by_participant', pid);
    const who = this.store.participant(pid);
    const conv = this.store.conversation(c.id)!;
    for (const r of rest) this.notify(r.id, conv, N.memberLeftNotice(who ? address(who) : 'a member', why));
    this.endAtLimitIfDone(conv);
    return null;
  }

  /** A participant is gone (`remove`, transcript deleted): a group member leaves; an initiator ends its conversations. */
  private participantGoneFrom(c: ConversationRow, pid: string): void {
    if (!isGroup(c) || c.initiator_id === pid) { this.endConversation(c, 'participant_gone', null); return; }
    const m = this.store.member(c.id, pid);
    if (m?.state === 'joined') this.memberLeave(c, pid, 'gone');
    else if (m?.state === 'invited') this.memberDeclined(c, pid, 'declined');
  }

  private endGroup(ended: ConversationRow, c: ConversationRow, reason: EndReason, by: string | null, wasPending: boolean, shown: ReadonlySet<string>, opts: { initiatorNotice?: OutboundNotice }): OutboundNotice | null {
    const init = this.store.participant(c.initiator_id)!;
    const ms = this.store.members(c.id);
    const name = (pid: string): string => { const x = this.store.participant(pid); return x ? address(x) : 'unknown:unknown'; };
    if (wasPending) {
      for (const m of ms) if (m.state === 'invited') this.store.updateMember(c.id, m.participant_id, { state: 'declined' });
      const invited = ms.filter((m) => m.role === 'member' && m.state !== 'joined').map((m) => name(m.participant_id));
      const n = opts.initiatorNotice ?? (reason === 'invite_expired' || reason === 'approval_expired' ? N.inviteExpiredForInitiator(invited.join(', ')) : reason === 'declined' ? N.groupDeclinedNotice(invited) : null);
      if (n && by !== init.id) this.notify(init.id, ended, n);
      // members who saw the invitation hear that it was withdrawn
      if (by === init.id) for (const pid of shown) this.notify(pid, ended, N.declinedNotice(address(init), 'withdrawn'));
      return null;
    }
    const took = ms.filter((m) => m.state === 'joined' || m.state === 'left');
    const last = took.map((m) => this.store.db.get<MessageRow>("SELECT * FROM messages WHERE conversation_id = ? AND from_id = ? AND kind = 'message' AND status NOT IN ('failed','expired') ORDER BY seq DESC LIMIT 1", c.id, m.participant_id))
      .filter((m): m is MessageRow => !!m).map((m) => ({ from: name(m.from_id), body: m.body }));
    const summary = N.endSummaryNotice({ conversationId: c.id, participants: took.map((m) => name(m.participant_id)), topic: c.topic, turnsUsed: ended.turn_count, turnLimit: c.turn_limit, durationMs: ended.ended_at! - c.created_at, reason, last });
    for (const m of ms) if (m.state === 'joined' && m.participant_id !== by) this.notify(m.participant_id, ended, { ...summary, id: ulid() });
    return summary;
  }

  /** The last turn's message is delivered (a group: to every member still in it), so the conversation ends (§6.5). */
  private endAtLimitIfDone(conv0: ConversationRow, settledIds?: readonly string[]): void {
    const conv = this.store.conversation(conv0.id);
    if (!conv || conv.state !== 'active' || conv.turn_count < conv.turn_limit) return;
    const max = this.maxTurn(conv.id);
    if (!isGroup(conv)) {
      if (settledIds?.some((id) => this.store.message(id)?.turn === max)) this.endConversation(conv, 'turn_limit', null);
      return;
    }
    const last = this.store.db.get<MessageRow>("SELECT * FROM messages WHERE conversation_id = ? AND kind = 'message' AND turn = ?", conv.id, max);
    if (!last || (last.status !== 'handed_off' && last.status !== 'delivered')) return;
    const waiting = this.store.pendingDeliveries().some((d) => d.conversation_id === conv.id && (JSON.parse(d.message_ids) as string[]).includes(last.id));
    if (!waiting) this.endConversation(conv, 'turn_limit', null);
  }

  // ---------- L3 loop guard (§6.7): K messages in a row without the chair pause the group ----------

  /**
   * Whose message resumes a paused group: the initiator of a group a local session started (R3). A Grok-started
   * group has no chair: a remote agent must not keep a loop going on its own (design §7.3), so nothing an agent sends
   * resumes it; only the user continues it on the Mac (M3, resumeGroup: Touch ID, never an agent tool or relay call).
   */
  private chairOf(c: ConversationRow): string | null { return c.origin === 'relay' ? null : c.initiator_id; }

  /**
   * Where the current count starts: the chair's last message before `beforeSeq`; without a chair, where the user last
   * continued the group (M3, `resumed_seq`), or else the first message.
   */
  private pauseFrom(c: ConversationRow, chair: string | null, beforeSeq = Number.MAX_SAFE_INTEGER): number {
    if (chair === null) {
      if (c.resumed_seq != null && c.resumed_seq < beforeSeq) return c.resumed_seq;
      return this.store.message(c.first_message_id ?? '')?.seq ?? 1;
    }
    return this.store.db.get<{ s: number | null }>("SELECT max(seq) AS s FROM messages WHERE conversation_id = ? AND kind = 'message' AND from_id = ? AND seq < ?", c.id, chair, beforeSeq)?.s ?? 0;
  }

  /** Messages (not failed) counted towards the pause, oldest first: everyone's but the chair's, since the count started. */
  private sinceChair(c: ConversationRow): MessageRow[] {
    const chair = this.chairOf(c);
    return this.store.db.all<MessageRow>("SELECT * FROM messages WHERE conversation_id = ? AND kind = 'message' AND from_id != ? AND seq > ? AND status NOT IN ('failed','expired') ORDER BY seq", c.id, chair ?? '', this.pauseFrom(c, chair));
  }
  /**
   * Is this message held? It is when K or more counted messages came before it, and the chair hasn't written since
   * (its next message resumes the group, R3). Stateless: recomputed from the messages, so a restart keeps the pause.
   * In a Grok-started group every message counts, the Grok initiator's included, and only the user's resume (M3)
   * releases what was held: every message up to `resumed_seq`.
   */
  private loopHeld(c: ConversationRow, m: MessageRow): boolean {
    if (!isGroup(c) || m.kind !== 'message') return false;
    const chair = this.chairOf(c);
    if (m.from_id === chair || m.id === c.first_message_id) return false;
    if (chair === null && c.resumed_seq != null && m.seq <= c.resumed_seq) return false;
    const db = this.store.db;
    if (chair !== null && db.get("SELECT 1 AS x FROM messages WHERE conversation_id = ? AND kind = 'message' AND from_id = ? AND seq > ?", c.id, chair, m.seq)) return false;
    const before = this.pauseFrom(c, chair, m.seq);
    const n = db.get<{ n: number }>("SELECT count(*) AS n FROM messages WHERE conversation_id = ? AND kind = 'message' AND from_id != ? AND seq > ? AND seq < ? AND status NOT IN ('failed','expired')", c.id, chair ?? '', before, m.seq)!.n;
    return n >= this.policyOrDefault().limits.group_pause_after;
  }
  private loopGuardHintFor(c: ConversationRow): string {
    const chair = this.chairOf(c); const p = chair ? this.store.participant(chair) : undefined;
    return N.loopGuardHint(chair === null ? null : p ? address(p) : 'the initiator');
  }

  /** Has this bot already replied to that message? (Groups: anyone may answer, so one message can have many replies.) */
  private repliedBy(messageId: string, pid: string): boolean {
    return !!this.store.db.get("SELECT 1 AS x FROM messages WHERE in_reply_to = ? AND from_id = ? AND kind = 'message' AND status NOT IN ('failed','expired')", messageId, pid);
  }

  /** T3: every member may send; the message goes to every other member who joined. One shared turn limit. */
  private async sendGroup(p: ParticipantRow, c: ConversationRow, a: z.infer<(typeof toolParams)['tool.bridge_send']>, key: string | null): Promise<ToolResult> {
    const mem = this.store.member(c.id, p.id);
    if (!mem || mem.state === 'declined' || mem.state === 'invited') return fail('not_participant', mem?.state === 'invited' ? { hint: 'accept the invitation first' } : {});
    if (mem.state === 'left') return fail('conversation_ended', { conversation_id: c.id, hint: 'you left this group conversation' });
    const body = this.escapeOwnNonce(p, sanitizeBody(a.body));
    let dedupKey: string | null = null; let peerSeq = 0;
    if (p.agent === 'grok' && !key) {
      peerSeq = this.store.db.get<{ s: number | null }>('SELECT max(seq) AS s FROM messages WHERE conversation_id = ? AND from_id != ?', c.id, p.id)?.s ?? 0;
      dedupKey = `${p.id}|${c.id}|${createHash('sha256').update(body).digest('hex')}`;
      const hit = this.dedup.get(dedupKey);
      if (hit && this.clock.now() - hit.at <= LIMITS.grokDedupWindowMs && hit.peerSeq === peerSeq) return hit.result;
    }
    const can = canSend(c);
    if (!can.ok) return fail(can.reason, { conversation_id: c.id, ...(can.reason === 'invalid_message' ? { hint: 'the group has not started yet' } : {}) });
    let target: MessageRow | undefined;
    if (p.agent === 'grok') {
      // one Grok reply per message it was delivered (§6.5), per bot
      target = a.in_reply_to ? this.store.message(a.in_reply_to)
        : this.store.db.all<MessageRow>("SELECT * FROM messages WHERE conversation_id = ? AND from_id != ? AND kind = 'message' ORDER BY seq DESC LIMIT 20", c.id, p.id).find((m) => this.postedTo(m, p.id));
      if (!target || target.conversation_id !== c.id || target.from_id === p.id || !this.postedTo(target, p.id) || this.repliedBy(target.id, p.id)) {
        return fail('duplicate_reply', { conversation_id: c.id, hint: 'you already replied to that message; wait for the next delivery' });
      }
    } else if (a.in_reply_to) {
      const r = this.store.message(a.in_reply_to);
      if (!r || r.conversation_id !== c.id) return fail('invalid_message', { hint: 'in_reply_to is not a message in this conversation' });
    }
    const K = this.policyOrDefault().limits.group_pause_after;
    const init = this.store.participant(c.initiator_id)!;
    const chair = this.chairOf(c);
    const since = p.id === chair ? [] : this.sinceChair(c);
    const held = since.length >= K;
    if (held) {
      // paused: one held message per member, and the last turn stays free for the chair to resume (or end)
      const until = chair === null ? 'if the user continues the group on their computer' : `when ${address(init)} writes again`;
      if (since.slice(K).some((m) => m.from_id === p.id)) return fail('rate_limited', { conversation_id: c.id, hint: `the group is paused and you already have a message waiting; it is delivered ${until}` });
      if (c.turn_count + 1 >= c.turn_limit) return fail('turn_limit', { conversation_id: c.id, hint: chair === null ? 'the group is paused; its last turn is kept for when the user continues it' : `the group is paused; its last turn is kept for ${address(init)}` });
    }
    const now = this.clock.now();
    const { turn: count, reachesLimit } = nextTurn(c);
    const turn = this.maxTurn(c.id) + 1;
    const m: MessageRow = {
      id: ulid(now), conversation_id: c.id, seq: 0, turn, from_id: p.id, to_id: null, kind: 'message', body, in_reply_to: a.in_reply_to ?? target?.id ?? null,
      reply_expected: a.reply_expected === false ? 0 : 1, notice_code: null, notice_severity: null, status: 'accepted', reason: null, replied_by: null, created_at: now,
    };
    this.store.tx(() => {
      m.seq = this.store.nextSeq(c.id);
      this.store.insertMessage(m);
      this.store.updateConversation(c.id, { turn_count: count, updated_at: now });
    });
    if (p.agent === 'grok') { this.clearGrokAwaiting(c.id, p.id); this.clearGroupWait(c.id, p.id); }
    this.event('info', 'message_accepted', { turn, count, seq: m.seq, reaches_limit: reachesLimit, ...(held ? { held: 'loop_guard' } : {}) }, p.id, c.id);
    if (p.id === chair) void this.pipeline.kick(p.id); // R3: the initiator's message releases what was held for it too
    const res = await this.deliverGroupMessage(this.store.conversation(c.id)!, m, true);
    // the K-th counted message in a row: the group pauses from here
    if (!held && p.id !== chair && since.length + 1 === K) this.groupPaused(this.store.conversation(c.id)!, K);
    const out: ToolResult = { ...res, conversation_id: c.id, message_id: m.id };
    if (dedupKey) this.dedup.set(dedupKey, { at: now, peerSeq, result: out });
    return out;
  }

  /**
   * The group just paused (L3). A local initiator hears it once and asks its user (U2). A Grok-started group has no
   * agent that may resume it: every member hears it, and the user gets a desktop notification that stays listed in
   * `agentbridge status` until seen, and a "Needs you" row with Continue in the menu bar. It stays paused until the user
   * continues it (M3, resumeGroup) or it is ended.
   */
  private groupPaused(c: ConversationRow, k: number): void {
    const init = this.store.participant(c.initiator_id)!;
    const members = this.joinedMembers(c);
    if (this.chairOf(c) !== null) {
      this.notify(init.id, c, N.groupPausedNotice(k, members.filter((x) => x.id !== init.id).map(address)));
    } else {
      for (const x of members) this.notify(x.id, c, N.groupPausedForUserNotice(k, members.map(address)));
      // the menu-bar panel posts its own notification, which opens the dropdown when clicked; this banner is for when it
      // can't (not running, or notifications off for AgentBridge). Either way the popup is kept for the next status.
      const text = `A group ${address(init)} started paused after ${k} messages in a row: ${members.map(address).join(', ')}. Its messages are held. Continue it from AgentBridge in the menu bar (Touch ID) or run: agentbridge resume ${c.id}. To stop it: agentbridge end ${c.id}`;
      if (this.panelNotifies()) this.keepPopup('group_paused', 'agentbridge: group paused', text);
      else void this.popup('group_paused', 'agentbridge: group paused', text);
    }
    this.event('warning', 'group_paused', { after: k, ...(this.chairOf(c) === null ? { by_user_only: true } : {}) }, init.id, c.id);
  }

  /** Messages the loop guard holds in this group right now, oldest first (none when it isn't paused). */
  private loopHeldMessages(c: ConversationRow): MessageRow[] {
    if (!isGroup(c) || c.state !== 'active') return [];
    return this.sinceChair(c).slice(this.policyOrDefault().limits.group_pause_after);
  }

  /**
   * Groups the loop guard has paused, for the status (§6.7): `by_user_only` marks a Grok-started one, which only the
   * user can continue (M3). Metadata only, never message text.
   */
  pausedGroups(): Array<{ conversation_id: string; initiator: string; members: string[]; paused_after: number; held: number; paused_at: string | null; by_user_only: boolean }> {
    const K = this.policyOrDefault().limits.group_pause_after;
    const out: ReturnType<Engine['pausedGroups']> = [];
    for (const c of this.store.conversations('active')) {
      if (!isGroup(c)) continue;
      const since = this.sinceChair(c);
      if (since.length < K) continue;
      const init = this.store.participant(c.initiator_id);
      out.push({
        conversation_id: c.id, initiator: init ? address(init) : '?', members: this.joinedMembers(c).map(address), paused_after: K,
        held: since.length - K, paused_at: new Date(since[K - 1]!.created_at).toISOString(), by_user_only: this.chairOf(c) === null,
      });
    }
    return out;
  }

  /**
   * M3 (§6.7, design §7.3): the user continues a paused Grok-started group, from the AgentBridge menu bar or with
   * `agentbridge resume <id>`. The caller has already run the user-presence check (Touch ID, §9.2): no agent tool and no
   * relay call reaches this. Held messages go out in order, each member's first held delivery carrying a
   * `group_resumed` notice, and the loop guard counts again from here (`resumed_seq`, kept across restarts).
   */
  resumeGroup(id: string, via: Extract<ApprovalVia, 'cli' | 'menu_bar'>): ToolResult {
    if (!this.policyOk()) return fail('policy_tampered');
    const c = this.store.conversation(id);
    if (!c) return fail('unknown_conversation');
    if (c.state === 'ended') return fail('conversation_ended', { conversation_id: id });
    if (!isGroup(c) || c.state !== 'active') return fail('invalid_message', { conversation_id: id, hint: 'only an active group conversation can be continued' });
    const chair = this.chairOf(c);
    if (chair !== null) {
      const p = this.store.participant(chair);
      return fail('not_allowed', { conversation_id: id, hint: `${p ? address(p) : 'its initiator'} started this group: it resumes when its initiator writes again` });
    }
    const K = this.policyOrDefault().limits.group_pause_after;
    if (this.sinceChair(c).length < K) return fail('invalid_message', { conversation_id: id, hint: 'this group is not paused' });
    const held = this.loopHeldMessages(c);
    const heldIds = new Set(held.map((m) => m.id));
    const now = this.clock.now();
    // deliveries of held messages not yet handed over, per recipient, oldest first (computed before the release)
    const waiting = this.store.deliveriesOf(c.id)
      .filter((d) => ['accepted', 'queued', 'held_by_host'].includes(d.state) && !this.pipeline.isInFlight(d.id) && (JSON.parse(d.message_ids) as string[]).some((x) => heldIds.has(x)))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const last = this.store.db.get<{ s: number | null }>('SELECT max(seq) AS s FROM messages WHERE conversation_id = ?', c.id)?.s ?? 0;
    this.store.updateConversation(c.id, { resumed_seq: last, updated_at: now });
    const conv = this.store.conversation(c.id)!;
    const notice = N.groupResumedNotice(K, held.length);
    const members = this.joinedMembers(conv);
    for (const x of members) {
      const d = waiting.find((w) => w.participant_id === x.id);
      if (!d) { this.notify(x.id, conv, notice); continue; }
      // with the released messages, not in a separate delivery (a Grok member would spend a run on it)
      const item = JSON.parse(d.item) as OutboundItem;
      item.notices.unshift(notice);
      this.store.updateDelivery(d.id, { item: JSON.stringify(item), updated_at: now });
      this.event('info', `notice:${notice.code}`, {}, x.id, c.id);
    }
    this.event('info', 'group_resumed', { via, held: held.length, after: K, resumed_seq: last }, null, c.id);
    // provenance for the panel (who continued it and how), like the approvals of the conversation (§7)
    this.event('info', 'conversation_approved', { kind: 'resume', via }, null, c.id);
    for (const x of members) void this.pipeline.kick(x.id);
    return { status: 'delivered', conversation_id: id, data: { released: held.length, paused_after: K } };
  }

  /** One delivery per member who joined (not the sender); waits for all of them up to deliveryWaitMs. */
  private async deliverGroupMessage(c: ConversationRow, m: MessageRow, wait: boolean): Promise<ToolResult> {
    const from = this.store.participant(m.from_id)!;
    const om: OutboundMessage = { message_id: m.id, seq: m.seq, ...(m.turn !== null ? { turn: m.turn } : {}), from_address: address(from), body: m.body, ...(m.in_reply_to ? { in_reply_to: m.in_reply_to } : {}), created_at: new Date(m.created_at).toISOString() };
    const held = this.loopHeld(c, m);
    const recips = this.joinedMembers(c).filter((x) => x.id !== m.from_id);
    const ds = recips.map((to) => this.enqueueFor(to, c, { messages: [om], notices: this.takeRideAlong(c.id, to.id), reply_to: m.reply_expected ? m.id : null }, [m.id], { noMerge: held }));
    if (!wait || ds.length === 0) { for (const r of recips) void this.pipeline.kick(r.id); return { status: 'queued' }; }
    for (const d of ds) this.syncWaits.add(d.id);
    let rows: Array<DeliveryRow | undefined>;
    try {
      const ps = ds.map((d) => this.pipeline.waitFor(d.id, this.deliveryWaitMs));
      for (const r of recips) void this.pipeline.kick(r.id);
      rows = await Promise.all(ps);
    } finally { for (const d of ds) this.syncWaits.delete(d.id); }
    // a member who left while the send waited has no delivery any more: it is skipped, not an error
    const results = rows.flatMap((r, i) => (r ? [{ to: recips[i]!, r: this.statusOf(r, recips[i]!) }] : []));
    if (!results.length) return { status: 'queued', hint: 'no member is left to deliver to' };
    const ok = results.filter((x) => x.r.status === 'delivered' || x.r.status === 'handed_off');
    const others = results.filter((x) => !ok.includes(x)).map((x) => `${address(x.to)}: ${x.r.status}${x.r.reason ? ` (${x.r.reason})` : ''}`);
    if (ok.length) return { status: ok.some((x) => x.r.status === 'delivered') ? 'delivered' : 'handed_off', ...(others.length ? { hint: `not yet delivered to ${others.join('; ')}` } : {}) };
    if (held) return { status: 'queued', hint: this.loopGuardHintFor(c) };
    if (results.every((x) => x.r.status === 'failed')) return { status: 'failed', reason: results[0]!.r.reason ?? 'host_refused', hint: others.join('; ').slice(0, 300) };
    return { status: 'queued', hint: others.join('; ').slice(0, 300) };
  }

  /** A group delivery failed or expired: the turn is given back only when no member got the message. */
  private groupDeliveryFailed(conv: ConversationRow, d: DeliveryRow, msgs: MessageRow[], to: ParticipantRow, s: Settled, sync: boolean): void {
    const fs = s as { state: 'failed'; reason: Reason; hint?: string } | { state: 'expired'; reason?: undefined; hint?: undefined };
    let refund = 0;
    for (const m of msgs) {
      const all = this.store.deliveriesOf(conv.id).filter((x) => (JSON.parse(x.message_ids) as string[]).includes(m.id));
      if (all.every((x) => FINAL_FAILED.has(x.state))) {
        this.store.updateMessage(m.id, { status: s.state === 'expired' ? 'expired' : 'failed', reason: fs.state === 'failed' ? fs.reason : 'queue_expired' });
        if (m.turn !== null) refund++;
      }
    }
    const cur = this.store.conversation(conv.id)!;
    if (cur.state === 'active' && refund > 0) this.store.updateConversation(cur.id, { turn_count: Math.max(0, cur.turn_count - refund) });
    for (const sender of new Set(msgs.map((m) => m.from_id))) {
      if (s.state === 'expired') this.notify(sender, cur, N.queueExpiredNotice(address(to), msgs.filter((m) => m.from_id === sender).length));
      else if (!sync) this.notify(sender, cur, N.deliveryFailedNotice(address(to), fs.reason ?? 'host_refused', fs.hint, true));
    }
    if (fs.reason === 'recipient_unsafe_mode') void this.popup('unsafe', 'agentbridge refused a delivery', `${address(to)} runs in bypassPermissions mode and cannot receive messages.`);
    void d;
    this.endAtLimitIfDone(cur);
  }

  // =====================================================================================================
  // ending, timers, notices
  // =====================================================================================================

  /** End a conversation (any reason) and send the §6.6 summary / §9.1 notices. Returns the summary sent. */
  endConversation(c0: ConversationRow, reason: EndReason, by: string | null, opts: { initiatorNotice?: OutboundNotice } = {}): OutboundNotice | null {
    const c = this.store.conversation(c0.id); if (!c) return null;
    const t = transition(c.state, { type: 'end', reason });
    if (!t.ok) return null;
    const now = this.clock.now();
    const wasPending = c.state === 'pending';
    // L3 (§6.7): messages the loop guard still holds can never go out once the group ends: withdraw them, so nothing
    // waits in the queue until its expiry, and no turn is counted for them
    const loopHeldIds = isGroup(c) ? this.store.db.all<MessageRow>("SELECT * FROM messages WHERE conversation_id = ? AND kind = 'message' AND status NOT IN ('handed_off','delivered','failed','expired')", c.id).filter((m) => this.loopHeld(c, m)).map((m) => m.id) : [];
    // group members who were shown an invitation (they hear of a withdrawal)
    const shown = new Set(this.approvals.all().filter((a) => a.context.kind === 'accept' && a.context.conversation_id === c.id).map((a) => a.participant_id));
    this.store.updateConversation(c.id, { state: 'ended', end_reason: reason, ended_at: now, updated_at: now, waiting_on: null, waiting_since: null, queued: 0 });
    if (wasPending && !isGroup(c) && this.store.member(c.id, c.invitee_id)?.state === 'invited') this.store.updateMember(c.id, c.invitee_id, { state: 'declined' });
    this.clearConvTimers(c.id); this.clearGrokAwaiting(c.id); this.clearGroupWait(c.id);
    if (loopHeldIds.length) {
      for (const d of this.store.deliveriesOf(c.id)) {
        if (!['accepted', 'queued', 'held_by_host'].includes(d.state) || this.pipeline.isInFlight(d.id)) continue;
        if ((JSON.parse(d.message_ids) as string[]).some((id) => loopHeldIds.includes(id))) this.pipeline.drop(d.id);
      }
      for (const id of loopHeldIds) this.store.updateMessage(id, { status: 'failed', reason: 'conversation_ended' });
      this.store.updateConversation(c.id, { turn_count: Math.max(0, this.store.conversation(c.id)!.turn_count - loopHeldIds.length) });
    }
    for (const a of this.approvals.all()) if (a.context.kind !== 'start' && a.context.conversation_id === c.id) { this.approvals.resolve(a.facts.approval_id, 'cancelled'); this.event('info', 'approval_resolved', { approval_id: a.facts.approval_id, state: 'cancelled' }, a.participant_id); }
    this.event('info', 'conversation_ended', { reason, by }, by, c.id);
    const ended = this.store.conversation(c.id)!;
    if (isGroup(c)) return this.endGroup(ended, c, reason, by, wasPending, shown, opts);
    const init = this.store.participant(c.initiator_id)!; const inv = this.store.participant(c.invitee_id)!;
    if (wasPending) {
      // pending: tell the initiator (the invitee only knew of an invite)
      const n = opts.initiatorNotice ?? (reason === 'declined' ? N.declinedNotice(address(inv), 'declined')
        : reason === 'approval_expired' || reason === 'invite_expired' ? N.inviteExpiredForInitiator(address(inv))
          : reason === 'ended_by_participant' && by === inv.id ? N.declinedNotice(address(inv), 'declined')
            : null);
      if (n && by !== init.id) this.notify(init.id, ended, n);
      if (reason === 'ended_by_participant' && by === init.id && c.invite_issued_at !== null) this.notify(inv.id, ended, N.declinedNotice(address(init), 'withdrawn'));
      if (reason === 'approval_expired') this.notify(inv.id, ended, N.approvalExpiredNotice('accept', address(init)), { popupIfClosed: true });
      return null;
    }
    const last = [init, inv].map((x) => this.store.db.get<MessageRow>("SELECT * FROM messages WHERE conversation_id = ? AND from_id = ? AND kind = 'message' AND status NOT IN ('failed','expired') ORDER BY seq DESC LIMIT 1", c.id, x.id))
      .filter((m): m is MessageRow => !!m).map((m) => ({ from: m.from_id === init.id ? address(init) : address(inv), body: m.body }));
    const summary = N.endSummaryNotice({ conversationId: c.id, participants: [address(init), address(inv)], topic: c.topic, turnsUsed: ended.turn_count, turnLimit: c.turn_limit, durationMs: now - c.created_at, reason, last });
    for (const pid of [init.id, inv.id]) if (pid !== by) this.notify(pid, ended, { ...summary, id: ulid() });
    return summary;
  }

  /** For a Grok recipient the clock (25-min hint, 1 h notice, §6.5) starts at hand-off to its webhook, not at acceptance. */
  private setWaiting(c: ConversationRow, recipientId: string): void {
    if (isGroup(c)) return; // a group has no single waiting_on: Grok members get per-bot timers at hand-off (armGroupWait)
    const now = this.clock.now();
    const grok = this.store.participant(recipientId)?.agent === 'grok';
    this.store.updateConversation(c.id, { waiting_on: recipientId, waiting_since: grok ? null : now, waiting_notified: 0, grok_hint_sent: 0 });
    this.scheduleConvTimers(this.store.conversation(c.id)!);
  }
  private clearWaiting(c: ConversationRow): void {
    this.store.updateConversation(c.id, { waiting_on: null, waiting_since: null, waiting_notified: 0, grok_hint_sent: 0 });
    this.clearConvTimers(c.id);
  }
  private clearConvTimers(id: string): void { for (const t of this.convTimers.get(id) ?? []) this.clock.clearTimeout(t); this.convTimers.delete(id); }

  /** Inactivity notice at 1 h, plus the 25-min Grok hint (§6.5); recomputed from the DB on restart. */
  private scheduleConvTimers(c: ConversationRow): void {
    this.clearConvTimers(c.id);
    if (c.state !== 'active' || !c.waiting_on || c.waiting_since === null) return;
    const now = this.clock.now(); const timers: TimerHandle[] = [];
    const waiter = c.waiting_on === c.initiator_id ? c.invitee_id : c.initiator_id;
    const silent = this.store.participant(c.waiting_on);
    if (!silent) return;
    const notifyMs = this.policyOrDefault().limits.inactivity_notice_ms;
    if (!c.waiting_notified) {
      timers.push(this.clock.setTimeout(() => {
        const cur = this.store.conversation(c.id);
        if (!cur || cur.state !== 'active' || cur.waiting_on !== c.waiting_on || cur.waiting_notified) return;
        this.store.updateConversation(c.id, { waiting_notified: 1 });
        this.notify(waiter, cur, N.noReplyNotice(address(silent), Math.round(notifyMs / 60_000)), { popupIfClosed: true });
      }, Math.max(0, c.waiting_since + notifyMs - now)));
    }
    if (silent.agent === 'grok' && !c.grok_hint_sent) {
      timers.push(this.clock.setTimeout(() => {
        const cur = this.store.conversation(c.id);
        if (!cur || cur.state !== 'active' || cur.waiting_on !== c.waiting_on || cur.grok_hint_sent) return;
        this.store.updateConversation(c.id, { grok_hint_sent: 1 });
        this.notify(waiter, cur, N.grokWaitingHint(address(silent)));
      }, Math.max(0, c.waiting_since + LIMITS.grokNoReplyHintMs - now)));
    }
    this.convTimers.set(c.id, timers);
  }

  /**
   * Groups (§6.7): a Grok member was handed a message that expects a reply. Its sender gets the 25-min hint and the
   * no-reply notice for that bot, as in a two-agent conversation, unless the bot posts first. Local members are not
   * timed: anyone may answer in a group, and a local session's silence is visible to its own user. The timers live in
   * memory only; after a restart a bot that still owes a reply is not chased (the next hand-off arms them again).
   */
  private armGroupWait(c: ConversationRow, bot: ParticipantRow, replyTo: string): void {
    const senderId = this.store.message(replyTo)?.from_id;
    if (!senderId || senderId === bot.id || this.store.member(c.id, senderId)?.state !== 'joined') return;
    const key = `${c.id}|${bot.id}`;
    this.clearGroupWait(c.id, bot.id);
    const notifyMs = this.policyOrDefault().limits.inactivity_notice_ms;
    const live = (): ConversationRow | null => {
      const cur = this.store.conversation(c.id);
      return cur && cur.state === 'active' && this.store.member(c.id, bot.id)?.state === 'joined' && this.store.member(c.id, senderId)?.state === 'joined' ? cur : null;
    };
    const timers = [
      this.clock.setTimeout(() => { const cur = live(); if (cur) this.notify(senderId, cur, N.grokWaitingHint(address(bot))); }, LIMITS.grokNoReplyHintMs),
      this.clock.setTimeout(() => {
        this.groupWaitTimers.delete(key);
        const cur = live(); if (cur) this.notify(senderId, cur, N.noReplyNotice(address(bot), Math.round(notifyMs / 60_000)), { popupIfClosed: true });
      }, notifyMs),
    ];
    this.groupWaitTimers.set(key, timers);
  }
  private clearGroupWait(convId: string, botId?: string): void {
    for (const [k, ts] of this.groupWaitTimers) {
      const [cid, pid] = k.split('|') as [string, string];
      if (cid !== convId || (botId !== undefined && pid !== botId)) continue;
      for (const t of ts) this.clock.clearTimeout(t);
      this.groupWaitTimers.delete(k);
    }
  }

  /** Stop waiting for a bot's reply (one bot, or every bot of the conversation) and send it what was held. */
  private clearGrokAwaiting(convId: string, botId?: string): void {
    for (const [k, g] of this.grokAwaiting) {
      const [cid, pid] = k.split('|') as [string, string];
      if (cid !== convId || (botId !== undefined && pid !== botId)) continue;
      this.clock.clearTimeout(g.timer); this.grokAwaiting.delete(k);
      void this.pipeline.kick(pid);
    }
  }

  private addRideAlong(convId: string, pid: string, n: OutboundNotice): void {
    const k = `${convId}|${pid}`; this.rideAlong.set(k, [...(this.rideAlong.get(k) ?? []), n]);
  }
  private takeRideAlong(convId: string, pid: string): OutboundNotice[] {
    const k = `${convId}|${pid}`; const v = this.rideAlong.get(k) ?? []; this.rideAlong.delete(k); return v;
  }

  /** A held Grok write (§13.3) that the bridge rejected: Grok learns it from a notice-only delivery. */
  heldRejected(botParticipantId: string, method: string, conversationId: string | null, reason: Reason, hint?: string): void {
    const c = conversationId ? this.store.conversation(conversationId) ?? null : null;
    this.notify(botParticipantId, c && this.partOf(c, botParticipantId) ? c : null, N.heldRejectedNotice(method, reason, hint));
  }

  /** Send a notice to a participant (Claude: ab-notice post; Grok: notice-only delivery or a field in the next one). */
  /**
   * A delivery is held because the session hasn't reported its permission mode (no prompt typed yet).
   * If it is still unknown after LIMITS.unknownModePopupMs, tell the user once per session epoch.
   */
  private armUnknownModeTimer(pid: string): void {
    if (this.unknownModeTimers.has(pid) || this.stopped) return;
    this.unknownModeTimers.set(pid, this.clock.setTimeout(() => {
      this.unknownModeTimers.delete(pid);
      const p = this.store.participant(pid);
      if (!p || p.state === 'gone' || p.permission_mode !== 'unknown') return;
      const n = N.unknownModePopup(address(p), p.title);
      void this.popupOncePer(`unknown_mode:${p.id}:${p.epoch}`, n.title, n.body);
    }, LIMITS.unknownModePopupMs));
  }
  private clearUnknownModeTimer(pid: string): void {
    const t = this.unknownModeTimers.get(pid); if (t !== undefined) { this.clock.clearTimeout(t); this.unknownModeTimers.delete(pid); }
  }

  /** Label a Claude session with Claude Code's own title (§5). Throttled; skipped when the transcript hasn't grown. */
  private refreshTitle(pid: string, transcriptPath: string): void {
    const now = this.clock.now(); const last = this.titleChecked.get(pid);
    if (last && last.path === transcriptPath && now - last.at < LIMITS.titleRefreshMs) return;
    let size = -1; try { size = statSync(transcriptPath).size; } catch { /* not written yet */ }
    this.titleChecked.set(pid, { at: now, path: transcriptPath, size });
    if (last && last.path === transcriptPath && last.size === size) return;
    const title = readSessionTitle(transcriptPath);
    const p = this.store.participant(pid);
    if (p && title && title !== p.title) this.store.updateParticipant(pid, { title });
  }

  notify(pid: string, c: ConversationRow | null, n: OutboundNotice, opts: { popupIfClosed?: boolean } = {}): void {
    const p = this.store.participant(pid);
    if (!p || p.state === 'gone') return;
    this.event(n.severity === 'error' ? 'error' : n.severity, `notice:${n.code}`, {}, pid, c?.id ?? null); // logs never carry bodies or topics
    if (opts.popupIfClosed && isLocal(p) && p.state !== 'live') void this.popup(n.code, `agentbridge: ${address(p)}`, n.text.split('\n')[0]!);
    this.enqueueFor(p, c, { messages: [], notices: [n], reply_to: null }, []);
    void this.pipeline.kick(pid);
  }

  /**
   * Desktop popup (§9.1). A rejected notify() leaves it unshown for the next CLI status. A resolved
   * notify() is not proof the user saw it (osascript exits 0 under Focus or with notifications off),
   * so must-act popups (MUST_ACT_POPUPS) are also kept unshown until a CLI status lists them.
   */
  async popup(type: string, title: string, body: string): Promise<void> {
    let shown = 0;
    try { await this.notifier.notify({ title, body }); shown = 1; } catch { shown = 0; }
    if (this.stopped) return;
    const id = this.store.insertEvent({ ts: this.clock.now(), level: 'info', type: `popup:${type}`, participant_id: null, conversation_id: null, data: JSON.stringify({ title, body }), popup: 1 });
    if (shown && !MUST_ACT_POPUPS.has(type)) this.store.markShown([id]);
  }
  /** A must-act popup recorded for the next CLI status without a banner (another surface showed it: the menu-bar panel). */
  private keepPopup(type: string, title: string, body: string): void {
    this.store.insertEvent({ ts: this.clock.now(), level: 'info', type: `popup:${type}`, participant_id: null, conversation_id: null, data: JSON.stringify({ title, body }), popup: 1 });
  }

  /**
   * The menu-bar panel (AgentBridge.app) is watching and may post notifications itself: its status stream said so in
   * the last 15 s (`cli.status {watch, panel_notifies}`). Only decides whether the osascript banner would be a duplicate;
   * a false claim just drops that banner (the popup stays listed for `agentbridge status`, and nothing is resumed).
   */
  private panelNotifies(): boolean { return this.panelNotifyAt !== null && this.clock.now() - this.panelNotifyAt <= 15_000; }
  private panelNotifyAt: number | null = null;
  /** `cli.status {watch: true, panel_notifies: true}`: the panel's stream is alive and AgentBridge may post notifications. */
  notePanelNotifies(): void { this.panelNotifyAt = this.clock.now(); }

  /**
   * AgentBridge's menu-bar panel is watching and can approve requests (`cli.status {watch, panel_approves}` in the last
   * 15 s), so the user is asked there first. A false claim approves nothing: it only makes agents wait for the user
   * instead of opening their own prompt, which the user can still ask for.
   */
  private panelApproves(): boolean { return this.panelApproveAt !== null && this.clock.now() - this.panelApproveAt <= 15_000; }
  private panelApproveAt: number | null = null;
  private panelGoneTimer: TimerHandle | null = null;
  /** Approvals whose session was told to wait for the menu bar. */
  private readonly onPanel = new Set<string>();
  notePanelApproves(): void {
    this.panelApproveAt = this.clock.now();
    this.clock.clearTimeout(this.panelGoneTimer);
    this.panelGoneTimer = this.clock.setTimeout(() => this.panelGone(), 15_001);
  }
  /** Is this request left to the menu bar? If so, its session is told when the panel stops. */
  private leftToPanel(id: string): boolean {
    if (!this.panelApproves()) return false;
    this.onPanel.add(id);
    return true;
  }
  /** The panel quit, crashed or lost its notifications: requests left to it are asked in their sessions after all. */
  private panelGone(): void {
    const ids = [...this.onPanel]; this.onPanel.clear();
    for (const id of ids) {
      const a = this.approvals.get(id); const p = a && this.store.participant(a.participant_id);
      // a closed session's request is dealt with when it reopens
      if (!a || !p || p.state === 'closed' || p.state === 'gone') continue;
      const c = a.context.kind === 'start' ? null : this.store.conversation(a.context.conversation_id) ?? null;
      const group = a.context.kind === 'start' ? !!a.context.member_ids : !!c && isGroup(c);
      this.notify(p.id, c, N.askHereNotice(a.facts, { codex: p.agent === 'codex', group, dontAsk: !canConfirm(p.permission_mode), hub: this.antigravityHub(p) }));
    }
  }

  private async popupOncePer(key: string, title: string, body: string): Promise<void> {
    if (this.popupOnce.has(key)) return; this.popupOnce.add(key); await this.popup(key.split(':')[0]!, title, body);
  }

  event(level: 'info' | 'warning' | 'error', type: string, data: Record<string, unknown>, participantId: string | null = null, conversationId: string | null = null): void {
    this.store.insertEvent({ ts: this.clock.now(), level, type, participant_id: participantId, conversation_id: conversationId, data: JSON.stringify(data), popup: 0 });
    this.logLine(`${new Date(this.clock.now()).toISOString()} ${level} ${type}${participantId ? ` p=${shortId(participantId)}` : ''}${conversationId ? ` c=${shortId(conversationId)}` : ''} ${JSON.stringify(data)}`);
  }

  // =====================================================================================================
  // delivery hooks
  // =====================================================================================================

  private gate(d: DeliveryRow, p: ParticipantRow): Gate {
    if (!this.policyOk()) return { hold: 'policy', scope: 'participant', reason: 'policy_tampered' };
    if (p.state === 'gone') return { fail: 'recipient_gone' };
    const pol = this.policyOrDefault();
    if (d.conversation_id && d.message_ids !== '[]') {
      // L3 loop guard (§6.7): a member message sent after K in a row without the initiator waits until the initiator writes
      const c = this.store.conversation(d.conversation_id);
      if (c && isGroup(c) && (JSON.parse(d.message_ids) as string[]).some((id) => { const m = this.store.message(id); return !!m && this.loopHeld(c, m); })) {
        return { hold: 'loop_guard', scope: 'item' };
      }
    }
    if (isLocal(p)) {
      if (p.inbound !== 'accept') return { hold: 'unreachable', scope: 'participant', reason: 'recipient_unreachable' };
      if (p.state !== 'live' || (isHost(p.agent) && !this.links.has(p.id))) return { hold: 'closed', scope: 'participant' };
      const m = recipientMode(p.permission_mode, pol.delivery.allow_bypass_sessions);
      if (m.hold) return { hold: 'unknown_mode', scope: 'participant' };
      if (!m.ok) return { fail: m.reason! };
      return { go: true };
    }
    if (p.agent === 'grok') {
      const now = this.clock.now();
      const item = JSON.parse(d.item) as OutboundItem;
      if (this.store.countHandedOffSince(p.id, now - 3600_000) >= LIMITS.grokDeliveriesPerHour) {
        const oldest = this.store.db.get<{ t: number }>("SELECT min(updated_at) AS t FROM deliveries WHERE participant_id = ? AND state IN ('handed_off','delivered') AND updated_at >= ?", p.id, now - 3600_000)?.t ?? now;
        return { hold: 'cap', scope: 'participant', recheckInMs: Math.max(1000, oldest + 3600_000 - now) };
      }
      const aw = d.conversation_id ? this.grokAwaiting.get(`${d.conversation_id}|${p.id}`) : undefined;
      if (aw && item.messages.length > 0) {
        const left = aw.since + LIMITS.grokSerializeAfterMs - now;
        if (left > 0) return { hold: 'serialized', scope: 'conversation', recheckInMs: left };
      }
      if (d.conversation_id) {
        // refresh the header (turns may have moved while it waited)
        const c = this.store.conversation(d.conversation_id);
        if (c) { item.conversation = this.header(c, p.id); this.store.updateDelivery(d.id, { item: JSON.stringify(item) }); }
      }
    }
    return { go: true };
  }

  private onSettled(d: DeliveryRow, s: Settled, _prev: DeliveryRow['state']): void {
    const ids = JSON.parse(d.message_ids) as string[];
    const msgs = ids.map((id) => this.store.message(id)).filter((m): m is MessageRow => !!m);
    const to = this.store.participant(d.participant_id);
    const conv = d.conversation_id ? this.store.conversation(d.conversation_id) : undefined;
    const approvalId = this.inviteDeliveries.get(d.id);
    const sync = this.syncWaits.has(d.id);
    const group = !!conv && isGroup(conv);
    if (s.state === 'handed_off' || s.state === 'delivered') {
      // a group message is one row with one delivery per member: it reads as delivered once any member has it
      for (const m of msgs) if (!group || ['accepted', 'queued'].includes(m.status) || s.state === 'delivered') this.store.updateMessage(m.id, { status: s.state });
      if (conv?.queued) this.store.updateConversation(conv.id, { queued: 0 });
      if (approvalId) { this.inviteDeliveries.delete(d.id); this.approvals.startTimer(approvalId); }
      const item = JSON.parse(d.item) as OutboundItem;
      // awaiting Grok's reply (§6.5), unless the run already replied before this settle was processed
      const replied = (id: string): boolean => (group ? this.repliedBy(id, d.participant_id) : !!this.store.message(id)?.replied_by);
      if (to?.agent === 'grok' && conv && item.messages.length > 0 && item.reply_to && !replied(item.reply_to)) {
        const cur = this.store.conversation(conv.id)!;
        if (cur.state === 'active' && cur.waiting_on === to.id) { this.store.updateConversation(conv.id, { waiting_since: this.clock.now() }); this.scheduleConvTimers(this.store.conversation(conv.id)!); }
        if (group && cur.state === 'active') this.armGroupWait(cur, to, item.reply_to);
        const key = `${conv.id}|${to.id}`;
        this.clearGrokAwaitingTimerOnly(key);
        const since = this.clock.now();
        this.grokAwaiting.set(key, { since, timer: this.clock.setTimeout(() => this.clearGrokAwaiting(conv.id, to.id), LIMITS.grokSerializeAfterMs) });
      }
      // The message that reaches the limit is delivered, then the conversation ends (§6.5). A group waits until every member has it.
      if (conv) this.endAtLimitIfDone(conv, msgs.map((m) => m.id));
      return;
    }
    if (s.state === 'queued' || s.state === 'held_by_host') {
      if (s.hold === 'unknown_mode' && to) this.armUnknownModeTimer(to.id);
      if (s.hold === 'host') {
        // open Antigravity session that takes messages only when it asks (§11b): an invite keeps its approval, which
        // expires as usual if nobody types there or answers in the menu bar (a hook taking it restarts the timer);
        // the sender hears once that the user has to type there first
        for (const m of msgs) if (m.status === 'accepted') this.store.updateMessage(m.id, { status: 'queued' });
        if (approvalId && this.approvals.get(approvalId)?.expires_at === null) this.approvals.startTimer(approvalId);
        if (approvalId || !to || msgs.length === 0 || !conv || conv.queued) return;
        this.store.updateConversation(conv.id, { queued: 1 });
        const sender = msgs[0]!.from_id;
        if (!sync && isLocal(this.store.participant(sender)!)) this.notify(sender, conv, N.heldUntilTypedNotice(address(to)));
        return;
      }
      if (approvalId) {
        // invite could not be posted: withdraw the approval and re-issue when the session is live again
        this.inviteDeliveries.delete(d.id);
        const a = this.approvals.resolve(approvalId, 'cancelled');
        if (a) this.event('info', 'approval_resolved', { approval_id: approvalId, state: 'cancelled', why: 'invite_requeued' }, d.participant_id);
        this.store.db.run('DELETE FROM deliveries WHERE id = ?', d.id);
        // a group member stays invited and gets the invitation again when its session is live (afterLive)
        if (conv && conv.state === 'pending') this.store.updateConversation(conv.id, group ? { queued: 1 } : { invite_issued_at: null, queued: 1 });
        return;
      }
      for (const m of msgs) if (m.status === 'accepted') this.store.updateMessage(m.id, { status: 'queued' });
      if (!to || msgs.length === 0 || !conv) return;
      if (s.hold === 'loop_guard') return; // the sender got the hint in its send result; the initiator got the pause notice
      const sender = msgs[0]!.from_id;
      if (s.hold === 'closed' && !conv.queued) {
        this.store.updateConversation(conv.id, { queued: 1 });
        if (!sync && isLocal(this.store.participant(sender)!)) this.notify(sender, conv, N.queuedNotice(address(to)));
        void this.popup('queued', 'agentbridge: message queued', `${address(to)} is closed. Reopen it: agentbridge open ${address(to)}`);
      } else if (s.hold === 'unreachable' && !conv.queued) {
        this.store.updateConversation(conv.id, { queued: 1 });
        if (!sync) this.notify(sender, conv, N.unreachableNotice(address(to)));
      } else if (s.hold === 'cap' && !conv.queued) {
        this.store.updateConversation(conv.id, { queued: 1 });
        this.notify(sender, conv, N.capNotice(address(to)));
      }
      return;
    }
    // failed or expired: the message does not consume a turn (§6.5)
    const fs = s as { state: 'failed'; reason: Reason; hint?: string } | { state: 'expired'; reason?: undefined; hint?: undefined };
    if (approvalId) {
      this.inviteDeliveries.delete(d.id);
      const a = this.approvals.resolve(approvalId, s.state === 'expired' ? 'expired' : 'cancelled');
      if (a) this.event('info', 'approval_resolved', { approval_id: approvalId, state: a.state }, d.participant_id);
      if (conv && conv.state === 'pending') { if (group) this.memberDeclined(conv, d.participant_id, 'expired'); else this.endConversation(conv, 'invite_expired', null); }
      return;
    }
    if (msgs.length === 0 || !conv || !to) return;
    if (group) { this.groupDeliveryFailed(conv, d, msgs, to, s, sync); return; }
    const failedTurns = msgs.filter((m) => m.turn !== null).length;
    for (const m of msgs) {
      this.store.updateMessage(m.id, { status: s.state, reason: fs.state === 'failed' ? fs.reason : 'queue_expired' });
      // a failed reply frees its target so the sender may reply again (§6.5)
      this.store.db.run('UPDATE messages SET replied_by = NULL WHERE replied_by = ?', m.id);
    }
    const cur = this.store.conversation(conv.id)!;
    if (cur.state === 'active' && failedTurns > 0) this.store.updateConversation(cur.id, { turn_count: Math.max(0, cur.turn_count - failedTurns), queued: 0 });
    if (cur.state === 'pending' && msgs.some((m) => m.id === cur.first_message_id)) this.endConversation(cur, 'invite_expired', null);
    const senders = new Set(msgs.map((m) => m.from_id));
    for (const sender of senders) {
      if (s.state === 'expired') {
        this.notify(sender, cur, N.queueExpiredNotice(address(to), msgs.filter((m) => m.from_id === sender).length));
        void this.popup('queue_expired', 'agentbridge: queued message expired', `A message to ${address(to)} expired without being delivered.`);
      } else if (!sync) {
        const hint = fs.hint;
        this.notify(sender, cur, N.deliveryFailedNotice(address(to), fs.reason ?? 'host_refused', hint));  // hint goes in an untrusted block
        if (to.agent === 'grok') void this.popup('grok_delivery_failed', `agentbridge: delivery to ${address(to)} failed`, hint ?? fs.reason ?? 'failed');
      } else if (to.agent === 'grok') {
        void this.popup('grok_delivery_failed', `agentbridge: delivery to ${address(to)} failed`, fs.hint ?? fs.reason ?? 'failed');
      }
      if (fs.reason === 'recipient_unsafe_mode') void this.popup('unsafe', 'agentbridge refused a delivery', `${address(to)} runs in bypassPermissions mode and cannot receive messages.`);
    }
  }

  private clearGrokAwaitingTimerOnly(key: string): void {
    const g = this.grokAwaiting.get(key); if (g) { this.clock.clearTimeout(g.timer); this.grokAwaiting.delete(key); }
  }

  private onApprovalExpired(a: Approval): void {
    this.event('info', 'approval_resolved', { approval_id: a.facts.approval_id, state: 'expired' }, a.participant_id);
    const ctx = a.context;
    if (ctx.kind === 'accept') {
      const c = this.store.conversation(ctx.conversation_id);
      if (c && c.state === 'pending') {
        if (isGroup(c)) {
          this.memberDeclined(c, a.participant_id, 'expired');
          this.notify(a.participant_id, this.store.conversation(c.id) ?? c, N.approvalExpiredNotice('accept', a.facts.peer));
        } else this.endConversation(c, 'approval_expired', null);
      }
      return;
    }
    const c = ctx.kind === 'extend' ? this.store.conversation(ctx.conversation_id) ?? null : null;
    this.notify(a.participant_id, c, N.approvalExpiredNotice(ctx.kind, a.facts.peer), { popupIfClosed: true });
  }

  /** §7.3: approvals are never persisted. After a restart, tell requesters theirs expired and end affected invites. */
  private recoverApprovals(): void {
    const issued = new Map<string, { participant_id: string | null; data: { approval_id: string; kind: 'start' | 'accept' | 'extend'; peer?: string; conversation_id?: string } }>();
    for (const e of this.store.db.all<{ type: string; participant_id: string | null; data: string }>("SELECT type, participant_id, data FROM events WHERE type IN ('approval_issued','approval_resolved') ORDER BY id")) {
      const d = JSON.parse(e.data) as { approval_id: string; kind: 'start' | 'accept' | 'extend'; peer?: string; conversation_id?: string };
      if (e.type === 'approval_issued') issued.set(d.approval_id, { participant_id: e.participant_id, data: d }); else issued.delete(d.approval_id);
    }
    for (const [id, { participant_id, data }] of issued) {
      this.event('info', 'approval_resolved', { approval_id: id, state: 'expired', why: 'restart' }, participant_id);
      if (data.kind === 'accept' && data.conversation_id) {
        const c = this.store.conversation(data.conversation_id);
        if (!c || c.state !== 'pending') continue;
        if (isGroup(c) && participant_id) {
          // a group member's invitation: seen → it did not join; never shown → shown again when the session is live
          const seen = this.store.deliveriesOf(c.id).some((d) => d.participant_id === participant_id && (d.state === 'handed_off' || d.state === 'delivered') && JSON.parse(d.message_ids).length === 0);
          if (seen) this.memberDeclined(c, participant_id, 'expired');
          else for (const d of this.store.deliveriesOf(c.id)) if (d.participant_id === participant_id && ['accepted', 'queued', 'held_by_host'].includes(d.state)) this.store.db.run('DELETE FROM deliveries WHERE id = ?', d.id);
          continue;
        }
        const inviteDelivered = this.store.deliveriesOf(c.id).some((d) => d.participant_id === c.invitee_id && (d.state === 'handed_off' || d.state === 'delivered') && JSON.parse(d.message_ids).length === 0);
        if (inviteDelivered) this.endConversation(c, 'approval_expired', null);
        else {
          for (const d of this.store.deliveriesOf(c.id)) if (d.participant_id === c.invitee_id && ['accepted', 'queued', 'held_by_host'].includes(d.state)) this.store.db.run('DELETE FROM deliveries WHERE id = ?', d.id);
          this.store.updateConversation(c.id, { invite_issued_at: null });
        }
      } else if (participant_id) {
        const c = data.conversation_id ? this.store.conversation(data.conversation_id) ?? null : null;
        this.notify(participant_id, c, N.approvalExpiredNotice(data.kind, data.peer ?? 'the peer', 'restart'));
      }
    }
  }

  // =====================================================================================================
  // CLI support (§14); the IPC layer maps cli.* methods here. Privileged ones run the presence check first.
  // =====================================================================================================

  async requirePresence(reason: string): Promise<EngineError | null> {
    const r = await this.presence.check(reason);
    if (r.ok) return null;
    this.event('warning', 'presence_failed', { code: r.code, reason });
    return err('unauthenticated', `user presence check failed (${r.code}${r.detail ? `: ${r.detail}` : ''})`);
  }

  pendingApprovals(): Array<{ approval_id: string; kind: string; participant: string; peer: string; topic: string; turn_limit: number; expires_in_s: number | null; expires_at: string | null; conversation_id: string | null }> {
    return this.approvals.all().map((a) => {
      const p = this.store.participant(a.participant_id);
      return { approval_id: a.facts.approval_id, kind: a.facts.kind, participant: p ? address(p) : '?', peer: a.facts.peer, topic: a.facts.topic, turn_limit: a.facts.turn_limit, expires_in_s: a.expires_at === null ? null : Math.max(0, Math.round((a.expires_at - this.clock.now()) / 1000)),
        expires_at: a.expires_at === null ? null : new Date(a.expires_at).toISOString(), conversation_id: a.context.kind === 'start' ? null : a.context.conversation_id };
    });
  }

  /** Why `agentbridge approve <id>` can't work now, checked before asking for Touch ID and again after it. */
  approveBlocked(id: string): ToolResult | null {
    if (!this.policyOk()) return fail('policy_tampered');
    const a = this.approvals.get(id);
    if (!a || a.state !== 'issued') return fail('unknown_approval', { hint: 'This request was already answered or has expired.' });
    const p = this.store.participant(a.participant_id);
    if (!p || p.state === 'closed' || p.state === 'gone') return fail('approval_unavailable', { hint: `${p ? address(p) : 'The session'} is closed. Reopen it first, or decline the request.` });
    return null;
  }

  /**
   * `agentbridge approve <id>` and the menu bar's Approve (presence checked by the caller): resolve any approval as
   * confirmed, and tell the session that asked, whose own prompt may still be open or was never shown.
   */
  async approveById(id: string, via: Extract<ApprovalVia, 'cli' | 'menu_bar'> = 'cli'): Promise<ToolResult> {
    const blocked = this.approveBlocked(id);
    if (blocked) return blocked;
    const a = this.approvals.get(id)!;
    const result = this.resolveApproval(a, 'confirmed', via);
    this.answered.set(id, { at: this.clock.now(), caller: `${a.participant_id}|${a.epoch}`, facts: a.facts, result });
    const r = await result;
    if (this.approvals.get(id)) { this.answered.delete(id); return r; } // refused (unsafe mode): it stays open
    // an accepted invitation announces itself: its first message follows
    if (a.context.kind !== 'accept' || r.status === 'failed') this.notifyAnswer(a, r);
    return r;
  }

  /** `agentbridge decline <id>` and the menu bar's Decline. Needs no presence check: a no gives nobody access. */
  declineById(id: string): ToolResult {
    const a = this.approvals.get(id);
    if (!a || a.state !== 'issued') return fail('unknown_approval', { hint: 'This request was already answered or has expired.' });
    this.rejectApproval(a, 'declined');
    this.answered.set(id, { at: this.clock.now(), caller: `${a.participant_id}|${a.epoch}`, facts: a.facts, result: null });
    // a declined invitation needs nothing from the invited session, so it isn't woken for it
    if (a.context.kind !== 'accept') this.notifyAnswer(a, null);
    return { status: 'declined' };
  }

  private notifyAnswer(a: Approval, r: ToolResult | null): void {
    const cid = a.context.kind !== 'start' ? a.context.conversation_id : r?.conversation_id;
    this.notify(a.participant_id, cid ? this.store.conversation(cid) ?? null : null, N.answeredNotice(a.facts, r));
  }

  /** `agentbridge end <id>`: manual end (pending invitations end as declined). */
  endManual(id: string): ToolResult {
    const c = this.store.conversation(id);
    if (!c) return fail('unknown_conversation');
    if (c.state === 'ended') return fail('conversation_ended');
    this.endConversation(c, c.state === 'pending' ? 'declined' : 'manual', null);
    return { status: 'delivered', conversation_id: id };
  }

  /** `agentbridge extend <id> <n>`: raise the limit directly (presence already checked). */
  extendManual(id: string, add: number): ToolResult {
    if (!this.policyOk()) return fail('policy_tampered');
    const c = this.store.conversation(id);
    if (!c) return fail('unknown_conversation');
    const chk = checkExtend(c, add);
    if (!chk.ok) return fail(chk.reason, chk.hint ? { hint: chk.hint } : {});
    this.store.updateConversation(id, { turn_limit: chk.newLimit, updated_at: this.clock.now() });
    const conv = this.store.conversation(id)!;
    for (const pid of isGroup(c) ? this.joinedMembers(c).map((x) => x.id) : [c.initiator_id, c.invitee_id]) this.notify(pid, conv, N.extendedNotice('the user', chk.newLimit));
    return { status: 'delivered', conversation_id: id, data: { turn_limit: chk.newLimit } };
  }

  requestStop(): void { this.onStopRequested(); }

  /** `agentbridge remove <address>`: the participant is gone; its conversations end (participant_gone). */
  removeParticipant(id: string): void {
    const p = this.store.participant(id); if (!p) return;
    this.links.get(id)?.close();
    this.store.updateParticipant(id, { state: 'gone', updated_at: this.clock.now() });
    for (const c of this.store.conversationsOf(id)) if (c.state !== 'ended') this.participantGoneFrom(c, id);
    for (const d of this.store.pendingDeliveries(id)) this.pipeline.settle(d, { state: 'failed', reason: 'recipient_gone' });
    for (const a of this.approvals.all()) if (a.participant_id === id) this.approvals.resolve(a.facts.approval_id, 'cancelled');
    this.event('info', 'participant_removed', {}, id);
  }

  /** `agentbridge purge`: delete messages of conversations that ended before `before`. */
  purgeEnded(before: number): number {
    let n = 0;
    this.store.tx(() => {
      for (const c of this.store.conversations('ended')) {
        if ((c.ended_at ?? 0) > before) continue;
        this.store.db.run('DELETE FROM deliveries WHERE conversation_id = ?', c.id);
        this.store.db.run('DELETE FROM messages WHERE conversation_id = ?', c.id);
        this.store.db.run('DELETE FROM conversation_members WHERE conversation_id = ?', c.id);
        this.store.db.run('DELETE FROM conversations WHERE id = ?', c.id);
        n++;
      }
    });
    this.event('info', 'purged', { conversations: n });
    return n;
  }

  /** After `config verify` restores integrity: resume the queue. */
  resumeAfterVerify(): void {
    for (const c of this.store.conversations('pending')) {
      if (isGroup(c)) { for (const m of this.store.members(c.id)) if (m.state === 'invited') { const p = this.store.participant(m.participant_id); if (p) this.tryIssueGroupInvite(c, p); } }
      else if (c.invite_issued_at === null) this.tryIssueInvite(c);
    }
    this.pipeline.kickAll();
  }

  liveConnections(): number { return this.links.size; }

  /** The adapter registered for an agent type (doctor, Grok setup). */
  adapterFor(agent: AgentType): Adapter | undefined { return agent === 'antigravity' ? this.antigravityAdapter : isHost(agent) ? this.claudeAdapter : this.adapters[agent]; }
}
