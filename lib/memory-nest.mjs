import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { resolveFleetPaths } from './paths.mjs';

const execFileAsync = promisify(execFile);

const GIT_SKIP_PARTS = new Set(['.git', 'local', 'node_modules', 'outputs', 'archive', 'comms', 'inbox']);
const PRIORITY_ORDER = [
  'queen/agent-rules.md',
  'queen/strategy.md',
  'shared/',
  'agents/',
  'projects/',
  'workflow/'
];

const PRE_PUSH_HOOK = `#!/usr/bin/env bash
# Fleet Memory Nest pre-push guard: prevent leaking private memory to public template remotes.
set -u
REMOTE_NAME="\${1:-}"
REMOTE_URL="\${2:-}"
ROOT="\$(git rev-parse --show-toplevel 2>/dev/null)" || exit 0

normalize() {
  printf '%s' "\$1" | tr '[:upper:]' '[:lower:]' \\
    | sed -E 's#^[a-z+]+://##; s#^[^@/]+@##; s#^([^/:]+):[0-9]+/#\\1/#; s#^([^/:]+):#\\1/#; s#//+#/#g; s#/+$##; s#\\.git$##'
}

URL="\$(normalize "\$REMOTE_URL")"
BLOCKED="github.com/songth1ef/agent-memory-nest github.com/songth1ef/nestwork github.com/stablyai/orca github.com/pingdotgg/t3code"
for pattern in \$BLOCKED; do
  if [ "\$URL" = "\$(normalize "\$pattern")" ]; then
    echo "[x] fleet memory-nest: refusing to push private memory to public repo (\$REMOTE_URL)" >&2
    exit 1
  fi
done
exit 0
`;

const GIT_NON_INTERACTIVE_ENV = { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };

function gitSync(cwd, args, timeoutMs = 15000) {
  try {
    const stdout = execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      env: GIT_NON_INTERACTIVE_ENV,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: timeoutMs,
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true
    });
    return { ok: true, stdout: stdout.trim(), stderr: '' };
  } catch (err) {
    return {
      ok: false,
      stdout: (err.stdout || '').toString().trim(),
      stderr: (err.stderr || err.message || '').toString().trim()
    };
  }
}

async function gitAsync(cwd, args, timeoutMs = 4000) {
  try {
    const { stdout, stderr } = await execFileAsync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      env: GIT_NON_INTERACTIVE_ENV,
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true
    });
    return { ok: true, stdout: (stdout || '').trim(), stderr: (stderr || '').trim() };
  } catch (err) {
    return {
      ok: false,
      stdout: (err.stdout || '').toString().trim(),
      stderr: (err.stderr || err.message || '').toString().trim()
    };
  }
}

function writeIfMissing(filePath, content) {
  if (existsSync(filePath)) return false;
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
  return true;
}

function mirrorDirectory(srcRoot, dstRoot) {
  if (!existsSync(srcRoot)) return;
  mkdirSync(dstRoot, { recursive: true });
  cpSync(srcRoot, dstRoot, {
    recursive: true,
    force: true,
    filter: (src) => {
      const name = basename(src);
      return name !== '.git' && name !== 'node_modules';
    }
  });
}

function sanitizeSlug(name) {
  return String(name || 'note')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'note';
}

function parseFrontMatter(text) {
  if (!text.startsWith('---')) return {};
  const end = text.indexOf('\n---', 3);
  if (end === -1) return {};
  const block = text.slice(3, end);
  const meta = {};
  for (const line of block.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
    if (k) meta[k] = v;
  }
  return meta;
}

function walkMarkdown(rootDir, baseDir, results = []) {
  if (!existsSync(baseDir)) return results;
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || GIT_SKIP_PARTS.has(entry.name)) continue;
    const full = join(baseDir, entry.name);
    if (entry.isDirectory()) {
      walkMarkdown(rootDir, full, results);
    } else if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push({
        fullPath: full,
        relPath: relative(rootDir, full).replace(/\\/g, '/')
      });
    }
  }
  return results;
}

