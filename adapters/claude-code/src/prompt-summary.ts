// "Needs you" rows for a session's own permission prompt (0.4.7, SPEC §10): what the PermissionRequest hook reports.
// Read-only: the hook never answers the prompt (it prints nothing), and the bridge only shows a row. The tool input is
// written by the model (or by whatever it read), so everything here is untrusted text: only the tool's name and a short
// cleaned summary leave this process, never a command's arguments, a patch or file contents.
import { sanitizePromptText, shellSummary, SHELL_PROMPT_TOOLS } from '@agentbridge/protocol';
import { TOOL_NAME_PREFIX } from './version.ts';

/** The tool name shown in the row, at most this many characters. */
export const PROMPT_TOOL_CHARS = 60;
/** The summary of the command or file, at most this many characters. */
export const PROMPT_SUMMARY_CHARS = 160;

/** agentbridge's own tools, in Claude Code and in Codex. Their prompts (bridge_confirm) are never reported. */
export const OWN_TOOL_PREFIXES = [TOOL_NAME_PREFIX.replace(/agentbridge__$/, ''), 'mcp__agentbridge__'] as const;

export function isOwnTool(name: string): boolean {
  return OWN_TOOL_PREFIXES.some((p) => name.startsWith(p));
}

/**
 * A matcher regex for "any tool whose name does not start with `prefix`", without lookahead: Codex matches with Rust's
 * regex crate, which has none. `^(?:[^m]|m[^c]|mc[^p]|…)`. The hook checks the name again (`isOwnTool`).
 */
export function notPrefixMatcher(prefix: string): string {
  const esc = (c: string): string => c.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
  const alts = [...prefix].map((c, i) => `${[...prefix.slice(0, i)].map(esc).join('')}[^${esc(c)}]`);
  return `^(?:${alts.join('|')})`;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const lastSegment = (p: string): string => p.replace(/\/+$/, '').split('/').pop() || p;

/** `mcp__plugin_x_server__tool` / `mcp__server__tool` → `server: tool`; anything else is kept. */
export function toolLabel(name: string): string {
  const m = /^mcp__(?:plugin_[^_]+_)?(.+?)__(.+)$/.exec(name);
  return sanitizePromptText(m ? `${m[1]}: ${m[2]}` : name, PROMPT_TOOL_CHARS);
}

/** Files a Codex apply_patch touches: `*** Update File: src/a.ts` → `a.ts`. */
function patchFiles(patch: string): string | null {
  const files = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((m) => lastSegment(m[1]!.trim()));
  return files.length ? [...new Set(files)].join(', ') : null;
}

/** A shell tool's command as one line. Codex can send argv: `["bash", "-lc", "<script>"]` is the script itself. */
function shellCommand(c: unknown): string | null {
  if (!Array.isArray(c)) return str(c);
  const argv = c.filter((x): x is string => typeof x === 'string');
  if (argv.length === 3 && /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh$/.test(argv[0]!) && /^-[a-z]*c$/.test(argv[1]!)) return argv[2]!;
  return argv.length ? argv.join(' ') : null;
}

/** A short line about what the tool wants to do: the command's programs, the file's name, the host. Empty when unsure. */
export function promptSummary(tool: string, input: unknown): string {
  const i = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  let s: string | null = null;
  if (SHELL_PROMPT_TOOLS.has(tool)) {
    // program names only, never arguments: a command line can carry passwords and keys in any form (§7.3)
    const c = shellCommand(i['command'] ?? i['cmd']);
    return c ? shellSummary(c, PROMPT_SUMMARY_CHARS) : '';
  } else if (tool === 'apply_patch') {
    const p = str(i['command']) ?? str(i['patch']) ?? str(i['input']);
    s = p ? patchFiles(p) : null;
  } else if (['Edit', 'MultiEdit', 'Write', 'Read', 'NotebookEdit'].includes(tool)) {
    const p = str(i['file_path']) ?? str(i['notebook_path']) ?? str(i['path']);
    s = p ? lastSegment(p) : null;
  } else if (tool === 'WebFetch') {
    try { s = new URL(str(i['url']) ?? '').host || null; } catch { s = null; }
  } else if (tool === 'WebSearch') s = str(i['query']);
  else if (tool === 'Glob' || tool === 'Grep') s = str(i['pattern']);
  else if (tool === 'Task' || tool === 'Agent') s = str(i['description']);
  else if (tool === 'Skill') s = str(i['skill']) ?? str(i['command']);
  // MCP tools and anything else: their arguments can be anything, so only the tool's name is shown
  return s ? sanitizePromptText(s, PROMPT_SUMMARY_CHARS) : '';
}
