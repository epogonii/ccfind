#!/usr/bin/env node
// End-to-end tests for ccfind. No dependencies, no network, no fixtures.
//
// Everything runs against a corpus this script writes into its own mkdtemp
// directory, with CCFIND_CONFIG_DIR pointed at it, so the real transcripts in
// ~/.claude/projects and the real index in ~/.claude/ccfind are never read and
// never written. The `open` tests use stub scripts on a PATH that holds nothing
// else, so no terminal emulator is ever actually launched.
//
//   node test/run.mjs

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'skills', 'ccfind', 'scripts', 'ccfind.mjs');
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ccfind-test-'));
const CONFIG = path.join(ROOT, '.claude');
const STUBS = path.join(ROOT, 'stubs');

// A test that writes to the real config directory would destroy the user's
// index, so refuse to run unless the target really is a throwaway.
if (!fs.realpathSync(ROOT).startsWith(fs.realpathSync(os.tmpdir()))) {
  console.error('test: refusing to run outside the temp directory');
  process.exit(1);
}

let pass = 0;
const failures = [];
function ok(name, cond, detail) {
  if (cond) { pass++; return; }
  failures.push(detail ? `${name}\n    ${String(detail).replace(/\n/g, '\n    ')}` : name);
}
function eq(name, got, want) {
  ok(name, got === want, `expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`);
}

// ------------------------------------------------------------------ the corpus

const DAY = 86400000;
const now = Date.now();
const iso = (msAgo) => new Date(now - msAgo).toISOString();

function write(project, id, entries) {
  const dir = path.join(CONFIG, 'projects', project);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), entries.map((e) => JSON.stringify(e)).join('\n') + '\n');
}

// A session with a title, N user turns, and one tool call with its output.
function session({ project, id, title, cwd, turns, at, tool }) {
  const base = { sessionId: id, cwd, gitBranch: 'main', version: '2.0.31', userType: 'external', isSidechain: false };
  const out = [{ type: 'ai-title', aiTitle: title, sessionId: id }];
  turns.forEach(([ask, say], i) => {
    const ts = iso(at - i * 60000);
    out.push({ ...base, type: 'user', uuid: `u${i}`, parentUuid: null, timestamp: ts,
      message: { role: 'user', content: [{ type: 'text', text: ask }] } });
    out.push({ ...base, type: 'assistant', uuid: `a${i}`, parentUuid: `u${i}`, timestamp: ts,
      message: { role: 'assistant', content: [{ type: 'text', text: say }] } });
  });
  if (tool) {
    const ts = iso(at);
    out.push({ ...base, type: 'assistant', uuid: 'tc', parentUuid: 'u0', timestamp: ts,
      message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: tool[0] } }] } });
    out.push({ ...base, type: 'user', uuid: 'tr', parentUuid: 'tc', timestamp: ts,
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: tool[1] }] }] } });
  }
  return out;
}

const RECENT = '11111111-1111-4111-8111-111111111111';
const MID = '22222222-2222-4222-8222-222222222222';
const OLD = '33333333-3333-4333-8333-333333333333';
const TITLED = '44444444-4444-4444-8444-444444444444';
const INJECT = '55555555-5555-4555-8555-555555555555';

write('-home-dev-web', RECENT, session({
  project: '-home-dev-web', id: RECENT, title: 'zorblatt rollout', cwd: '/home/dev/web',
  at: 3600000,
  turns: [['the zorblatt handler drops every second request', 'the retry budget is exhausted before the second attempt'],
          ['does raising the budget help', 'it does, three retries is enough'],
          ['ship it', 'deployed']],
  tool: ['kubectl logs zorblatt-0', 'quibbleflux timeout after 30s'],
}));

write('-home-dev-api', MID, session({
  project: '-home-dev-api', id: MID, title: 'zorblatt schema', cwd: '/home/dev/api',
  at: 3 * DAY,
  turns: [['zorblatt column type is wrong in the migration', 'it needs bigint, not int']],
}));

write('-home-dev-api', OLD, session({
  project: '-home-dev-api', id: OLD, title: 'zorblatt origins', cwd: '/home/dev/api',
  at: 100 * DAY,
  turns: [['where did the name zorblatt come from', 'a placeholder nobody renamed']],
}));

// Title only, no conversation: the index has to invent one exchange for it, and
// that is exactly the bookkeeping the per-file exchange slice has to get right.
write('-home-dev-web', TITLED, [{ type: 'ai-title', aiTitle: 'titleonlyxyz notes', sessionId: TITLED }]);

write('-home-dev-web', INJECT, session({
  project: '-home-dev-web', id: INJECT, title: 'injected context', cwd: '/home/dev/web',
  at: 7200000,
  turns: [['<system-reminder>secretreminderword</system-reminder>\n<command-args>keepthisword</command-args> what broke',
           'nothing broke']],
}));

// ------------------------------------------------------------------ the runner

const BASE_ENV = { ...process.env, CCFIND_CONFIG_DIR: CONFIG, CLAUDE_CODE_SESSION_ID: '', CLAUDE_SESSION_ID: '' };
delete BASE_ENV.TMUX;
delete BASE_ENV.TERMINAL;

function run(args, env = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...BASE_ENV, ...env }, encoding: 'utf8', timeout: 60000,
  });
  return { status: r.status, out: r.stdout || '', err: r.stderr || '' };
}
function json(args, env = {}) {
  const r = run([...args, '--json'], env);
  try { return { ...r, j: JSON.parse(r.out) }; } catch { return { ...r, j: null }; }
}
const ids = (res) => (res.j ? res.j.hits.map((h) => h.session) : []);
const list = (res) => ids(res).sort().join(',');

// ------------------------------------------------------------------ index

let r = run(['index']);
eq('index exits 0', r.status, 0);
ok('index reports the corpus', /indexed 5 sessions/.test(r.err), r.err);

r = run(['index']);
ok('second index is a no-op', /up to date \(5 transcripts\)/.test(r.err), r.err);

r = json(['stats']);
eq('stats sees every transcript', r.j && r.j.transcripts, 5);
eq('stats counts titles', r.j && r.j.titled, 5);

// ------------------------------------------------------------------ searching

r = json(['search', 'zorblatt', '--all']);
eq('a rare word finds every session that used it', ids(r).sort().join(','), [RECENT, MID, OLD].sort().join(','));

r = json(['search', 'zorblatt handler drops every second request']);
eq('the best match ranks first', ids(r)[0], RECENT);

r = json(['search', 'quibbleflux']);
eq('tool output is searchable', list(r), RECENT);
eq('the hit names the field it landed in', r.j.hits[0].field, 'output');

r = json(['search', 'quibbleflux', '--field', 'prompt']);
eq('--field restricts to that field', ids(r).length, 0);

r = json(['search', 'titleonlyxyz']);
eq('a title-only session is findable', list(r), TITLED);
eq('a title-only session reports one turn', r.j.hits[0].turns, 1);

r = json(['search', 'zorblatt', '--session', RECENT.slice(0, 8), '--all']);
eq('--session takes an id prefix', list(r), RECENT);

r = json(['search', 'zorblatt', '--project', 'api', '--all']);
eq('--project filters by directory', ids(r).sort().join(','), [MID, OLD].sort().join(','));

r = json(['search', 'zorblatt', '--exclude', MID, '--all']);
ok('--exclude drops the session', !ids(r).includes(MID), ids(r).join(','));