function ensureFrontMatter(content, description, today = new Date().toISOString().slice(0, 10)) {
  const fm = parseFrontMatter(content);
  if (fm.description) return content;
  const safeDesc = String(description || 'Shared memory topic note').replace(/\r?\n/g, ' ').trim();
  const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');
  return `---\ndescription: ${safeDesc}\nupdated: ${today}\n---\n\n${body.trimStart()}`;
}

export class MemoryNest {
  #paths;
  #settings;

  constructor(pathsOrEnv, settings = {}) {
    this.#paths = pathsOrEnv?.memoryNestDir ? pathsOrEnv : resolveFleetPaths(pathsOrEnv);
    this.#settings = settings;
  }

  get nestDir() {
    return this.#paths.memoryNestDir;
  }

  get cacheDir() {
    return this.#paths.memoryCacheDir;
  }

  get activeRoot() {
    return existsSync(join(this.#paths.memoryNestDir, 'queen'))
      ? this.#paths.memoryNestDir
      : this.#paths.memoryCacheDir;
  }

  ensureInitialized() {
    const nest = this.#paths.memoryNestDir;
    const cache = this.#paths.memoryCacheDir;
    mkdirSync(nest, { recursive: true });
    mkdirSync(cache, { recursive: true });

    const isGit = existsSync(join(nest, '.git'));
    if (!isGit) {
      gitSync(nest, ['init', '-b', 'main']);
      const nameRes = gitSync(nest, ['config', 'user.name']);
      if (!nameRes.ok || !nameRes.stdout) gitSync(nest, ['config', 'user.name', 'Fleet Coordinator']);
      const emailRes = gitSync(nest, ['config', 'user.email']);
      if (!emailRes.ok || !emailRes.stdout) gitSync(nest, ['config', 'user.email', 'fleet@local']);
    }

    const agentDirRel = `agents/${this.#paths.hostId}/${this.#paths.agentId}`;
    const createdAny = [];

    const seeds = [
      [
        '.gitignore',
        `/local/\nagents/*/*/local/\nagents/*/*/outputs/\nnode_modules/\n*.tmp\n`
      ],
      [
        'config.md',
        `---\nsplit:\n  max_lines: 300\n  max_kb: 32\nresident:\n  max_bytes: 4096\ndistill:\n  reminder_days: 30\ncheck_on_stop: true\nrecent_digest: true\nmailbox: true\n---\n\n# Fleet Memory Nest Config\n`
      ],
      [
        'AGENTS.md',
        `<!-- protocol-version: 1.1 -->\n# FLEET SHARED MEMORY PROTOCOL\n\nPriority chain (never merge conflicting rules, highest wins):\n\`queen/ (rules > strategy) > shared/ > agents/ > projects/ & workflow/\`\n\n- Ordinary agent writes go strictly to \`agents/<host>/<agent-id>/\`.\n- Topic files over 300 lines or 32KB split wiki-style and keep \`description\` frontmatter.\n- Online mode aligns with git remote; offline mode falls back cleanly to local git + cache.\n`
      ],
      [
        'queen/agent-rules.md',
        `# AGENT RULES\n\n> Read-only for agents. Highest priority in the Fleet memory chain.\n\n- 先给结论与关键证据，不虚构未验证的命令输出。\n- 大脑（Orchestrator）负责规划契约与验收；小脑负责路由、门禁与记忆同步；手脚专注执行。\n- 尊重平台配额规则：Codex 默认休眠保护免费额度，除非用户显式开启或点名。\n- 禁止把 API Key、Token 或密码写入任何记忆或信箱文件。\n`
      ],
      [
        'queen/strategy.md',
        `# STRATEGY\n\n> Read-only for agents. Current technical direction.\n\n- 主力手脚优先使用豆包 CLI 账号下可用模型，低成本高频任务走 Flash 模型，高审美与文档走 Kimi K3.1 Pro。\n- 有网对齐私有 Git 远端，无网使用本地记忆存储并保持结构一致。\n`
      ],
      [
        'shared/resident.md',
        `# Shared Resident Context\n\n- Historical distilled facts: [memory](memory.md) (read on demand).\n- Current priorities: [strategy](../queen/strategy.md).\n- Project states: \`../projects/\`; reusable methods: \`../workflow/\`.\n`
      ],
      [
        'shared/memory.md',
        `# SHARED MEMORY\n\n> Cross-agent distilled knowledge. Edited only via distillation.\n\n## Topics\n\n_None yet._\n`
      ],
      [
        `${agentDirRel}/resident.md`,
        `# Resident Summary (${this.#paths.hostId}/${this.#paths.agentId})\n\n- Coordinator for multi-platform Fleet workflows.\n- Index: [memory](memory.md).\n`
      ],
      [
        `${agentDirRel}/memory.md`,
        `# MEMORY -- ${this.#paths.hostId}/${this.#paths.agentId}\n\n> Single-writer private memory for ${this.#paths.hostId}/${this.#paths.agentId}.\n\n## Topics\n\n_No topic files yet._\n`
      ],
      [
        'projects/_template.md',
        `---\ndescription: Project status template\nupdated: 2026-12-05\n---\n\n# Project Name\n\n## Current Goal\n\n## Next Action\n\n## Architecture & Pitfalls\n`
      ],
      [
        'workflow/_template.md',
        `---\ndescription: Portable workflow method template\nupdated: 2026-12-05\n---\n\n# Workflow Title\n`
      ],
      [
        'decisions/_template.md',
        `---\ndescription: Architecture decision record template\nupdated: 2026-12-05\n---\n\n# Decision Title\n`
      ],
      ['scripts/git-hooks/pre-push', PRE_PUSH_HOOK]
    ];

    for (const [rel, body] of seeds) {
      if (writeIfMissing(join(nest, rel), body)) {
        createdAny.push(rel);
      }
    }

    const prePushPath = join(nest, 'scripts', 'git-hooks', 'pre-push');
    if (existsSync(prePushPath)) {
      try {
        chmodSync(prePushPath, 0o755);
      } catch {
        // ignore chmod failures on non-posix filesystems
      }
      gitSync(nest, ['config', 'core.hooksPath', 'scripts/git-hooks']);
    }

    if (createdAny.length > 0 || !gitSync(nest, ['rev-parse', '--verify', 'HEAD']).ok) {
      gitSync(nest, ['add', '-A']);
      const diffCheck = gitSync(nest, ['diff', '--cached', '--quiet']);
      if (!diffCheck.ok) {
        gitSync(nest, ['commit', '-m', 'chore(memory-nest): initialize fleet memory structure']);
      }
    }

    this.rebuildRecentDigest();
    mirrorDirectory(nest, cache);
    return { nestDir: nest, cacheDir: cache, initializedFiles: createdAny };
  }

  rebuildRecentDigest(maxBytes = 1800) {
    const nest = this.#paths.memoryNestDir;
    const localOut = join(nest, 'local', 'recent.md');
    mkdirSync(dirname(localOut), { recursive: true });
    const logRes = gitSync(nest, [
      'log',
      '-n',
      '12',
      '--name-only',
      '--format=%x00%as%x01%s',
      '--',
      'projects',
      'shared',
      'agents',
      'workflow'
    ]);

    const seen = new Set();
    const entries = [];
    if (logRes.ok && logRes.stdout) {
      let curDate = '';
      let curSubject = '';
      for (const line of logRes.stdout.split(/\r?\n/)) {
        if (line.startsWith('\x00')) {
          const [d, s] = line.slice(1).split('\x01');
          curDate = (d || '').trim();
          curSubject = (s || '').trim();
        } else if (line.trim()) {
          const rel = line.trim().replace(/\\/g, '/');
          if (rel.endsWith('.md') && !rel.includes('/local/') && !rel.endsWith('_template.md') && !seen.has(rel)) {
            seen.add(rel);
            const full = join(nest, rel);
            let desc = curSubject;
            if (existsSync(full)) {
              const fm = parseFrontMatter(readFileSync(full, 'utf8'));
              if (fm.description) desc = fm.description;
            }
            entries.push(`- ${curDate.slice(5)} \`${rel}\`: ${desc.slice(0, 120)}`);
            if (entries.length >= 10) break;
          }
        }
      }
    }

    const header = [
      '# Recent Activity (generated)',
      '',
      '> Orientation only: derived from local git history; verify dated state before acting.',
      ''
    ];
    let text = [...header, ...(entries.length ? entries : ['- No recent memory updates.'])].join('\n') + '\n';
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      text = Buffer.from(text, 'utf8').subarray(0, maxBytes - 32).toString('utf8') + '\n...(truncated)\n';
    }
    writeFileSync(localOut, text, 'utf8');
    return text;
  }

  /**
   * Load only the compact resident layer (< ~4KB total) so sessions never bloat.
   */
  loadResidentBundle({ agentId = this.#paths.agentId, hostId = this.#paths.hostId } = {}) {
    this.ensureInitialized();
    const root = this.activeRoot;
    const residentPaths = [
      'queen/agent-rules.md',
      'shared/resident.md',
      `agents/${hostId}/${agentId}/resident.md`,
      'local/recent.md'
    ];

    const files = [];
    let totalBytes = 0;
    for (const rel of residentPaths) {
      const full = join(root, rel);
      if (!existsSync(full)) continue;
      const content = readFileSync(full, 'utf8').trim();
      files.push({ relPath: rel, fullPath: full, content });
      totalBytes += Buffer.byteLength(content, 'utf8');
    }

    return {
      root,
      hostId,
      agentId,
      priorityChain: PRIORITY_ORDER,
      totalBytes,
      files,
      onDemandPointers: {
        strategy: join(root, 'queen/strategy.md'),
        sharedMemory: join(root, 'shared/memory.md'),
        agentMemory: join(root, `agents/${hostId}/${agentId}/memory.md`),
        projectsDir: join(root, 'projects'),
        workflowDir: join(root, 'workflow'),
        inboxFile: join(root, `agents/${hostId}/${agentId}/local/inbox.md`)
      }
    };
  }

  /**
   * Search across nest markdown files (or fallback cacheDir when offline/detached) by keywords.
   */
  searchMemory(query, { scope = 'all', limit = 8 } = {}) {
    this.ensureInitialized();
    const root = this.activeRoot;
    const baseDirs =
      scope === 'all'
        ? ['queen', 'shared', 'projects', 'workflow', 'agents']
        : [scope];

    const allFiles = [];
    for (const dir of baseDirs) {
      walkMarkdown(root, join(root, dir), allFiles);
    }

    const terms = String(query || '')
      .toLowerCase()
      .split(/[\s,，、;；]+/)
      .filter((t) => t.length >= 2);

    const scored = [];
    for (const item of allFiles) {
      const content = readFileSync(item.fullPath, 'utf8');
      const fm = parseFrontMatter(content);
      const hay = `${item.relPath}\n${fm.description || ''}\n${content}`.toLowerCase();
      let score = 0;
      if (terms.length === 0) {
        score = 1;
      } else {
        for (const t of terms) {
          if (item.relPath.toLowerCase().includes(t)) score += 4;
          if ((fm.description || '').toLowerCase().includes(t)) score += 3;
          let idx = hay.indexOf(t);
          let hits = 0;
          while (idx !== -1 && hits < 5) {
            hits += 1;
            idx = hay.indexOf(t, idx + t.length);
          }
          score += hits;
        }
      }
      if (score > 0) {
        scored.push({
          relPath: item.relPath,
          description: fm.description || '',
          updated: fm.updated || '',
          score,
          excerpt: content.slice(0, 800)
        });
      }
    }

    scored.sort((a, b) => b.score - a.score || a.relPath.localeCompare(b.relPath));
    return scored.slice(0, limit);
  }

  /**
   * Single-writer write into agent memory, project note, or workflow note.
   * Enforces write boundaries (cannot overwrite queen/ or shared/ via ordinary writes)
   * and auto-splits oversized files into topic files.
   */
  writeNote({
    scope = 'agent',
    topic,
    title,
    description,
    content,
    append = false,
    hostId = this.#paths.hostId,
    agentId = this.#paths.agentId,
    allowSharedWrite = false
  }) {
    this.ensureInitialized();
    const nest = this.#paths.memoryNestDir;
    const today = new Date().toISOString().slice(0, 10);
    const safeTopic = sanitizeSlug(topic || title || 'notes');

    let relPath = '';
    let indexRel = '';
    if (scope === 'agent') {
      const base = `agents/${hostId}/${agentId}`;
      relPath = `${base}/${safeTopic}.md`;
      indexRel = `${base}/memory.md`;
    } else if (scope === 'project') {
      relPath = `projects/${safeTopic}.md`;
    } else if (scope === 'workflow') {
      relPath = `workflow/${safeTopic}.md`;
    } else if (scope === 'shared') {
      if (!allowSharedWrite) {
        throw new Error('Write boundary violation: shared/ can only be modified during distillation');
      }
      relPath = `shared/${safeTopic}.md`;
      indexRel = 'shared/memory.md';
    } else {
      throw new Error(`Write boundary violation: scope '${scope}' is read-only or unsupported`);
    }

    const fullPath = join(nest, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });

    let nextContent = String(content || '').trim();
    if (append && existsSync(fullPath)) {
      const prev = readFileSync(fullPath, 'utf8').trimEnd();
      nextContent = `${prev}\n\n${nextContent}`;
    }
    nextContent = ensureFrontMatter(nextContent, description || title || safeTopic, today) + '\n';

    // Check split threshold (300 lines or 32KB) and auto-split into bounded chunks if exceeded
    const maxLines = this.#settings?.memory?.splitMaxLines || 300;
    const maxBytes = (this.#settings?.memory?.splitMaxKb || 32) * 1024;
    const lineCount = nextContent.split(/\r?\n/).length;
    const byteCount = Buffer.byteLength(nextContent, 'utf8');

    const writtenPaths = [relPath];
    if (lineCount > maxLines || byteCount > maxBytes) {
      const splitDirRel = relPath.replace(/\.md$/, '');
      const bodyOnly = nextContent.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '').trim();
      const bodyLines = bodyOnly.split(/\r?\n/);
      const chunkMaxLines = Math.max(4, maxLines - 7);
      const chunks = [];
      let curLines = [];
      let curBytes = 0;

      for (const ln of bodyLines) {
        const lnBytes = Buffer.byteLength(ln + '\n', 'utf8');
        if (curLines.length >= chunkMaxLines || (curLines.length > 0 && curBytes + lnBytes > maxBytes - 512)) {
          chunks.push(curLines.join('\n'));
          curLines = [];
          curBytes = 0;
        }
        curLines.push(ln);
        curBytes += lnBytes;
      }
      if (curLines.length > 0) chunks.push(curLines.join('\n'));

      const partLinks = [];
      const stamp = Date.now().toString(36);
      chunks.forEach((chunkText, idx) => {
        const partName = `part-${stamp}-${idx + 1}.md`;
        const partRel = `${splitDirRel}/${partName}`;
        const partFull = join(nest, partRel);
        mkdirSync(dirname(partFull), { recursive: true });
        const partContent = ensureFrontMatter(
          chunkText,
          `${description || title || safeTopic} (part ${idx + 1}/${chunks.length})`,
          today
        ) + '\n';
        writeFileSync(partFull, partContent, 'utf8');
        writtenPaths.push(partRel);
        partLinks.push(`- [${partName}](${safeTopic}/${partName}) — ${description || 'Auto-split memory section'} (${idx + 1}/${chunks.length})`);
      });

      const idxContent = `---\ndescription: ${description || title || safeTopic} (index)\nupdated: ${today}\n---\n\n# ${title || safeTopic}\n\n${partLinks.join('\n')}\n`;
      writeFileSync(fullPath, idxContent, 'utf8');
    } else {
      writeFileSync(fullPath, nextContent, 'utf8');
    }

    // Keep scope index updated
    if (indexRel && relPath !== indexRel) {
      const indexFull = join(nest, indexRel);
      const linkName = relPath.split('/').pop();
      let idxText = existsSync(indexFull)
        ? readFileSync(indexFull, 'utf8')
        : `# MEMORY\n\n## Topics\n\n`;
      idxText = idxText.replace('_No topic files yet._', '').replace('_None yet._', '').trimEnd();
      const linkPattern = `(${linkName})`;
      if (!idxText.includes(linkPattern)) {
        const noteDesc = (description || title || safeTopic).replace(/\r?\n/g, ' ').trim();
        idxText += `\n- [${safeTopic}](${linkName}) — ${noteDesc}\n`;
        writeFileSync(indexFull, idxText, 'utf8');
      }
      writtenPaths.push(indexRel);
    }

    this.rebuildRecentDigest();
    mirrorDirectory(nest, this.#paths.memoryCacheDir);

    // Local commit strictly scoped to written paths
    gitSync(nest, ['add', '--', ...writtenPaths]);
    if (!gitSync(nest, ['diff', '--cached', '--quiet', '--', ...writtenPaths]).ok) {
      gitSync(nest, ['commit', '-m', `memory(${scope}): update ${safeTopic} by ${hostId}/${agentId}`, '--', ...writtenPaths]);
    }

    return { ok: true, relPath, writtenPaths, nestDir: nest };
  }

  /**
   * Dual-mode alignment:
   * - Online (remote configured & reachable within timeout): pull --rebase --autostash (with stash-count guard) + push + mirror cache
   * - Offline / no remote: commit local changes cleanly and mirror to plugin_data/fleet/memory-cache without failing
   */
  async syncMemory({ pullOnly = false, commitPaths = [] } = {}) {
    this.ensureInitialized();
    const nest = this.#paths.memoryNestDir;
    const cache = this.#paths.memoryCacheDir;
    const timeoutMs = this.#settings?.memory?.syncTimeoutMs || 4000;

    if (!pullOnly && commitPaths.length > 0) {
      gitSync(nest, ['add', '--', ...commitPaths]);
      if (!gitSync(nest, ['diff', '--cached', '--quiet', '--', ...commitPaths]).ok) {
        gitSync(nest, ['commit', '-m', `memory: sync ${this.#paths.hostId}/${this.#paths.agentId}`, '--', ...commitPaths]);
      }
    }

    const remoteUrlRes = gitSync(nest, ['remote', 'get-url', 'origin']);
    if (!remoteUrlRes.ok || !remoteUrlRes.stdout) {
      mirrorDirectory(nest, cache);
      return {
        ok: true,
        mode: 'offline-local',
        reason: 'no_remote_configured',
        nestDir: nest,
        cacheDir: cache
      };
    }

    // Fast reachability probe (respects network availability)
    const probe = await gitAsync(nest, ['ls-remote', '--exit-code', '-h', 'origin'], Math.min(timeoutMs, 3500));
    if (!probe.ok) {
      mirrorDirectory(nest, cache);
      return {
        ok: true,
        mode: 'offline-local',
        reason: 'network_unreachable',
        detail: probe.stderr,
        nestDir: nest,
        cacheDir: cache
      };
    }

    // Pull with autostash conflict guard (comparing stash list counts before/after)
    const stashBeforeRes = gitSync(nest, ['stash', 'list']);
    const stashBefore = stashBeforeRes.ok && stashBeforeRes.stdout ? stashBeforeRes.stdout.split('\n').length : 0;
    const pullRes = await gitAsync(nest, ['pull', '--rebase', '--autostash', '-q'], timeoutMs * 2);

    if (!pullRes.ok) {
      gitSync(nest, ['rebase', '--abort']);
      mirrorDirectory(nest, cache);
      return {
        ok: false,
        mode: 'conflict',
        reason: 'rebase_conflict',
        detail: pullRes.stderr,
        nestDir: nest,
        cacheDir: cache
      };
    }

    const stashAfterRes = gitSync(nest, ['stash', 'list']);
    const stashAfter = stashAfterRes.ok && stashAfterRes.stdout ? stashAfterRes.stdout.split('\n').length : 0;
    if (stashAfter > stashBefore) {
      mirrorDirectory(nest, cache);
      return {
        ok: false,
        mode: 'conflict',
        reason: 'autostash_conflict',
        detail: 'Uncommitted changes were parked in git stash during rebase',
        nestDir: nest,
        cacheDir: cache
      };
    }

    let pushed = false;
    if (!pullOnly) {
      const aheadRes = gitSync(nest, ['rev-list', '--count', '@{u}..HEAD']);
      const aheadCount = aheadRes.ok ? parseInt(aheadRes.stdout, 10) || 0 : 1;
      if (aheadCount > 0) {
        const pushRes = await gitAsync(nest, ['push', '-q'], timeoutMs * 2);
        if (!pushRes.ok) {
          mirrorDirectory(nest, cache);
          return {
            ok: false,
            mode: 'online-push-failed',
            reason: 'push_rejected',
            detail: pushRes.stderr,
            nestDir: nest,
            cacheDir: cache
          };
        }
        pushed = true;
      }
    }

    this.rebuildRecentDigest();
    mirrorDirectory(nest, cache);
    return {
      ok: true,
      mode: 'online-synced',
      pushed,
      remote: remoteUrlRes.stdout,
      nestDir: nest,
      cacheDir: cache
    };
  }

  /**
   * Mechanical layout verification modeled after agent-memory-nest's check-nest.py.
   */
  checkMemoryLayout({ scopePaths = [] } = {}) {
    this.ensureInitialized();
    const nest = this.#paths.memoryNestDir;
    const maxLines = this.#settings?.memory?.splitMaxLines || 300;
    const maxBytes = (this.#settings?.memory?.splitMaxKb || 32) * 1024;
    const residentBudget = this.#settings?.memory?.residentMaxBytes || 4096;

    const dirs = scopePaths.length ? scopePaths : ['queen', 'shared', 'agents', 'projects', 'workflow'];
    const files = [];
    for (const d of dirs) {
      walkMarkdown(nest, join(nest, d), files);
    }

    const problems = [];
    for (const item of files) {
      if (item.relPath.endsWith('/_template.md') || item.relPath.includes('/outbox/')) continue;
      const buf = readFileSync(item.fullPath);
      const text = buf.toString('utf8');
      const fileName = item.relPath.split('/').pop();

      if (fileName === 'resident.md') {
        if (buf.length > residentBudget) {
          problems.push(`${item.relPath}: ${buf.length}B exceeds resident.max_bytes (${residentBudget}B)`);
        }
        continue;
      }

      const lines = text.split(/\r?\n/).length;
      if (lines > maxLines || buf.length > maxBytes) {
        problems.push(`${item.relPath}: ${lines} lines / ${Math.round(buf.length / 1024)}KB exceeds split limit`);
      }

      const isScopedTopic =
        (item.relPath.startsWith('shared/') || /^agents\/[^/]+\/[^/]+\//.test(item.relPath)) &&
        fileName !== 'memory.md' &&
        fileName !== 'config.md';

      if (isScopedTopic) {
        const fm = parseFrontMatter(text);
        if (!fm.description) {
          problems.push(`${item.relPath}: missing frontmatter 'description' field`);
        }
      }
    }

    return { ok: problems.length === 0, problems, checkedCount: files.length };
  }

  /**
   * Single-writer outbox messaging (from agent-memory-nest comms protocol).
   */
  sendMailbox({ to, type = 'message', subject, body, hostId = this.#paths.hostId, agentId = this.#paths.agentId }) {
    this.ensureInitialized();
    const nest = this.#paths.memoryNestDir;
    const self = `${hostId}/${agentId}`;
    const ts = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    const rand = Math.random().toString(16).slice(2, 10);
    const id = `${ts}-${agentId}-${rand}`;
    const relPath = `agents/${self}/outbox/${id}.md`;
    const fullPath = join(nest, relPath);
    mkdirSync(dirname(fullPath), { recursive: true });

    const envelope = [
      '---',
      `id: ${id}`,
      `from: ${self}`,
      `to: ${to}`,
      `type: ${type}`,
      `thread: ${id}`,
      `status: open`,
      `created: ${new Date().toISOString()}`,
      `subject: ${subject || '(no subject)'}`,
      '---',
      '',
      String(body || '').trim(),
      ''
    ].join('\n');

    writeFileSync(fullPath, envelope, 'utf8');
    mirrorDirectory(nest, this.#paths.memoryCacheDir);
    gitSync(nest, ['add', '--', relPath]);
    gitSync(nest, ['commit', '-m', `comms: ${type} to ${to} (${id})`, '--', relPath]);
    return { ok: true, id, relPath, from: self, to };
  }

  readMailbox({ markSeen = false, hostId = this.#paths.hostId, agentId = this.#paths.agentId } = {}) {
    this.ensureInitialized();
    const nest = this.#paths.memoryNestDir;
    const self = `${hostId}/${agentId}`;
    const seenFile = join(nest, `agents/${self}/local/comms/seen.txt`);
    mkdirSync(dirname(seenFile), { recursive: true });

    const seenSet = new Set(
      existsSync(seenFile) ? readFileSync(seenFile, 'utf8').split(/\r?\n/).filter(Boolean) : []
    );

    const unread = [];
    const agentsRoot = join(nest, 'agents');
    if (existsSync(agentsRoot)) {
      for (const h of readdirSync(agentsRoot, { withFileTypes: true })) {
        if (!h.isDirectory()) continue;
        for (const a of readdirSync(join(agentsRoot, h.name), { withFileTypes: true })) {
          if (!a.isDirectory()) continue;
          const outboxDir = join(agentsRoot, h.name, a.name, 'outbox');
          if (!existsSync(outboxDir)) continue;
          for (const f of readdirSync(outboxDir).sort()) {
            if (!f.endsWith('.md')) continue;
            const raw = readFileSync(join(outboxDir, f), 'utf8');
            const fm = parseFrontMatter(raw);
            if (!fm.id || seenSet.has(fm.id)) continue;
            if (fm.to === self || fm.to === 'all') {
              const bodyStart = raw.indexOf('\n---', 3);
              const body = bodyStart !== -1 ? raw.slice(bodyStart + 4).trim() : raw;
              unread.push({ ...fm, body, file: `agents/${h.name}/${a.name}/outbox/${f}` });
              if (markSeen) seenSet.add(fm.id);
            }
          }
        }
      }
    }

    if (markSeen && unread.length > 0) {
      writeFileSync(seenFile, [...seenSet].join('\n') + '\n', 'utf8');
    }

    return { self, unreadCount: unread.length, messages: unread };
  }

  buildDistillPrompt() {
    this.ensureInitialized();
    const nest = this.#paths.memoryNestDir;
    const agentsRoot = join(nest, 'agents');
    const sharedFiles = walkMarkdown(nest, join(nest, 'shared')).map((f) => ({
      relPath: f.relPath,
      content: readFileSync(f.fullPath, 'utf8')
    }));

    const agentMemories = [];
    if (existsSync(agentsRoot)) {
      for (const h of readdirSync(agentsRoot, { withFileTypes: true })) {
        if (!h.isDirectory()) continue;
        for (const a of readdirSync(join(agentsRoot, h.name), { withFileTypes: true })) {
          if (!a.isDirectory()) continue;
          const scopeFiles = walkMarkdown(nest, join(agentsRoot, h.name, a.name));
          for (const sf of scopeFiles) {
            if (sf.relPath.endsWith('resident.md')) continue;
            const txt = readFileSync(sf.fullPath, 'utf8');
            if (txt.includes('_No topic files yet._')) continue;
            agentMemories.push({ relPath: sf.relPath, content: txt });
          }
        }
      }
    }

    return {
      sharedFilesCount: sharedFiles.length,
      agentFilesCount: agentMemories.length,
      prompt: [
        '# Fleet Memory Distillation Task',
        'Merge durable cross-agent facts from agent memories into shared/ topic files.',
        'Rules: preserve provenance dates, never leak secrets, keep topic frontmatter `description`, never delete agent originals.',
        '',
        '## Current shared/',
        ...sharedFiles.map((s) => `### ${s.relPath}\n\`\`\`markdown\n${s.content}\n\`\`\``),
        '',
        '## Agent memories',
        ...agentMemories.map((a) => `### ${a.relPath}\n\`\`\`markdown\n${a.content}\n\`\`\``)
      ].join('\n\n')
    };
  }
}
