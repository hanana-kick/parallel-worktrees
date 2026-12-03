#!/usr/bin/env node
/** Real-repository regression tests. Requires only Node.js 18+, Git and Bash. */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = path.resolve(process.argv[2] ?? fileURLToPath(new URL('./worktree.mjs', import.meta.url)));
const retained = process.env.PW_KEEP_FIXTURES === '1';
const testFilter = process.env.PW_TEST_FILTER;
const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_SYSTEM: os.devNull };
for (const key of Object.keys(env)) {
  if (key.startsWith('GIT_') && !['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'].includes(key)) delete env[key];
}
env.GIT_TERMINAL_PROMPT = '0';
const tests = [];
let activeFixtures = [];

function test(name, body) { tests.push({ name, body }); }
function shellQuote(text) { return `'${String(text).replaceAll("'", "'\\''")}'`; }
function detail(result) {
  return JSON.stringify({ status: result.status, signal: result.signal, stdout: result.stdout, stderr: result.stderr });
}
function git(repo, ...args) {
  const result = spawnSync('git', ['-C', repo, ...args], { env, encoding: 'utf8', timeout: 15_000 });
  assert.equal(result.status, 0, `git ${args.join(' ')} failed: ${detail(result)}`);
  return result.stdout.trim();
}
function refExists(repo, ref) {
  return spawnSync('git', ['-C', repo, 'show-ref', '--verify', '--quiet', ref], { env }).status === 0;
}
function head(repo, ref = 'HEAD') { return git(repo, 'rev-parse', ref); }
function commitFile(repo, filename, contents, message = 'test: update fixture') {
  writeFileSync(path.join(repo, filename), contents);
  git(repo, 'add', '--', filename);
  git(repo, 'commit', '-m', message);
  return head(repo);
}
function fixture(label) {
  const root = mkdtempSync(path.join(os.tmpdir(), `parallel-worktrees-${label}-`));
  activeFixtures.push(root);
  const repo = path.join(root, 'repo 한글 space');
  const base = path.join(root, 'worktrees 한글 space');
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.name', 'Worktree Test');
  git(repo, 'config', 'user.email', 'worktree-test@example.invalid');
  git(repo, 'config', 'commit.gpgsign', 'false');
  git(repo, 'config', 'core.hooksPath', path.join(root, 'no-hooks'));
  git(repo, 'config', 'gc.auto', '0');
  writeFileSync(path.join(repo, 'README.md'), 'original\n');
  writeFileSync(path.join(repo, '.gitignore'), '.env\nnode_modules/\nbuild/\n');
  git(repo, 'add', '--', 'README.md', '.gitignore');
  git(repo, 'commit', '-m', 'test: initial fixture');
  return { root, repo, base, initial: head(repo), owner: 'test-agent' };
}
function parseResult(result, expectSuccess = true) {
  assert.equal(result.signal ?? null, null, `CLI terminated by a signal: ${detail(result)}`);
  assert.equal(result.error, undefined, `CLI process error: ${String(result.error)}`);
  let data;
  try { data = JSON.parse(result.stdout); }
  catch { assert.fail(`CLI did not return JSON: ${detail(result)}`); }
  if (expectSuccess) {
    assert.equal(result.status, 0, `CLI failed: ${detail(result)}`);
    assert.equal(data.ok, true, `CLI success flag missing: ${detail(result)}`);
  } else {
    assert.notEqual(result.status, 0, `Expected CLI failure: ${detail(result)}`);
    assert.equal(data.ok, false, `CLI error flag missing: ${detail(result)}`);
  }
  return data;
}
function call(f, command, args = [], options = {}) {
  const result = spawnSync(process.execPath, [cli, command, '--repo', f.repo, ...args], {
    env: { ...env, ...options.env }, encoding: 'utf8', timeout: options.timeout ?? 30_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return parseResult(result, options.success ?? true);
}
function taskCall(f, task, command, args = [], options = {}) {
  return call(f, command, ['--task', task.id, '--owner', f.owner, ...args], options);
}
function create(f, id = 'one', args = []) {
  const data = call(f, 'create', [
    '--task', id, '--owner', f.owner, '--default', 'main', '--base', f.base, ...args,
  ]);
  assert.equal(data.task?.id, id);
  assert.ok(data.task.worktree, 'create must return task.worktree');
  return data.task;
}
function submitted(f, id = 'one', args = []) {
  const task = create(f, id, args);
  commitFile(task.worktree, `${id}.txt`, `${id}\n`);
  taskCall(f, task, 'submit', ['--check', `test -f ${shellQuote(`${id}.txt`)}`, '--timeout', '10']);
  return task;
}
function integrate(f, task, args = []) {
  const data = taskCall(f, task, 'integrate', [...args, '--timeout', '10']);
  assert.equal(data.task?.state, 'ready');
  assert.ok(data.task.candidate?.sha, 'integrate must return the verified commit SHA');
  assert.ok(data.task.candidate.worktree, 'integrate must return the candidate worktree');
  return data.task.candidate;
}
function landAllowed(f, task) {
  return taskCall(f, task, 'land', ['--allow-checkout', f.repo]);
}
function mainUnchanged(f, expected = f.initial) { assert.equal(head(f.repo, 'main'), expected); }
function branchNames(f) { return git(f.repo, 'for-each-ref', '--format=%(refname:short)', 'refs/heads'); }

function startCall(f, command, args = []) {
  const child = spawn(process.execPath, [cli, command, '--repo', f.repo, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  const result = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
  return { child, result };
}
async function waitUntil(predicate, timeout = 8_000) {
  const end = Date.now() + timeout;
  while (!predicate()) {
    assert.ok(Date.now() < end, 'Timed out waiting for subprocess checkpoint');
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
async function unusedPort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}
function namespace() {
  try { return readlinkSync('/proc/self/ns/pid'); }
  catch { return null; }
}
function processGone(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code === 'ESRCH') return true; throw error; }
}
function fixtureLock(f, overrides = {}) {
  const lock = path.join(f.repo, '.git', 'parallel-worktrees', 'mutation.lock');
  mkdirSync(lock);
  const owner = {
    token: '1234567890abcdef1234567890abcdef', pid: process.pid, host: os.hostname(),
    namespace: namespace(), startedAt: new Date().toISOString(), command: 'test-fixture',
    taskId: 'one', phase: 'active', childPid: null, ...overrides,
  };
  writeFileSync(path.join(lock, 'owner.json'), `${JSON.stringify(owner)}\n`);
  return { lock, owner };
}

test('inspect and status do not write repository state', () => {
  const f = fixture('inspect');
  const before = readdirSync(path.join(f.repo, '.git')).sort();
  call(f, 'inspect');
  call(f, 'status');
  assert.deepEqual(readdirSync(path.join(f.repo, '.git')).sort(), before);
  assert.equal(existsSync(path.join(f.repo, '.git', 'parallel-worktrees')), false);
  assert.equal(git(f.repo, 'status', '--porcelain=v1'), '');
  mainUnchanged(f);
});

test('dirty shared checkout and untracked user files survive preparation', () => {
  const f = fixture('dirty-shared');
  const userText = '사용자 작성 중\n';
  writeFileSync(path.join(f.repo, 'README.md'), userText);
  writeFileSync(path.join(f.repo, 'user-notes.txt'), 'do not remove\n');
  const before = git(f.repo, 'status', '--porcelain=v1');
  const task = submitted(f);
  integrate(f, task);
  taskCall(f, task, 'land', [], { success: false });
  mainUnchanged(f);
  assert.equal(readFileSync(path.join(f.repo, 'README.md'), 'utf8'), userText);
  assert.equal(readFileSync(path.join(f.repo, 'user-notes.txt'), 'utf8'), 'do not remove\n');
  assert.equal(git(f.repo, 'status', '--porcelain=v1'), before);
  assert.equal(git(f.repo, 'branch', '--show-current'), 'main');
});

test('candidate is a real two-parent merge of pinned base and submitted commit', () => {
  const f = fixture('candidate');
  const task = submitted(f);
  const source = head(task.worktree);
  const latestBase = commitFile(f.repo, 'base.txt', 'base advanced\n');
  const candidate = integrate(f, task);
  const parents = git(candidate.worktree, 'show', '-s', '--format=%P', candidate.sha).split(' ');
  assert.deepEqual(parents, [latestBase, source]);
  assert.equal(candidate.baseSha, latestBase);
  assert.equal(candidate.taskSha, source);
  assert.equal(head(candidate.worktree), candidate.sha);
  assert.equal(candidate.tree, git(candidate.worktree, 'rev-parse', `${candidate.sha}^{tree}`));
  assert.equal(readFileSync(path.join(candidate.worktree, 'base.txt'), 'utf8'), 'base advanced\n');
  mainUnchanged(f, latestBase);
});

test('a failing submitted check never advances the default branch', () => {
  const f = fixture('submit-failure');
  const task = create(f);
  const source = commitFile(task.worktree, 'one.txt', 'one\n');
  taskCall(f, task, 'submit', ['--check', 'exit 7'], { success: false });
  taskCall(f, task, 'integrate', [], { success: false });
  assert.equal(head(task.worktree), source);
  mainUnchanged(f);
});

test('a check that edits tracked files invalidates submission and preserves evidence', () => {
  const f = fixture('tracked-mutation');
  const task = create(f);
  commitFile(task.worktree, 'one.txt', 'one\n');
  taskCall(f, task, 'submit', ['--check', 'printf "changed by check\\n" >> README.md'], { success: false });
  assert.match(readFileSync(path.join(task.worktree, 'README.md'), 'utf8'), /changed by check/);
  assert.notEqual(git(task.worktree, 'status', '--porcelain=v1'), '');
  taskCall(f, task, 'integrate', [], { success: false });
  mainUnchanged(f);
});

test('a check that changes HEAD invalidates submission without rewriting history', () => {
  const f = fixture('head-mutation');
  const task = create(f);
  const source = commitFile(task.worktree, 'one.txt', 'one\n');
  taskCall(f, task, 'submit', ['--check', 'git commit --allow-empty -m "test: check changed HEAD"'], { success: false });
  assert.notEqual(head(task.worktree), source);
  assert.equal(git(task.worktree, 'log', '-1', '--format=%s'), 'test: check changed HEAD');
  taskCall(f, task, 'integrate', [], { success: false });
  mainUnchanged(f);
});

test('assume-unchanged flags cannot hide source changes during submission', () => {
  const f = fixture('hidden-index');
  const task = create(f);
  commitFile(task.worktree, 'one.txt', 'one\n');
  git(task.worktree, 'update-index', '--assume-unchanged', '--', 'README.md');
  writeFileSync(path.join(task.worktree, 'README.md'), 'hidden unfinished source\n');
  assert.equal(git(task.worktree, 'status', '--porcelain=v1'), '');
  taskCall(f, task, 'submit', ['--check', 'test -f one.txt'], { success: false });
  assert.equal(readFileSync(path.join(task.worktree, 'README.md'), 'utf8'), 'hidden unfinished source\n');
  taskCall(f, task, 'integrate', [], { success: false });
  mainUnchanged(f);
});

test('failed integration preserves a candidate and leaves default unchanged', () => {
  const f = fixture('integration-failure');
  const task = submitted(f);
  const source = head(task.worktree);
  taskCall(f, task, 'integrate', ['--check', 'exit 9', '--timeout', '10'], { success: false });
  assert.match(branchNames(f), /^integrate\//m);
  assert.equal(head(task.worktree), source);
  taskCall(f, task, 'land', ['--allow-checkout', f.repo], { success: false });
  mainUnchanged(f);
});

test('a post-merge hook cannot replace the candidate with a commit omitting the task', () => {
  const f = fixture('hook-rewrites-candidate');
  const task = create(f);
  const source = commitFile(task.worktree, 'one.txt', 'one\n');
  taskCall(f, task, 'submit', ['--check', 'test -f README.md']);
  const hooks = path.join(f.root, 'no-hooks');
  mkdirSync(hooks);
  const hook = path.join(hooks, 'post-merge');
  // This destructive hook is confined to disposable fixture candidate branches.
  writeFileSync(hook, '#!/bin/sh\ncase "$(git symbolic-ref --short HEAD)" in\n  integrate/*) git reset --hard HEAD^1 ;;\nesac\nexit 0\n');
  chmodSync(hook, 0o700);
  taskCall(f, task, 'integrate', [], { success: false });
  assert.equal(head(task.worktree), source);
  assert.match(branchNames(f), /^integrate\//m);
  taskCall(f, task, 'land', ['--allow-checkout', f.repo], { success: false });
  mainUnchanged(f);
});

test('occupied default checkout blocks landing until its exact path is authorized', () => {
  const f = fixture('occupied-default');
  const task = submitted(f);
  const candidate = integrate(f, task);
  taskCall(f, task, 'land', [], { success: false });
  mainUnchanged(f);
  taskCall(f, task, 'land', ['--allow-checkout', path.join(f.root, 'wrong-path')], { success: false });
  mainUnchanged(f);
  landAllowed(f, task);
  assert.equal(head(f.repo, 'main'), candidate.sha);
  assert.equal(head(f.repo), candidate.sha);
  assert.equal(readFileSync(path.join(f.repo, 'one.txt'), 'utf8'), 'one\n');
});

test('explicit checkout authorization still rejects dirty user files', () => {
  const f = fixture('dirty-authorized');
  const task = submitted(f);
  integrate(f, task);
  writeFileSync(path.join(f.repo, 'README.md'), 'unfinished user changes\n');
  taskCall(f, task, 'land', ['--allow-checkout', f.repo], { success: false });
  mainUnchanged(f);
  assert.equal(readFileSync(path.join(f.repo, 'README.md'), 'utf8'), 'unfinished user changes\n');
});

test('landing cannot overwrite an ignored user file newly tracked by the candidate', () => {
  const f = fixture('ignored-overwrite');
  f.initial = commitFile(f.repo, '.gitignore', '.env\nnode_modules/\nbuild/\nsecret.txt\n');
  writeFileSync(path.join(f.repo, 'secret.txt'), 'user-private\n');
  const task = create(f);
  writeFileSync(path.join(task.worktree, 'secret.txt'), 'new tracked\n');
  git(task.worktree, 'add', '-f', '--', 'secret.txt');
  git(task.worktree, 'commit', '-m', 'test: track a previously ignored path');
  taskCall(f, task, 'submit', ['--check', 'test -f secret.txt']);
  integrate(f, task);
  taskCall(f, task, 'land', ['--allow-checkout', f.repo], { success: false });
  mainUnchanged(f);
  assert.equal(readFileSync(path.join(f.repo, 'secret.txt'), 'utf8'), 'user-private\n');
  assert.equal(git(f.repo, 'status', '--porcelain=v1'), '');
});

test('an unoccupied default branch lands in a separate managed worktree', () => {
  const f = fixture('managed-landing');
  const task = submitted(f);
  const candidate = integrate(f, task);
  git(f.repo, 'switch', '-c', 'user-work');
  const checkoutHead = head(f.repo);
  taskCall(f, task, 'land');
  assert.equal(head(f.repo, 'main'), candidate.sha);
  assert.equal(head(f.repo), checkoutHead);
  assert.equal(git(f.repo, 'branch', '--show-current'), 'user-work');
  assert.equal(existsSync(path.join(f.repo, 'one.txt')), false);
});

test('default movement after validation makes the candidate stale', () => {
  const f = fixture('stale-candidate');
  const task = submitted(f);
  integrate(f, task);
  const advanced = commitFile(f.repo, 'new-base.txt', 'new base\n');
  taskCall(f, task, 'land', ['--allow-checkout', f.repo], { success: false });
  mainUnchanged(f, advanced);
});

test('new task commits after validation cannot silently join the landing', () => {
  const f = fixture('source-moved');
  const task = submitted(f);
  integrate(f, task);
  const newer = commitFile(task.worktree, 'extra.txt', 'not submitted\n');
  taskCall(f, task, 'land', ['--allow-checkout', f.repo], { success: false });
  assert.equal(head(task.worktree), newer);
  mainUnchanged(f);
});

test('cleanup removes only an unchanged task proven present in the landed commit', () => {
  const f = fixture('cleanup-success');
  const task = submitted(f);
  const candidate = integrate(f, task);
  landAllowed(f, task);
  taskCall(f, task, 'cleanup');
  assert.equal(existsSync(task.worktree), false);
  assert.equal(refExists(f.repo, `refs/heads/${task.branch}`), false);
  assert.equal(head(f.repo, 'main'), candidate.sha);
});

test('cleanup succeeds when invoked with its soon-to-be-removed task worktree as repo', () => {
  const f = fixture('cleanup-from-task');
  const task = submitted(f);
  const candidate = integrate(f, task);
  landAllowed(f, task);
  taskCall({ ...f, repo: task.worktree }, task, 'cleanup');
  assert.equal(existsSync(task.worktree), false);
  assert.equal(refExists(f.repo, `refs/heads/${task.branch}`), false);
  assert.equal(head(f.repo, 'main'), candidate.sha);
});

test('cleanup preserves ignored secrets and their worktree', () => {
  const f = fixture('cleanup-ignored');
  const task = submitted(f);
  integrate(f, task);
  landAllowed(f, task);
  writeFileSync(path.join(task.worktree, '.env'), 'TEST_SECRET=fixture-only\n');
  taskCall(f, task, 'cleanup', [], { success: false });
  assert.equal(readFileSync(path.join(task.worktree, '.env'), 'utf8'), 'TEST_SECRET=fixture-only\n');
  assert.equal(refExists(f.repo, `refs/heads/${task.branch}`), true);
});

test('cleanup preserves task commits made after landing', () => {
  const f = fixture('cleanup-new-work');
  const task = submitted(f);
  integrate(f, task);
  landAllowed(f, task);
  const newer = commitFile(task.worktree, 'followup.txt', 'new work\n');
  taskCall(f, task, 'cleanup', [], { success: false });
  assert.equal(head(task.worktree), newer);
  assert.equal(refExists(f.repo, `refs/heads/${task.branch}`), true);
});

test('scope and port reservations reject overlap and release deliberately', async () => {
  const f = fixture('resources');
  const first = create(f, 'first', ['--scope', 'src/contracts']);
  const second = create(f, 'second', ['--scope', 'src/ui']);
  taskCall(f, second, 'reserve', ['--resource', 'scope:src/contracts/api.ts'], { success: false });
  taskCall(f, second, 'reserve', ['--resource', 'db:second']);
  const port = await unusedPort();
  taskCall(f, first, 'reserve', ['--resource', `port:${port}`]);
  taskCall(f, second, 'reserve', ['--resource', `port:${port}`], { success: false });
  taskCall(f, first, 'release', ['--resource', `port:${port}`]);
  taskCall(f, second, 'reserve', ['--resource', `port:${port}`]);
  mainUnchanged(f);
});

test('integration lock covers validation and concurrent candidates become stale after landing', async () => {
  const f = fixture('concurrent');
  const first = submitted(f, 'first');
  const second = submitted(f, 'second');
  const marker = path.join(f.root, 'validation-started');
  const active = startCall(f, 'integrate', [
    '--task', first.id, '--owner', f.owner,
    '--check', `printf started > ${shellQuote(marker)}; sleep 2; test -f first.txt`, '--timeout', '10',
  ]);
  try {
    await waitUntil(() => existsSync(marker));
    taskCall(f, second, 'integrate', [], { success: false });
    mainUnchanged(f);
    const result = parseResult(await active.result);
    assert.equal(result.task.state, 'ready');
    integrate(f, second);
    landAllowed(f, first);
    taskCall(f, second, 'land', ['--allow-checkout', f.repo], { success: false });
    assert.equal(head(f.repo, 'main'), result.task.candidate.sha);
  } finally {
    if (active.child.exitCode === null && active.child.signalCode === null) {
      active.child.kill('SIGTERM');
      await active.result;
    }
  }
});

test('Git environment overrides cannot redirect an explicit repository operation', () => {
  const f = fixture('env-owner');
  const victim = fixture('env-victim');
  const victimRefs = branchNames(victim);
  const redirectedIndex = path.join(f.root, 'wrong-index');
  const data = call(f, 'create', [
    '--task', 'one', '--owner', f.owner, '--default', 'main', '--base', f.base,
  ], { env: { GIT_DIR: path.join(victim.repo, '.git'), GIT_WORK_TREE: victim.repo, GIT_INDEX_FILE: redirectedIndex } });
  assert.equal(git(data.task.worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir'), path.join(f.repo, '.git'));
  assert.equal(branchNames(victim), victimRefs);
  assert.equal(existsSync(redirectedIndex), false);
  mainUnchanged(f);
  mainUnchanged(victim);
});

test('stale lock recovery requires the exact token and preserves a recovery archive', () => {
  const f = fixture('stale-lock');
  create(f);
  const expired = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { env });
  assert.equal(expired.status, 0);
  assert.equal(processGone(expired.pid), true);
  const { lock, owner } = fixtureLock(f, { pid: expired.pid });
  call(f, 'recover', ['--token', '00000000000000000000000000000000'], { success: false });
  assert.equal(existsSync(lock), true);
  call(f, 'recover', ['--token', owner.token]);
  assert.equal(existsSync(lock), false);
  const archive = path.join(f.repo, '.git', 'parallel-worktrees', `recovered-lock-${owner.token}`);
  assert.deepEqual(JSON.parse(readFileSync(path.join(archive, 'owner.json'), 'utf8')), owner);
  create(f, 'second');
  mainUnchanged(f);
});

test('live or foreign lock owners cannot be reclaimed', () => {
  const f = fixture('live-lock');
  create(f);
  const { lock, owner } = fixtureLock(f);
  call(f, 'recover', ['--token', owner.token], { success: false });
  assert.deepEqual(JSON.parse(readFileSync(path.join(lock, 'owner.json'), 'utf8')), owner);
  const foreign = { ...owner, host: `${os.hostname()}-different-host` };
  writeFileSync(path.join(lock, 'owner.json'), `${JSON.stringify(foreign)}\n`);
  call(f, 'recover', ['--token', owner.token], { success: false });
  assert.deepEqual(JSON.parse(readFileSync(path.join(lock, 'owner.json'), 'utf8')), foreign);
  mainUnchanged(f);
});

test('dead controller locks remain owned while their recorded child group runs', async () => {
  const f = fixture('orphan-child');
  create(f);
  const expired = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { env });
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    env, detached: true, stdio: 'ignore',
  });
  const ended = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  const { lock, owner } = fixtureLock(f, { pid: expired.pid, childPid: child.pid, phase: 'running-child' });
  try {
    call(f, 'recover', ['--token', owner.token], { success: false });
    assert.equal(existsSync(lock), true);
    child.kill('SIGTERM');
    await ended;
    call(f, 'recover', ['--token', owner.token]);
    assert.equal(existsSync(lock), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await ended; }
  }
  mainUnchanged(f);
});

test('validation timeout terminates its child before releasing the mutation lock', async () => {
  const f = fixture('check-timeout');
  const task = create(f);
  commitFile(task.worktree, 'one.txt', 'one\n');
  const marker = path.join(f.root, 'validation-child-pid');
  const script = `require('node:fs').writeFileSync(${JSON.stringify(marker)},String(process.pid)); setInterval(() => {}, 1000);`;
  const command = `${shellQuote(process.execPath)} -e ${shellQuote(script)}`;
  const start = Date.now();
  taskCall(f, task, 'submit', ['--check', command, '--timeout', '1'], { success: false, timeout: 12_000 });
  assert.ok(Date.now() - start < 10_000, 'Timeout did not stop validation promptly');
  assert.equal(existsSync(marker), true, 'Validation subprocess did not reach its checkpoint');
  const pid = Number(readFileSync(marker, 'utf8'));
  await waitUntil(() => processGone(pid), 3_000);
  assert.equal(existsSync(path.join(f.repo, '.git', 'parallel-worktrees', 'mutation.lock')), false);
  create(f, 'second');
  mainUnchanged(f);
});

if (!existsSync(cli)) {
  console.error(`Missing implementation: ${cli}`);
  process.exitCode = 1;
} else {
  const selected = testFilter ? tests.filter(item => item.name.includes(testFilter)) : tests;
  console.log('TAP version 13');
  let failed = 0;
  for (const [index, item] of selected.entries()) {
    activeFixtures = [];
    const start = Date.now();
    try {
      await item.body();
      console.log(`ok ${index + 1} - ${item.name} (${Date.now() - start} ms)`);
      if (retained) for (const root of activeFixtures) console.log(`# fixture: ${root}`);
      else for (const root of activeFixtures) rmSync(root, { recursive: true, force: false });
    } catch (error) {
      failed++;
      console.log(`not ok ${index + 1} - ${item.name}`);
      console.log(`# ${String(error.stack ?? error).replaceAll('\n', '\n# ')}`);
      for (const root of activeFixtures) console.log(`# retained fixture: ${root}`);
    }
  }
  console.log(`1..${selected.length}`);
  console.log(`# ${selected.length - failed} passed; ${failed} failed`);
  process.exitCode = failed ? 1 : 0;
}
