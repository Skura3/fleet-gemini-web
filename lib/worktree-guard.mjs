import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

function runGit(cwd, args, { env = process.env, allowFail = false } = {}) {
  try {
    const stdout = execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 24 * 1024 * 1024,
      windowsHide: true
    });
    return { ok: true, stdout: stdout.trim(), rawStdout: stdout, stderr: '' };
  } catch (err) {
    if (allowFail) {
      return {
        ok: false,
        stdout: (err.stdout || '').toString().trim(),
        rawStdout: (err.stdout || '').toString(),
        stderr: (err.stderr || err.message || '').toString().trim()
      };
    }
    throw new Error(`git ${args.join(' ')} failed in ${cwd}: ${(err.stderr || err.message || '').toString().trim()}`);
  }
}

function runGitBuffer(cwd, args) {
  const out = execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'buffer',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 40 * 1024 * 1024,
    windowsHide: true
  });
  return Buffer.isBuffer(out) ? out : Buffer.from(out || '');
}

function runGitWithStdin(cwd, args, inputBuffer) {
  const res = spawnSync('git', ['-C', cwd, ...args], {
    input: inputBuffer,
    stdio: ['pipe', 'pipe', 'pipe'],
    maxBuffer: 40 * 1024 * 1024,
    windowsHide: true
  });
  return {
    code: res.status ?? 1,
    stdout: (res.stdout || '').toString('utf8'),
    stderr: (res.stderr || res.error?.message || '').toString('utf8')
  };
}

export function getGitRepoInfo(cwd) {
  const res = runGit(cwd, ['rev-parse', '--show-toplevel'], { allowFail: true });
  if (!res.ok || !res.stdout) {
    return { isGit: false, root: resolve(cwd), head: '' };
  }
  const root = res.stdout;
  const headRes = runGit(root, ['rev-parse', '--verify', 'HEAD'], { allowFail: true });
  const branchRes = runGit(root, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowFail: true });
  return {
    isGit: true,
    root,
    hasCommits: headRes.ok,
    head: headRes.ok ? headRes.stdout : '',
    branch: branchRes.ok ? branchRes.stdout : 'HEAD'
  };
}