r = json(['search', 'zorblatt', '--all'], { CLAUDE_CODE_SESSION_ID: RECENT });
ok('the searching session excludes itself', !ids(r).includes(RECENT), ids(r).join(','));
r = json(['search', 'zorblatt', '--all', '--self'], { CLAUDE_CODE_SESSION_ID: RECENT });
ok('--self puts it back', ids(r).includes(RECENT), ids(r).join(','));

r = json(['search', 'zorblatt', '--group', 'exchange', '--all']);
ok('--group exchange hits turns, not sessions', r.j && r.j.group === 'exchange' && r.j.hits.length >= 3, r.out.slice(0, 200));

r = json(['search', 'zorblatt']);
const gated = r.j;
r = json(['search', 'zorblatt', '--all']);
ok('the relevance gate hides weak hits', gated.hits.length <= r.j.hits.length, `${gated.hits.length} > ${r.j.hits.length}`);
eq('gated and ungated agree on the total', gated.total, r.j.total);
ok('the top hit always survives the gate', gated.hits.length >= 1, JSON.stringify(gated));

eq('a query that matches nothing is empty, not an error', json(['search', 'nothinglikethis']).j.hits.length, 0);
eq('an empty result still carries the group key', json(['search', 'nothinglikethis']).j.group, 'session');

// ------------------------------------------------------- injected context

eq('injected context is not indexed', json(['search', 'secretreminderword']).j.hits.length, 0);
eq('slash-command arguments survive the wrapper', list(json(['search', 'keepthisword'])), INJECT);

// ------------------------------------------------------------------ turns

r = json(['search', 'zorblatt', '--session', RECENT.slice(0, 8), '--all']);
eq('turns counts the user prompts', r.j.hits[0].turns, 3);
r = json(['search', 'zorblatt', '--session', MID.slice(0, 8), '--all']);
eq('a one-question session reports one turn', r.j.hits[0].turns, 1);

// ------------------------------------------------------------------ --days

const days = (v) => ids(json(['search', 'zorblatt', '--all', ...(v === null ? ['--days'] : ['--days', v])])).sort().join(',');
eq('--days 2 keeps only the recent session', days('2'), RECENT);
eq('--days 5 reaches the three-day-old one', days('5'), [RECENT, MID].sort().join(','));
eq('--days 400 reaches all of them', days('400'), [RECENT, MID, OLD].sort().join(','));
eq('--days 0.5 is half a day, not zero days', days('0.5'), RECENT);
eq('a bare --days means one day', days(null), RECENT);
eq('--days abc filters nothing instead of matching nothing', days('abc'), [RECENT, MID, OLD].sort().join(','));
eq('--days -3 filters nothing instead of matching nothing', days('-3'), [RECENT, MID, OLD].sort().join(','));
r = json(['search', 'zorblatt', '--days', 'abc']);
ok('a rejected --days says so on stderr', /ignoring --days abc/.test(r.err), r.err);
ok('the warning stays out of stdout', r.j !== null, r.out.slice(0, 120));

// ------------------------------------------------------------ other flags

// parseArgs leaves a flag with no value as true, and +true is 1: a bare --limit
// used to print exactly one hit and say nothing about why.
const withLimit = json(['search', 'zorblatt', '--all']).j.hits.length;
r = json(['search', 'zorblatt', '--all', '--limit']);
eq('a bare --limit is the default limit, not one', r.j.hits.length, withLimit);
ok('and says so on stderr', /ignoring --limit - not a positive count/.test(r.err), r.err);
r = json(['search', 'zorblatt', '--all', '--limit', 'abc']);
eq('--limit abc is the default limit', r.j.hits.length, withLimit);
ok('--limit abc is reported', /ignoring --limit abc/.test(r.err), r.err);
r = json(['search', 'zorblatt', '--all', '--limit', '2']);
eq('a real --limit still limits', r.j.hits.length, 2);
ok('a real --limit draws no warning', !/ignoring/.test(r.err), r.err);
r = json(['search', 'zorblatt', '--all', '--group', 'turn']);
eq('an unknown --group falls back to session', r.j.group, 'session');
ok('and is reported', /ignoring --group turn - it is session or exchange/.test(r.err), r.err);
r = json(['search', 'zorblatt', '--all', '--group', 'exchange']);
ok('a known --group draws no warning', !/ignoring/.test(r.err), r.err);
r = json(['search', 'zorblatt', '--all', '--exclude']);
ok('a bare --exclude is reported', /ignoring --exclude - it needs a value/.test(r.err), r.err);
eq('and excludes nothing', r.j.hits.length, withLimit);

// ------------------------------------------------------------------ show

r = json(['show', RECENT.slice(0, 8)]);
eq('show finds the session by prefix', r.j && r.j.session, RECENT);
eq('show counts every turn', r.j && r.j.turns, 3);
eq('show lists every turn', r.j && r.j.shown.length, 3);
ok('show keeps the turns in order', r.j.shown[0].prompt.includes('drops every second request'), JSON.stringify(r.j.shown[0]));
eq('show refuses an unknown id', run(['show', 'ffffffff']).status, 1);

// ------------------------------------------------------------------ pick

// Nothing here is a tty, which is the case pick has to handle without pretending
// it can read arrow keys: it prints the list and the commands instead.
r = run(['pick', 'zorblatt']);
eq('pick without a tty exits 0', r.status, 0);
ok('pick without a tty prints the list', /zorblatt rollout/.test(r.out), r.out.slice(0, 200));
ok('pick prints whole ids, never a prefix', new RegExp(`/resume ${RECENT}`).test(r.out), r.out.slice(0, 200));
eq('pick refuses an empty query', run(['pick']).status, 1);

// The filter line. CCFIND_PICK_KEYS replays a key script into the same handler a
// terminal drives, so this exercises the real key parsing without a pseudo-tty:
// `\e` is Escape, `\r` is Enter, `\b` is Backspace, `\xNN` is that byte. When the
// script runs out, pick prints the query it ended on and the selected session.
const keys = (script, args = ['pick', 'zorblatt', '--all']) =>
  run(args, { CCFIND_PICK_KEYS: script });

r = keys('/ schema\\r');
eq('a filtered pick exits 0', r.status, 0);
ok('/ opens the filter on the query already showing', /filter: zorblatt schema/.test(r.out), r.out);
ok('typing in the filter re-runs the search', new RegExp(`--resume ${MID}`).test(r.out), r.out);

r = keys('/ schema\\e');
ok('esc puts the old query back', /filter: zorblatt\n/.test(r.out), r.out);

r = run(['pick', 'zorblatt', '--all'], { CCFIND_PICK_KEYS: '/ schema\\r\\r', CCFIND_PICK_DRYRUN: '1' });
eq('enter after the filter opens the session', r.status, 0);
ok('it opens what the filter selected', new RegExp(`claude --resume ${MID}`).test(r.out), r.out);

r = keys('/zzzz');
eq('a filter that matches nothing still exits 0', r.status, 0);
ok('a filter that matches nothing says so', /\(no match\)/.test(r.out), r.out);

// The first Enter commits the unmatched filter, so `jjkk` and the second Enter
// land in the list itself, with nothing in it to move to or open.
r = keys('/zzzz\\rjjkk\\r');
eq('moving with nothing to move to is not an error', r.status, 0);
ok('enter with nothing selected opens nothing', /\(no match\)/.test(r.out), r.out);

