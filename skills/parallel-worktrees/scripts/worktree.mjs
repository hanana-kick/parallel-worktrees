#!/usr/bin/env node
/** Cooperative, local Git worktree coordinator. Node >=18, Git, Bash; no packages. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';

class Fault extends Error {
  constructor(code, message, details = {}) { super(message); this.code = code; this.details = details; }
}
const fail = (code, message, details) => { throw new Fault(code, message, details); };
const now = () => new Date().toISOString();
const uuid = () => randomUUID().replaceAll('-', '');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const repeated = new Set(['check', 'setup', 'depends', 'scope', 'resource']);
const optionsByCommand = {
  inspect: ['default'], status: [],
  create: ['task', 'owner', 'branch', 'default', 'base', 'depends', 'scope'],
  reserve: ['task', 'owner', 'resource'], release: ['task', 'owner', 'resource'],
  submit: ['task', 'owner', 'check', 'timeout'],
  integrate: ['task', 'owner', 'setup', 'check', 'timeout'],
  land: ['task', 'owner', 'allow-checkout', 'timeout'],
  cleanup: ['task', 'owner'], recover: ['token'], help: [],
};
function parse(argv) {
  const command = argv.shift() || 'help';
  if (!(command in optionsByCommand)) fail('USAGE', 'Unknown command.', { command });
  const options = {};
  while (argv.length) {
    const flag = argv.shift();
    if (!flag.startsWith('--')) fail('USAGE', 'Use named options.', { flag });
    const key = flag.slice(2);
    if (!['repo', ...optionsByCommand[command]].includes(key)) fail('USAGE', 'Unknown option.', { command, flag });
    const value = argv.shift();
    if (value === undefined || value.startsWith('--') || value.includes('\0')) fail('USAGE', 'Option requires a value.', { flag });
    if (repeated.has(key)) (options[key] ||= []).push(value);
    else if (options[key] !== undefined) fail('USAGE', 'Duplicate option.', { flag });
    else options[key] = value;
  }
  return { command, options };
}
const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no', GIT_OPTIONAL_LOCKS: '0' };
for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE']) delete gitEnv[key];
function git(cwd, args, optional = false) {
  try { return execFileSync('git', ['-C', cwd, ...args], { env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 16 * 1024 * 1024, timeout: 30000 }); }
  catch (error) {
    if (optional) return null;
    fail('GIT', 'Git command failed.', { args, stderr: String(error.stderr || error.message).trim(), status: error.status });
  }
}
const trimGit = (cwd, args) => git(cwd, args).trim();
const sha = (cwd, ref = 'HEAD') => trimGit(cwd, ['rev-parse', '--verify', `${ref}^{commit}`]);
const tree = (cwd, ref = 'HEAD') => trimGit(cwd, ['rev-parse', '--verify', `${ref}^{tree}`]);
const ancestor = (cwd, older, newer) => git(cwd, ['merge-base', '--is-ancestor', older, newer], true) !== null;
function atomicJson(file, value) {
  const temp = `${file}.${uuid()}.tmp`;
  const fd = fs.openSync(temp, 'wx', 0o600);
  try { fs.writeFileSync(fd, `${JSON.stringify(value, null, 2)}\n`); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
}
function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return fallback;
    fail('STATE', 'Cannot read coordinator state; preserve it for inspection.', { file, error: error.message });
  }
}
function canonical(file) {
  let existing = path.resolve(file); const suffix = [];
  while (!fs.existsSync(existing)) {
    const parent = path.dirname(existing);
    if (parent === existing) fail('PATH', 'Cannot resolve path.', { file });
    suffix.unshift(path.basename(existing)); existing = parent;
  }
  return path.join(fs.realpathSync(existing), ...suffix);
}
const contains = (parent, child) => parent === child || child.startsWith(`${parent}${path.sep}`);
function worktrees(ctx) {
  const records = []; let current;
  for (const field of git(ctx.repo, ['worktree', 'list', '--porcelain', '-z']).split('\0')) {
    if (field.startsWith('worktree ')) {
      current = { path: canonical(field.slice(9)) }; records.push(current);
    } else if (current && field.startsWith('branch ')) current.branch = field.slice(7);
    else if (current && field.startsWith('HEAD ')) current.head = field.slice(5);
    else if (current && field.startsWith('locked')) current.locked = true;
    else if (current && field.startsWith('prunable')) current.prunable = true;
  }
  return records;
}
function context(options) {
  const requested = canonical(options.repo || process.cwd());
  const inside = git(requested, ['rev-parse', '--is-inside-work-tree'], true);
  if (inside?.trim() !== 'true') fail('NOT_REPOSITORY', 'Run from a non-bare Git checkout or pass --repo. No files were changed.');
  const repo = canonical(trimGit(requested, ['rev-parse', '--show-toplevel']));
  const common = canonical(trimGit(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']));
  const dir = path.join(common, 'parallel-worktrees');
  return { repo, common, dir, file: path.join(dir, 'state.json'), lock: path.join(dir, 'mutation.lock'), recovery: path.join(dir, 'recovery.lock') };
}
function readState(ctx) {
  const state = readJson(ctx.file, { version: 1, tasks: {}, resources: {}, landing: null });
  if (state.version !== 1 || !state.tasks || !state.resources) fail('STATE', 'Unsupported or incomplete state; preserve it.');
  return state;
}
function save(ctx, state) { state.updatedAt = now(); atomicJson(ctx.file, state); }
function selectDefault(ctx, options, state) {
  const local = name => git(ctx.repo, ['show-ref', '--verify', `refs/heads/${name}`], true) !== null;
  let selected = options.default || state.defaultBranch;
  if (!selected) {
    const remoteHead = git(ctx.repo, ['symbolic-ref', '-q', 'refs/remotes/origin/HEAD'], true)?.trim();
    const fromRemote = remoteHead?.replace(/^refs\/remotes\/origin\//, '');
    if (fromRemote && local(fromRemote)) selected = fromRemote;
    else {
      const choices = ['main', 'master', 'trunk', 'develop'].filter(local);
      if (choices.length !== 1) fail('DEFAULT_BRANCH', 'Determine the local default branch and pass --default to create.', { candidates: choices });
      [selected] = choices;
    }
  }
  if (!local(selected)) fail('DEFAULT_BRANCH', 'The selected local default branch does not exist.', { selected });
  if (state.defaultBranch && selected !== state.defaultBranch) fail('DEFAULT_BRANCH', 'This repository already has a different recorded default.', { recorded: state.defaultBranch, selected });
  return selected;
}
function processNamespace() {
  try { return fs.readlinkSync('/proc/self/ns/pid'); } catch { return null; }
}
function alive(pid, group = false) {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try { process.kill(group ? -pid : pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}
let held = null;
let activeChild = null;
let interrupted = null;
let escalation = null;
function signalGroup(child, signal) {
  try { process.kill(-child.pid, signal); }
  catch (error) { if (error.code !== 'ESRCH') throw error; }
}
function interrupt(signal) {
  interrupted = signal;
  if (activeChild) {
    signalGroup(activeChild, 'SIGTERM');
    if (!escalation) escalation = setTimeout(() => { if (activeChild) signalGroup(activeChild, 'SIGKILL'); }, 2000);
  }
}
process.on('SIGINT', () => interrupt('SIGINT'));
process.on('SIGTERM', () => interrupt('SIGTERM'));
function checkpoint() { if (interrupted) fail('INTERRUPTED', 'Operation interrupted; inspect status before resuming.', { signal: interrupted }); }
function lockOwner(ctx) { return readJson(path.join(ctx.lock, 'owner.json'), null); }
function updateLock(extra) {
  if (!held) return;
  Object.assign(held.owner, extra);
  atomicJson(path.join(held.ctx.lock, 'owner.json'), held.owner);
}
async function locked(ctx, command, taskId, callback) {
  fs.mkdirSync(ctx.dir, { recursive: true, mode: 0o700 });
  if (fs.existsSync(ctx.recovery)) fail('BUSY', 'Lock recovery is in progress. Retry later.');
  try { fs.mkdirSync(ctx.lock, { mode: 0o700 }); }
  catch (error) {
    if (error.code === 'EEXIST') fail('BUSY', 'Another coordinator owns the repository lock. Retry after it finishes.', { owner: lockOwner(ctx) });
    throw error;
  }
  const owner = { token: uuid(), pid: process.pid, host: os.hostname(), namespace: processNamespace(), startedAt: now(), command, taskId: taskId || null, phase: 'active', childPid: null };
  held = { ctx, owner };
  try {
    updateLock({});
    if (fs.existsSync(ctx.recovery)) fail('BUSY', 'Lock recovery started; retry later.');
    checkpoint();
    return await callback(readState(ctx));
  } finally {
    if (activeChild && alive(activeChild.pid, true)) {
      updateLock({ phase: 'child-needs-recovery' });
    } else if (lockOwner(ctx)?.token === owner.token) {
      fs.unlinkSync(path.join(ctx.lock, 'owner.json'));
      fs.rmdirSync(ctx.lock);
    }
    held = null;
  }
}
function timeoutSeconds(options) {
  const value = Number(options.timeout || 900);
  if (!Number.isFinite(value) || value <= 0 || value > 86400) fail('USAGE', '--timeout must be 1..86400 seconds.');
  return value;
}
async function run(ctx, cwd, executable, args, label, seconds) {
  checkpoint();
  const logDir = path.join(ctx.dir, 'logs'); fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const logPath = path.join(logDir, `${Date.now()}-${uuid().slice(0, 8)}.log`);
  const log = fs.openSync(logPath, 'wx', 0o600);
  const startedAt = now();
  fs.writeSync(log, `${JSON.stringify({ cwd, executable, args, startedAt })}\n`);
  updateLock({ phase: 'launching', childPid: null });
  let child; let timer; let forced; let result;
  try {
    child = spawn(executable, args, { cwd, env: gitEnv, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    if (child.pid) {
      activeChild = child;
      updateLock({ phase: 'running-child', childPid: child.pid, logPath });
    }
    for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { fs.writeSync(log, data); process.stderr.write(data); });
    timer = setTimeout(() => {
      forced = 'timeout';
      if (child.pid) signalGroup(child, 'SIGTERM');
      escalation = setTimeout(() => { if (child.pid) signalGroup(child, 'SIGKILL'); }, 2000);
    }, seconds * 1000);
    result = await new Promise(resolve => {
      child.once('error', error => resolve({ status: null, error: error.message }));
      child.once('close', (status, signal) => resolve({ status, signal }));
    });
    clearTimeout(timer); clearTimeout(escalation); escalation = null;
    if (child.pid && alive(child.pid, true)) {
      signalGroup(child, 'SIGTERM');
      for (let attempt = 0; attempt < 10 && alive(child.pid, true); attempt++) await sleep(50);
      if (alive(child.pid, true)) signalGroup(child, 'SIGKILL');
      for (let attempt = 0; attempt < 10 && alive(child.pid, true); attempt++) await sleep(50);
      if (alive(child.pid, true)) fail('PROCESS_ACTIVE', 'A child process group remains; lock and worktrees are preserved.', { pid: child.pid, logPath });
    }
    activeChild = null; updateLock({ phase: 'active', childPid: null });
  } finally { clearTimeout(timer); fs.closeSync(log); }
  const record = { command: label, startedAt, finishedAt: now(), exitCode: result.status, signal: result.signal || null, logPath };
  checkpoint();
  if (forced || result.status !== 0) fail(forced ? 'TIMEOUT' : 'VALIDATION', 'Command failed; source and diagnostic files are preserved.', { ...record, error: result.error });
  return record;
}
const runCheck = (ctx, cwd, command, seconds) => run(ctx, cwd, 'bash', ['-o', 'pipefail', '-c', command], command, seconds);
const runGit = (ctx, cwd, args, seconds) => run(ctx, cwd, 'git', ['-C', cwd, ...args], `git ${args.join(' ')}`, seconds);
function inProgress(cwd) {
  for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START']) {
    const location = trimGit(cwd, ['rev-parse', '--git-path', marker]);
    if (fs.existsSync(path.resolve(cwd, location))) fail('IN_PROGRESS', 'Finish or review the existing Git operation first.', { cwd, marker });
  }
}
function clean(cwd, includeIgnored = false) {
  inProgress(cwd);
  const hidden = git(cwd, ['ls-files', '-v', '-z']).split('\0').filter(record => /^[a-zS] /.test(record));
  if (hidden.length) fail('HIDDEN_INDEX', 'Assume-unchanged or skip-worktree flags can hide source changes. Inspect them before validation.', { worktree: cwd, entries: hidden });
  const status = git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none']);
  if (status) fail('DIRTY', 'The worktree contains changes; preserve them.', { worktree: cwd, status });
  if (includeIgnored) {
    const ignored = git(cwd, ['ls-files', '--others', '--ignored', '--exclude-standard', '-z']);
    if (ignored) fail('IGNORED_FILES', 'Ignored files prevent cleanup. Inspect and remove only confirmed disposable outputs first.', { worktree: cwd, files: ignored.split('\0').filter(Boolean) });
  }
}
function branchAt(cwd) { return git(cwd, ['symbolic-ref', '-q', 'HEAD'], true)?.trim(); }
function ownedTree(ctx, entry, expectedSha) {
  const match = worktrees(ctx).find(w => w.path === canonical(entry.worktree));
  if (!match || match.branch !== `refs/heads/${entry.branch}` || match.locked || match.prunable) fail('OWNERSHIP', 'Recorded worktree or branch no longer matches.', { entry, observed: match });
  if (canonical(trimGit(entry.worktree, ['rev-parse', '--path-format=absolute', '--git-common-dir'])) !== ctx.common) fail('OWNERSHIP', 'Worktree belongs to another Git repository.');
  if (expectedSha && sha(entry.worktree) !== expectedSha) fail('CHANGED', 'The branch moved after submission or validation.', { worktree: entry.worktree, expectedSha, actualSha: sha(entry.worktree) });
  return match;
}
function snapshot(cwd) { clean(cwd); return { sha: sha(cwd), tree: tree(cwd), branch: branchAt(cwd) }; }
function unchanged(cwd, before) {
  const after = snapshot(cwd);
  if (after.sha !== before.sha || after.tree !== before.tree || after.branch !== before.branch) fail('CHANGED', 'Validation changed the commit, tree, or checked-out branch.', { worktree: cwd, before, after });
}
function taskFor(state, options) {
  if (!options.task || !options.owner) fail('USAGE', '--task and --owner are required.');
  const task = state.tasks[options.task];
  if (!task) fail('TASK', 'Task not found.', { task: options.task });
  if (task.owner !== options.owner) fail('OWNERSHIP', 'This task is assigned to another owner.', { task: task.id, owner: task.owner });
  if (task.state === 'cleaned') fail('TASK', 'This task is already cleaned; create a new task.');
  return task;
}
function taskError(ctx, state, task, error, nextState) {
  task.state = nextState;
  task.lastError = { code: error.code || 'ERROR', message: error.message, details: error.details || {}, at: now() };
  save(ctx, state);
}
function safeDestination(ctx, destination) {
  const resolved = canonical(destination);
  if (fs.existsSync(resolved)) fail('PATH_EXISTS', 'Never reuse an existing worktree directory.', { path: resolved });
  for (const worktree of worktrees(ctx)) {
    if (contains(worktree.path, resolved) || contains(resolved, worktree.path)) fail('PATH', 'Worktrees must be outside all existing checkouts.', { path: resolved, checkout: worktree.path });
  }
  let parent = path.dirname(resolved);
  while (!fs.existsSync(parent)) parent = path.dirname(parent);
  if (git(parent, ['rev-parse', '--show-toplevel'], true) !== null) fail('PATH', 'The worktree base is inside another Git project.', { parent });
  return resolved;
}
function scopeKey(scope) {
  const normalized = scope.replaceAll('\\', '/').replace(/\/+$/, '');
  if (!normalized || path.posix.isAbsolute(normalized) || normalized.split('/').some(part => part === '..' || part === '' || part === '.') || normalized === '.git' || normalized.startsWith('.git/')) fail('RESOURCE', 'Use a relative repository path without dot segments for a scope.', { scope });
  return `scope:${normalized}`;
}
function resourceKey(value) {
  if (/^scope:/.test(value)) return scopeKey(value.slice(6));
  if (/^port:/.test(value)) {
    const number = Number(value.slice(5));
    if (!Number.isInteger(number) || number < 1024 || number > 65535) fail('RESOURCE', 'Ports must be integers in 1024..65535.');
    return `port:${number}`;
  }
  if (!/^(db|storage|tunnel):[^\s\0]+$/.test(value)) fail('RESOURCE', 'Use port:, scope:, db:, storage:, or tunnel: resource names.', { value });
  return value;
}
const overlaps = (a, b) => a === b || (a.startsWith('scope:') && b.startsWith('scope:') && (a.startsWith(`${b}/`) || b.startsWith(`${a}/`)));
async function portFree(port) {
  const servers = [];
  try {
    for (const host of ['0.0.0.0', '::']) {
      const server = net.createServer();
      try {
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen({ host, port, exclusive: true, ipv6Only: true }, resolve); });
        servers.push(server);
      } catch (error) {
        if (host === '::' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL'].includes(error.code)) continue;
        fail('PORT_BUSY', 'The port cannot be bound; choose another.', { port, error: error.code });
      }
    }
  } finally { await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve)))); }
}
async function reserveResources(state, task, names) {
  const keys = [...new Set(names.map(resourceKey))];
  for (const key of keys) {
    for (const [existing, owner] of Object.entries(state.resources)) {
      if (owner !== task.id && overlaps(key, existing)) fail('RESOURCE_BUSY', 'Resource is reserved by another task.', { resource: key, existing, task: owner });
    }
    if (key.startsWith('port:')) await portFree(Number(key.slice(5)));
  }
  for (const key of keys) state.resources[key] = task.id;
  task.resources = [...new Set([...(task.resources || []), ...keys])];
}
async function create(ctx, options, state) {
  if (!options.owner?.trim()) fail('USAGE', '--owner is required.');
  const id = options.task || `task-${uuid().slice(0, 12)}`;
  if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) fail('USAGE', 'Task IDs must be 1..64 lowercase letters, digits, or hyphens.');
  if (state.tasks[id]) fail('TASK_EXISTS', 'Task IDs are never reused.', { id });
  const defaultBranch = selectDefault(ctx, options, state);
  const baseSha = sha(ctx.repo, `refs/heads/${defaultBranch}`);
  const branch = options.branch || `feat/${id}`;
  if (branch === defaultBranch || git(ctx.repo, ['check-ref-format', '--branch', branch], true) === null || branch.startsWith('-')) fail('BRANCH', 'Invalid task branch.');
  if (git(ctx.repo, ['show-ref', '--verify', `refs/heads/${branch}`], true) !== null) fail('BRANCH_EXISTS', 'Do not reuse a branch.', { branch });
  const depends = [...new Set(options.depends || [])];
  for (const dependency of depends) if (!state.tasks[dependency]) fail('DEPENDENCY', 'Register dependencies before dependent tasks.', { dependency });
  const base = canonical(options.base || process.env.WORKTREE_BASE || path.join(os.homedir(), 'worktree'));
  const repositoryId = `${path.basename(ctx.repo).replace(/[^A-Za-z0-9._-]/g, '-')}-${createHash('sha256').update(ctx.common).digest('hex').slice(0, 10)}`;
  const root = path.join(base, repositoryId);
  const worktree = safeDestination(ctx, path.join(root, `task-${id}`));
  const task = { id, owner: options.owner, branch, worktree, root, defaultBranch, baseSha, state: 'creating', createdAt: now(), depends, resources: [], attempts: [] };
  await reserveResources(state, task, (options.scope || []).map(scopeKey));
  state.defaultBranch = defaultBranch; state.tasks[id] = task;
  save(ctx, state);
  try {
    fs.mkdirSync(path.dirname(worktree), { recursive: true });
    await runGit(ctx, ctx.repo, ['worktree', 'add', '-b', branch, worktree, baseSha], 900);
    task.state = 'active'; save(ctx, state);
  } catch (error) { taskError(ctx, state, task, error, 'create-failed'); throw error; }
  return { task };
}
async function submit(ctx, options, state) {
  const task = taskFor(state, options);
  if (task.state === 'landed') fail('TASK', 'Landed tasks cannot be resubmitted.');
  const checks = options.check || [];
  if (!checks.length || checks.some(command => !command.trim())) fail('USAGE', 'Pass at least one meaningful repository validation command with --check.');
  ownedTree(ctx, task);
  const before = snapshot(task.worktree);
  task.state = 'validating'; task.submission = null; task.candidate = null; save(ctx, state);
  const records = [];
  try {
    for (const command of checks) { records.push(await runCheck(ctx, task.worktree, command, timeoutSeconds(options))); unchanged(task.worktree, before); }
    task.submission = { ...before, checks, records, validatedAt: now() };
    task.state = 'submitted'; delete task.lastError; save(ctx, state);
  } catch (error) { taskError(ctx, state, task, error, 'validation-failed'); throw error; }
  return { task };
}
function submittedSource(ctx, task) {
  if (!task.submission) fail('SUBMISSION', 'Commit and submit this task first.');
  ownedTree(ctx, task, task.submission.sha);
  unchanged(task.worktree, task.submission);
}
function candidateHistory(ctx, candidate) {
  if (!ancestor(ctx.repo, candidate.baseSha, candidate.sha) || !ancestor(ctx.repo, candidate.taskSha, candidate.sha)) fail('CANDIDATE_HISTORY', 'Candidate must contain both the pinned base and submitted commit.');
  if (ancestor(ctx.repo, candidate.taskSha, candidate.baseSha)) {
    if (candidate.sha !== candidate.baseSha) fail('CANDIDATE_HISTORY', 'An already-contained task must not create unrelated history.');
  } else {
    const parents = trimGit(ctx.repo, ['rev-list', '--parents', '-n', '1', candidate.sha]).split(' ').slice(1);
    if (parents.length !== 2 || parents[0] !== candidate.baseSha || parents[1] !== candidate.taskSha) fail('CANDIDATE_HISTORY', 'Candidate parents differ from the pinned base and task.', { parents, baseSha: candidate.baseSha, taskSha: candidate.taskSha });
  }
}
async function integrate(ctx, options, state) {
  const task = taskFor(state, options);
  if (task.state === 'landed') fail('TASK', 'Already landed; do not reuse this task.');
  submittedSource(ctx, task);
  const baseSha = sha(ctx.repo, `refs/heads/${task.defaultBranch}`);
  for (const dependency of task.depends) {
    const prior = state.tasks[dependency];
    if (!prior?.landing?.sha || !ancestor(ctx.repo, prior.landing.sha, baseSha)) fail('DEPENDENCY', 'A required task has not landed in the current default branch.', { dependency });
  }
  const attempt = uuid().slice(0, 12);
  const candidate = {
    branch: `integrate/${task.id}-${attempt}`, worktree: safeDestination(ctx, path.join(task.root, `integrate-${task.id}-${attempt}`)),
    baseSha, taskSha: task.submission.sha, state: 'creating', createdAt: now(),
    checks: [...task.submission.checks, ...(options.check || [])], setup: options.setup || [], records: [],
  };
  task.candidate = candidate; task.attempts.push(candidate); task.state = 'integrating'; save(ctx, state);
  try {
    fs.mkdirSync(path.dirname(candidate.worktree), { recursive: true });
    await runGit(ctx, ctx.repo, ['worktree', 'add', '-b', candidate.branch, candidate.worktree, baseSha], timeoutSeconds(options));
    candidate.state = 'merging'; save(ctx, state);
    try {
      await runGit(ctx, candidate.worktree, ['-c', 'merge.autoStash=false', 'merge', '--no-ff', '--no-edit', '--no-autostash', '--no-overwrite-ignore', '-m', `merge: ${task.id}`, candidate.taskSha], timeoutSeconds(options));
    } catch (error) {
      const mergeHead = git(candidate.worktree, ['rev-parse', '-q', '--verify', 'MERGE_HEAD'], true);
      if (mergeHead && !activeChild && !interrupted) {
        try {
          await runGit(ctx, candidate.worktree, ['-c', 'merge.autoStash=false', 'merge', '--abort'], timeoutSeconds(options));
          candidate.abort = 'completed';
        } catch { candidate.abort = 'failed-preserved'; }
      }
      throw error;
    }
    const before = snapshot(candidate.worktree);
    candidate.sha = before.sha; candidate.tree = before.tree;
    ownedTree(ctx, candidate, candidate.sha); candidateHistory(ctx, candidate);
    candidate.state = 'validating'; save(ctx, state);
    for (const command of [...candidate.setup, ...candidate.checks]) {
      candidate.records.push(await runCheck(ctx, candidate.worktree, command, timeoutSeconds(options)));
      unchanged(candidate.worktree, before);
      save(ctx, state);
    }
    submittedSource(ctx, task);
    if (sha(ctx.repo, `refs/heads/${task.defaultBranch}`) !== baseSha) fail('STALE', 'Default branch changed during validation. Create and validate a new candidate.');
    candidate.state = 'ready'; candidate.validatedAt = now(); task.state = 'ready'; delete task.lastError; save(ctx, state);
  } catch (error) { candidate.state = 'failed'; taskError(ctx, state, task, error, error.code === 'STALE' ? 'stale' : 'integration-failed'); throw error; }
  return { task };
}
async function land(ctx, options, state) {
  const task = taskFor(state, options);
  if (task.state === 'landed') return { task, alreadyLanded: true };
  const candidate = task.candidate;
  if (!candidate || candidate.state !== 'ready' || !['ready', 'blocked'].includes(task.state)) fail('CANDIDATE', 'Prepare a validated candidate with integrate first.');
  submittedSource(ctx, task);
  ownedTree(ctx, candidate, candidate.sha); clean(candidate.worktree);
  candidateHistory(ctx, candidate);
  if (tree(candidate.worktree) !== candidate.tree) fail('CHANGED', 'The validated candidate tree changed.');
  const current = sha(ctx.repo, `refs/heads/${task.defaultBranch}`);
  if (current !== candidate.baseSha) {
    const error = new Fault('STALE', 'Default branch advanced. Integrate again before landing.', { expected: candidate.baseSha, actual: current });
    taskError(ctx, state, task, error, 'stale'); throw error;
  }
  if (!ancestor(ctx.repo, current, candidate.sha)) fail('CANDIDATE', 'Candidate does not contain the current default branch.');
  const occupants = worktrees(ctx).filter(w => w.branch === `refs/heads/${task.defaultBranch}`);
  if (occupants.length > 1) fail('OWNERSHIP', 'Default branch has multiple checkouts; resolve the unsafe setup manually.');
  let destination;
  if (occupants.length) {
    destination = occupants[0].path;
    const managed = state.landing?.path === destination && state.landing?.branch === task.defaultBranch;
    const permitted = options['allow-checkout'] && canonical(options['allow-checkout']) === destination;
    if (!managed && !permitted) {
      const error = new Fault('CHECKOUT_OCCUPIED', 'Default branch is checked out outside the managed landing worktree. Validated candidate is preserved.', { checkout: destination, candidate: candidate.sha });
      taskError(ctx, state, task, error, 'blocked'); throw error;
    }
    if (occupants[0].locked || occupants[0].prunable) fail('OWNERSHIP', 'The landing checkout is locked or unavailable.');
  } else {
    destination = safeDestination(ctx, path.join(task.root, `landing-${uuid().slice(0, 10)}`));
    state.landing = { path: destination, branch: task.defaultBranch, createdAt: now() }; save(ctx, state);
    await runGit(ctx, ctx.repo, ['worktree', 'add', destination, task.defaultBranch], timeoutSeconds(options));
  }
  clean(destination);
  if (branchAt(destination) !== `refs/heads/${task.defaultBranch}` || sha(destination) !== candidate.baseSha) fail('STALE', 'Landing checkout changed; preserve and inspect it.');
  task.state = 'landing'; task.landing = { path: destination, expectedSha: candidate.sha, baseSha: candidate.baseSha, startedAt: now() }; save(ctx, state);
  try {
    await runGit(ctx, destination, ['-c', 'merge.autoStash=false', 'merge', '--ff-only', '--no-autostash', '--no-overwrite-ignore', candidate.sha], timeoutSeconds(options));
    if (sha(destination) !== candidate.sha || sha(ctx.repo, `refs/heads/${task.defaultBranch}`) !== candidate.sha || tree(destination) !== candidate.tree) fail('LANDING_CHANGED', 'Landing did not finish at the validated commit. Inspect before continuing.');
    task.landing.sha = candidate.sha; task.landing.finishedAt = now();
    clean(destination);
    task.state = 'landed'; delete task.lastError; save(ctx, state);
  } catch (error) {
    if (sha(ctx.repo, `refs/heads/${task.defaultBranch}`) === candidate.sha) {
      task.landing.sha = candidate.sha;
      taskError(ctx, state, task, error, 'landed-needs-review');
    } else taskError(ctx, state, task, error, 'landing-failed');
    throw error;
  }
  return { task };
}
async function cleanup(ctx, options, state) {
  const task = taskFor(state, options);
  if (task.state !== 'landed') fail('NOT_LANDED', 'Only successfully landed tasks can be cleaned.');
  const defaultSha = sha(ctx.repo, `refs/heads/${task.defaultBranch}`);
  if (!ancestor(ctx.repo, task.landing.sha, defaultSha)) fail('NOT_LANDED', 'The recorded landing is no longer in the default branch.');
  const entries = [{ ...task, expected: task.submission.sha }, { ...task.candidate, expected: task.candidate.sha }];
  const progress = task.cleanup?.entries || {};
  for (const entry of entries) {
    const completed = progress[entry.branch] || {};
    if (completed.worktreeRemoved) {
      if (fs.existsSync(entry.worktree) || worktrees(ctx).some(w => w.path === canonical(entry.worktree))) fail('OWNERSHIP', 'A removed path has been reused. Preserve it.', { worktree: entry.worktree });
    } else { ownedTree(ctx, entry, entry.expected); clean(entry.worktree, true); }
    const current = git(ctx.repo, ['rev-parse', '--verify', `refs/heads/${entry.branch}^{commit}`], true)?.trim();
    if (completed.branchDeleted ? current !== undefined : current !== entry.expected) fail('CHANGED', 'A cleanup branch is missing or has changed. Preserve it.', { branch: entry.branch, current });
    if (!ancestor(ctx.repo, entry.expected, defaultSha)) fail('NOT_LANDED', 'Branch still contains unlanded commits.', { branch: entry.branch });
  }
  for (const resource of task.resources) if (resource.startsWith('port:')) await portFree(Number(resource.slice(5)));
  const deletionCwd = worktrees(ctx).find(w => w.branch === `refs/heads/${task.defaultBranch}`)?.path;
  if (!deletionCwd) fail('CHECKOUT_OCCUPIED', 'A default-branch checkout is required for conservative branch deletion.');
  task.cleanup ||= { startedAt: now(), removed: [], entries: {} };
  task.cleanup.entries ||= {}; save(ctx, state);
  for (const entry of entries) {
    const completed = task.cleanup.entries[entry.branch] ||= {};
    if (!completed.worktreeRemoved) {
      await runGit(ctx, deletionCwd, ['worktree', 'remove', entry.worktree], 900);
      completed.worktreeRemoved = true;
      task.cleanup.removed.push(entry.worktree); save(ctx, state);
    }
    if (!completed.branchDeleted) {
      await runGit(ctx, deletionCwd, ['branch', '-d', entry.branch], 900);
      completed.branchDeleted = true; save(ctx, state);
    }
  }
  for (const resource of task.resources) if (state.resources[resource] === task.id) delete state.resources[resource];
  task.resources = []; task.state = 'cleaned'; task.cleanup.finishedAt = now();
  task.cleanup.retainedCandidates = task.attempts.filter(attempt => attempt.branch !== task.candidate.branch).map(attempt => ({ branch: attempt.branch, worktree: attempt.worktree, state: attempt.state }));
  save(ctx, state);
  return { task };
}
async function recover(ctx, options) {
  if (!options.token) fail('USAGE', 'Inspect status, then provide the exact stale lock --token.');
  if (!fs.existsSync(ctx.dir)) fail('LOCK', 'No coordinator state exists.');
  try { fs.mkdirSync(ctx.recovery, { mode: 0o700 }); }
  catch (error) { if (error.code === 'EEXIST') fail('BUSY', 'Another recovery is in progress; do not remove its guard.'); throw error; }
  const guardOwner = { token: uuid(), pid: process.pid, host: os.hostname(), namespace: processNamespace(), startedAt: now(), command: 'recover', requestedToken: options.token };
  try {
    atomicJson(path.join(ctx.recovery, 'owner.json'), guardOwner);
    const owner = lockOwner(ctx);
    if (!owner || owner.token !== options.token) fail('LOCK', 'Missing or changed owner record; do not guess or remove the lock.');
    if (owner.host !== os.hostname() || owner.namespace !== processNamespace()) fail('LOCK_HOST', 'Owner is in another host or PID namespace. Inspect there.');
    if (alive(owner.pid)) fail('LOCK_LIVE', 'The lock owner is still alive or inaccessible.');
    if (owner.phase === 'launching') fail('LOCK_UNKNOWN_CHILD', 'Controller stopped while launching a child. Confirm child processes manually; automatic recovery is unsafe.');
    if (owner.childPid && alive(owner.childPid, true)) fail('LOCK_LIVE', 'The recorded child process group still exists.');
    const reread = lockOwner(ctx);
    if (reread?.token !== options.token) fail('LOCK', 'Lock changed during recovery.');
    const archive = path.join(ctx.dir, `recovered-lock-${owner.token}`);
    fs.renameSync(ctx.lock, archive);
    return { recovered: owner, archive, next: 'Inspect task state and Git state. No branches, worktrees, or validation receipts were changed.' };
  } finally {
    if (readJson(path.join(ctx.recovery, 'owner.json'), null)?.token === guardOwner.token) {
      fs.unlinkSync(path.join(ctx.recovery, 'owner.json')); fs.rmdirSync(ctx.recovery);
    }
  }
}
function inspect(ctx, options) {
  const state = readState(ctx); let defaultBranch = null; let defaultError = null;
  try { defaultBranch = selectDefault(ctx, options, state); } catch (error) { defaultError = { code: error.code, message: error.message, details: error.details }; }
  const roots = fs.readdirSync(ctx.repo);
  const known = ['pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb', 'package-lock.json', 'uv.lock', 'poetry.lock', 'go.sum', 'Cargo.lock', 'package.json', 'Makefile', 'justfile', 'pyproject.toml', 'Cargo.toml', 'go.mod', '.gitignore'];
  return {
    repo: ctx.repo, commonDir: ctx.common, stateFile: ctx.file, defaultBranch, defaultError,
    defaultSha: defaultBranch ? sha(ctx.repo, `refs/heads/${defaultBranch}`) : null,
    sharedStatus: git(ctx.repo, ['status', '--porcelain=v1', '--untracked-files=all']),
    worktrees: worktrees(ctx), manifestFiles: known.filter(name => roots.includes(name)),
    ciDirectory: fs.existsSync(path.join(ctx.repo, '.github', 'workflows')) ? '.github/workflows' : null,
    remotes: trimGit(ctx.repo, ['remote']).split('\n').filter(Boolean),
  };
}
async function main() {
  if (Number(process.versions.node.split('.')[0]) < 18) fail('RUNTIME', 'Node.js 18 or newer is required.');
  if (process.platform === 'win32') fail('RUNTIME', 'Use WSL or another POSIX environment. Native Windows is not supported.');
  const { command, options } = parse(process.argv.slice(2));
  if (command === 'help') return { commands: optionsByCommand, runtime: 'Node.js >=18, Git with worktree --porcelain -z, Bash; Linux, macOS, WSL.', notes: ['Read SKILL.md before use.', 'All mutations are local and cooperative.', 'JSON stdout; command logs on stderr.', 'No automatic fetch, push, force, stash, reset, prune, or untracked-file deletion.'] };
  const ctx = context(options);
  if (command === 'inspect') return inspect(ctx, options);
  if (command === 'status') return { repo: ctx.repo, stateFile: ctx.file, state: readState(ctx), lock: fs.existsSync(ctx.lock) ? lockOwner(ctx) || { ownerUnknown: true } : null, recoveryInProgress: fs.existsSync(ctx.recovery), recovery: fs.existsSync(ctx.recovery) ? readJson(path.join(ctx.recovery, 'owner.json'), { ownerUnknown: true }) : null, worktrees: worktrees(ctx) };
  if (command === 'recover') return recover(ctx, options);
  return locked(ctx, command, options.task, async state => {
    if (command === 'create') return create(ctx, options, state);
    if (command === 'submit') return submit(ctx, options, state);
    if (command === 'integrate') return integrate(ctx, options, state);
    if (command === 'land') return land(ctx, options, state);
    if (command === 'cleanup') return cleanup(ctx, options, state);
    const task = taskFor(state, options);
    if (!options.resource?.length) fail('USAGE', 'Pass --resource at least once.');
    if (command === 'reserve') await reserveResources(state, task, options.resource);
    else {
      const keys = options.resource.map(resourceKey);
      for (const key of keys) {
        if (state.resources[key] !== task.id) fail('OWNERSHIP', 'Resource is not reserved by this task.', { key });
        if (key.startsWith('port:')) await portFree(Number(key.slice(5)));
      }
      for (const key of keys) delete state.resources[key];
      task.resources = task.resources.filter(key => !keys.includes(key));
    }
    save(ctx, state); return { task, resources: state.resources };
  });
}
try { console.log(JSON.stringify({ ok: true, ...await main() }, null, 2)); }
catch (error) {
  console.log(JSON.stringify({ ok: false, code: error.code || 'ERROR', message: error.message, details: error.details || {} }, null, 2));
  process.exitCode = interrupted === 'SIGINT' ? 130 : interrupted === 'SIGTERM' ? 143 : 1;
}