function canonicalPath(targetPath) {
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(targetPath) : realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

/**
 * Normalize workspace path to the main repository root (piercing through temporary Git worktrees).
 */
export function resolveProjectRoot(cwd) {
  const resolved = resolve(cwd || process.cwd());
  if (!existsSync(resolved)) return resolved;
  const canonical = canonicalPath(resolved);
  const commonRes = runGit(canonical, ['rev-parse', '--git-common-dir'], { allowFail: true });
  if (!commonRes.ok || !commonRes.stdout) {
    return canonical;
  }
  const absCommon = isAbsolute(commonRes.stdout)
    ? resolve(commonRes.stdout)
    : resolve(canonical, commonRes.stdout);
  if (basename(absCommon) === '.git') {
    return canonicalPath(dirname(absCommon));
  }
  return canonicalPath(getGitRepoInfo(canonical).root);
}

function unquoteGitPath(rawPath) {
  const trimmed = String(rawPath || '').trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

function mapPorcelainStatus(xy) {
  if (xy === '??') return 'untracked';
  if (xy.includes('R') || xy.includes('C')) return 'renamed';
  if (xy.includes('A')) return 'added';
  if (xy.includes('D')) return 'deleted';
  if (xy.includes('M')) return 'modified';
  return 'modified';
}

export function listChangedFiles(cwd) {
  const info = getGitRepoInfo(cwd);
  if (!info.isGit) return [];
  const res = runGit(cwd, ['status', '--porcelain=v1', '-uall'], { allowFail: true });
  if (!res.ok || !res.rawStdout) return [];
  return res.rawStdout
    .split(/\r?\n/)
    .filter((line) => line.length >= 4)
    .map((line) => {
      let fp = line.slice(3);
      const arrowIdx = fp.indexOf(' -> ');
      if (arrowIdx >= 0) fp = fp.slice(arrowIdx + 4);
      return unquoteGitPath(fp);
    });
}

/**
 * Capture a hidden Git ref snapshot (refs/fleet/checkpoints/<id>) without mutating user branch history or real index.
 * Disables core.autocrlf during snapshot capture & restore so line endings are preserved byte-for-byte on Windows.
 */
export function captureCheckpoint(cwd, label = '') {
  const info = getGitRepoInfo(cwd);
  if (!info.isGit || !info.hasCommits) {
    return { ok: false, skipped: true, reason: info.isGit ? 'empty_repo_no_head' : 'not_git_repo' };
  }

  const root = info.root;
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const ref = `refs/fleet/checkpoints/${id}`;
  const tmpIndex = join(tmpdir(), `fleet-idx-${process.pid}-${id}`);

  try {
    const gitDirRes = runGit(root, ['rev-parse', '--git-path', 'index']);
    const realIndex = resolve(root, gitDirRes.stdout);
    if (existsSync(realIndex)) {
      copyFileSync(realIndex, tmpIndex);
    }

    const env = { ...process.env, GIT_INDEX_FILE: tmpIndex };
    runGit(root, ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', 'add', '-A'], { env });
    const treeRes = runGit(root, ['write-tree'], { env });
    const treeSha = treeRes.stdout;
    const msg = `fleet checkpoint${label ? `: ${label}` : ''}`;
    const commitRes = runGit(root, ['commit-tree', treeSha, '-p', info.head, '-m', msg], { env });
    const commitSha = commitRes.stdout;
    runGit(root, ['update-ref', ref, commitSha]);

    return { ok: true, ref, sha: commitSha, root, head: info.head };
  } finally {
    try {
      if (existsSync(tmpIndex)) rmSync(tmpIndex, { force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

/**
 * Restore workspace files to a previously captured hidden checkpoint ref.
 */
export function restoreCheckpoint(cwd, ref) {
  const info = getGitRepoInfo(cwd);
  if (!info.isGit) {
    return { ok: false, error: 'Not a git repository' };
  }
  const verify = runGit(info.root, ['rev-parse', '--verify', ref], { allowFail: true });
  if (!verify.ok) {
    return { ok: false, error: `Checkpoint ref not found: ${ref}` };
  }

  runGit(info.root, ['-c', 'core.autocrlf=false', 'read-tree', '--reset', '-u', verify.stdout]);
  runGit(info.root, ['clean', '-fd', '--exclude=.fleet-worktrees', '--exclude=.gemini']);
  if (info.hasCommits) {
    runGit(info.root, ['reset', '--mixed', 'HEAD'], { allowFail: true });
  }
  return { ok: true, ref, restoredSha: verify.stdout, root: info.root };
}

function sanitizeSegment(str) {
  return String(str || 'task').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48);
}

/**
 * Acquire an isolated worktree or return shared workspace.
 */
export function acquireWorkspace({ cwd, runId, taskId, isolation = 'shared', reuseWorktree = null }) {
  const resolvedCwd = resolve(cwd);
  if (reuseWorktree && reuseWorktree.worktreePath && existsSync(reuseWorktree.worktreePath)) {
    return {
      mode: 'worktree',
      reusedWorktree: true,
      workdir: reuseWorktree.worktreePath,
      worktreePath: reuseWorktree.worktreePath,
      branch: reuseWorktree.branch || '',
      repoRoot: reuseWorktree.repoRoot || resolveProjectRoot(reuseWorktree.worktreePath),
      baseHead: reuseWorktree.baseHead || ''
    };
  }

  if (isolation !== 'worktree') {
    return { mode: 'shared', workdir: resolvedCwd, worktreePath: '', branch: '', repoRoot: '', baseHead: '' };
  }

  const info = getGitRepoInfo(resolvedCwd);
  if (!info.isGit || !info.hasCommits) {
    return {
      mode: 'shared',
      fallbackFromWorktree: true,
      reason: info.isGit ? 'no_commits_in_repo' : 'not_a_git_repo',
      workdir: resolvedCwd,
      worktreePath: '',
      branch: '',
      repoRoot: info.root,
      baseHead: ''
    };
  }

  const wtRoot = join(dirname(info.root), '.fleet-worktrees', basename(info.root));
  mkdirSync(wtRoot, { recursive: true });
  const slug = `${sanitizeSegment(runId)}-${sanitizeSegment(taskId)}`;
  const worktreePath = join(wtRoot, slug);
  const branch = `fleet/${sanitizeSegment(runId)}/${sanitizeSegment(taskId)}`;

  if (existsSync(worktreePath)) {
    runGit(info.root, ['worktree', 'remove', '--force', worktreePath], { allowFail: true });
    try {
      if (existsSync(worktreePath)) rmSync(worktreePath, { recursive: true, force: true });
    } catch {}
    runGit(info.root, ['worktree', 'prune'], { allowFail: true });
  }
  runGit(info.root, ['branch', '-D', branch], { allowFail: true });
  runGit(info.root, ['worktree', 'add', '-b', branch, worktreePath, info.head]);

  return {
    mode: 'worktree',
    workdir: worktreePath,
    worktreePath,
    branch,
    repoRoot: info.root,
    baseHead: info.head
  };
}

/**
 * P2: Inspect unified diff, diffstat, and changed file entries (including untracked text files & binary detection)
 * inside an active worktree or git repository.
 */
export function inspectWorktreeDiff(worktreePath, { baseHead = '', file = '', maxChars = 60_000 } = {}) {
  if (!worktreePath || !existsSync(worktreePath)) {
    return {
      ok: false,
      error: `Worktree path does not exist: ${worktreePath}`,
      changedFiles: [],
      statText: '',
      diffPreview: '',
      truncated: false
    };
  }

  const limit = Math.max(1000, Number(maxChars) || 60_000);
  const baseRef = baseHead || 'HEAD';
  const fileArgs = file ? ['--', file] : [];

  const porcelainRes = runGit(worktreePath, ['status', '--porcelain=v1', '-uall', ...fileArgs], { allowFail: true });
  const changedFiles = [];
  const seen = new Set();

  if (porcelainRes.ok && porcelainRes.rawStdout) {
    for (const line of porcelainRes.rawStdout.split(/\r?\n/)) {
      if (line.length < 4) continue;
      const xy = line.slice(0, 2);
      let fp = line.slice(3);
      if (xy.includes('R') || xy.includes('C')) {
        const arrowIdx = fp.indexOf(' -> ');
        if (arrowIdx >= 0) fp = fp.slice(arrowIdx + 4);
      }
      const cleanPath = unquoteGitPath(fp);
      if (cleanPath && !seen.has(cleanPath)) {
        seen.add(cleanPath);
        changedFiles.push({ path: cleanPath, status: mapPorcelainStatus(xy) });
      }
    }
  }

  if (baseHead) {
    const committedRes = runGit(worktreePath, ['diff', '--name-status', baseHead, 'HEAD', ...fileArgs], { allowFail: true });
    if (committedRes.ok && committedRes.rawStdout) {
      for (const line of committedRes.rawStdout.split(/\r?\n/)) {
        const parts = line.split('\t');
        if (parts.length < 2) continue;
        const code = parts[0]?.[0] || 'M';
        const cleanPath = unquoteGitPath(parts[parts.length - 1] || '');
        if (cleanPath && !seen.has(cleanPath)) {
          seen.add(cleanPath);
          const status =
            code === 'A' ? 'added' : code === 'D' ? 'deleted' : code === 'R' ? 'renamed' : 'modified';
          changedFiles.push({ path: cleanPath, status });
        }
      }
    }
  }

  const statRes = runGit(worktreePath, ['diff', '--stat', baseRef, ...fileArgs], { allowFail: true });
  const diffRes = runGit(worktreePath, ['diff', baseRef, ...fileArgs], { allowFail: true });

  const parts = [];
  if (diffRes.ok && diffRes.rawStdout.trim()) {
    parts.push(diffRes.rawStdout.trimEnd());
  }

  const untracked = changedFiles.filter((f) => f.status === 'untracked');
  for (const entry of untracked) {
    if (parts.join('\n').length >= limit) break;
    const absFile = join(worktreePath, entry.path);
    try {
      const buf = readFileSync(absFile);
      const isBinary = buf.subarray(0, 4096).includes(0);
      if (isBinary) {
        parts.push(`--- /dev/null\n+++ b/${entry.path}\nBinary file (${buf.length} bytes)`);
      } else {
        const lines = buf.toString('utf8').split(/\r?\n/).slice(0, 300);
        const body = lines.map((l) => `+${l}`).join('\n');
        parts.push(`--- /dev/null\n+++ b/${entry.path}\n@@ -0,0 +1,${lines.length} @@\n${body}`);
      }
    } catch {
      parts.push(`--- /dev/null\n+++ b/${entry.path}\n(unable to read untracked file)`);
    }
  }

  let combined = parts.join('\n\n');
  let truncated = false;
  if (combined.length > limit) {
    combined = `${combined.slice(0, limit)}\n... [diff truncated at ${limit} chars]`;
    truncated = true;
  }

  const statLines = [
    statRes.ok ? statRes.stdout.trim() : '',
    untracked.length > 0 ? `${untracked.length} untracked file(s)` : ''
  ]
    .filter(Boolean)
    .join('\n');

  return {
    ok: true,
    worktreePath,
    baseHead: baseRef,
    changedFiles,
    files: changedFiles.map((f) => f.path),
    statText: statLines || (changedFiles.length === 0 ? 'No changes.' : `${changedFiles.length} file(s) changed`),
    diffPreview: combined,
    truncated
  };
}

/**
 * P2: Merge changes from a task worktree into the main workspace.
 * Supports:
 * - `strategy: 'apply'` (default when baseHead is known or requested): atomic `git apply --check --3way`
 *   followed by `git apply --3way` onto the main working tree (no noisy branch merge commits; preserves worktree untouched on conflict).
 * - `strategy: 'merge_commit'`: commits inside worktree and merges branch into repoRoot.
 */
export function mergeWorktreeChanges({
  repoRoot,
  worktreePath,
  branch,
  baseHead = '',
  strategy = 'apply',
  commitMessage = 'fleet: merge task changes',
  cleanup = true
} = {}) {
  if (!repoRoot || !worktreePath || !existsSync(worktreePath)) {
    return { ok: true, merged: false, strategy, files: [], changedFiles: [] };
  }

  const preDiff = inspectWorktreeDiff(worktreePath, { baseHead: baseHead || 'HEAD', maxChars: 8000 });
  const changedFiles = preDiff.changedFiles || [];
  const files = changedFiles.map((f) => f.path);

  const status = runGit(worktreePath, ['status', '--porcelain=v1'], { allowFail: true });
  const hasUncommitted = Boolean(status.ok && status.stdout);

  if (hasUncommitted) {
    runGit(worktreePath, ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', 'add', '-A']);
    runGit(worktreePath, [
      '-c',
      'core.autocrlf=false',
      '-c',
      'user.name=Fleet Worker',
      '-c',
      'user.email=fleet@local',
      'commit',
      '--no-verify',
      '-m',
      commitMessage
    ]);
  }

  const headWt = runGit(worktreePath, ['rev-parse', 'HEAD'], { allowFail: true });
  const headMain = runGit(repoRoot, ['rev-parse', 'HEAD'], { allowFail: true });
  const effectiveBase = baseHead || (headMain.ok ? headMain.stdout : '');

  if (!headWt.ok || !effectiveBase || headWt.stdout === effectiveBase) {
    if (cleanup) removeWorktree({ repoRoot, worktreePath, branch });
    return { ok: true, merged: false, strategy, files: [], changedFiles: [], note: 'No changes to merge.' };
  }

  if (strategy === 'merge_commit') {
    const mergeRes = runGit(
      repoRoot,
      ['-c', 'user.name=Fleet Worker', '-c', 'user.email=fleet@local', 'merge', '--no-edit', branch],
      { allowFail: true }
    );
    if (!mergeRes.ok) {
      runGit(repoRoot, ['merge', '--abort'], { allowFail: true });
      return {
        ok: false,
        merged: false,
        conflict: true,
        strategy,
        worktreePath,
        branch,
        files,
        changedFiles,
        error: `Merge conflict merging ${branch} into ${repoRoot} (worktree preserved at ${worktreePath}): ${mergeRes.stderr}`
      };
    }
    if (cleanup) removeWorktree({ repoRoot, worktreePath, branch });
    return { ok: true, merged: true, strategy, files, changedFiles };
  }

  // Default: 'apply' (atomic 3-way check + clean patch apply onto main working tree)
  let patchBuffer;
  try {
    patchBuffer = runGitBuffer(worktreePath, ['diff', '--binary', effectiveBase, 'HEAD']);
  } catch (err) {
    return {
      ok: false,
      merged: false,
      strategy: 'apply',
      worktreePath,
      branch,
      files,
      changedFiles,
      error: `Failed to generate binary diff from ${worktreePath}: ${err?.message || err}`
    };
  }

  if (!patchBuffer || patchBuffer.length === 0) {
    if (cleanup) removeWorktree({ repoRoot, worktreePath, branch });
    return { ok: true, merged: false, strategy: 'apply', files: [], changedFiles: [] };
  }

  const checkRes = runGitWithStdin(repoRoot, ['-c', 'core.autocrlf=false', 'apply', '--check', '--3way', '-'], patchBuffer);
  if (checkRes.code !== 0) {
    return {
      ok: false,
      merged: false,
      conflict: true,
      strategy: 'apply',
      worktreePath,
      branch,
      files,
      changedFiles,
      error: `3-way patch conflict pre-check failed; main workspace left untouched and worktree preserved at ${worktreePath}: ${checkRes.stderr.trim()}`
    };
  }

  const applyRes = runGitWithStdin(repoRoot, ['-c', 'core.autocrlf=false', 'apply', '--3way', '-'], patchBuffer);
  if (applyRes.code !== 0) {
    return {
      ok: false,
      merged: false,
      conflict: true,
      strategy: 'apply',
      worktreePath,
      branch,
      files,
      changedFiles,
      error: `git apply --3way failed; worktree preserved at ${worktreePath}: ${applyRes.stderr.trim()}`
    };
  }

  if (cleanup) removeWorktree({ repoRoot, worktreePath, branch });
  return {
    ok: true,
    merged: true,
    strategy: 'apply',
    files,
    changedFiles
  };
}

/**
 * Backward-compatible wrapper used by auto-merge flows.
 */
export function mergeAndCleanupWorktree({
  repoRoot,
  worktreePath,
  branch,
  baseHead = '',
  strategy = 'apply',
  commitMessage = 'fleet: merge task changes'
}) {
  return mergeWorktreeChanges({
    repoRoot,
    worktreePath,
    branch,
    baseHead,
    strategy,
    commitMessage,
    cleanup: true
  });
}

export function removeWorktree({ repoRoot, worktreePath, branch }) {
  if (!repoRoot) return;
  if (worktreePath && existsSync(worktreePath)) {
    const res = runGit(repoRoot, ['worktree', 'remove', '--force', worktreePath], { allowFail: true });
    if (!res.ok && existsSync(worktreePath)) {
      try {
        rmSync(worktreePath, { recursive: true, force: true });
      } catch {}
      runGit(repoRoot, ['worktree', 'prune'], { allowFail: true });
    }
  }
  if (branch) {
    runGit(repoRoot, ['branch', '-D', branch], { allowFail: true });
  }
}

export function discardWorktree({ repoRoot, worktreePath, branch }) {
  removeWorktree({ repoRoot, worktreePath, branch });
  return {
    ok: true,
    discarded: true,
    worktreePath: worktreePath || '',
    branch: branch || ''
  };
}
