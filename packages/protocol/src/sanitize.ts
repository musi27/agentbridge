// Sanitisation (§8.2). Pure functions; every remote-written label and body passes through here.
import { LIMITS } from './limits.ts';

// ANSI/VT escape sequences: CSI, OSC (BEL or ST terminated), other ESC sequences.
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
// C0 (except \t \n handled per function), DEL, C1.
const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g;
// Bidi controls and zero-width characters.
const BIDI_ZW_RE = /[؜​-‏‪-‮⁠-⁤⁦-⁩﻿]/g;

/** Labels (topics, names): one line, no controls/bidi/zero-width/escapes, collapsed whitespace, capped. */
export function sanitizeLabel(s: string, maxChars: number = LIMITS.topicChars): string {
  const out = s.replace(ANSI_RE, '').replace(/[\r\n\t]+/g, ' ').replace(CONTROL_RE, '').replace(BIDI_ZW_RE, '')
    .replace(/\s+/g, ' ').trim();
  return truncateChars(out, maxChars);
}

/** Bodies: strip escapes and controls except \n and \t; normalise CRLF/CR to \n. */
export function sanitizeBody(s: string): string {
  return s.replace(ANSI_RE, '').replace(/\r\n?/g, '\n').replace(CONTROL_RE, '');
}

export const utf8Bytes = (s: string): number => Buffer.byteLength(s, 'utf8');

/** Truncate to at most n Unicode code points without splitting a surrogate pair. */
export function truncateChars(s: string, n: number): string {
  const cps = Array.from(s);
  return cps.length <= n ? s : cps.slice(0, n).join('');
}

/** Preview: at most n code points, cut at a word boundary when one exists in the last 20%, with an ellipsis. */
export function preview(s: string, n: number): string {
  const flat = s.replace(/\s+/g, ' ').trim();
  const cps = Array.from(flat);
  if (cps.length <= n) return flat;
  const cut = cps.slice(0, n - 1).join('');
  const sp = cut.lastIndexOf(' ');
  return (sp > (n - 1) * 0.8 ? cut.slice(0, sp) : cut) + '…';
}

// Control, format (bidi, zero-width, invisible operators), private-use and unpaired surrogate code points.
const PROMPT_DROP_RE = /[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/gu;
// Best effort: secret-looking values (`Bearer x`, `API_KEY=x`, `"token": "x"`, `--password x`) become `•••`.
const SECRET_RES: ReadonlyArray<readonly [RegExp, string]> = [
  // well-known token shapes, wherever they appear (OpenAI/Anthropic, GitHub, Slack, AWS key id, GitLab, Google)
  [/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|A[KS]IA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35})/g, '•••'],
  // scheme://user:password@host
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:)[^\s/@]+@/gi, '$1•••@'],
  [/(authorization\s*:\s*(?:token|digest)\s+)[^\s"']+/gi, '$1•••'],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 •••'],
  // a password glued to its flag: mysql -pSECRET (mysqldump, mysqladmin, mariadb), sshpass -p SECRET
  [/(\b(?:mysql|mysqldump|mysqladmin|mariadb(?:-dump)?)\b[^|;&]*?\s-p)("[^"]*"|'[^']*'|[^\s"']+)/gi, '$1•••'],
  [/(\bsshpass\s+-p\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1•••'],
  [/([A-Za-z0-9_.-]*(?:token|secret|passw(?:or)?d|pwd|api[_-]?key|credential|auth)s?["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s"']+)/gi, '$1•••'],
  [/((?:^|\s)--?[A-Za-z0-9_-]*(?:token|secret|passw(?:or)?d|api[_-]?key)s?\s+)("[^"]*"|'[^']*'|\S+)/gi, '$1•••'],
];

/**
 * Text from another program's tool input (a command, a file name) that the menu bar shows read-only (§7.3, 0.4.7).
 * One line; escape sequences, controls, bidi and zero-width characters removed; compatibility look-alikes folded
 * (NFKC: fullwidth letters, ligatures); values after words like `token=` or `--password` replaced with `•••`;
 * at most `max` code points, cut with an ellipsis. Work is bounded for huge inputs.
 */
export function sanitizePromptText(s: unknown, max: number): string {
  if (typeof s !== 'string' || max <= 0) return '';
  const flat = s.slice(0, Math.max(256, max * 8)).replace(ANSI_RE, '').normalize('NFKC')
    .replace(/\s+/gu, ' ').replace(PROMPT_DROP_RE, '');
  const clean = SECRET_RES.reduce((acc, [re, to]) => acc.replace(re, to), flat).replace(/ {2,}/g, ' ').trim();
  const cps = Array.from(clean);
  return cps.length <= max ? clean : cps.slice(0, max - 1).join('').trimEnd() + '…';
}
