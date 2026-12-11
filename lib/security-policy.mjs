/**
 * Fleet security policy: tool-call gating, workspace boundary, secret hygiene.
 *
 * Pure Node.js ESM, zero external dependencies. Every check is lexical so the
 * same rules hold on Windows and POSIX hosts and are testable without a real
 * filesystem.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname } from 'node:path';

export const PERMISSIONS = ['read-only', 'workspace-write', 'workspace-exec', 'full-access'];

/** Directory names that hold credentials and are never writable by an agent. */
export const CREDENTIAL_DIR_NAMES = ['.ssh', '.aws', '.gnupg', '.kube'];

/* ------------------------------------------------------------------ *
 * Path helpers (host independent, slash normalized, lexical)
 * ------------------------------------------------------------------ */

function normalizeSlashes(raw) {
  let value = String(raw ?? '').trim();
  if (!value) return '';
  value = value.replace(/\\/g, '/').replace(/\/{2,}/g, '/');
  if (value.length > 1 && value.endsWith('/')) value = value.replace(/\/+$/, '');
  return value;
}

function expandHome(raw) {
  const value = normalizeSlashes(raw);
  if (value === '~') return normalizeSlashes(homedir());
  if (value.startsWith('~/')) return `${normalizeSlashes(homedir())}/${value.slice(2)}`;
  return value;
}

function parsePath(raw) {
  const expanded = expandHome(raw);
  let drive = '';
  let anchored = false;
  let rest = expanded;

  const driveMatch = /^([a-zA-Z]:)(?:\/|$)/.exec(expanded);
  if (driveMatch) {
    drive = driveMatch[1].toLowerCase();
    anchored = true;
    rest = expanded.slice(driveMatch[0].length);
  } else if (expanded.startsWith('/')) {
    anchored = true;
    rest = expanded.replace(/^\/+/, '');
  }

  const segments = [];
  for (const segment of rest.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length > 0 && segments[segments.length - 1] !== '..') segments.pop();
      else if (!anchored) segments.push('..');
      // absolute paths clamp at their root, like a shell
      continue;
    }
    segments.push(segment);
  }

  return { drive, anchored, segments };
}

function collapseSegments(segments, anchored) {
  const out = [];
  for (const segment of segments) {
    if (segment === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
      else if (!anchored) out.push('..');
      continue;
    }
    out.push(segment);
  }
  return out;
}

function serializePath(parsed) {
  const body = parsed.segments.join('/');
  if (parsed.drive) return body ? `${parsed.drive}/${body}` : `${parsed.drive}/`;
  if (parsed.anchored) return `/${body}`;
  return body;
}

function isSameRoot(a, b) {
  if (a.anchored !== b.anchored) return false;
  if (a.drive || b.drive) return a.drive === b.drive;
  return true;
}

