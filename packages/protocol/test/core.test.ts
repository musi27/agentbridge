import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ulid, isUlid, shortId, newNonce, NONCE_RE, parseAddress, slugifyName, sanitizeLabel, sanitizeBody, sanitizePromptText, shellSummary, preview, truncateChars, LIMITS, DIRECTION_FOR_KIND, REASONS } from '../src/index.ts';

test('ulid: format, uniqueness, monotonic within a millisecond', () => {
  const now = Date.now(); const ids = Array.from({ length: 2000 }, () => ulid(now));
  for (const id of ids) assert.ok(isUlid(id), id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual([...ids].sort(), ids);
  assert.ok(ulid(now + 1) > ids.at(-1)!);
  assert.equal(shortId('01JD0000000000000000000000').length, 6);
});

test('nonce: 8 lowercase hex, varies', () => {
  const a = newNonce(), b = newNonce();
  assert.match(a, NONCE_RE); assert.notEqual(a, b);
});

test('addresses parse strictly', () => {
  assert.deepEqual(parseAddress('grok:researcher'), { agent: 'grok', name: 'researcher' });
  for (const bad of ['researcher', 'grok:', ':x', 'gpt:x', 'grok:a b', 'grok:' + 'a'.repeat(65), 'claude:x:y']) assert.equal(parseAddress(bad), null, bad);
  assert.equal(slugifyName('Auth Refactor (v2) é'), 'Auth-Refactor-v2-e');
  assert.equal(slugifyName('!!!'), 'unnamed');
});

test('sanitizeLabel strips controls, bidi, zero-width, escapes, newlines; caps', () => {
  const evil = 'Hi‮​there\u0007\u001b[31mRED\u001b[0m\nline2\t\u0085x\u001b]0;title\u0007';
  assert.equal(sanitizeLabel(evil), 'HithereRED line2 x');
  assert.equal(Array.from(sanitizeLabel('😀'.repeat(200))).length, LIMITS.topicChars);
  assert.equal(sanitizeLabel('  a   b  '), 'a b');
});

test('sanitizeBody keeps \\n and \\t, strips others, normalises CR', () => {
  assert.equal(sanitizeBody('a\r\nb\rc\td\u0000e\u001b[2Jf'), 'a\nb\nc\tdef');
});

test('truncate and preview never split surrogates; preview cuts at word boundary', () => {
  assert.equal(truncateChars('😀😀😀', 2), '😀😀');
  const p = preview('word '.repeat(100), 50); assert.ok(Array.from(p).length <= 50); assert.ok(p.endsWith('…')); assert.ok(!p.includes('wor…'));
  assert.equal(preview('short', 50), 'short');
});

test('enum invariants', () => {
  assert.deepEqual(DIRECTION_FOR_KIND, { start: 'outgoing', accept: 'incoming', extend: 'none' });
  assert.ok((REASONS as readonly string[]).includes('recipient_unreachable'));
  assert.equal(new Set(REASONS).size, REASONS.length);
});

test('setup marker: live while its pid runs and it is fresh; stale or malformed markers are ignored', async () => {
  const { formatSetupMarker, setupMarkerLive, SETUP_MARKER_STALE_MS } = await import('../src/setup-marker.ts');
  const now = 1_000_000_000_000;
  assert.equal(setupMarkerLive(formatSetupMarker(42, now), now + 1000, () => true), true);
  assert.equal(setupMarkerLive(formatSetupMarker(42, now), now + 1000, () => false), false); // pid dead
  assert.equal(setupMarkerLive(formatSetupMarker(42, now), now + SETUP_MARKER_STALE_MS, () => true), false); // stale
  assert.equal(setupMarkerLive('garbage', now, () => true), false);
  assert.equal(setupMarkerLive(null, now, () => true), false);
});

// "Needs you" permission-prompt rows (§7.3). Fake values, split so secret scanners don't flag this file.
const RK = 'r' + 'k_live_' + 'A1b2C3d4'.repeat(3); const AWS_SECRET = 'wJalr' + 'XUtnFEMI/K7MDENG/bPxRfiCY';
const PT = (s: string): string => sanitizePromptText(s, 160);

test('shellSummary: program names only; assignments, sudo/env and arguments left out', () => {
  const cases: Array<[string, string]> = [
    ['ls', 'ls'],
    ['git diff', 'git diff'],
    ['curl -u admin:hunter2 https://api.example.com', 'curl (+ args)'],
    [`STRIPE=${RK} node pay.js`, 'node (+ args)'],
    ['export DB_PASS=hunter2', 'export (+ args)'],
    ['echo hunter2 | sudo -S ls', 'echo | sudo ls (+ args)'],
    [`aws configure set aws_secret_access_key ${AWS_SECRET}`, 'aws configure (+ args)'],
    ['/usr/local/bin/curl -s https://example.com', 'curl (+ args)'],
    ['sudo -u bob env A=1 timeout 10 python3 x.py', 'sudo python3 (+ args)'],
    ['cd /work && make 2>&1 | tee log', 'cd && make | tee (+ args)'],
    ['( cd x; make ) || exit 1', 'cd; make || exit (+ args)'],
    ['for f in *.md; do wc -l "$f"; done', 'wc (+ args)'],
    ['cat <<\'EOF\' > .env\nTOKEN=hunter2\nhunter2\nEOF\nls', 'cat; ls (+ args)'],
    ['x=$(security find-generic-password -w); curl -H "$x" https://api.example.com', 'curl (+ args)'],
    ['echo "a;b && hunter2" && ls', 'echo && ls (+ args)'],
    ['$(echo rm) -rf /', ''],
    ['"/tmp/my tool" --key hunter2', ''],
    ['a; b; c; d; e; f; g; h; i; j', 'a; b; c; d; e; f; g; h (+ args)'],
    ['', ''],
  ];
  for (const [cmd, want] of cases) {
    const got = shellSummary(cmd, 160);
    assert.equal(got, want, cmd);
    assert.equal(shellSummary(got, 160), got, `idempotent: ${got}`); // the bridge applies it again to what the hook sent
    for (const secret of ['hunter2', RK, AWS_SECRET]) assert.ok(!got.includes(secret), `${cmd} leaks`);
  }
  assert.ok([...shellSummary(Array.from({ length: 8 }, () => 'p'.repeat(39)).join(' | '), 40)].length <= 40);
});

test('sanitizePromptText masks secret-looking values in any text still shown', () => {
  // listed in the 0.4.7 review: now masked
  assert.equal(PT('curl -u admin:hunter2 https://api.example.com'), 'curl -u admin:••• https://api.example.com');
  assert.equal(PT('curl --user admin:hunter2 u'), 'curl --user admin:••• u');
  assert.equal(PT('curl --user=admin:hunter2 u'), 'curl --user=admin:••• u');
  assert.equal(PT('curl -s -u "admin:hun ter2" u'), 'curl -s -u "admin:•••" u');
  assert.equal(PT(`STRIPE=${RK} node pay.js`), 'STRIPE=••• node pay.js');
  assert.equal(PT('s' + 'k_live_abcdefgh12 ' + 'p' + 'k_test_abcdefgh12'), '••• •••');
  assert.equal(PT('export DB_PASS=hunter2'), 'export DB_PASS=•••');
  assert.equal(PT('PASS=hunter2 make'), 'PASS=••• make');
  assert.equal(PT('echo hunter2 | sudo -S ls'), 'echo ••• | sudo -S ls');
  assert.equal(PT(`aws configure set aws_secret_access_key ${AWS_SECRET}`), 'aws configure set aws_secret_access_key •••');
  // masked before, still masked
  assert.equal(PT('psql postgres://bob:pw@db/x'), 'psql postgres://bob:•••@db/x');
  assert.equal(PT('curl -H "X-Api-Key: abc123" u'), 'curl -H "X-Api-Key: •••" u');
  assert.equal(PT('mysql -ppw shop'), 'mysql -p••• shop');
  assert.equal(PT('gh auth login --with-token hunter2'), 'gh auth login --with-token •••');
  assert.equal(PT('curl -H "Authorization: Bearer abcdefghijklmnop" u'), 'curl -H "Authorization: Bearer •••" u');
  assert.equal(PT('sshpass -p hunter2 ssh host'), 'sshpass -p ••• ssh host');
  const gh = 'gh' + 'p_' + 'A1b2'.repeat(9); const sk = 's' + 'k-proj-' + 'Zz09'.repeat(6); const aws = 'AK' + 'IA' + 'ABCDEFGHIJ234567';
  assert.equal(PT(`echo ${gh} ${sk} ${aws}`), 'echo ••• ••• •••');
  // ordinary text is left alone
  for (const ok of ['bypass=1 compass: north', 'sort -u a:b', 'docker run -u 1000:1000 img', 'passwd', 'npm run build -- -p 3000 && open https://example.com/a:b', 'grep -p pattern skills.md'])
    assert.equal(PT(ok), ok);
});