r = keys('/zzzz\\b\\b\\b\\b');
ok('backspace brings the hits back', /filter: zorblatt\n/.test(r.out), r.out);
ok('backspace leaves a session selected', /--resume [0-9a-f]/.test(r.out), r.out);

r = keys('/ schema\\x15zorblatt origins');
ok('ctrl-u clears the filter', /filter: zorblatt origins/.test(r.out), r.out);
ok('a cleared filter can be retyped', new RegExp(`--resume ${OLD}`).test(r.out), r.out);

r = keys('/я');
ok('the filter takes non-ascii', /filter: zorblattя/.test(r.out), r.out);

// Moving still works with the filter closed, which is the half of the handler the
// filter had to be threaded through without disturbing.
ok('j and k pick different rows', keys('j').out !== keys('k').out,
   `${keys('j').out}\n--\n${keys('k').out}`);

// ------------------------------------------------------------------ open

const LINUX = process.platform === 'linux';
const DARWIN = process.platform === 'darwin';

r = run(['open', RECENT], { CCFIND_OPEN_DRYRUN: '1' });
const ladder = r.out.trim().split('\n');
ok('every candidate runs the resume command', ladder.every((l) => l.includes('claude --resume')), r.out);
if (LINUX) {
  ok('the ladder starts with the freedesktop dispatcher', /^"xdg-terminal-exec"/.test(ladder[0]), ladder[0]);
  ok('the ladder knows the current GNOME terminal', r.out.includes('"ptyxis"'), r.out);
  // Closing a window is only confirmed when the pty's foreground process group
  // differs from the process the terminal spawned. That needs both halves: the
  // trailing builtin, or the shell execs itself away and `claude` becomes the
  // spawned process; and `set -m`, or `claude` runs in the shell's own group and
  // the two still match. Measured: without job control the child's pgid is the
  // shell's, with it the child leads its own group.
  ok('a Linux window keeps a shell above claude so closing it still prompts',
     ladder.every((l) => /"set -m; cd .*claude --resume [^"]*; exit \$\?"$/.test(l)), r.out);
}
if (DARWIN) ok('the ladder drives the macOS terminal through osascript', r.out.includes('"osascript"'), r.out);
// macOS must NOT get that trailing builtin: `do script` runs the text in a new
// window's interactive shell, so exiting it would close a window that otherwise
// stays at a prompt when claude quits.
if (DARWIN) ok('the macOS command leaves the interactive shell alive',
               !/; exit \$\?/.test(r.out) && !/set -m/.test(r.out), r.out);
ok('a multiplexer wins outright', run(['open', RECENT], { CCFIND_OPEN_DRYRUN: '1', TMUX: 'fake' }).out.trim().split('\n').length === 1);

// The four ways a launch can go, as stub scripts. On Linux the ladder honours
// $TERMINAL, so one directory holding all four is enough. macOS goes through
// osascript and ignores $TERMINAL, so each behaviour needs its own directory
// with an `osascript` in it. Either way PATH holds nothing else, so every real
// emulator in the ladder fails to resolve and no window can open by accident.
const SLEEP = fs.existsSync('/bin/sleep') ? '/bin/sleep' : '/usr/bin/sleep';
// PATH holds the stub directory and nothing else, so anything a stub runs has to
// be named by its absolute path.
const ENVBIN = fs.existsSync('/usr/bin/env') ? '/usr/bin/env' : '/bin/env';
const FLAG = path.join(ROOT, 'child-ran');
// The dump path is baked into the stub rather than passed in the environment,
// because the environment is the thing under test.
const ENVDUMP = path.join(ROOT, 'child-env');
const BEHAVIOURS = {
  'ok-fast': 'exit 0',
  fails: 'exit 1',
  signalled: 'kill -TERM $$',
  foreground: `${SLEEP} 3\necho ran > ${FLAG}`,
  dumpenv: `${ENVBIN} > ${ENVDUMP}\nexit 0`,
};
fs.mkdirSync(path.join(STUBS, 'bin'), { recursive: true });
fs.mkdirSync(path.join(STUBS, 'mac', 'none'), { recursive: true });
for (const [name, body] of Object.entries(BEHAVIOURS)) {
  fs.writeFileSync(path.join(STUBS, 'bin', name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(STUBS, 'mac', name), { recursive: true });
  fs.writeFileSync(path.join(STUBS, 'mac', name, 'osascript'), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
}
const only = (behaviour) => (DARWIN
  ? { PATH: path.join(STUBS, 'mac', behaviour || 'none') }
  : { PATH: path.join(STUBS, 'bin'), ...(behaviour ? { TERMINAL: behaviour } : {}) });
const WINDOW = DARWIN ? 'Terminal' : null;

r = run(['open', RECENT], { ...only('ok-fast'), TERM_PROGRAM: '' });
eq('a terminal that exits 0 counts as opened', r.status, 0);
ok('opening names the terminal', new RegExp(`opened .* in a new ${WINDOW || 'ok-fast'} window`).test(r.out), r.out);

r = run(['open', RECENT], { ...only('fails'), TERM_PROGRAM: '' });
eq('a terminal that exits non-zero is not opened', r.status, 1);
ok('the fallback offers /resume', r.err.includes(`/resume ${RECENT}`), r.err);

r = run(['open', RECENT], { ...only('signalled'), TERM_PROGRAM: '' });
eq('a terminal killed by a signal is not opened', r.status, 1);

r = run(['open', RECENT], { ...only(null), TERM_PROGRAM: '' });
eq('no terminal at all still exits cleanly', r.status, 1);
ok('the fallback offers the raw command', /claude --resume/.test(r.err), r.err);

const t0 = Date.now();
r = run(['open', RECENT], { ...only('foreground'), TERM_PROGRAM: '', CCFIND_OPEN_GRACE_MS: '400' });
const waited = Date.now() - t0;
eq('a foreground terminal counts as opened', r.status, 0);
ok('a foreground terminal does not block until the window closes', waited < 2500, `${waited} ms`);
ok('the terminal outlives the process that started it', !fs.existsSync(FLAG), 'child finished too early to prove anything');

// Claude Code's per-session markers must not reach the window we open, or the
// resumed session inherits `CLAUDE_CODE_CHILD_SESSION`, stops saving its
// transcript, and can never be indexed again. Settings the user chose have to
// survive the same scrub, so both directions are asserted here.
r = run(['open', RECENT], {
  ...only('dumpenv'),
  TERM_PROGRAM: '',
  CLAUDECODE: '1',
  CLAUDE_CODE_CHILD_SESSION: '1',
  CLAUDE_CODE_SESSION_ID: 'parent-session-id',
  CLAUDE_CODE_MESSAGING_TOKEN: 'parent-token',
  CLAUDE_CONFIG_DIR: '/nonexistent/kept-by-design',
});
eq('the env-reporting terminal counts as opened', r.status, 0);
const childEnv = fs.existsSync(ENVDUMP) ? fs.readFileSync(ENVDUMP, 'utf8') : '';
ok('the opened window reports an environment at all', /^PATH=/m.test(childEnv), 'no environment was captured');
for (const marker of ['CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID',
                      'CLAUDE_CODE_MESSAGING_TOKEN']) {
  ok(`${marker} does not leak into the opened window`,
     !new RegExp(`^${marker}=`, 'm').test(childEnv), childEnv);
}
ok('CLAUDE_CONFIG_DIR survives the scrub',
   /^CLAUDE_CONFIG_DIR=\/nonexistent\/kept-by-design$/m.test(childEnv), childEnv);

// ------------------------------------------------------------------ launcher

// `install` is the one thing ccfind writes outside the plugin directory, so it
// gets tested against a throwaway bin directory. CCFIND_BIN_DIR wins over every
// candidate, so the real ~/.local/bin is never a target here.
const BIN = path.join(ROOT, 'bin');
const LINK = path.join(BIN, 'ccfind');
const MARK = 'ccfind launcher (generated by `ccfind install`)';
const inst = (env = {}) => run(['install'], { CCFIND_BIN_DIR: BIN, ...env });

r = inst();
eq('install exits 0', r.status, 0);
ok('install names the file it wrote', r.out.includes(`installed: ${LINK}`), r.out);
ok('the launcher exists', fs.existsSync(LINK), BIN);
ok('the launcher is marked as ours', fs.readFileSync(LINK, 'utf8').includes(MARK), 'no marker');
ok('the launcher is executable', (fs.statSync(LINK).mode & 0o111) !== 0, fs.statSync(LINK).mode.toString(8));

// The launcher has no .mjs extension, so Node treats it as CommonJS unless it
// guesses from the syntax - which it only does since 20.19. An `import`
// statement in there is a SyntaxError on Node 18 and the command is dead. The
// suite has to assert the source, not just that it ran: on a modern Node the
// guess hides the bug.
ok('the launcher is CommonJS, which Node 18 needs',
  !/^\s*import\s/m.test(fs.readFileSync(LINK, 'utf8')), 'top-level import in the launcher');

// HOME without a plugin registry, so the launcher takes its fallback path and
// resolves to the script under test rather than to whatever is installed on the
// machine running the suite.
const NOHOME = path.join(ROOT, 'nohome');
fs.mkdirSync(NOHOME, { recursive: true });
r = (() => {
  const x = spawnSync(process.execPath, [LINK, 'search', 'flimberflam', '--json'],
    { env: { ...BASE_ENV, HOME: NOHOME, USERPROFILE: NOHOME, CLAUDE_CONFIG_DIR: '' }, encoding: 'utf8', timeout: 60000 });
  return { status: x.status, out: x.stdout || '', err: x.stderr || '' };
})();
eq('the launcher runs the CLI', r.status, 0);
ok('the launcher produces real output', /"hits"/.test(r.out), r.out + r.err);

// Claude Code keeps the registry under CLAUDE_CONFIG_DIR when that is set. A
// launcher that only looked in ~/.claude fell back to the version it was
// installed from, and stopped working at the next plugin update.
const CFG = path.join(ROOT, 'cfg');
const PLUG = path.join(CFG, 'plugins', 'cache', 'ccfind', 'ccfind', '9.9.9');
fs.mkdirSync(path.join(PLUG, 'skills', 'ccfind', 'scripts'), { recursive: true });
fs.writeFileSync(path.join(PLUG, 'skills', 'ccfind', 'scripts', 'ccfind.mjs'), 'console.log("resolved through the registry: 9.9.9");\n');
fs.writeFileSync(path.join(CFG, 'plugins', 'installed_plugins.json'), JSON.stringify({
  version: 2,
  plugins: { 'ccfind@ccfind': [{ scope: 'user', installPath: PLUG, version: '9.9.9', lastUpdated: '2026-01-01T00:00:00.000Z' }] },
}));
r = (() => {
  const x = spawnSync(process.execPath, [LINK, 'stats'],
    { env: { ...BASE_ENV, HOME: NOHOME, USERPROFILE: NOHOME, CLAUDE_CONFIG_DIR: CFG }, encoding: 'utf8', timeout: 60000 });
  return { status: x.status, out: x.stdout || '', err: x.stderr || '' };
})();
eq('the launcher runs under CLAUDE_CONFIG_DIR', r.status, 0);
ok('and resolves the plugin through that registry', /resolved through the registry: 9\.9\.9/.test(r.out), r.out + r.err);

// The PATH advice has to name the startup file the user's own shell reads. A
// bash user sent to ~/.zshrc edits a file that is never sourced, and the command
// still does not exist afterwards.
r = inst({ SHELL: '/usr/bin/zsh' });
ok('zsh gets ~/.zshrc', /~\/\.zshrc && exec zsh/.test(r.out), r.out);
r = inst({ SHELL: '/bin/bash' });
const RC = process.platform === 'darwin' ? '~/.bash_profile' : '~/.bashrc';
ok(`bash gets ${RC}`, r.out.includes(`>> ${RC} && exec bash`), r.out);
ok('bash is never sent to ~/.zshrc', !r.out.includes('.zshrc'), r.out);
r = inst({ SHELL: '/usr/bin/fish' });
ok('fish gets its own builtin', r.out.includes(`fish_add_path ${BIN}`), r.out);
ok('fish gets no export line', !/export PATH/.test(r.out), r.out);
r = inst({ SHELL: '/usr/bin/ksh' });
ok('an unknown shell still gets the line', /export PATH="/.test(r.out), r.out);
ok('an unknown shell is named, not guessed at', /ksh's startup file/.test(r.out), r.out);

r = inst({ PATH: `${BIN}${path.delimiter}${STUBS}` });
ok('a directory already on PATH gets no advice', !/not on your PATH/.test(r.out), r.out);
ok('and gets the command line instead', /run it as: ccfind pick/.test(r.out), r.out);

// Overwriting the user's own file would be destroying something ccfind did not
// create, so both directions refuse.
fs.writeFileSync(LINK, '#!/bin/sh\necho someone elses tool\n', { mode: 0o755 });
r = inst();
eq('install refuses a foreign file', r.status, 1);
ok('and says whose it is not', /was not written by ccfind/.test(r.err), r.err);
r = run(['uninstall'], { CCFIND_BIN_DIR: BIN });
eq('uninstall refuses a foreign file', r.status, 1);
ok('uninstall leaves it in place', fs.existsSync(LINK), 'removed a foreign file');

fs.unlinkSync(LINK);
r = inst();
eq('install works again after the file is gone', r.status, 0);
r = inst();
eq('installing over our own launcher is fine', r.status, 0);
r = run(['uninstall'], { CCFIND_BIN_DIR: BIN });
eq('uninstall exits 0', r.status, 0);
ok('uninstall reports the removal', r.out.includes(`removed ${LINK}`), r.out);
ok('the launcher is gone', !fs.existsSync(LINK), LINK);
r = run(['uninstall'], { CCFIND_BIN_DIR: BIN });
eq('uninstall with nothing to remove is not an error', r.status, 0);
ok('and says so', r.out.includes(`nothing at ${LINK}`), r.out);

// ------------------------------------------------------------------ staleness

fs.appendFileSync(path.join(CONFIG, 'projects', '-home-dev-api', `${MID}.jsonl`),
  JSON.stringify({ sessionId: MID, type: 'user', uuid: 'u9', parentUuid: null, cwd: '/home/dev/api',
    timestamp: iso(3 * DAY), message: { role: 'user', content: [{ type: 'text', text: 'and the flimberwock index too' }] } }) + '\n');
r = run(['index']);
ok('a grown transcript is reindexed', /indexed 5 sessions/.test(r.err), r.err);
eq('the new turn is searchable', list(json(['search', 'flimberwock'])), MID);

// -------------------------------------------------------------- the store

const STORE = path.join(CONFIG, 'ccfind');
const INDEX = path.join(STORE, 'index.bin');
const DOCS = path.join(STORE, 'docs.jsonl');
const LOCKF = path.join(STORE, 'index.lock');
const leftovers = () => fs.readdirSync(STORE).filter((f) => f.endsWith('.tmp') || f === 'index.lock');

eq('a rebuild leaves no staging files behind', leftovers().join(','), '');

// The working directory lands in a shell command. JSON quoting looks like shell
// quoting and is not: "$HOME" expands, and a backtick runs.
const QUOTED = '66666666-6666-4666-8666-666666666666';
const ODD = path.join(ROOT, 'it\'s $HOME "here"');
fs.mkdirSync(ODD, { recursive: true });
write('-odd', QUOTED, session({
  project: '-odd', id: QUOTED, title: 'odd directory', cwd: ODD, at: 1000,
  turns: [['quibblesnap in an odd place', 'still fine']],
}));
r = run(['index']);
ok('a new transcript is picked up', /indexed 6 sessions/.test(r.err), r.err);
r = run(['open', QUOTED], { CCFIND_OPEN_DRYRUN: '1' });
// The macOS ladder wraps the command in an AppleScript string, which escapes
// the quotes again, so only Linux is held to the exact spelling; every platform
// is held to the opening single quote and to the absence of the old JSON form.
const shq = (s) => `'${s.replace(/'/g, "'\\''")}'`;
const want = JSON.stringify(`cd ${shq(ODD)} && claude --resume ${QUOTED}`).slice(1, -1);
if (LINUX) ok('the working directory is single-quoted for the shell', r.out.includes(want), `want ${want}\n${r.out}`);
ok('the quoting opens with a single quote', r.out.includes(`cd '${ROOT}/it'`), r.out);
ok('and the dollar sign is never bare inside double quotes', !r.out.includes('cd \\"'), r.out);

// A broken index is a sentence and an exit code, not a stack trace; and the
// next `index` rebuilds it even though no transcript changed.
fs.writeFileSync(INDEX, 'not gzip at all');
r = run(['stats']);
eq('stats fails cleanly on an unreadable index', r.status, 1);
ok('and says what to do', /index is unreadable - run: ccfind.mjs index/.test(r.err), r.err);
ok('and shows no stack trace', !/at .*\.mjs:\d+/.test(r.err), r.err);
r = json(['search', 'zorblatt']);
eq('search fails the same way', r.status, 1);
ok('search names the problem', /index is unreadable/.test(r.err), r.err);
r = run(['index']);
eq('index rebuilds a corrupt index', r.status, 0);
ok('and does not call it up to date', /indexed 6 sessions/.test(r.err), r.err);
eq('stats works again', run(['stats']).status, 0);

// The binary index has no checksum to fail, so damage has to be caught by
// its structure: a file cut short, a tail zeroed in place, a wrong magic.
const whole = fs.readFileSync(INDEX);
const damaged = {
  'cut inside an array': whole.subarray(0, Math.floor(whole.length * 0.7)),
  'a zeroed tail of the same size': Buffer.concat([whole.subarray(0, whole.length - 64), Buffer.alloc(64)]),
  'a wrong magic': Buffer.concat([Buffer.from('xxxx'), whole.subarray(4)]),
  'a damaged trailer': Buffer.concat([whole.subarray(0, whole.length - 16), Buffer.from('xxxx'), whole.subarray(whole.length - 12)]),
  'bytes after the trailer': Buffer.concat([whole, whole.subarray(whole.length - 16)]),
  'zeroed postings with the trailer intact': (() => {
    const b = Buffer.from(whole);
    const hl = b.readUInt32LE(4);
    const head = JSON.parse(b.toString('utf8', 8, 8 + hl));
    const base = Math.ceil((8 + hl) / 8) * 8;
    const [p, n] = head.sections.ids;
    b.fill(0, base + p, base + p + n * 4);
    return b;
  })(),
};
for (const [what, bytes] of Object.entries(damaged)) {
  fs.writeFileSync(INDEX, bytes);
  r = run(['stats']);
  ok(`an index with ${what} is unreadable, not wrong`, r.status === 1 && /index is unreadable/.test(r.err), r.err || r.out);
  r = run(['index']);
  ok(`and index rebuilds it`, r.status === 0 && /indexed \d+ sessions/.test(r.err), r.err);
}
eq('search works after the damage is rebuilt', run(['stats']).status, 0);

// Two terms swapped leave every length and range intact; only their order
// gives them away, and a lookup that bisects would miss both.
{
  const b = Buffer.from(fs.readFileSync(INDEX));
  const hl = b.readUInt32LE(4);
  const head = JSON.parse(b.toString('utf8', 8, 8 + hl));
  const base = Math.ceil((8 + hl) / 8) * 8;
  const toff = new Uint32Array(b.buffer.slice(b.byteOffset + base + head.sections.toff[0], b.byteOffset + base + head.sections.toff[0] + head.sections.toff[1] * 4));
  const at = base + head.sections.tblob[0];
  // find two neighbouring terms of the same length and swap their bytes
  let i = 0;
  while (i + 2 < toff.length && toff[i + 1] - toff[i] !== toff[i + 2] - toff[i + 1]) i++;
  const len = toff[i + 1] - toff[i];
  const first = Buffer.from(b.subarray(at + toff[i], at + toff[i] + len));
  b.copy(b, at + toff[i], at + toff[i + 1], at + toff[i + 1] + len);
  first.copy(b, at + toff[i + 1]);
  fs.writeFileSync(INDEX, b);
  r = run(['index']);
  ok('terms out of order make index rebuild', r.status === 0 && /indexed \d+ sessions/.test(r.err), r.err);
}

// An index from before index.bin is named for what it is.
fs.renameSync(INDEX, path.join(STORE, 'index.json.gz'));
r = run(['search', 'zorblatt']);
ok('an old-format index says so', r.status === 1 && /built by an older ccfind - run: ccfind.mjs index/.test(r.err), r.err);
r = run(['index']);
ok('and index replaces it', r.status === 0 && !fs.existsSync(path.join(STORE, 'index.json.gz')) && fs.existsSync(INDEX), r.err);

// The documents file the offsets point into is checked against the size
// recorded at build time, so a truncated one is rebuilt rather than served.
fs.truncateSync(DOCS, 10);
r = json(['search', 'zorblatt']);
eq('search fails cleanly when the documents do not match', r.status, 1);
ok('and says so', /do not match - run: ccfind.mjs index/.test(r.err), r.err);
r = run(['index']);
ok('index notices the mismatch', /indexed 6 sessions/.test(r.err), r.err);
eq('search works again', list(json(['search', 'quibblesnap'])), QUOTED);

// A lock left behind by a process that died must not block anyone.
const dead = spawnSync(process.execPath, ['-e', '0']).pid;
fs.writeFileSync(LOCKF, String(dead));
r = run(['index', '--full']);
eq('a lock held by a dead process is broken', r.status, 0);
ok('and the rebuild happens', /indexed 6 sessions/.test(r.err), r.err);
eq('the lock is released afterwards', leftovers().join(','), '');
fs.writeFileSync(LOCKF, String(process.pid));
const old = new Date(Date.now() - 20 * 60 * 1000);
fs.utimesSync(LOCKF, old, old);
r = run(['index', '--full']);
eq('a lock older than the stale limit is broken even if its pid is alive', r.status, 0);
eq('and released', leftovers().join(','), '');

// Two sessions running `index` together is how the skill is used, not an
// accident. Both must finish, and what they leave behind must be one index
// with its own documents.
const both = await Promise.all([0, 1].map(() => new Promise((resolve) => {
  const p = spawn(process.execPath, [CLI, 'index', '--full'], { env: BASE_ENV });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  p.on('close', (code) => resolve({ code, err }));
})));
ok('two concurrent full rebuilds both exit 0', both.every((b) => b.code === 0), JSON.stringify(both));
ok('and both report a rebuild', both.every((b) => /indexed 6 sessions/.test(b.err)), JSON.stringify(both));
eq('nothing is left staged or locked', leftovers().join(','), '');
eq('the result is searchable', list(json(['search', 'quibblesnap'])), QUOTED);
eq('and stats reads it', run(['stats']).status, 0);

// ------------------------------------------------------- updates in place

// An update reads only what changed since the last run. Whatever path it takes
// through a case, it has to leave the index a full rebuild of the same files
// writes, so every case ends the same way: snapshot what the update wrote,
// rebuild from nothing, compare the two whole. The sessions here are their own
// and are gone again at the end, so the sections after this one see the corpus
// they always did.
// The index file whole, but for the time it was built.
function snapshot() {
  const raw = fs.readFileSync(INDEX);
  const hl = raw.readUInt32LE(4);
  const head = JSON.parse(raw.toString('utf8', 8, 8 + hl));
  delete head.built;
  const body = raw.subarray(Math.ceil((8 + hl) / 8) * 8).toString('base64');
  return `${JSON.stringify(head)}\n${body}\n${fs.readFileSync(DOCS, 'utf8')}`;
}
function firstDifference(a, b) {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return `differ at ${i}: ${JSON.stringify(a.slice(Math.max(0, i - 80), i + 80))}\nvs ${JSON.stringify(b.slice(Math.max(0, i - 80), i + 80))}`;
}
function sameAsFull(name) {
  const upd = snapshot();
  const r = run(['index', '--full']);
  eq(`${name}: the full rebuild runs`, r.status, 0);
  const full = snapshot();
  ok(`${name}: the update wrote what a full rebuild writes`, upd === full, firstDifference(upd, full));
}
const updated = (err) => /indexed \d+ sessions, [\d.]+ MB of transcripts, [\d.]+ MB of it read/.test(err);

const OPS = path.join(CONFIG, 'projects', '-home-dev-ops');
const G = (n) => `8${n}${n}${n}${n}${n}${n}${n}-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${String(n).repeat(12)}`;
const file = (id) => path.join(OPS, `${id}.jsonl`);
const line = (e) => `${JSON.stringify(e)}\n`;
const turn = (id, uuid, text, role = 'user') => ({
  sessionId: id, type: role, uuid, parentUuid: null, cwd: '/home/dev/ops', gitBranch: 'main', timestamp: iso(DAY),
  message: { role, content: [{ type: 'text', text }] },
});
const opsSession = (id, title, turns) => session({ project: '-home-dev-ops', id, title, cwd: '/home/dev/ops', at: 2 * DAY, turns });

write('-home-dev-ops', G(1), opsSession(G(1), 'ops growth', [['the first ops question', 'the first ops answer']]));
write('-home-dev-ops', G(2), opsSession(G(2), 'ops halves', [['a question before the split', 'an answer before the split']]));
write('-home-dev-ops', G(3), [turn(G(3), 'n1', 'a session that starts without a name')]);
write('-home-dev-ops', G(4), [{ type: 'ai-title', aiTitle: 'bollardtitle only', sessionId: G(4) }]);
write('-home-dev-ops', G(5), opsSession(G(5), 'ops rewrite', [['gristlepane before the rewrite', 'noted']]));
write('-home-dev-ops', G(6), opsSession(G(6), 'ops shrink', [['kept before the cut', 'kept'], ['tumbrelfoss after the cut', 'gone soon']]));
write('-home-dev-ops', G(7), opsSession(G(7), 'ops delete', [['wainscotgrue will be deleted', 'fine']]));
r = run(['index']);
ok('new transcripts are added by an update', updated(r.err), r.err);
sameAsFull('new transcripts');

fs.appendFileSync(file(G(1)), line(turn(G(1), 'g1', 'grommetwhistle on a line boundary'))
  + line(turn(G(1), 'g2', 'answered on the boundary', 'assistant')));
r = run(['index']);
ok('a grown transcript is read on from where the last run stopped', updated(r.err), r.err);
ok('and only the new part is read', /, 0\.0 MB of it read/.test(r.err), r.err);
eq('the new turn is searchable', list(json(['search', 'grommetwhistle'])), G(1));
sameAsFull('growth on a line boundary');

// Cut inside a two-byte Cyrillic letter: the first run must leave the half
// line alone, and the second must pick it up whole.
const halves = Buffer.from(line(turn(G(2), 'h1', 'splintergaff в двух записях')));
const cut = halves.indexOf(Buffer.from('в')) + 1;
fs.appendFileSync(file(G(2)), halves.subarray(0, cut));
r = run(['index']);
ok('a half-written last line does not stop the update', r.status === 0 && updated(r.err), r.err);
eq('and is not indexed yet', ids(json(['search', 'splintergaff'])).length, 0);
fs.appendFileSync(file(G(2)), halves.subarray(cut));
r = run(['index']);
ok('the finished line is read on the next update', updated(r.err), r.err);
eq('and found', list(json(['search', 'splintergaff'])), G(2));
eq('with its Cyrillic intact', list(json(['search', 'записях'])), G(2));
sameAsFull('growth that ended mid-line');

// U+2028 is a line break to readline and plain text to JSON. The entry holding
// it has to survive as one line.
fs.appendFileSync(file(G(1)), line(turn(G(1), 'c1', `вентиляторум 🚀 crosses\u2028a separatorquux`)));
r = run(['index']);
ok('Cyrillic and emoji go through an update', updated(r.err), r.err);
eq('the Cyrillic word is found', list(json(['search', 'вентиляторум'])), G(1));
eq('a line holding U+2028 is indexed whole', list(json(['search', 'separatorquux'])), G(1));
sameAsFull('Cyrillic, emoji and U+2028');

fs.appendFileSync(file(G(3)), line({ type: 'custom-title', customTitle: 'plinthmarrow notes', sessionId: G(3) }));
r = run(['index']);
eq('a title given after the first index is searchable', list(json(['search', 'plinthmarrow'])), G(3));
sameAsFull('a title set after the first index');
fs.appendFileSync(file(G(3)), line({ type: 'custom-title', customTitle: 'quoinbracket notes', sessionId: G(3) }));
r = run(['index']);
eq('a renamed session is found by its new title', list(json(['search', 'quoinbracket'])), G(3));
eq('and no longer by the old one', ids(json(['search', 'plinthmarrow'])).length, 0);
sameAsFull('a renamed session');

fs.appendFileSync(file(G(4)), line(turn(G(4), 't1', 'the title-only session gets a question')));
r = run(['index']);
ok('a title-only session that gains a turn is an update', updated(r.err), r.err);
eq('and keeps its title', list(json(['search', 'bollardtitle'])), G(4));
eq('and its new turn is found', list(json(['search', 'title-only'])), G(4));
sameAsFull('a title-only session that gains a conversation');

write('-home-dev-ops', G(5), opsSession(G(5), 'ops rewrite', [['brindlecask after the rewrite', 'noted'],
  ['and a longer file than before', 'so it looks like growth by size alone']]));
r = run(['index']);
ok('a rewritten transcript goes through an update', updated(r.err), r.err);
eq('its old words are gone', ids(json(['search', 'gristlepane'])).length, 0);
eq('its new ones are found', list(json(['search', 'brindlecask'])), G(5));
sameAsFull('a rewritten transcript');

const keep = fs.readFileSync(file(G(6)), 'utf8').split('\n').slice(0, 3).join('\n') + '\n';
fs.writeFileSync(file(G(6)), keep);
r = run(['index']);
ok('a shrunk transcript goes through an update', updated(r.err), r.err);
eq('what was cut is gone', ids(json(['search', 'tumbrelfoss'])).length, 0);
sameAsFull('a shrunk transcript');

fs.unlinkSync(file(G(7)));
r = run(['index']);
ok('a deleted transcript goes through an update', updated(r.err), r.err);
eq('and its words leave with it', ids(json(['search', 'wainscotgrue'])).length, 0);
sameAsFull('a deleted transcript');

fs.appendFileSync(file(G(1)), line(turn(G(1), 'p1', 'pellucidwrack from two updates at once')));
const pair = await Promise.all([0, 1].map(() => new Promise((resolve) => {
  const p = spawn(process.execPath, [CLI, 'index'], { env: BASE_ENV });
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  p.on('close', (code) => resolve({ code, err }));
})));
ok('two updates at once both exit 0', pair.every((b) => b.code === 0), JSON.stringify(pair));
ok('and one of them does the work', pair.some((b) => updated(b.err)), JSON.stringify(pair));
eq('nothing is left staged or locked after them', leftovers().join(','), '');
eq('their result is searchable', list(json(['search', 'pellucidwrack'])), G(1));
sameAsFull('two updates at once');

// ------------------------------------------------------- Russian word forms

// The index keeps words as written. A Cyrillic word in a query also matches
// the other forms of it through its Snowball stem, but an exact form has to
// stay ahead of one that only shares the stem, and nothing Latin may move.
write('-home-dev-ops', G(8), opsSession(G(8), 'ops forms one', [['почему молчат алерты квакозябры', 'канал отключён']]));
write('-home-dev-ops', G(9), opsSession(G(9), 'ops forms two', [['настройка алертов квакозябры', 'готово']]));
write('-home-dev-ops', G(0), opsSession(G(0), 'ops forms three', [['про алертах квакозябры ещё раз', 'ещё']]));
r = run(['index']);
eq('an inflected form finds every session with another form of the word',
  list(json(['search', 'алертами', '--all'])), [G(8), G(9), G(0)].sort().join(','));
eq('the exact form ranks first', ids(json(['search', 'алертов', '--all']))[0], G(9));
eq('and the other forms still come back', ids(json(['search', 'алертов', '--all'])).length, 3);
eq('ё and е are the same letter to the stem', list(json(['search', 'еще', '--all', '--project', 'ops'])), G(0));
const stemmed = json(['search', 'алертами']).j;
ok('the snippet lands on the form the session used', stemmed.hits.every((h) => /алерт/i.test(h.snippet)),
  stemmed.hits.map((h) => h.snippet).join(' | '));
eq('a Latin query gets no stems', JSON.stringify(json(['search', 'zorblatt rollouts']).j.terms), '["zorblatt","rollouts"]');
// Terms come rarest first; a form the corpus never spells weighs nothing.
eq('and a Cyrillic one gets its stem', JSON.stringify(json(['search', 'алертами']).j.terms), '["алерт","алертами"]');
eq('while words stays what was typed', JSON.stringify(json(['search', 'алертами']).j.words), '["алертами"]');
// The stems are for matching. Counted or echoed back, they would be words the
// user never typed: "all 4 words present" for a two-word question.
r = run(['search', 'алертами квакозябры']);
ok('plain output counts the words typed, not their stems', /all 2 words present/.test(r.out), r.out);
eq('and says back only those when nothing matched', run(['search', 'зыбзыбами']).out.trim(), 'nothing matched: зыбзыбами');
// The text is read with ё as е. A word that holds ё but is not plain Cyrillic
// gets no stem, so it has to be read the same way to find itself. The lead-in
// puts the word past the first window a snippet can show, at a place where the
// window that finds it shows it whole.
const lead = Array.from({ length: 78 }, (_, i) => `пустошь${i}`).join(' ');
fs.appendFileSync(file(G(8)), line(turn(G(8), 'y1', `${lead} ёжик-туманник потерялся`)));
r = run(['index']);
const yo = json(['search', 'ёжик-туманник']).j;
ok('a word with ё that has no stem still centres the snippet', /ёжик-туманник/.test(yo.hits[0]?.snippet), yo.hits[0]?.snippet);
ok('and the fragment in the table', /"[^"\n]*ёжик-туманник/.test(yo.rendered), yo.rendered);
sameAsFull('Russian word forms');

// ------------------------------------------------------- odd words, snippets

// A query term is looked up among the index's own keys: on a plain object
// "constructor" answers with Object's, and a "__proto__" assigned to one
// replaces the prototype instead of storing the term.
const ODD_ID = 'a1111111-1111-4111-8111-111111111111';
const DECOY = 'a2222222-2222-4222-8222-222222222222';
const SNIP = 'a3333333-3333-4333-8333-333333333333';
write('-home-dev-ops', ODD_ID, opsSession(ODD_ID, 'ops odd words', [['why does __proto__ leak here', 'the prototype chain']]));
write('-home-dev-ops', DECOY, opsSession(DECOY, 'ops decoy', [['the proto file moved', 'regenerate it']]));
// Common words all the way, the rare one at the very end: the snippet has to go
// there and show it whole, and the table's fragment has to start at it.
const common = Array.from({ length: 40 }, () => 'zorblatt handler').join(' ');
write('-home-dev-ops', SNIP, opsSession(SNIP, 'ops snippet', [[`${common} квазимодульный`, 'ок']]));
r = run(['index']);
r = json(['search', 'constructor']);
eq('a query for a name Object.prototype has does not crash', r.status, 0);
eq('and finds nothing in a corpus without it', r.j && r.j.hits.length, 0);
r = json(['search', '__proto__', '--all']);
eq('__proto__ is indexed as a term and ranks first', ids(r)[0], ODD_ID);
ok('well ahead of a session with only the sub-token', r.j.hits.length === 1 || r.j.hits[0].score > 2 * r.j.hits[1].score,
  JSON.stringify(r.j.hits.map((h) => [h.session, h.score])));
r = json(['search', 'zorblatt квазимодульный', '--project', 'ops']);
const snip = r.j.hits.find((h) => h.session === SNIP);
ok('the snippet goes to the rare word', /квазимодульный/.test(snip?.snippet), snip?.snippet);
ok('and shows it whole', /квазимодульный(\.\.\.)?$/.test(snip?.snippet || ''), snip?.snippet);
ok('the fragment in the table starts at it', /"[^"\n]{0,30}квазимодульный/.test(r.j.rendered), r.j.rendered);
// In the middle of a long chunk the match sits mid-snippet, with text after it
// and not only before.
const MID_ID = 'a4444444-4444-4444-8444-444444444444';
write('-home-dev-ops', MID_ID, opsSession(MID_ID, 'ops middle', [[`${common.slice(0, 300)} гиперзвуковой ${common.slice(0, 300)}`, 'ок']]));
run(['index']);
const mid = json(['search', 'гиперзвуковой']).j.hits[0];
const after = (mid?.snippet || '').split('гиперзвуковой')[1] || '';
ok('a match in the middle keeps text after it', mid && /гиперзвуковой/.test(mid.snippet) && after.length >= 80,
  `${after.length} after: ${mid?.snippet}`);
sameAsFull('odd words and snippets');

fs.rmSync(OPS, { recursive: true, force: true });
r = run(['index']);
ok('removing the section\'s sessions is an update as well', updated(r.err), r.err);
sameAsFull('the corpus as it was');

// ------------------------------------------------------- the calling model

// The layout the skill uses depends on which model is asking, and that is read
// out of the caller's own transcript - the assistant message holding the tool
// call is on disk before the tool runs.
function asSession(id, model) {
  const dir = path.join(CONFIG, 'projects', '-home-dev-api');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.jsonl`), JSON.stringify({
    sessionId: id, type: 'assistant', uuid: 'a0', parentUuid: null, cwd: '/home/dev/api',
    timestamp: iso(0), message: { role: 'assistant', model, content: [{ type: 'tool_use', id: 'toolu_9', name: 'Bash', input: { command: 'ccfind search' } }] },
  }) + '\n');
  return { CLAUDE_CODE_SESSION_ID: id };
}

let c = json(['search', 'flimberwock'], asSession('11111111-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'claude-opus-5')).j;
eq('the caller model is reported', c.client.model, 'claude-opus-5');
eq('a model that writes text gets the table layout', c.client.layout, 'table');
c = json(['search', 'flimberwock'], asSession('22222222-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'claude-fable-5')).j;
eq('a model that skips text before a tool call gets the other layout', c.client.layout, 'in-question');
ok('and is told where the hits go', /question string/.test(c.client.note), c.client.note);
c = json(['search', 'flimberwock'], asSession('33333333-cccc-4ccc-8ccc-cccccccccccc', 'claude-sonnet-5')).j;
eq('sonnet is not swept up by the fable pattern', c.client.layout, 'table');
c = json(['search', 'flimberwock']).j;
ok('no session id means no advice at all', c.client === undefined, JSON.stringify(c.client));
c = json(['search', 'flimberwock'], { CLAUDE_CODE_SESSION_ID: 'no-such-session-id' }).j;
eq('a transcript with nothing in it yet says so', c.client.layout, 'unknown');
ok('and the hits still come back', c.hits.length > 0, c.hits.length);
ok('and it says how to get an answer', /own tool call/.test(c.client.note), c.client.note);
c = json(['search', 'flimberwock'], { CLAUDE_CODE_SESSION_ID: '../../../etc/passwd' }).j;
eq('a path in the session id is refused', c.client.layout, 'unknown');

// ------------------------------------------------------- the rendered answer

// The answer is built by the script so it looks the same whichever model pastes
// it: the layout advice above may move it, but never changes what it says.
const opusR = json(['search', 'flimberwock'], asSession('44444444-dddd-4ddd-8ddd-dddddddddddd', 'claude-opus-5-5')).j;
const fableR = json(['search', 'flimberwock'], asSession('55555555-eeee-4eee-8eee-eeeeeeeeeeee', 'claude-fable-5')).j;
ok('every search carries a rendered answer', typeof opusR.rendered === 'string' && opusR.rendered.length > 0, opusR.rendered);
eq('and it is the same whichever model asks', opusR.rendered, fableR.rendered);
ok('it has a header row', /^#\s+Session\s+Date\s+Project\s+id\s+Requests\s+Matched$/m.test(opusR.rendered), opusR.rendered);
ok('one row per hit', opusR.hits.every((h, i) => new RegExp(`^${i + 1}\\s.*${h.session.slice(0, 8)}`, 'm').test(opusR.rendered)), opusR.rendered);
ok('it ends in the full /resume line of the top hit', opusR.rendered.endsWith(opusR.hits[0].open), opusR.rendered);
ok('and carries the counts', /\d+ relevant of \d+ matched; \d+ were weak/.test(opusR.rendered), opusR.rendered);
ok('no line is wider than 110 cells', opusR.rendered.split('\n').every((l) => [...l].length <= 110), opusR.rendered);
let ru = json(['search', 'flimberwock', 'плагин']).j;
eq('a Cyrillic query answers in Russian', ru.lang, 'ru');
ok('with Russian headers', /^#\s+Сессия\s+Дата/m.test(ru.rendered), ru.rendered);
ru = json(['search', 'flimberwock', '--lang', 'ru']).j;
ok('--lang overrides the guess', ru.lang === 'ru' && /релевантных:/.test(ru.rendered), ru.rendered);
r = run(['search', 'flimberwock', '--lang', 'toString', '--json']);
ok('a --lang naming an Object method does not crash', r.status === 0 && JSON.parse(r.out).lang === 'en', r.err);
eq('--lang is case-insensitive', json(['search', 'flimberwock', '--lang', 'RU']).j.lang, 'ru');
r = run(['search', 'flimberwock', '--lang', 'xx', '--json']);
ok('an unknown --lang is refused on stderr', /ignoring --lang xx/.test(r.err), r.err);
eq('and falls back to English', JSON.parse(r.out).lang, 'en');
ok('the compact form has the same rows', opusR.hits.every((h, i) => opusR.renderedCompact.includes(`${i + 1}. `) && opusR.renderedCompact.includes(h.session.slice(0, 8))), opusR.renderedCompact);
ok('and ends in the same /resume line', opusR.renderedCompact.endsWith(opusR.hits[0].open), opusR.renderedCompact);
ok('and no run of spaces it relies on', !/\S {2,}\S/.test(opusR.renderedCompact), opusR.renderedCompact);
write('-home-dev-web', '66666666-ffff-4fff-8fff-ffffffffffff', session({
  project: '-home-dev-web', id: '66666666-ffff-4fff-8fff-ffffffffffff', title: 'fence ```breaker', cwd: '/home/dev/web',
  at: 3600000,
  turns: [['why is glorbnacht red', 'glorbnacht prints \x1b[31mred\x1b[0m:\n```sh\nglorbnacht --color\n```']],
}));
run(['index']);
const fence = json(['search', 'glorbnacht']).j;
ok('a hit with a code fence in it cannot close the block', fence.hits.length === 1 && !/```/.test(fence.rendered), fence.rendered);
ok('and ANSI escapes are stripped', fence.rendered && !/\x1b|\[31m/.test(fence.rendered), fence.rendered);
eq('nothing found still renders', json(['search', 'zzzqqqnomatchword']).j.rendered, 'nothing matched: zzzqqqnomatchword');

// ------------------------------------------------------------------ report

fs.rmSync(ROOT, { recursive: true, force: true });
if (failures.length) {
  console.error(`\n${failures.length} failed, ${pass} passed\n`);
  for (const f of failures) console.error(`  FAIL  ${f}`);
  process.exit(1);
}
console.log(`${pass} passed`);