function segmentEquals(a, b, caseInsensitive) {
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isPrefix(rootSegments, candidateSegments, caseInsensitive) {
  if (candidateSegments.length < rootSegments.length) return false;
  for (let i = 0; i < rootSegments.length; i += 1) {
    if (!segmentEquals(rootSegments[i], candidateSegments[i], caseInsensitive)) return false;
  }
  return true;
}

/**
 * Resolve `target` against `base` without touching the filesystem.
 * Absolute targets replace the base; relative targets are appended to it.
 * `..` is clamped at the root, matching shell behaviour.
 */
export function resolveLexicalPath(base, target) {
  const baseParsed = parsePath(base || '');
  const targetParsed = parsePath(target || '');
  if (targetParsed.anchored) return serializePath(targetParsed);
  return serializePath({
    drive: baseParsed.drive,
    anchored: baseParsed.anchored,
    segments: collapseSegments([...baseParsed.segments, ...targetParsed.segments], baseParsed.anchored)
  });
}

/** True when `targetPath` lives inside (or is) `workspaceRoot`. */
export function isInsideWorkspace(workspaceRoot, targetPath) {
  const root = parsePath(workspaceRoot || '');
  if (!root.anchored) return true; // relative root: nothing to compare against
  const candidateParsed = parsePath(targetPath || '');
  const candidate = candidateParsed.anchored
    ? candidateParsed
    : {
        drive: root.drive,
        anchored: root.anchored,
        segments: collapseSegments([...root.segments, ...candidateParsed.segments], true)
      };
  // Unresolved `..` means the path climbed above its root.
  if (candidate.segments.includes('..')) return false;
  if (!isSameRoot(root, candidate)) return false;
  // Windows style roots (drive letters or backslash input) compare case-insensitively.
  const caseInsensitive = Boolean(root.drive) || /\\/.test(String(targetPath ?? ''));
  return isPrefix(root.segments, candidate.segments, caseInsensitive);
}

const SENSITIVE_PATH_RULES = [
  {
    id: 'credential-dir',
    test: ({ segmentsLower }) => segmentsLower.some((segment) => CREDENTIAL_DIR_NAMES.includes(segment))
  },
  {
    id: 'git-hooks',
    test: ({ segmentsLower }) =>
      segmentsLower.some((segment, index) => segment === '.git' && segmentsLower[index + 1] === 'hooks')
  },
  {
    id: 'git-config',
    test: ({ segmentsLower }) =>
      segmentsLower.some((segment, index) => segment === '.git' && segmentsLower[index + 1] === 'config')
  },
  {
    id: 'agent-config',
    test: ({ segmentsLower }) =>
      segmentsLower.some((segment, index) => segment === '.gemini' && segmentsLower[index + 1] === 'antigravity')
  },
  {
    id: 'dotenv',
    test: ({ segments }) => {
      const base = segments[segments.length - 1] || '';
      return /^\.env(\..+)?$/i.test(base);
    }
  },
  {
    id: 'windows-dir',
    test: ({ segmentsLower, drive }) =>
      (drive === 'c:' && segmentsLower[0] === 'windows') ||
      segmentsLower.some((segment, index) => segment === 'windows' && segmentsLower[index + 1] === 'system32')
  },
  {
    id: 'posix-system-dir',
    test: ({ segmentsLower, segments, drive }) =>
      !drive && segments.length > 0 && ['etc', 'usr', 'bin', 'sbin', 'boot'].includes(segmentsLower[0])
  }
];

/**
 * Returns the matched sensitive rule id ('' when nothing matched).
 * Paths are matched lexically, so `~/x/../.ssh/id_rsa` is still caught.
 */
export function sensitivePathRule(rawPath) {
  const normalized = expandHome(rawPath);
  if (!normalized) return '';
  const parsed = parsePath(normalized);
  // Leading `..` segments are resolved against the workspace root elsewhere;
  // drop them here so `../../etc/passwd` is still recognised as a system path.
  let start = 0;
  while (start < parsed.segments.length && parsed.segments[start] === '..') start += 1;
  const allSegments = parsed.segments.slice(start);
  const segmentsLower = allSegments.map((segment) => segment.toLowerCase());
  const ctx = { segments: allSegments, segmentsLower, drive: parsed.drive, anchored: parsed.anchored };
  for (const rule of SENSITIVE_PATH_RULES) {
    if (rule.test(ctx)) return rule.id;
  }
  return '';
}

export function isSensitivePath(rawPath) {
  return sensitivePathRule(rawPath) !== '';
}

/* ------------------------------------------------------------------ *
 * Tool classification
 * ------------------------------------------------------------------ */

const EXEC_TOOL_RE = /(?:^|_)(?:bash|shell|sh|zsh|pwsh|powershell|cmd|exec|execute|command|terminal|run|spawn|process)(?:$|_)|\b(?:bash|shell|powershell|terminal)\b/i;
const WRITE_TOOL_RE = /(?:^|_)(?:write|edit|patch|create|mkdir|delete|remove|rm|mv|move|cp|copy|rename|touch|chmod|replace|append)(?:$|_)|(?:write|edit|patch)/i;
const READ_TOOL_RE = /(?:^|_)(?:read|view|cat|show|list|ls|glob|grep|search|find|stat|inspect|head|tail|open)(?:$|_)|(?:read|glob|grep|search)/i;

/** 'exec' | 'write' | 'read'. Unknown tools default to write (least privilege). */
export function classifyTool(toolName) {
  const name = String(toolName || '');
  if (!name) return 'write';
  if (EXEC_TOOL_RE.test(name)) return 'exec';
  if (WRITE_TOOL_RE.test(name)) return 'write';
  if (READ_TOOL_RE.test(name)) return 'read';
  return 'write';
}

const PATH_ARG_KEYS = [
  'path', 'file_path', 'filePath', 'file', 'filename', 'target', 'target_path', 'targetPath',
  'dir', 'directory', 'folder', 'cwd', 'workdir', 'working_directory', 'root',
  'paths', 'files', 'source', 'sources', 'dest', 'destination', 'from', 'to'
];

const COMMAND_ARG_KEYS = ['command', 'cmd', 'script', 'shell_command', 'commandLine', 'args_line'];

function collectStringValues(value, sink) {
  if (typeof value === 'string') {
    if (value.trim()) sink.push(value.trim());
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStringValues(item, sink);
  }
}

export function collectPathArgs(args = {}) {
  const found = [];
  if (!args || typeof args !== 'object') return found;
  for (const key of PATH_ARG_KEYS) {
    if (key in args) collectStringValues(args[key], found);
  }
  return found;
}

export function collectCommandText(args = {}) {
  const parts = [];
  if (!args || typeof args !== 'object') return '';
  for (const key of COMMAND_ARG_KEYS) {
    if (key in args) {
      const sink = [];
      collectStringValues(args[key], sink);
      parts.push(...sink);
    }
  }
  return parts.join(' && ');
}

/* ------------------------------------------------------------------ *
 * Dangerous command patterns
 * ------------------------------------------------------------------ */

export const DANGEROUS_COMMAND_PATTERNS = [
  // -- critical: destructive / irreversible --------------------------
  { id: 'rm-recursive-force', severity: 'critical', re: /\brm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)[a-zA-Z]*\b/ },
  { id: 'rm-separate-flags', severity: 'critical', re: /\brm\s+(?:-[rR]\s+-f|-f\s+-[rR])\b/ },
  { id: 'windows-remove-item-recurse', severity: 'critical', re: /\b(?:remove-item|ri|rmdir|del)\b[^\n;|&]*\s-(?:recurse|r)\b/i },
  { id: 'windows-rmdir-s', severity: 'critical', re: /\b(?:rmdir|rd)\s+\/s\b/i },
  { id: 'windows-del-s', severity: 'critical', re: /\bdel\s+\/[a-z]*s[a-z]*\b/i },
  { id: 'git-reset-hard', severity: 'critical', re: /\bgit\s+reset\s+--hard\b/i },
  { id: 'git-clean-force', severity: 'critical', re: /\bgit\s+clean\s+-[a-zA-Z]*f/i },
  { id: 'git-checkout-dot', severity: 'critical', re: /\bgit\s+checkout\s+--\s+\./i },
  { id: 'git-branch-force-delete', severity: 'critical', re: /\bgit\s+branch\s+-D\b/ },
  { id: 'pipe-to-shell', severity: 'critical', re: /(?:\b(?:curl|wget|irm|iwr|invoke-restmethod|invoke-webrequest)\b)[^\n]*\|\s*(?:sudo\s+)?(?:iex|invoke-expression|bash|sh|zsh|pwsh|powershell)\b/i },
  { id: 'windows-reg-delete', severity: 'critical', re: /\breg\s+delete\b/i },

  // -- high: risky but reversible / system level ---------------------
  { id: 'git-push', severity: 'high', re: /\bgit\s+push\b/i },
  { id: 'sudo', severity: 'high', re: /(?:^|[\s;&|(`])sudo\s+\S/ },
  { id: 'global-package-install', severity: 'high', re: /\b(?:npm|pnpm|yarn|bun)\s+(?:install|i|add|global)\b[^\n;|&]*(?:\s-g\b|\s--global\b)/i },
  { id: 'yarn-global-add', severity: 'high', re: /\byarn\s+global\s+add\b/i },
  { id: 'system-package-manager', severity: 'high', re: /\b(?:winget\s+install|choco\s+install|scoop\s+install)\b/i },
  { id: 'windows-reg-add', severity: 'high', re: /\breg\s+add\b/i },
  { id: 'powershell-invoke-expression', severity: 'high', re: /(?:\biex\b|\binvoke-expression\b)/i },
  { id: 'shutdown-or-reboot', severity: 'high', re: /\b(?:shutdown|reboot|poweroff|halt)\b/i }
];

/**
 * Scan a command string. Returns `{ severity, matches: string[] }`;
 * severity is 'critical' | 'high' | '' when nothing matched.
 */
export function scanCommand(commandText) {
  const raw = String(commandText || '');
  if (!raw.trim()) return { severity: '', matches: [] };
  const compact = raw.replace(/\r/g, '').toLowerCase();
  const matches = [];
  let severity = '';

  for (const pattern of DANGEROUS_COMMAND_PATTERNS) {
    const probe = pattern.re;
    // Most patterns are written lower-case; run against the lower-cased text
    // unless the pattern needs original casing (git branch -D).
    const subject = pattern.id === 'git-branch-force-delete' ? raw : compact;
    if (probe.test(subject)) {
      matches.push(pattern.id);
      if (pattern.severity === 'critical') severity = 'critical';
      else if (!severity) severity = 'high';
    }
  }

  return { severity, matches };
}

/* ------------------------------------------------------------------ *
 * Policy evaluation
 * ------------------------------------------------------------------ */

export function normalizePermission(permission) {
  const value = String(permission ?? '').trim().toLowerCase();
  if (!value) return 'workspace-write';
  return PERMISSIONS.includes(value) ? value : 'read-only';
}

const CHECK_SEVERITY = {
  sensitivePath: { 'read-only': 'deny', 'workspace-write': 'deny', 'workspace-exec': 'deny', 'full-access': 'allow' },
  escape: { 'read-only': 'deny', 'workspace-write': 'deny', 'workspace-exec': 'deny', 'full-access': 'allow' },
  criticalCommand: { 'read-only': 'deny', 'workspace-write': 'deny', 'workspace-exec': 'ask', 'full-access': 'allow' },
  highCommand: { 'read-only': 'deny', 'workspace-write': 'ask', 'workspace-exec': 'ask', 'full-access': 'allow' }
};

const CAPABILITY = {
  read: ['read-only', 'workspace-write', 'workspace-exec', 'full-access'],
  write: ['workspace-write', 'workspace-exec', 'full-access'],
  exec: ['workspace-exec', 'full-access']
};

const PERMISSION_RANK = { 'read-only': 0, 'workspace-write': 1, 'workspace-exec': 2, 'full-access': 3 };

function buildResult({ permission, toolName, kind, decision, code, reason, matches = [], warnings = [] }) {
  return {
    allowed: decision === 'allow',
    decision,
    requiresApproval: decision === 'ask',
    code,
    reason,
    permission,
    toolName,
    toolKind: kind,
    matches,
    warnings
  };
}

/**
 * Evaluate a single tool call against the active permission profile.
 *
 * decision: 'allow' | 'ask' | 'deny'
 * code:     'OK' | 'SENSITIVE_PATH' | 'ESCAPE_WORKSPACE' | 'DANGEROUS_COMMAND'
 *           | 'PERMISSION_NEEDS_WRITE' | 'PERMISSION_NEEDS_EXEC'
 */
export function evaluateToolPolicy({
  permission = 'workspace-write',
  workspaceRoot = '',
  toolName = '',
  args = {}
} = {}) {
  const perm = normalizePermission(permission);
  const kind = classifyTool(toolName);
  const pathArgs = collectPathArgs(args);
  const commandText = collectCommandText(args);
  const commandScan = scanCommand(commandText);

  // 1. Sensitive paths (credentials, git hooks, agent config, .env, system dirs)
  for (const candidate of pathArgs) {
    const rule = sensitivePathRule(candidate);
    if (rule) {
      const decision = CHECK_SEVERITY.sensitivePath[perm];
      if (decision === 'allow') {
        return buildResult({
          permission: perm, toolName, kind, decision, code: 'OK',
          reason: `敏感路径命中 ${rule}，full-access 下放行但已记录审计告警。`,
          matches: [rule], warnings: [`sensitive-path:${rule}`]
        });
      }
      return buildResult({
        permission: perm, toolName, kind, decision, code: 'SENSITIVE_PATH',
        reason: `拒绝访问敏感路径（${rule}）：${candidate}`,
        matches: [rule]
      });
    }
  }

  // 2. Workspace boundary escape
  if (workspaceRoot) {
    for (const candidate of pathArgs) {
      if (isInsideWorkspace(workspaceRoot, candidate)) continue;
      const decision = CHECK_SEVERITY.escape[perm];
      const resolved = resolveLexicalPath(workspaceRoot, candidate);
      if (decision === 'allow') {
        return buildResult({
          permission: perm, toolName, kind, decision, code: 'OK',
          reason: `路径越过工作区边界（${resolved}），full-access 下放行但已记录审计告警。`,
          matches: ['workspace-escape'], warnings: ['workspace-escape']
        });
      }
      return buildResult({
        permission: perm, toolName, kind, decision, code: 'ESCAPE_WORKSPACE',
        reason: `拒绝越出工作区边界：${candidate} -> ${resolved}`,
        matches: ['workspace-escape']
      });
    }
  }

  // 3. Dangerous commands
  if (commandScan.severity === 'critical') {
    const decision = CHECK_SEVERITY.criticalCommand[perm];
    const warnings = decision === 'allow' ? commandScan.matches.map((id) => `dangerous:${id}`) : [];
    return buildResult({
      permission: perm, toolName, kind, decision, code: decision === 'allow' ? 'OK' : 'DANGEROUS_COMMAND',
      reason: decision === 'allow'
        ? `高危破坏性命令 ${commandScan.matches.join(',')}，full-access 下放行但已记录审计告警。`
        : `拒绝破坏性命令：${commandScan.matches.join(',')}`,
      matches: commandScan.matches,
      warnings
    });
  }

  if (commandScan.severity === 'high') {
    const decision = CHECK_SEVERITY.highCommand[perm];
    const warnings = decision === 'allow' ? commandScan.matches.map((id) => `dangerous:${id}`) : [];
    return buildResult({
      permission: perm, toolName, kind, decision, code: decision === 'allow' ? 'OK' : 'DANGEROUS_COMMAND',
      reason: decision === 'allow'
        ? `高风险命令 ${commandScan.matches.join(',')}，full-access 下放行但已记录审计告警。`
        : decision === 'ask'
          ? `高风险命令需要显式审批：${commandScan.matches.join(',')}`
          : `只读模式下拒绝命令执行：${commandScan.matches.join(',')}`,
      matches: commandScan.matches,
      warnings
    });
  }

  // 4. Capability gate
  const allowed = CAPABILITY[kind] || CAPABILITY.write;
  if (!allowed.includes(perm)) {
    const code = kind === 'exec' && PERMISSION_RANK[perm] < PERMISSION_RANK['workspace-exec']
      ? 'PERMISSION_NEEDS_EXEC'
      : 'PERMISSION_NEEDS_WRITE';
    const needed = kind === 'exec' ? 'workspace-exec' : 'workspace-write';
    return buildResult({
      permission: perm, toolName, kind, decision: 'deny', code,
      reason: `当前权限 ${perm} 不具备 ${kind} 能力，需要 ${needed} 及以上。`
    });
  }

  return buildResult({ permission: perm, toolName, kind, decision: 'allow', code: 'OK', reason: '策略校验通过。' });
}

/* ------------------------------------------------------------------ *
 * Secret hygiene
 * ------------------------------------------------------------------ */

const REDACTED = '***REDACTED***';

const SECRET_KEY_RE = /(?:api[_-]?key|secret|token|passw(?:or)?d|credential|private[_-]?key|access[_-]?key|auth[_-]?key|session[_-]?key|bearer)/i;

const SECRET_ENV_PREFIXES = [
  /^fleet_/i,
  /^aws_/i,
  /^openai_/i,
  /^anthropic_/i,
  /^gemini_/i,
  /^google_(?:genai|api)/i,
  /^doubao_/i,
  /^ark_/i,
  /^azure_/i,
  /^huggingface_/i,
  /^hf_/i,
  /^gh_/i,
  /^github_/i,
  /^npm_token/i,
  /^node_auth/i,
  /^pypi_/i,
  /^vercel_/i,
  /^netlify_/i,
  /^supabase_/i,
  /^database_url$/i,
  /^redis_url$/i,
  /^smtp_/i
];

export function isSecretEnvKey(key) {
  const name = String(key || '');
  if (!name) return false;
  if (SECRET_KEY_RE.test(name)) return true;
  return SECRET_ENV_PREFIXES.some((re) => re.test(name));
}

/**
 * Build an environment object for a spawned child process.
 * Secret-looking keys are stripped unless explicitly whitelisted via `keepKeys`.
 */
export function buildSafeChildEnv({
  baseEnv = process.env,
  extraEnv = {},
  keepKeys = [],
  allowPrefixes = []
} = {}) {
  const keep = new Set((keepKeys || []).map((key) => String(key)));
  const prefixes = (allowPrefixes || []).map((prefix) => String(prefix));
  const out = {};

  const accept = (key, value) => {
    if (value === undefined || value === null) return false;
    if (keep.has(key)) return true; // explicit whitelist always wins
    if (SECRET_KEY_RE.test(key)) return false; // secrets stay stripped
    if (prefixes.some((prefix) => prefix && key.startsWith(prefix))) return true;
    return !SECRET_ENV_PREFIXES.some((re) => re.test(key));
  };

  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (accept(key, value)) out[key] = String(value);
  }
  for (const [key, value] of Object.entries(extraEnv || {})) {
    if (accept(key, value)) out[key] = String(value);
  }

  return Object.freeze(out);
}

/**
 * Redact secrets inside free text (audit lines, error messages, command previews).
 */
export function redactSecrets(text) {
  let value = String(text ?? '');
  if (!value) return value;
  value = value.replace(/sk-[a-zA-Z0-9_-]{12,}/g, REDACTED);
  value = value.replace(/\bBearer\s+[A-Za-z0-9._\-]{12,}/gi, `Bearer ${REDACTED}`);
  value = value.replace(
    /((?:api[_-]?key|token|secret|passw(?:or)?d|credential|access[_-]?key)\s*[=:]\s*["']?)([^\s"',;]{6,})/gi,
    (_m, head) => `${head}${REDACTED}`
  );
  return value;
}

function redactDeep(value) {
  if (typeof value === 'string') return redactSecrets(value.length > 8000 ? `${value.slice(0, 8000)}…[truncated]` : value);
  if (Array.isArray(value)) return value.map((item) => redactDeep(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = redactDeep(item);
    return out;
  }
  return value;
}

/* ------------------------------------------------------------------ *
 * Command audit trail (JSONL)
 * ------------------------------------------------------------------ */

/**
 * Append one audit event as a JSON line. Creates the parent directory on demand.
 * Accepts either `appendCommandAudit({ auditFile, event })` or
 * `appendCommandAudit(auditFile, event)`.
 */
export function appendCommandAudit(auditFileOrOptions, maybeEvent) {
  const isOptions = auditFileOrOptions && typeof auditFileOrOptions === 'object';
  const auditFile = String(
    (isOptions ? auditFileOrOptions.auditFile || auditFileOrOptions.file : auditFileOrOptions) || ''
  ).trim();
  const event = (isOptions ? auditFileOrOptions.event : maybeEvent) || {};

  if (!auditFile) throw new Error('appendCommandAudit requires an auditFile path');

  const record = redactDeep({
    ts: Date.now(),
    at: new Date().toISOString(),
    ...event
  });

  mkdirSync(dirname(auditFile), { recursive: true });
  appendFileSync(auditFile, `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

/* ------------------------------------------------------------------ *
 * Approval registry (async wait / resolve / timeout)
 * ------------------------------------------------------------------ */

const TERMINAL_STATUSES = new Set(['approved', 'denied', 'timeout', 'cancelled']);

/**
 * Tracks tool calls that the policy flagged as `ask` (requiresApproval).
 *
 *   const ticket = registry.request({ toolName, permission, args, reason });
 *   const outcome = await ticket.promise; // 'approved' | 'denied' | 'timeout' | 'cancelled'
 */
export class ApprovalRegistry {
  #entries = new Map();
  #defaultTimeoutMs;
  #now;
  #maxEntries;
  #unrefTimers;

  constructor({ defaultTimeoutMs = 60_000, now = () => Date.now(), maxEntries = 200, unrefTimers = false } = {}) {
    this.#defaultTimeoutMs = Math.max(1, Number(defaultTimeoutMs) || 60_000);
    this.#now = typeof now === 'function' ? now : () => Date.now();
    this.#maxEntries = Math.max(1, Number(maxEntries) || 200);
    this.#unrefTimers = Boolean(unrefTimers);
  }

  get size() {
    return this.#entries.size;
  }

  get defaultTimeoutMs() {
    return this.#defaultTimeoutMs;
  }

  request({ toolName = '', permission = '', args = {}, reason = '', timeoutMs, meta = {} } = {}) {
    const id = `apr_${this.#now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const createdAt = this.#now();
    const ttl = Math.max(1, Number(timeoutMs) || this.#defaultTimeoutMs);
    let settle;

    const promise = new Promise((resolve) => {
      settle = resolve;
    });

    const entry = {
      id,
      toolName,
      permission,
      args,
      reason,
      meta,
      status: 'pending',
      createdAt,
      expiresAt: createdAt + ttl,
      decidedAt: 0,
      decidedBy: '',
      note: '',
      promise,
      timer: null,
      settle
    };

    this.#entries.set(id, entry);
    this.#prune();

    const timer = setTimeout(() => {
      this.#finish(entry, 'timeout', { note: 'approval timeout' });
    }, ttl);
    // Keep the timer referenced by default: a pending approval is a live wait.
    if (this.#unrefTimers && typeof timer.unref === 'function') timer.unref();
    entry.timer = timer;

    return { id, promise, expiresAt: entry.expiresAt, status: entry.status };
  }

  get(id) {
    const entry = this.#entries.get(String(id || ''));
    if (!entry) return null;
    return {
      id: entry.id,
      toolName: entry.toolName,
      permission: entry.permission,
      args: entry.args,
      reason: entry.reason,
      meta: entry.meta,
      status: entry.status,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      decidedAt: entry.decidedAt,
      decidedBy: entry.decidedBy,
      note: entry.note
    };
  }

  pending() {
    return [...this.#entries.values()]
      .filter((entry) => entry.status === 'pending')
      .map((entry) => ({
        id: entry.id,
        toolName: entry.toolName,
        permission: entry.permission,
        reason: entry.reason,
        createdAt: entry.createdAt,
        expiresAt: entry.expiresAt
      }));
  }

  resolve(id, { approved = true, by = 'user', note = '' } = {}) {
    const entry = this.#entries.get(String(id || ''));
    if (!entry) return false;
    return this.#finish(entry, approved ? 'approved' : 'denied', { by, note });
  }

  cancel(id, note = 'cancelled') {
    const entry = this.#entries.get(String(id || ''));
    if (!entry) return false;
    return this.#finish(entry, 'cancelled', { note });
  }

  async waitFor(id) {
    const entry = this.#entries.get(String(id || ''));
    if (!entry) return 'unknown';
    if (TERMINAL_STATUSES.has(entry.status)) return entry.status;
    return entry.promise;
  }

  clear() {
    for (const entry of this.#entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      if (entry.status === 'pending') {
        entry.status = 'cancelled';
        entry.note = 'registry cleared';
        entry.settle('cancelled');
      }
    }
    this.#entries.clear();
  }

  #finish(entry, status, { by = '', note = '' } = {}) {
    if (!entry || entry.status !== 'pending') return false;
    entry.status = status;
    entry.decidedAt = this.#now();
    entry.decidedBy = by;
    entry.note = note;
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.settle(status);
    return true;
  }

  #prune() {
    if (this.#entries.size <= this.#maxEntries) return;
    for (const [id, entry] of this.#entries) {
      if (this.#entries.size <= this.#maxEntries) break;
      if (TERMINAL_STATUSES.has(entry.status)) this.#entries.delete(id);
    }
  }
}
