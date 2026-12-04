import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runsIn, sessionPlace } from '../src/place.ts';

const ITERM = { TERM_PROGRAM: 'iTerm.app', ITERM_SESSION_ID: 'w0t1p0:AAAA-1111', __CFBundleIdentifier: 'com.googlecode.iterm2' };
const DESKTOP = { CLAUDE_CODE_HOST_SESSION_ID: 'local_1111-2222', __CFBundleIdentifier: 'com.anthropic.claudefordesktop' };

test('sessionPlace: the exact session in the Claude app and iTerm, only the app elsewhere', () => {
  assert.equal(sessionPlace(DESKTOP, 'claude', 'claude_app'), 'claude_app:local_1111-2222');
  assert.equal(sessionPlace(ITERM, 'claude', 'terminal'), 'iterm:w0t1p0:AAAA-1111');
  assert.equal(sessionPlace({ TERM_PROGRAM: 'Apple_Terminal' }, 'claude', 'terminal'), 'terminal');
  assert.equal(sessionPlace({ TERM_PROGRAM: 'ghostty' }, 'codex', 'terminal'), 'ghostty');
  assert.equal(sessionPlace({ TERM_PROGRAM: 'vscode' }, 'claude', 'terminal'), 'vscode');
  assert.equal(sessionPlace({ TERM_PROGRAM: 'vscode', __CFBundleIdentifier: 'com.todesktop.230313mzl4w4u92' }, 'claude', 'terminal'), 'cursor');
  assert.equal(sessionPlace({}, 'claude', 'terminal'), undefined);
  assert.equal(sessionPlace({}, 'claude', 'claude_app'), undefined);
});

test('sessionPlace: inherited variables never name the wrong session or app', () => {
  // claude started in a terminal that the Claude app opened, or in the background by one of its sessions
  assert.equal(sessionPlace(DESKTOP, 'claude', 'terminal'), undefined);
  assert.equal(sessionPlace(DESKTOP, 'claude', null), undefined);
  // tmux and VS Code started from an iTerm tab
  assert.equal(sessionPlace({ ...ITERM, TERM_PROGRAM: 'tmux', TMUX: '/tmp/t,1,0' }, 'claude', 'terminal'), 'iterm');
  assert.equal(sessionPlace({ ...ITERM, TERM_PROGRAM: 'vscode' }, 'claude', 'terminal'), 'vscode');
  // another editor built on VS Code
  assert.equal(sessionPlace({ TERM_PROGRAM: 'vscode', __CFBundleIdentifier: 'com.example.editor' }, 'claude', 'terminal'), undefined);
  // Codex's shared background process keeps the variables of the tab that first started it
  assert.equal(sessionPlace(ITERM, 'codex', null), undefined);
});

test('runsIn: a tty, the Claude app itself, or the background', () => {
  const run = (tty: string, parent: string): unknown => runsIn(10, (field, pid) => ({ tty, ppid: '9', comm: pid === '9' ? parent : '' })[field]!);
  assert.equal(run('ttys004', '-zsh'), 'terminal');
  assert.equal(run('??', '/Applications/Claude.app/Contents/Helpers/disclaimer'), 'claude_app');
  assert.equal(run('??', '/Applications/Claude.app/Contents/MacOS/Claude'), 'claude_app');
  assert.equal(run('??', '/bin/zsh'), null);
  assert.equal(run('??', '/x/claude-code/2.1.0/claude.app/Contents/MacOS/claude'), null);
  assert.equal(runsIn(10, () => { throw new Error('gone'); }), null);
});
