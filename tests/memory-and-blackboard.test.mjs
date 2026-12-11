import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BlackboardDB } from '../lib/blackboard-db.mjs';
import { resolveBinary } from '../lib/binary-resolver.mjs';
import { MemoryNest } from '../lib/memory-nest.mjs';
import { resolveFleetPaths } from '../lib/paths.mjs';
import { captureCheckpoint, resolveProjectRoot, restoreCheckpoint } from '../lib/worktree-guard.mjs';

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    stdio: ['ignore', 'pipe', 'pipe']
  }).trim();
}

test('L1 SQLite blackboard stores runs, tasks, notes, and events transactionally', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-bb-'));
  try {
    const db = new BlackboardDB(join(tmp, 'fleet.sqlite'));
    const run = db.createRun({ id: 'run_1', goal: 'Build API', contract: 'GET /health -> 200', cwd: tmp });
    assert.equal(run.id, 'run_1');
    assert.equal(db.getNotes('run_1', 'contract').length, 1);

    db.upsertTask({ id: 't1', runId: 'run_1', title: 'Scaffold', role: 'scaffold', target: 'doubao::12259585282', status: 'running' });
    db.updateTask('t1', { status: 'completed', touchedFiles: ['index.js'], verifyPassed: true });
    const t1 = db.getTask('t1');
    assert.equal(t1.status, 'completed');
    assert.equal(t1.verifyPassed, true);
    assert.deepEqual(t1.touchedFiles, ['index.js']);
    db.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('L2 MemoryNest works offline, auto-splits large notes, enforces layout, supports online bare remote sync, and blocks public pushes', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-mem-'));
  try {
    const paths = resolveFleetPaths({
      HOME: tmp,
      FLEET_DATA_DIR: join(tmp, 'data'),
      FLEET_MEMORY_NEST_DIR: join(tmp, 'nest'),
      AGENT_NEST_HOST: 'test-host',
      AGENT_NEST_AGENT_ID: 'agent-a'
    });
    const mem = new MemoryNest(paths, { memory: { splitMaxLines: 20, splitMaxKb: 8, residentMaxBytes: 4096, syncTimeoutMs: 3000 } });
    mem.ensureInitialized();

    // Offline local mode (no remote)
    const offSync = await mem.syncMemory({ pullOnly: false });
    assert.equal(offSync.ok, true);
    assert.equal(offSync.mode, 'offline-local');

    // Write normal note & verify cache mirror + search
    mem.writeNote({
      scope: 'agent',
      topic: 'arch-decision',
      description: 'Auth and gateway choice',
      content: 'Use token auth with rate limits.'
    });
    assert.ok(existsSync(join(paths.memoryCacheDir, 'agents/test-host/agent-a/arch-decision.md')));
    const hits = mem.searchMemory('rate limits');
    assert.ok(hits.some((h) => h.relPath.includes('arch-decision.md')));

    // Auto-split when exceeding line threshold (20 lines)
    const bigBody = Array.from({ length: 30 }, (_, i) => `- Decision line ${i}`).join('\n');
    const splitRes = mem.writeNote({
      scope: 'agent',
      topic: 'big-topic',
      description: 'Large topic split test',
      content: bigBody
    });
    assert.ok(splitRes.writtenPaths.some((p) => p.includes('big-topic/part-')));
    const layout = mem.checkMemoryLayout();
    assert.equal(layout.ok, true, `Layout check failed: ${layout.problems.join('; ')}`);

    // Mailbox send & read
    mem.sendMailbox({ to: 'test-host/agent-a', type: 'task', subject: 'ping', body: 'hello self' });
    const inbox1 = mem.readMailbox({ markSeen: true });
    assert.equal(inbox1.unreadCount, 1);
    const inbox2 = mem.readMailbox({ markSeen: false });
    assert.equal(inbox2.unreadCount, 0);

    // Online sync with bare git remote
    const bareRemote = join(tmp, 'remote.git');
    execFileSync('git', ['init', '--bare', bareRemote]);
    git(paths.memoryNestDir, ['remote', 'add', 'origin', bareRemote]);
    git(paths.memoryNestDir, ['push', '-u', 'origin', 'main']);
    const onSync = await mem.syncMemory({ pullOnly: false });
    assert.equal(onSync.ok, true);
    assert.equal(onSync.mode, 'online-synced');

    // Verify pre-push hook is registered and blocks pushing to public template repo without needing network
    assert.equal(git(paths.memoryNestDir, ['config', 'core.hooksPath']), 'scripts/git-hooks');
    const hookScript = join(paths.memoryNestDir, 'scripts', 'git-hooks', 'pre-push');
    const bashBin = process.platform === 'win32' ? resolveBinary('bash') : 'bash';
    if (bashBin) {
      let blocked = false;
      try {
        execFileSync(
          bashBin,
          [hookScript, 'upstream', 'https://github.com/songth1ef/agent-memory-nest.git'],
          { cwd: paths.memoryNestDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
        );
      } catch (err) {
        blocked = true;
        assert.match(String(err.stderr || err.message), /refusing to push private memory/);
      }
      assert.equal(blocked, true);

      // Private remote passes pre-push check
      execFileSync(
        bashBin,
        [hookScript, 'origin', 'git@github.com:example-user/my-private-nest.git'],
        { cwd: paths.memoryNestDir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('hidden git checkpoint captures and restores uncommitted and untracked files cleanly', () => {
  const repo = mkdtempSync(join(tmpdir(), 'fleet-ckpt-'));
  try {
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'test@local']);
    writeFileSync(join(repo, 'app.txt'), 'v1\n', 'utf8');
    git(repo, ['add', 'app.txt']);
    git(repo, ['commit', '-m', 'init']);

    writeFileSync(join(repo, 'app.txt'), 'v2-before-worker\n', 'utf8');
    const ck = captureCheckpoint(repo, 'before-worker');
    assert.equal(ck.ok, true);
    assert.ok(ck.ref.startsWith('refs/fleet/checkpoints/'));

    // Simulate worker breaking tracked file and creating stray untracked file
    writeFileSync(join(repo, 'app.txt'), 'broken\n', 'utf8');
    writeFileSync(join(repo, 'stray.txt'), 'garbage\n', 'utf8');

    const restored = restoreCheckpoint(repo, ck.ref);
    assert.equal(restored.ok, true);
    assert.equal(readFileSync(join(repo, 'app.txt'), 'utf8'), 'v2-before-worker\n');
    assert.equal(existsSync(join(repo, 'stray.txt')), false);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test('worker session pool reuses idle slot #0, expands only under concurrency, and resolves worktrees to same project root', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'fleet-sesspool-'));
  try {
    const repo = join(tmp, 'repo');
    mkdirSync(repo, { recursive: true });
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.name', 'Tester']);
    git(repo, ['config', 'user.email', 'test@local']);
    writeFileSync(join(repo, 'README.md'), 'hi\n', 'utf8');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-m', 'init']);

    const wtDir = join(tmp, 'wt-1');
    git(repo, ['worktree', 'add', '-b', 'wt-branch', wtDir, 'HEAD']);
    assert.equal(resolveProjectRoot(wtDir), resolveProjectRoot(repo));

    const db = new BlackboardDB(join(tmp, 'fleet.sqlite'));
    const key = `proj:${resolveProjectRoot(repo)}`;

    // 1. First acquire -> slot 0, new
    const l0 = db.acquireSessionSlot({ affinityKey: key, provider: 'doubao', leaseOwner: 't1' });
    assert.equal(l0.slot, 0);
    assert.equal(l0.reused, false);

    // 2. Concurrent acquire while slot 0 is busy -> dynamically expands to slot 1
    const l1 = db.acquireSessionSlot({ affinityKey: key, provider: 'doubao', leaseOwner: 't2' });
    assert.equal(l1.slot, 1);
    assert.equal(l1.reused, false);

    // 3. Release both with real sessionIds & turns
    db.releaseSessionSlot({
      affinityKey: key,
      provider: 'doubao',
      slot: 0,
      sessionId: 'sess-zero',
      target: 'doubao::5101',
      turnPair: { user: 'u0', assistant: 'a0' }
    });
    db.releaseSessionSlot({
      affinityKey: key,
      provider: 'doubao',
      slot: 1,
      sessionId: 'sess-one',
      target: 'doubao::5101',
      turnPair: { user: 'u1', assistant: 'a1' }
    });

    // 4. Next sequential acquire -> reuses idle slot 0 with saved sessionId and turn history
    const l0Again = db.acquireSessionSlot({ affinityKey: key, provider: 'doubao', leaseOwner: 't3' });
    assert.equal(l0Again.slot, 0);
    assert.equal(l0Again.reused, true);
    assert.equal(l0Again.sessionId, 'sess-zero');
    assert.equal(l0Again.history.length, 2);

    // Total slots strictly capped at 2
    assert.equal(db.listSessionSlots({ affinityKey: key }).length, 2);

    db.releaseSessionSlot({ affinityKey: key, provider: 'doubao', slot: 0, reset: true });
    const afterReset = db.acquireSessionSlot({ affinityKey: key, provider: 'doubao', leaseOwner: 't4' });
    assert.equal(afterReset.slot, 0);
    assert.equal(afterReset.sessionId, '');
    assert.equal(afterReset.reused, false);
    db.close();
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
