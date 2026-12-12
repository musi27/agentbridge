// Antigravity (§11b): one MCP server process serves every conversation of an `agy --hub` (the IDE starts one
// per opened folder), and each tool call names its conversation in _meta. So the server keeps one bridge
// link per conversation, each registered with that conversation's id and its own tag nonce, instead of binding to
// the first conversation and refusing the rest. A plain `agy` CLI process gets the same treatment; there the bridge
// keys the session by process, so a later conversation of that process takes the link over.
import { newNonce } from '@agentbridge/protocol';
import type { ToolResult } from '@agentbridge/protocol';

/** What a conversation's link must do: the BridgeClient surface the MCP server uses. */
export interface SessionLink {
  callTool(name: string, args: unknown): Promise<ToolResult>;
  start(): void;
  stop(): void;
}

export interface Routed {
  link: SessionLink;
  nonce: string;
  /** First call of this conversation: its SessionStart hook ran before the link existed, so the bridge had no
   *  standing instruction to give it then; the tool result carries it this once. */
  fresh: boolean;
}

/** Most conversations a server keeps links for; past this, the least recently used link is closed. */
export const MAX_CONVERSATIONS = 64;

export class ConversationLinks {
  readonly #make: (session: string, nonce: string) => SessionLink;
  readonly #max: number;
  readonly #links = new Map<string, { link: SessionLink; nonce: string }>();
  #stopped = false;

  constructor(make: (session: string, nonce: string) => SessionLink, max = MAX_CONVERSATIONS) {
    this.#make = make;
    this.#max = max;
  }

  get size(): number { return this.#links.size; }

  /** The link for this conversation (a subagent's call is routed to its root conversation), made on first use. */
  get(session: string): Routed | null {
    if (this.#stopped) return null;
    const have = this.#links.get(session);
    if (have) {
      this.#links.delete(session); this.#links.set(session, have); // most recent last
      return { ...have, fresh: false };
    }
    if (this.#links.size >= this.#max) {
      const [oldest, old] = this.#links.entries().next().value as [string, { link: SessionLink }];
      this.#links.delete(oldest); old.link.stop();
    }
    const nonce = newNonce();
    const link = this.#make(session, nonce);
    this.#links.set(session, { link, nonce });
    link.start();
    return { link, nonce, fresh: true };
  }

  stop(): void {
    this.#stopped = true;
    for (const { link } of this.#links.values()) link.stop();
    this.#links.clear();
  }
}
