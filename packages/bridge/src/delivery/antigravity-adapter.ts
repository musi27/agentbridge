// Antigravity deliveries (§11b). Antigravity has no way to post into a session from outside: agentbridge's own hooks
// fetch what waits for their session (PreInvocation while it works, Stop when a turn ends) with `take_deliveries`.
// While such a hook is waiting here, a delivery is rendered into it (handed_off); otherwise it stays held_by_host:
// "held until you type" in that session.
import type { Adapter, AdapterCapabilities, DeliverOutcome, DoctorCheck, OutboundItem, ParticipantRef } from '@agentbridge/protocol';
import { renderClaudePost } from './claude-adapter.ts';

export const HELD_UNTIL_TYPED_HINT = 'held until the user types in that Antigravity session (it receives messages only while it works or right after a turn)';

/** One hook waiting for its session's deliveries. */
export class Puller {
  readonly texts: string[] = [];
  /** The hook is still there to read what it takes (its IPC connection is open). After Esc, Antigravity kills it. */
  readonly alive: () => boolean;
  constructor(alive: () => boolean = () => true) { this.alive = alive; }
  #wake: (() => void) | null = null;
  add(text: string): void { this.texts.push(text); this.#wake?.(); }
  /** Resolves when a text arrives, `ms` passes or `closed()` turns true (checked every second). */
  async waitForText(ms: number, closed: () => boolean = () => false): Promise<void> {
    const end = Date.now() + ms;
    while (!this.texts.length && Date.now() < end && !closed() && this.alive()) {
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, Math.min(1000, Math.max(0, end - Date.now())));
        this.#wake = () => { clearTimeout(t); resolve(); };
      });
      this.#wake = null;
    }
  }
}

export class AntigravityAdapter implements Adapter {
  readonly #pullers = new Map<string, Puller>();

  describe(): { name: string; version: string; agent: 'antigravity' } { return { name: 'antigravity-hooks', version: '0.1.0', agent: 'antigravity' }; }
  capabilities(): AdapterCapabilities { return { receive: 'inbox_push', native_confirm: true, delivery_confirmable: false }; }

  /** A hook of this participant waits now; a newer one replaces it (the older keeps what it already took). */
  attach(participantId: string, alive?: () => boolean): Puller { const p = new Puller(alive); this.#pullers.set(participantId, p); return p; }
  detach(participantId: string, p: Puller): void { if (this.#pullers.get(participantId) === p) this.#pullers.delete(participantId); }

  async deliver(item: OutboundItem, to: ParticipantRef): Promise<DeliverOutcome> {
    if (!to.tag_nonce) return { status: 'queued' };
    const p = this.#pullers.get(to.participant_id);
    // no hook waiting, or its hook was killed (Esc): held for the next one
    if (!p || !p.alive()) return { status: 'held_by_host', hint: HELD_UNTIL_TYPED_HINT };
    p.add(renderClaudePost(item, to.tag_nonce));
    return { status: 'handed_off' };
  }

  async doctor(): Promise<DoctorCheck[]> { return []; }
}
