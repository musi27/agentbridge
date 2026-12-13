// What the bridge reads about an Antigravity host process (§11b): whether it runs several conversations (`agy --hub`,
// the IDE and desktop app), and whether it would skip the user's prompt for bridge_confirm. Antigravity's hooks carry
// no permission mode, so the bridge looks at the process's own command line and its settings file instead.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Does this process serve several conversations? The IDE starts `agy --hub …` per opened folder; the desktop app runs
 * every conversation, whatever its folder, in its own `language_server … --subclient_type hub`.
 */
export const isSharedAntigravity = (args: string): boolean => /(^|\s)--hub(\s|=|$)|(^|\s)--subclient_type[= ]hub(\s|$)/.test(args);

/** Why an IDE or desktop-app conversation can't approve in chat (§11b): its auto-run preset (Turbo) is out of sight. */
export const HUB_CANNOT_CONFIRM = "it runs in the Antigravity IDE or desktop app, whose auto-run settings (such as Turbo) agentbridge can't see";

/** The settings file the process reads: `--app_data_dir=<name>` under ~/.gemini (the CLI's is antigravity-cli). */
export function antigravitySettingsPath(args: string, home: string): string {
  const m = /(?:^|\s)--app_data_dir[= ]([A-Za-z0-9._-]+)/.exec(args);
  return join(home, '.gemini', m ? m[1]! : 'antigravity-cli', 'settings.json');
}

/** `toolPermission` from a settings JSON text; undefined when unset, null when the text isn't a JSON object. */
export function toolPermissionOf(text: string): string | undefined | null {
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
    const t = (v as Record<string, unknown>)['toolPermission'];
    return typeof t === 'string' ? t : undefined;
  } catch { return null; }
}

/**
 * Why this Antigravity process would run bridge_confirm without asking the user, or null if it asks. Verified on
 * agy 1.5.30: `--dangerously-skip-permissions` and `toolPermission: "always-proceed"` (settings file, `/config`, or
 * `--settings`) both skip the force_ask prompt; deny rules don't stop them. Anything unreadable counts as skipping.
 */
export function antigravityUnsafe(args: string | null, home: string, read: (p: string) => string = (p) => readFileSync(p, 'utf8')): string | null {
  if (args === null) return 'agentbridge could not read how this session was started';
  if (/(^|\s)--dangerously-skip-permissions(\s|=|$)/.test(args)) return 'started with --dangerously-skip-permissions';
  if (/always-proceed/.test(args)) return 'started with Tool Permission "always-proceed"';
  const inline = /(?:^|\s)--settings[= ](\S+)/.exec(args)?.[1];
  if (inline && !inline.startsWith('{')) {
    // a settings file for this session only
    let text: string;
    try { text = read(inline); } catch { return 'agentbridge could not read the --settings file of this session'; }
    const t = toolPermissionOf(text);
    if (t === null) return 'agentbridge could not read the --settings file of this session';
    if (t === 'always-proceed') return 'its --settings file sets Tool Permission to "always-proceed"';
  }
  let text: string | null;
  try { text = read(antigravitySettingsPath(args, home)); } catch (e) { text = (e as NodeJS.ErrnoException).code === 'ENOENT' ? null : ''; }
  if (text === null) return null; // no settings file: Antigravity's default asks
  const t = toolPermissionOf(text);
  if (t === null) return 'agentbridge could not read Antigravity\'s settings.json';
  if (t === 'always-proceed') return 'Tool Permission is "always-proceed" in /config';
  return null;
}
