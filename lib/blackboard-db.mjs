import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname } from 'node:path';
import { computeFailureRecord, computeSuccessRecord } from './health-ledger.mjs';
import { resolveFleetPaths } from './paths.mjs';

const require = createRequire(import.meta.url);
const { DatabaseSync } = require('node:sqlite');

function safeParseJson(text, fallback = null) {
  if (!text) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

export class BlackboardDB {
  #db;
  #sqlitePath;

  constructor(sqlitePathOrPaths) {
    const sqlitePath =
      typeof sqlitePathOrPaths === 'string'
        ? sqlitePathOrPaths
        : (sqlitePathOrPaths?.sqlitePath || resolveFleetPaths().sqlitePath);
    this.#sqlitePath = sqlitePath;
    mkdirSync(dirname(sqlitePath), { recursive: true });
    this.#db = new DatabaseSync(sqlitePath);
    this.#db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      PRAGMA synchronous = NORMAL;

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        goal TEXT NOT NULL,
        contract TEXT DEFAULT '',
        cwd TEXT NOT NULL,
        parent_conversation_id TEXT DEFAULT '',
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        summary TEXT DEFAULT '',
        meta_json TEXT DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY,
        run_id TEXT NOT NULL,
        title TEXT NOT NULL,
        role TEXT NOT NULL,
        target TEXT NOT NULL,
        status TEXT NOT NULL,
        deps_json TEXT DEFAULT '[]',
        workspace_mode TEXT DEFAULT 'shared',
        worktree_path TEXT DEFAULT '',
        checkpoint_ref TEXT DEFAULT '',
        session_id TEXT DEFAULT '',
        verify_cmd TEXT DEFAULT '',
        verify_passed INTEGER DEFAULT NULL,
        repair_attempts INTEGER DEFAULT 0,
        touched_files_json TEXT DEFAULT '[]',
        output_summary TEXT DEFAULT '',
        error TEXT DEFAULT '',
        started_at INTEGER DEFAULT NULL,
        finished_at INTEGER DEFAULT NULL,
        meta_json TEXT DEFAULT '{}',
        FOREIGN KEY (run_id) REFERENCES runs(id)
      );

      CREATE TABLE IF NOT EXISTS blackboard_notes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        key TEXT NOT NULL,
        author TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(run_id, scope, key)
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        task_id TEXT DEFAULT '',
        type TEXT NOT NULL,
        payload_json TEXT DEFAULT '{}',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS provider_health (
        provider TEXT PRIMARY KEY,
        healthy INTEGER NOT NULL,
        detail_json TEXT DEFAULT '{}',
        checked_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS worker_sessions (
        affinity_key TEXT NOT NULL,
        provider TEXT NOT NULL,
        slot INTEGER NOT NULL,
        session_id TEXT DEFAULT '',
        last_target TEXT DEFAULT '',
        status TEXT NOT NULL DEFAULT 'idle',
        lease_owner TEXT DEFAULT '',
        lease_at INTEGER DEFAULT 0,
        turn_count INTEGER DEFAULT 0,
        history_json TEXT DEFAULT '[]',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (affinity_key, provider, slot)
      );

      CREATE TABLE IF NOT EXISTS direct_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_key TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        target TEXT DEFAULT '',
        model_name TEXT DEFAULT '',
        effort TEXT DEFAULT '',
        session_id TEXT DEFAULT '',
        session_slot INTEGER DEFAULT NULL,
        session_reused INTEGER DEFAULT 0,
        duration_ms INTEGER DEFAULT 0,
        touched_files_json TEXT DEFAULT '[]',
        meta_json TEXT DEFAULT '{}',
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_health (
        target TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'ok',
        latency_ms INTEGER DEFAULT 0,
        ewma_ms INTEGER DEFAULT 0,
        ok_count INTEGER DEFAULT 0,
        error_count INTEGER DEFAULT 0,
        consecutive_errors INTEGER DEFAULT 0,
        cooldown_until INTEGER DEFAULT 0,
        last_error TEXT DEFAULT '',
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS pending_approvals (
        id TEXT PRIMARY KEY,
        run_id TEXT DEFAULT '',
        task_id TEXT DEFAULT '',
        tool_name TEXT NOT NULL,
        permission TEXT DEFAULT '',
        risk_level TEXT DEFAULT 'high',
        summary TEXT DEFAULT '',
        reason TEXT DEFAULT '',
        args_json TEXT DEFAULT '{}',
        status TEXT NOT NULL DEFAULT 'pending',
        decided_by TEXT DEFAULT '',
        note TEXT DEFAULT '',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        decided_at INTEGER DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_tasks_run ON tasks(run_id);
      CREATE INDEX IF NOT EXISTS idx_notes_run ON blackboard_notes(run_id);
      CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id, id);
      CREATE INDEX IF NOT EXISTS idx_worker_sessions_updated ON worker_sessions(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_direct_messages_thread ON direct_messages(thread_key, id ASC);
      CREATE INDEX IF NOT EXISTS idx_approvals_status ON pending_approvals(status, created_at ASC);
    `);
  }

  get path() {
    return this.#sqlitePath;
  }

  close() {
    try {
      this.#db.close();
    } catch {
      // ignore double close
    }
  }

  transaction(fn) {
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.#db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.#db.exec('ROLLBACK');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  createRun({ id, goal, contract = '', cwd, parentConversationId = '', status = 'running', meta = {} }) {
    const now = Date.now();
    this.#db.prepare(`
      INSERT INTO runs (id, goal, contract, cwd, parent_conversation_id, status, created_at, updated_at, summary, meta_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '', ?)
    `).run(id, goal, contract, cwd, parentConversationId, status, now, now, JSON.stringify(meta));
    if (contract) {
      this.putNote({ runId: id, scope: 'contract', key: 'architecture', author: 'brain', content: contract });
    }
    this.appendEvent({ runId: id, type: 'run_created', payload: { goal, cwd } });
    return this.getRun(id);
  }

  updateRun(id, patch = {}) {
    const existing = this.getRun(id);
    if (!existing) return null;
    const now = Date.now();
    const status = patch.status ?? existing.status;
    const summary = patch.summary ?? existing.summary;
    const contract = patch.contract ?? existing.contract;
    const meta = patch.meta ? { ...existing.meta, ...patch.meta } : existing.meta;
    this.#db.prepare(`
      UPDATE runs SET status = ?, summary = ?, contract = ?, meta_json = ?, updated_at = ?
      WHERE id = ?
    `).run(status, summary, contract, JSON.stringify(meta), now, id);
    return this.getRun(id);
  }

  getRun(id) {
    const row = this.#db.prepare('SELECT * FROM runs WHERE id = ?').get(id);
    if (!row) return null;
    return {
      id: row.id,
      goal: row.goal,
      contract: row.contract,
      cwd: row.cwd,
      parentConversationId: row.parent_conversation_id,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      summary: row.summary,
      meta: safeParseJson(row.meta_json, {})
    };
  }

  listRuns(limit = 20) {
    const rows = this.#db.prepare('SELECT * FROM runs ORDER BY updated_at DESC LIMIT ?').all(limit);
    return rows.map((row) => ({
      id: row.id,
      goal: row.goal,
      contract: row.contract,
      cwd: row.cwd,
      parentConversationId: row.parent_conversation_id,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      summary: row.summary,
      meta: safeParseJson(row.meta_json, {})
    }));
  }

  upsertTask(task) {
    const existing = this.getTask(task.id);
    if (!existing) {
      this.#db.prepare(`
        INSERT INTO tasks (
          id, run_id, title, role, target, status, deps_json, workspace_mode,
          worktree_path, checkpoint_ref, session_id, verify_cmd, verify_passed,
          repair_attempts, touched_files_json, output_summary, error,
          started_at, finished_at, meta_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        task.id,
        task.runId,
        task.title || task.id,
        task.role || 'scaffold',
        task.target || '',
        task.status || 'pending',
        JSON.stringify(task.deps || []),
        task.workspaceMode || 'shared',
        task.worktreePath || '',
        task.checkpointRef || '',
        task.sessionId || '',
        task.verifyCmd || '',
        task.verifyPassed === undefined || task.verifyPassed === null ? null : (task.verifyPassed ? 1 : 0),
        task.repairAttempts || 0,
        JSON.stringify(task.touchedFiles || []),
        task.outputSummary || '',
        task.error || '',
        task.startedAt ?? null,
        task.finishedAt ?? null,
        JSON.stringify(task.meta || {})
      );
      return this.getTask(task.id);
    }
    return this.updateTask(task.id, task);
  }

  updateTask(id, patch = {}) {
    const existing = this.getTask(id);
    if (!existing) return null;
    const merged = {
      ...existing,
      ...patch,
      deps: patch.deps !== undefined ? patch.deps : existing.deps,
      touchedFiles: patch.touchedFiles !== undefined ? patch.touchedFiles : existing.touchedFiles,
      meta: patch.meta ? { ...existing.meta, ...patch.meta } : existing.meta
    };
    const verifyPassedVal =
      merged.verifyPassed === undefined || merged.verifyPassed === null
        ? null
        : (merged.verifyPassed ? 1 : 0);

    this.#db.prepare(`
      UPDATE tasks SET
        title = ?, role = ?, target = ?, status = ?, deps_json = ?,
        workspace_mode = ?, worktree_path = ?, checkpoint_ref = ?,
        session_id = ?, verify_cmd = ?, verify_passed = ?,
        repair_attempts = ?, touched_files_json = ?, output_summary = ?,
        error = ?, started_at = ?, finished_at = ?, meta_json = ?
      WHERE id = ?
    `).run(
      merged.title,
      merged.role,
      merged.target,
      merged.status,
      JSON.stringify(merged.deps || []),
      merged.workspaceMode,
      merged.worktreePath || '',
      merged.checkpointRef || '',
      merged.sessionId || '',
      merged.verifyCmd || '',
      verifyPassedVal,
      merged.repairAttempts || 0,
      JSON.stringify(merged.touchedFiles || []),
      merged.outputSummary || '',
      merged.error || '',
      merged.startedAt ?? null,
      merged.finishedAt ?? null,
      JSON.stringify(merged.meta || {}),
      id
    );
    return this.getTask(id);
  }

  #hydrateTask(row) {
    if (!row) return null;
    return {
      id: row.id,
      runId: row.run_id,
      title: row.title,
      role: row.role,
      target: row.target,
      status: row.status,
      deps: safeParseJson(row.deps_json, []),
      workspaceMode: row.workspace_mode,
      worktreePath: row.worktree_path,
      checkpointRef: row.checkpoint_ref,
      sessionId: row.session_id,
      verifyCmd: row.verify_cmd,
      verifyPassed: row.verify_passed === null ? null : Boolean(row.verify_passed),
      repairAttempts: row.repair_attempts,
      touchedFiles: safeParseJson(row.touched_files_json, []),
      outputSummary: row.output_summary,
      error: row.error,
      startedAt: row.started_at,
      finishedAt: row.finished_at,
      meta: safeParseJson(row.meta_json, {})
    };
  }

  getTask(id) {
    const row = this.#db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
    return this.#hydrateTask(row);
  }

  listTasks(runId) {
    const rows = this.#db.prepare('SELECT * FROM tasks WHERE run_id = ? ORDER BY rowid ASC').all(runId);
    return rows.map((r) => this.#hydrateTask(r));
  }

  putNote({ runId, scope = 'shared', key, author = 'system', content }) {
    const now = Date.now();
    this.#db.prepare(`
      INSERT INTO blackboard_notes (run_id, scope, key, author, content, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(run_id, scope, key) DO UPDATE SET
        author = excluded.author,
        content = excluded.content,
        updated_at = excluded.updated_at
    `).run(runId, scope, key, author, content, now, now);
    return { runId, scope, key, author, content, updatedAt: now };
  }

  getNotes(runId, scope = '') {
    const rows = scope
      ? this.#db.prepare('SELECT * FROM blackboard_notes WHERE run_id = ? AND scope = ? ORDER BY updated_at ASC').all(runId, scope)
      : this.#db.prepare('SELECT * FROM blackboard_notes WHERE run_id = ? ORDER BY updated_at ASC').all(runId);
    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      scope: r.scope,
      key: r.key,
      author: r.author,
      content: r.content,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  appendEvent({ runId, taskId = '', type, payload = {} }) {
    const now = Date.now();
    const info = this.#db.prepare(`
      INSERT INTO events (run_id, task_id, type, payload_json, created_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(runId, taskId, type, JSON.stringify(payload), now);
    return { id: Number(info.lastInsertRowid), runId, taskId, type, payload, createdAt: now };
  }

  listEvents(runId, { afterId = 0, limit = 100 } = {}) {
    const rows = this.#db
      .prepare('SELECT * FROM events WHERE run_id = ? AND id > ? ORDER BY id ASC LIMIT ?')
      .all(runId, afterId, limit);
    return rows.map((r) => ({
      id: r.id,
      runId: r.run_id,
      taskId: r.task_id,
      type: r.type,
      payload: safeParseJson(r.payload_json, {}),
      createdAt: r.created_at
    }));
  }

  setProviderHealth(provider, healthy, detail = {}) {
    const now = Date.now();
    this.#db.prepare(`
      INSERT INTO provider_health (provider, healthy, detail_json, checked_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(provider) DO UPDATE SET
        healthy = excluded.healthy,
        detail_json = excluded.detail_json,
        checked_at = excluded.checked_at
    `).run(provider, healthy ? 1 : 0, JSON.stringify(detail), now);
  }

  getProviderHealth() {
    const rows = this.#db.prepare('SELECT * FROM provider_health').all();
    const result = {};
    for (const r of rows) {
      result[r.provider] = {
        healthy: Boolean(r.healthy),
        detail: safeParseJson(r.detail_json, {}),
        checkedAt: r.checked_at
      };
    }
    return result;
  }

  /**
   * Atomically lease the lowest idle session slot for (affinityKey, provider), or expand by 1 slot when concurrent.
   */
  acquireSessionSlot({ affinityKey, provider, leaseOwner = '', staleMs = 900_000 }) {
    const now = Date.now();
    return this.transaction(() => {
      this.#db
        .prepare(`
          UPDATE worker_sessions
          SET status = 'idle', lease_owner = '', updated_at = ?
          WHERE affinity_key = ? AND provider = ? AND status = 'busy' AND (? - lease_at) > ?
        `)
        .run(now, affinityKey, provider, now, staleMs);

      const rows = this.#db
        .prepare(`
          SELECT * FROM worker_sessions
          WHERE affinity_key = ? AND provider = ?
          ORDER BY slot ASC
        `)
        .all(affinityKey, provider);

      const idleRow = rows.find((r) => r.status !== 'busy');
      if (idleRow) {
        this.#db
          .prepare(`
            UPDATE worker_sessions
            SET status = 'busy', lease_owner = ?, lease_at = ?, updated_at = ?
            WHERE affinity_key = ? AND provider = ? AND slot = ?
          `)
          .run(leaseOwner, now, now, affinityKey, provider, idleRow.slot);

        const history = safeParseJson(idleRow.history_json, []);
        return {
          affinityKey,
          provider,
          slot: idleRow.slot,
          sessionId: idleRow.session_id || '',
          lastTarget: idleRow.last_target || '',
          turnCount: idleRow.turn_count || 0,
          history: Array.isArray(history) ? history : [],
          reused: Boolean(idleRow.session_id || (idleRow.turn_count || 0) > 0)
        };
      }

      const nextSlot = rows.length ? Math.max(...rows.map((r) => r.slot)) + 1 : 0;
      this.#db
        .prepare(`
          INSERT INTO worker_sessions (
            affinity_key, provider, slot, session_id, last_target, status,
            lease_owner, lease_at, turn_count, history_json, created_at, updated_at
          ) VALUES (?, ?, ?, '', '', 'busy', ?, ?, 0, '[]', ?, ?)
        `)
        .run(affinityKey, provider, nextSlot, leaseOwner, now, now, now);

      return {
        affinityKey,
        provider,
        slot: nextSlot,
        sessionId: '',
        lastTarget: '',
        turnCount: 0,
        history: [],
        reused: false
      };
    });
  }

  /**
   * Release a leased session slot and persist updated sessionId / conversation turn history.
   */
  releaseSessionSlot({ affinityKey, provider, slot, sessionId = '', target = '', turnPair = null, reset = false }) {
    const now = Date.now();
    return this.transaction(() => {
      const existing = this.#db
        .prepare(`
          SELECT * FROM worker_sessions
          WHERE affinity_key = ? AND provider = ? AND slot = ?
        `)
        .get(affinityKey, provider, slot);
      if (!existing) return null;

      if (reset) {
        this.#db
          .prepare(`
            UPDATE worker_sessions
            SET session_id = '', last_target = '', status = 'idle', lease_owner = '',
                turn_count = 0, history_json = '[]', updated_at = ?
            WHERE affinity_key = ? AND provider = ? AND slot = ?
          `)
          .run(now, affinityKey, provider, slot);
        return { affinityKey, provider, slot, sessionId: '', turnCount: 0, status: 'idle' };
      }

      const nextSessionId = sessionId || existing.session_id || '';
      const nextTarget = target || existing.last_target || '';
      let history = safeParseJson(existing.history_json, []);
      if (!Array.isArray(history)) history = [];
      let nextTurns = existing.turn_count || 0;

      if (turnPair && (turnPair.user || turnPair.assistant)) {
        nextTurns += 1;
        if (turnPair.user) {
          history.push({ role: 'user', content: String(turnPair.user).slice(0, 1800) });
        }
        if (turnPair.assistant) {
          history.push({ role: 'assistant', content: String(turnPair.assistant).slice(0, 1800) });
        }
        if (history.length > 12) {
          history = history.slice(-12);
        }
      } else if (nextSessionId && nextSessionId !== existing.session_id) {
        nextTurns = Math.max(nextTurns, 1);
      }

      this.#db
        .prepare(`
          UPDATE worker_sessions
          SET session_id = ?, last_target = ?, status = 'idle', lease_owner = '',
              turn_count = ?, history_json = ?, updated_at = ?
          WHERE affinity_key = ? AND provider = ? AND slot = ?
        `)
        .run(nextSessionId, nextTarget, nextTurns, JSON.stringify(history), now, affinityKey, provider, slot);

      return {
        affinityKey,
        provider,
        slot,
        sessionId: nextSessionId,
        lastTarget: nextTarget,
        turnCount: nextTurns,
        status: 'idle'
      };
    });
  }

  listSessionSlots({ affinityKey = '', limit = 30 } = {}) {
    const rows = affinityKey
      ? this.#db
          .prepare('SELECT * FROM worker_sessions WHERE affinity_key = ? ORDER BY updated_at DESC, slot ASC LIMIT ?')
          .all(affinityKey, limit)
      : this.#db
          .prepare('SELECT * FROM worker_sessions ORDER BY updated_at DESC, slot ASC LIMIT ?')
          .all(limit);
    return rows.map((r) => ({
      affinityKey: r.affinity_key,
      provider: r.provider,
      slot: r.slot,
      sessionId: r.session_id,
      lastTarget: r.last_target,
      status: r.status,
      leaseOwner: r.lease_owner,
      leaseAt: r.lease_at,
      turnCount: r.turn_count,
      updatedAt: r.updated_at,
      createdAt: r.created_at
    }));
  }

  clearSessionSlots({ affinityKey = '', provider = '' } = {}) {
    if (affinityKey && provider) {
      this.#db.prepare('DELETE FROM worker_sessions WHERE affinity_key = ? AND provider = ?').run(affinityKey, provider);
    } else if (affinityKey) {
      this.#db.prepare('DELETE FROM worker_sessions WHERE affinity_key = ?').run(affinityKey);
    } else if (provider) {
      this.#db.prepare('DELETE FROM worker_sessions WHERE provider = ?').run(provider);
    } else {
      this.#db.prepare('DELETE FROM worker_sessions').run();
    }
    return { ok: true };
  }

  appendDirectMessage({
    threadKey,
    role,
    content,
    target = '',
    modelName = '',
    effort = '',
    sessionId = '',
    sessionSlot = null,
    sessionReused = false,
    durationMs = 0,
    touchedFiles = [],
    meta = {}
  }) {
    const now = Date.now();
    const info = this.#db
      .prepare(`
        INSERT INTO direct_messages (
          thread_key, role, content, target, model_name, effort,
          session_id, session_slot, session_reused, duration_ms,
          touched_files_json, meta_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        threadKey,
        role,
        String(content ?? ''),
        target || '',
        modelName || '',
        effort || '',
        sessionId || '',
        sessionSlot ?? null,
        sessionReused ? 1 : 0,
        durationMs || 0,
        JSON.stringify(Array.isArray(touchedFiles) ? touchedFiles : []),
        JSON.stringify(meta || {}),
        now
      );
    return {
      id: Number(info.lastInsertRowid),
      threadKey,
      role,
      content: String(content ?? ''),
      target,
      modelName,
      effort,
      sessionId,
      sessionSlot: sessionSlot ?? null,
      sessionReused: Boolean(sessionReused),
      durationMs: durationMs || 0,
      touchedFiles: Array.isArray(touchedFiles) ? touchedFiles : [],
      meta: meta || {},
      createdAt: now
    };
  }

  listDirectMessages(threadKey, limit = 80) {
    const rows = this.#db
      .prepare(`
        SELECT * FROM (
          SELECT * FROM direct_messages
          WHERE thread_key = ?
          ORDER BY id DESC
          LIMIT ?
        ) ORDER BY id ASC
      `)
      .all(threadKey, limit);
    return rows.map((r) => ({
      id: r.id,
      threadKey: r.thread_key,
      role: r.role,
      content: r.content,
      target: r.target,
      modelName: r.model_name,
      effort: r.effort,
      sessionId: r.session_id,
      sessionSlot: r.session_slot,
      sessionReused: Boolean(r.session_reused),
      durationMs: r.duration_ms,
      touchedFiles: safeParseJson(r.touched_files_json, []),
      meta: safeParseJson(r.meta_json, {}),
      createdAt: r.created_at
    }));
  }

  clearDirectMessages(threadKey) {
    if (threadKey) {
      this.#db.prepare('DELETE FROM direct_messages WHERE thread_key = ?').run(threadKey);
    } else {
      this.#db.prepare('DELETE FROM direct_messages').run();
    }
    return { ok: true };
  }

  /* ------------------------------------------------------------------ *
   * P1: Dynamic Model Health & Cooldown Ledger
   * ------------------------------------------------------------------ */

  #hydrateHealthRow(row) {
    if (!row) return null;
    return {
      target: row.target,
      status: row.status,
      latencyMs: row.latency_ms,
      ewmaMs: row.ewma_ms,
      okCount: row.ok_count,
      errorCount: row.error_count,
      consecutiveErrors: row.consecutive_errors,
      cooldownUntil: row.cooldown_until,
      lastError: row.last_error,
      updatedAt: row.updated_at
    };
  }

  getTargetHealth(target) {
    if (!target) return null;
    const row = this.#db.prepare('SELECT * FROM model_health WHERE target = ?').get(target);
    return this.#hydrateHealthRow(row);
  }

  getModelHealthMap() {
    const rows = this.#db.prepare('SELECT * FROM model_health ORDER BY updated_at DESC').all();
    const map = {};
    for (const r of rows) {
      map[r.target] = this.#hydrateHealthRow(r);
    }
    return map;
  }

  recordTargetSuccess(target, latencyMs, now = Date.now()) {
    if (!target) return null;
    return this.transaction(() => {
      const prev = this.getTargetHealth(target);
      const next = computeSuccessRecord(prev, latencyMs, now);
      this.#db
        .prepare(`
          INSERT INTO model_health (
            target, status, latency_ms, ewma_ms, ok_count, error_count,
            consecutive_errors, cooldown_until, last_error, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(target) DO UPDATE SET
            status = excluded.status,
            latency_ms = excluded.latency_ms,
            ewma_ms = excluded.ewma_ms,
            ok_count = excluded.ok_count,
            error_count = excluded.error_count,
            consecutive_errors = excluded.consecutive_errors,
            cooldown_until = excluded.cooldown_until,
            last_error = excluded.last_error,
            updated_at = excluded.updated_at
        `)
        .run(
          target,
          next.status,
          next.latencyMs,
          next.ewmaMs,
          next.okCount,
          next.errorCount,
          next.consecutiveErrors,
          next.cooldownUntil,
          next.lastError,
          next.updatedAt
        );
      return { target, ...next };
    });
  }

  recordTargetFailure(target, errorMessage, now = Date.now()) {
    if (!target) return null;
    return this.transaction(() => {
      const prev = this.getTargetHealth(target);
      const next = computeFailureRecord(prev, errorMessage, now);
      this.#db
        .prepare(`
          INSERT INTO model_health (
            target, status, latency_ms, ewma_ms, ok_count, error_count,
            consecutive_errors, cooldown_until, last_error, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(target) DO UPDATE SET
            status = excluded.status,
            latency_ms = excluded.latency_ms,
            ewma_ms = excluded.ewma_ms,
            ok_count = excluded.ok_count,
            error_count = excluded.error_count,
            consecutive_errors = excluded.consecutive_errors,
            cooldown_until = excluded.cooldown_until,
            last_error = excluded.last_error,
            updated_at = excluded.updated_at
        `)
        .run(
          target,
          next.status,
          next.latencyMs,
          next.ewmaMs,
          next.okCount,
          next.errorCount,
          next.consecutiveErrors,
          next.cooldownUntil,
          next.lastError,
          next.updatedAt
        );
      return { target, ...next };
    });
  }

  resetModelHealth(target = '') {
    if (target) {
      this.#db.prepare('DELETE FROM model_health WHERE target = ?').run(target);
    } else {
      this.#db.prepare('DELETE FROM model_health').run();
    }
    return { ok: true, cleared: target || 'all' };
  }

  /* ------------------------------------------------------------------ *
   * P1: Cross-Process Pending High-Risk Approvals (SQLite WAL)
   * ------------------------------------------------------------------ */

  #hydrateApproval(row) {
    if (!row) return null;
    return {
      id: row.id,
      runId: row.run_id,
      taskId: row.task_id,
      toolName: row.tool_name,
      permission: row.permission,
      riskLevel: row.risk_level,
      summary: row.summary,
      reason: row.reason,
      args: safeParseJson(row.args_json, {}),
      status: row.status,
      decidedBy: row.decided_by,
      note: row.note,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
      decidedAt: row.decided_at
    };
  }

  createApproval({
    id = '',
    runId = '',
    taskId = '',
    toolName = 'unknown',
    permission = 'workspace-write',
    riskLevel = 'high',
    summary = '',
    reason = '',
    args = {},
    ttlMs = 120_000
  } = {}) {
    const now = Date.now();
    const approvalId = id || `apr_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const expiresAt = now + Math.max(1000, Number(ttlMs) || 120_000);
    this.#db
      .prepare(`
        INSERT INTO pending_approvals (
          id, run_id, task_id, tool_name, permission, risk_level,
          summary, reason, args_json, status, decided_by, note,
          created_at, expires_at, decided_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '', '', ?, ?, 0)
      `)
      .run(
        approvalId,
        runId,
        taskId,
        toolName,
        permission,
        riskLevel,
        summary || toolName,
        reason,
        JSON.stringify(args || {}),
        now,
        expiresAt
      );
    return this.getApproval(approvalId);
  }

  getApproval(id) {
    if (!id) return null;
    const row = this.#db.prepare('SELECT * FROM pending_approvals WHERE id = ?').get(id);
    return this.#hydrateApproval(row);
  }

  listApprovals({ status = 'pending', runId = '', limit = 50 } = {}) {
    const now = Date.now();
    this.#db
      .prepare(`
        UPDATE pending_approvals
        SET status = 'timeout', decided_at = ?, note = 'expired'
        WHERE status = 'pending' AND expires_at < ?
      `)
      .run(now, now);

    let rows;
    if (status && runId) {
      rows = this.#db
        .prepare('SELECT * FROM pending_approvals WHERE status = ? AND run_id = ? ORDER BY created_at DESC LIMIT ?')
        .all(status, runId, limit);
    } else if (status) {
      rows = this.#db
        .prepare('SELECT * FROM pending_approvals WHERE status = ? ORDER BY created_at ASC LIMIT ?')
        .all(status, limit);
    } else {
      rows = this.#db
        .prepare('SELECT * FROM pending_approvals ORDER BY created_at DESC LIMIT ?')
        .all(limit);
    }
    return rows.map((r) => this.#hydrateApproval(r));
  }

  resolveApproval(id, { decision = 'allow', by = 'user', note = '' } = {}) {
    const existing = this.getApproval(id);
    if (!existing) return { ok: false, error: `Approval not found: ${id}` };
    if (existing.status !== 'pending') {
      return { ok: true, alreadyResolved: true, approval: existing };
    }
    const normalized =
      decision === 'allow' || decision === 'approved' || decision === true ? 'approved' : 'denied';
    const now = Date.now();
    this.#db
      .prepare(`
        UPDATE pending_approvals
        SET status = ?, decided_by = ?, note = ?, decided_at = ?
        WHERE id = ?
      `)
      .run(normalized, by, note, now, id);
    return { ok: true, alreadyResolved: false, approval: this.getApproval(id) };
  }

  cancelTaskApprovals(taskId, note = 'task cancelled') {
    if (!taskId) return;
    const now = Date.now();
    this.#db
      .prepare(`
        UPDATE pending_approvals
        SET status = 'cancelled', note = ?, decided_at = ?
        WHERE task_id = ? AND status = 'pending'
      `)
      .run(note, now, taskId);
  }

  async waitForApproval(id, { pollMs = 200, timeoutMs = 120_000, signal } = {}) {
    const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 120_000);
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        const now = Date.now();
        this.#db
          .prepare(`UPDATE pending_approvals SET status = 'cancelled', decided_at = ? WHERE id = ? AND status = 'pending'`)
          .run(now, id);
        return 'cancelled';
      }
      const cur = this.getApproval(id);
      if (!cur) return 'unknown';
      if (cur.status !== 'pending') return cur.status;
      if (Date.now() >= cur.expiresAt) break;
      await new Promise((r) => setTimeout(r, pollMs));
    }
    const now = Date.now();
    this.#db
      .prepare(`UPDATE pending_approvals SET status = 'timeout', note = 'approval timeout', decided_at = ? WHERE id = ? AND status = 'pending'`)
      .run(now, id);
    const finalRow = this.getApproval(id);
    return finalRow?.status || 'timeout';
  }

  /* ------------------------------------------------------------------ *
   * P2: Lookup active pending-review Worktree by sessionId or taskId
   * ------------------------------------------------------------------ */

  findActiveWorktreeTask({ taskId = '', sessionId = '' } = {}) {
    if (taskId) {
      const t = this.getTask(taskId);
      if (t?.worktreePath && t.meta?.worktreeState === 'active') return t;
    }
    if (sessionId) {
      const row = this.#db
        .prepare(`
          SELECT * FROM tasks
          WHERE session_id = ? AND worktree_path != ''
          ORDER BY rowid DESC
          LIMIT 5
        `)
        .all(sessionId)
        .map((r) => this.#hydrateTask(r))
        .find((t) => t.meta?.worktreeState === 'active');
      if (row) return row;
    }
    return null;
  }
}
