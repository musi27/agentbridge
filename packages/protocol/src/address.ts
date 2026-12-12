// Addresses `<agent>:<name>` (§5). Names are labels; ids are identity.
import { AGENT_TYPES, type AgentType } from './enums.ts';
import { LIMITS } from './limits.ts';

export const NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;
export interface Address { agent: AgentType; name: string }

export function parseAddress(s: string): Address | null {
  const i = s.indexOf(':');
  if (i <= 0) return null;
  const agent = s.slice(0, i); const name = s.slice(i + 1);
  if (!(AGENT_TYPES as readonly string[]).includes(agent) || !NAME_RE.test(name)) return null;
  return { agent: agent as AgentType, name };
}

/** One address, as a regular-expression source (no anchors). */
export const ADDRESS_SRC = '(?:claude|grok|fake|codex|antigravity):[A-Za-z0-9_-]{1,64}';
/**
 * The `peer` of an approval (§7.3): one address; for a group start, the invited members ("codex:auth, grok:researcher");
 * for a group accept or extend, the inviter and the other members ("claude:api (+ codex:auth, grok:researcher)").
 */
export const APPROVAL_PEER_SRC = `^${ADDRESS_SRC}(?:(?:, ${ADDRESS_SRC})+| \\(\\+ ${ADDRESS_SRC}(?:, ${ADDRESS_SRC})*\\))?$`;
export const APPROVAL_PEER_RE = new RegExp(APPROVAL_PEER_SRC);

/**
 * Members as an approval shows them (naming N4): full addresses, or `<agent>:<short id>` when the full form would not
 * fit in what Codex shows of one argument (LIMITS.codexDisplayChars). Never cut. `lead` (the inviter) goes first,
 * the others follow in parentheses; without a lead, the list alone.
 */
export function groupPeerLabel(members: ReadonlyArray<{ full: string; short: string }>, lead?: { full: string; short: string }): string {
  const fmt = (pick: 'full' | 'short'): string => {
    const rest = members.map((m) => m[pick]).join(', ');
    // no other member left (the rest declined): the lead alone, so the label still matches APPROVAL_PEER_RE
    return lead ? (members.length ? `${lead[pick]} (+ ${rest})` : lead[pick]) : rest;
  };
  const full = fmt('full');
  return full.length <= LIMITS.codexDisplayChars ? full : fmt('short');
}

export const formatAddress = (a: Address): string => `${a.agent}:${a.name}`;

/** Turn any display name into a valid address name; never returns ''. */
export function slugifyName(display: string): string {
  const s = display.normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9_-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
    .slice(0, LIMITS.nameChars);
  return s || 'unnamed';
}
