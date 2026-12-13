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
// Best effort: secret-looking values (`Bearer x`, `API_KEY=x`, `"token": "x"`, `--password x`, `DB_PASS=x`,
// `curl -u user:x`, Stripe keys) become `•••`. Shell commands are cut to program names first (`shellSummary`).
const SECRET_RES: ReadonlyArray<readonly [RegExp, string]> = [
  // well-known token shapes, wherever they appear (OpenAI/Anthropic, GitHub, Slack, AWS key id, GitLab, Google, Stripe)
  [/\b(?:[rsp]k_(?:live|test)_[A-Za-z0-9]{8,}|whsec_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|A[KS]IA[0-9A-Z]{16}|glpat-[A-Za-z0-9_-]{20,}|AIza[0-9A-Za-z_-]{35})/g, '•••'],
  // scheme://user:password@host
  [/\b([a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:)[^\s/@]+@/gi, '$1•••@'],
  [/(authorization\s*:\s*(?:token|digest)\s+)[^\s"']+/gi, '$1•••'],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 •••'],
  // a password glued to its flag: mysql -pSECRET (mysqldump, mysqladmin, mariadb), sshpass -p SECRET
  [/(\b(?:mysql|mysqldump|mysqladmin|mariadb(?:-dump)?)\b[^|;&]*?\s-p)("[^"]*"|'[^']*'|[^\s"']+)/gi, '$1•••'],
  [/(\bsshpass\s+-p\s*)("[^"]*"|'[^']*'|\S+)/gi, '$1•••'],
  // user:password after curl -u / --user / --proxy-user (the user name stays)
  [/((?:\s--(?:proxy-)?user(?:=|\s+)|\b(?:curl|wget)\b[^|;&]*?\s-[uU]\s*)(["'])[^"':]*:)[^"']*\2/gi, '$1•••$2'],
  [/((?:\s--(?:proxy-)?user(?:=|\s+)|\b(?:curl|wget)\b[^|;&]*?\s-[uU]\s*)[^\s:"']*:)("[^"]*"|'[^']*'|[^\s"']+)/gi, '$1•••'],
  // a password piped into sudo -S: echo SECRET | sudo -S
  [/(\b(?:echo|printf)\s+)("[^"]*"|'[^']*'|[^\s|]+)(\s*\|\s*sudo\s(?:[^|;&]*\s)?-[A-Za-z]*S)/g, '$1•••$3'],
  // AWS secrets as a separate word: aws configure set aws_secret_access_key VALUE
  [/(\baws_(?:secret_access_key|session_token)["']?(?:\s*[:=]\s*|\s+))("[^"]*"|'[^']*'|[^\s"']+)/gi, '$1•••'],
  // DB_PASS=x, PGPASS=x, pass: x (not bypass=, compass=)
  [/(\b(?:[A-Za-z0-9.-]*[_.-]|pg|my)?pass(?:phrase|wd)?s?["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s"']+)/gi, '$1•••'],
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

/** Tool names whose input is a shell command: Claude Code's Bash, Codex's shell tools. Their rows show program names only. */
export const SHELL_PROMPT_TOOLS: ReadonlySet<string> = new Set(['Bash', 'shell', 'exec_command', 'local_shell', 'unified_exec']);
/** Appended when a shell command's arguments, assignments or redirections were left out. */
export const SHELL_ARGS_HINT = '(+ args)';
// Shown before the program, without its options. Every other wrapper is skipped and not shown.
const SHELL_SHOWN_WRAPPERS = new Set(['sudo', 'doas']);
const SHELL_HIDDEN_WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'timeout', 'if', 'then', 'else', 'elif', 'while', 'until', 'do', '!']);
// Words that end a compound command, or start one whose next words aren't a program (`for f in …`, `case $x in`).
const SHELL_NO_PROGRAM = new Set(['for', 'select', 'case', 'esac', 'done', 'fi', 'in']);
// Wrapper options that take the next word as their value (`sudo -u bob`, `env -u VAR`, `nice -n 5`).
const SHELL_WRAPPER_VALUE_OPTS: Readonly<Record<string, ReadonlySet<string>>> = {
  sudo: new Set(['-u', '-g', '-U', '-C', '-D', '-h', '-p', '-r', '-t', '-T', '-R']), doas: new Set(['-u', '-C']),
  env: new Set(['-u', '-S', '-C', '-P']), nice: new Set(['-n']), timeout: new Set(['-s', '-k']),
};
// Programs whose next word is a subcommand (`git diff`, `npm run`): it is shown when it looks like one.
const SHELL_SUBCOMMAND_PROGRAMS = new Set([
  'git', 'gh', 'npm', 'pnpm', 'yarn', 'bun', 'deno', 'cargo', 'go', 'swift', 'docker', 'podman', 'kubectl', 'helm',
  'brew', 'pip', 'pip3', 'uv', 'poetry', 'terraform', 'gcloud', 'aws', 'az', 'systemctl', 'launchctl', 'xcrun',
  'vercel', 'wrangler', 'firebase', 'supabase', 'rustup', 'conda', 'apt', 'apt-get', 'dnf', 'agentbridge', 'claude', 'codex',
]);
const SHELL_PROGRAM_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,39}$/;
const SHELL_SUBCOMMAND_RE = /^[a-z][a-z0-9-]{0,24}$/;
const SHELL_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
const SHELL_MAX_PROGRAMS = 8;

interface ShellWord { text: string; plain: boolean }
interface ShellSegment { op: string; words: ShellWord[] }

/** Splits a command into simple commands at `|`, `||`, `&&`, `;`, `&`, newlines and parentheses. Quotes, `$(…)` and
 *  backticks stay inside their word; comments and here-document bodies are dropped. Not a full shell parser. */
function shellSegments(cmd: string): ShellSegment[] {
  const segs: ShellSegment[] = [{ op: '', words: [] }];
  const heredocs: string[] = [];
  let word = ''; let plain = true; let inWord = false;
  const endWord = (): void => { if (inWord) segs[segs.length - 1]!.words.push({ text: word, plain }); word = ''; plain = true; inWord = false; };
  const split = (op: string): void => { endWord(); segs.push({ op, words: [] }); };
  let i = 0;
  while (i < cmd.length) {
    const c = cmd[i]!;
    if (c === '\\' && cmd[i + 1] === '\n') { i += 2; continue; }
    if (c === '\n') {
      split(';'); i++;
      while (heredocs.length) { // skip each here-document's body, up to its delimiter line
        const delim = heredocs.shift()!;
        for (;;) {
          const nl = cmd.indexOf('\n', i); const line = cmd.slice(i, nl < 0 ? cmd.length : nl);
          i = nl < 0 ? cmd.length : nl + 1;
          if (line.trim() === delim || nl < 0) break;
        }
      }
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') { endWord(); i++; continue; }
    if (c === '#' && !inWord) { while (i < cmd.length && cmd[i] !== '\n') i++; continue; }
    if (c === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<') { // here-document: remember its delimiter
      endWord(); i += 2; if (cmd[i] === '-') i++;
      while (cmd[i] === ' ' || cmd[i] === '\t') i++;
      const m = /^(?:'([^']*)'|"([^"]*)"|\\?([^\s;&|()<>]+))/.exec(cmd.slice(i));
      if (m) { heredocs.push(m[1] ?? m[2] ?? m[3]!); i += m[0].length; }
      segs[segs.length - 1]!.words.push({ text: '<<', plain: false });
      continue;
    }
    const prev = word[word.length - 1];
    if (c === '&' && (prev === '>' || prev === '<' || cmd[i + 1] === '>')) { word += c; inWord = true; plain = false; i++; continue; }
    const two = cmd.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === '|&' || two === ';;') { split(two === '|&' ? '|' : two === ';;' ? ';' : two); i += 2; continue; }
    if (c === '|' || c === ';' || c === '&') { split(c); i++; continue; }
    if (c === '(' || c === ')' || c === '{' && !inWord && /[\s]/.test(cmd[i + 1] ?? ' ') || c === '}' && !inWord) { split(';'); i++; continue; }
    inWord = true;
    if (c === "'") { const e = cmd.indexOf("'", i + 1); word += cmd.slice(i + 1, e < 0 ? cmd.length : e); plain = false; i = e < 0 ? cmd.length : e + 1; continue; }
    if (c === '"') {
      let j = i + 1;
      while (j < cmd.length && cmd[j] !== '"') { if (cmd[j] === '\\') j++; j++; }
      word += cmd.slice(i + 1, Math.min(j, cmd.length)); plain = false; i = j + 1; continue;
    }
    if (c === '\\') { word += cmd[i + 1] ?? ''; plain = false; i += 2; continue; }
    if (c === '`' || (c === '$' && cmd[i + 1] === '(')) { // command substitution: one opaque part of the word
      let j = i + 1; let depth = 0;
      if (c === '`') { while (j < cmd.length && cmd[j] !== '`') j++; } else {
        for (; j < cmd.length; j++) { if (cmd[j] === '(') depth++; else if (cmd[j] === ')' && --depth === 0) break; }
      }
      word += cmd.slice(i, j + 1); plain = false; i = j + 1; continue;
    }
    if (c === '$' || c === '*' || c === '?' || c === '<' || c === '>' || c === '~') plain = false;
    word += c; i++;
  }
  endWord();
  return segs;
}

/** One simple command → its shown label (`sudo ls`, `git diff`, `curl`), or '' when no safe program name is found. */
function shellLabel(words: ShellWord[]): { label: string; dropped: boolean } {
  let k = 0; let dropped = false; const shown: string[] = [];
  const skipAssignments = (): void => { while (k < words.length && SHELL_ASSIGNMENT_RE.test(words[k]!.text)) { k++; dropped = true; } };
  skipAssignments();
  for (;;) {
    const w = words[k]?.text;
    if (!w || !(SHELL_SHOWN_WRAPPERS.has(w) || SHELL_HIDDEN_WRAPPERS.has(w))) break;
    if (SHELL_SHOWN_WRAPPERS.has(w)) shown.push(w);
    k++;
    const valueOpts = SHELL_WRAPPER_VALUE_OPTS[w];
    while (k < words.length && words[k]!.text.startsWith('-')) { dropped = true; if (valueOpts?.has(words[k]!.text)) k++; k++; }
    if (w === 'timeout' && /^\d/.test(words[k]?.text ?? '')) { k++; dropped = true; }
    skipAssignments();
  }
  const first = words[k];
  if (first && SHELL_NO_PROGRAM.has(first.text)) return { label: '', dropped: dropped || words.length > k + 1 };
  const program = first && first.plain ? first.text.slice(first.text.lastIndexOf('/') + 1) : '';
  if (!SHELL_PROGRAM_RE.test(program)) return { label: '', dropped: true };
  shown.push(program); k++;
  const sub = words[k];
  if (sub && sub.plain && SHELL_SUBCOMMAND_PROGRAMS.has(program) && SHELL_SUBCOMMAND_RE.test(sub.text)) { shown.push(sub.text); k++; }
  return { label: shown.join(' '), dropped: dropped || k < words.length };
}

/**
 * What a "Needs you" row shows for a shell command (§7.3): the program of each simple command, never its arguments.
 * Leading `VAR=value` assignments are skipped; `sudo`/`doas` are shown without their options; `env`, `command`, `exec`,
 * `nohup`, `time`, `nice` and `timeout` are skipped; a path keeps its last part (`/usr/bin/curl` → `curl`); a few
 * programs keep a subcommand that looks like one (`git diff`, `npm run`). Programs are joined by the operator before
 * them (`|`, `&&`, `||`, `;`, `&`), at most 8; ` (+ args)` marks anything left out (arguments, assignments,
 * redirections, more programs). Shell keywords (`if`, `do`, `for … in`) are skipped. A word that isn't a plain
 * program name (`$(…)`, quoted, globbed) is never shown. Applying it again gives the same line.
 */
export function shellSummary(command: string, max: number): string {
  if (typeof command !== 'string' || max <= 0) return '';
  const segs = shellSegments(command.slice(0, 4096));
  const parts: string[] = []; let dropped = command.length > 4096; let n = 0;
  for (const s of segs) {
    if (!s.words.length) continue;
    const { label, dropped: d } = shellLabel(s.words);
    dropped ||= d;
    if (!label) continue;
    if (n++ >= SHELL_MAX_PROGRAMS) { dropped = true; continue; }
    if (parts.length) parts.push(s.op || ';');
    parts.push(label);
  }
  if (!parts.length) return '';
  const line = parts.join(' ').replace(/ ;/g, ';') + (dropped ? ` ${SHELL_ARGS_HINT}` : '');
  return sanitizePromptText(line, max);
}
