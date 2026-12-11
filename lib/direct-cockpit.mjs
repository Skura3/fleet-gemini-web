import { existsSync, readFileSync } from 'node:fs';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseTargetRef, runTargetAdapter } from './adapters/index.mjs';
import { resolveRoute } from './cerebellum.mjs';
import { captureCheckpoint, listChangedFiles, resolveProjectRoot } from './worktree-guard.mjs';

function workspaceUriToPath(uriOrPath) {
  const raw = String(uriOrPath || '').trim();
  if (!raw) return '';
  if (raw.startsWith('file://')) {
    try {
      return fileURLToPath(raw);
    } catch {
      return decodeURIComponent(raw.replace(/^file:\/\//, ''));
    }
  }
  return raw;
}

function readActiveSessionMeta(paths) {
  const activeFile = join(paths.pluginDataDir, 'active-session.json');
  if (!existsSync(activeFile)) return null;
  try {
    return JSON.parse(readFileSync(activeFile, 'utf8'));
  } catch {
    return null;
  }
}

export function cleanTranscriptText(raw, type) {
  let text = String(raw || '');
  if (type === 'USER_INPUT') {
    const reqMatch = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(text);
    if (reqMatch) {
      text = reqMatch[1];
    }
  }
  text = text
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/gi, '')
    .replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/gi, '')
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/gi, '')
    .trim();
  return text;
}

export function computeDirectThreadKey({ conversationId = '', cwd = '' }) {
  const cleanConv = String(conversationId || '').trim();
  if (cleanConv && /^[a-zA-Z0-9_-]+$/.test(cleanConv)) {
    return `direct:conv:${cleanConv}`;
  }
  const projectRoot = resolveProjectRoot(cwd || process.cwd());
  return `direct:proj:${projectRoot}`;
}

export function extractConversationHandoff({
  paths,
  conversationId = '',
  workspaceUri = '',
  maxTurns = 8,
  maxChars = 6000
}) {
  const activeMeta = readActiveSessionMeta(paths);
  const convId = String(conversationId || activeMeta?.conversationId || '').trim();
  const uriPath = workspaceUriToPath(workspaceUri);
  const resolvedCwd =
    (uriPath && existsSync(uriPath) && uriPath) ||
    (activeMeta?.cwd && existsSync(activeMeta.cwd) && activeMeta.cwd) ||
    resolve(uriPath || activeMeta?.cwd || process.cwd());

  const brainRoot = resolve(join(paths.home, '.gemini', 'antigravity', 'brain'));
  let transcriptFile = '';

  if (convId && /^[a-zA-Z0-9_-]+$/.test(convId)) {
    const standardPath = resolve(join(brainRoot, convId, '.system_generated', 'logs', 'transcript.jsonl'));
    if (existsSync(standardPath)) {
      transcriptFile = standardPath;
    } else if (
      activeMeta?.conversationId === convId &&
      typeof activeMeta?.transcriptPath === 'string' &&
      activeMeta.transcriptPath.trim()
    ) {
      const candidate = resolve(activeMeta.transcriptPath.trim());
      const prefix = brainRoot + sep;
      const isInsideBrain =
        process.platform === 'win32'
          ? candidate.toLowerCase().startsWith(prefix.toLowerCase())
          : candidate.startsWith(prefix);
      if (isInsideBrain && existsSync(candidate)) {
        transcriptFile = candidate;
      }
    }
  }

  if (!transcriptFile) {
    return {
      found: false,
      conversationId: convId,
      transcriptPath: '',
      cwd: resolvedCwd,
      messageCount: 0,
      handoffText: '',
      previewItems: []
    };
  }

  const lines = readFileSync(transcriptFile, 'utf8').split(/\r?\n/);
  const items = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let row;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (row?.type !== 'USER_INPUT' && row?.type !== 'PLANNER_RESPONSE') continue;
    const cleaned = cleanTranscriptText(row.content, row.type);
    if (!cleaned) continue;
    items.push({
      role: row.type === 'USER_INPUT' ? 'user' : 'assistant',
      stepIndex: row.step_index ?? null,
      text: cleaned
    });
  }

  const recent = items.slice(-Math.max(1, maxTurns));
  const formatted = [];
  let remaining = maxChars;
  for (let i = recent.length - 1; i >= 0; i--) {
    const item = recent[i];
    const speaker = item.role === 'user' ? '[用户]' : '[Antigravity 原助手]';
    const body = item.text.length > 1400 ? `${item.text.slice(0, 1400)}...(已截断)` : item.text;
    const block = `${speaker}\n${body}`;
    if (block.length + 2 > remaining && formatted.length > 0) {
      break;
    }
    formatted.unshift(block);
    remaining -= block.length + 2;
  }

  return {
    found: items.length > 0,
    conversationId: convId,
    transcriptPath: transcriptFile,
    cwd: resolvedCwd,
    messageCount: items.length,
    handoffText: formatted.join('\n\n'),
    previewItems: recent.slice(-4).map((x) => ({
      role: x.role,
      excerpt: x.text.slice(0, 160)
    }))
  };
}

function buildDirectPrompt({
  projectName,
  cwd,
  slot,
  isResumed,
  residentFiles,
  handoffText,
  userPrompt,
  permission
}) {
  const permNote =
    permission === 'read-only'
      ? 'Only answer concisely without modifying workspace files.'
      : `Stay inside ${cwd}, perform edits or checks cleanly, and briefly report changed files and verification results.`;

  if (isResumed && !handoffText) {
    return [
      `# [Fleet 应急直连舱同会话续接 · ${projectName}]`,
      `- Workspace: ${cwd}${slot > 0 ? ` (Concurrent Slot #${slot})` : ''}`,
      `- Execution Rule: ${permNote}`,
      '',
      '---',
      '',
      userPrompt
    ].join('\n');
  }

  const sections = [
    `# [Fleet 协同项目 · ${projectName}${slot > 0 ? ` · 并发槽#${slot}` : ''}]`,
    `- Mode: 零宿主额度直连续接模式 (Emergency Direct Cockpit)`,
    `- Workspace: ${cwd}`,
    `- Execution Rule: ${permNote}`
  ];

  if (Array.isArray(residentFiles) && residentFiles.length > 0) {
    sections.push(
      `## L2 共享记忆巢常驻摘要`,
      residentFiles.map((f) => `### ${f.relPath}\n${f.content.slice(0, 900)}`).join('\n\n')
    );
  }

  if (handoffText) {
    sections.push(
      `## 已从左侧 Antigravity 对话继承的上下文`,
      handoffText
    );
  }

  sections.push('---', `# 当前用户指令\n${userPrompt}`);
  return sections.join('\n\n');
}

export async function runDirectCockpitTurn({
  cerebellum,
  prompt,
  target = '',
  effort = '',
  cwd = '',
  workspaceUri = '',
  permission = 'workspace-exec',
  conversationId = '',
  inheritTranscript = true,
  forceResyncTranscript = false
}) {
  const cleanPrompt = String(prompt || '').trim();
  if (!cleanPrompt) {
    return { ok: false, error: '请输入要发送的指令或问题。' };
  }

  const settings = cerebellum.settings;
  const route = resolveRoute({
    role: 'backend',
    explicitTarget: target || 'doubao::5101',
    prompt: cleanPrompt,
    effort,
    settings
  });

  if (!route.allowed) {
    return { ok: false, blocked: true, error: route.reason };
  }

  const parsedTarget = parseTargetRef(route.target);
  if (['agy', 'agy_native', 'multimodal_slot'].includes(parsedTarget.provider)) {
    return {
      ok: false,
      blocked: true,
      error: '应急直连舱仅用于零宿主额度接管，请选择豆包、DeepSeek 或已接入的第三方厂商模型，不要选择 Antigravity (agy) 模型。'
    };
  }

  const handoff = extractConversationHandoff({
    paths: cerebellum.paths,
    conversationId,
    workspaceUri
  });
  const effectiveConvId = handoff.conversationId || String(conversationId || '').trim();
  const resolvedCwd = resolve(cwd || handoff.cwd || process.cwd());
  const projectRoot = resolveProjectRoot(resolvedCwd);
  const projectName = basename(projectRoot) || 'workspace';
  const threadKey = computeDirectThreadKey({ conversationId: effectiveConvId, cwd: resolvedCwd });

  const existingMsgs = cerebellum.db.listDirectMessages(threadKey, 100);
  const alreadyInjected = existingMsgs.some((m) => m.meta?.transcriptInjected);
  const shouldInjectHandoff = Boolean(
    handoff.found && (forceResyncTranscript || (inheritTranscript && !alreadyInjected))
  );
  const handoffText = shouldInjectHandoff ? handoff.handoffText : '';

  cerebellum.db.appendDirectMessage({
    threadKey,
    role: 'user',
    content: cleanPrompt,
    target: route.target,
    effort: route.effort || '',
    meta: {
      permission,
      cwd: resolvedCwd,
      transcriptInjected: shouldInjectHandoff
    }
  });

  const leasedSlot = cerebellum.db.acquireSessionSlot({
    affinityKey: `proj:${projectRoot}`,
    provider: route.provider,
    leaseOwner: `direct_${Date.now().toString(36)}`
  });

  let leaseReleased = false;
  const finishLease = (opts = {}) => {
    if (!leasedSlot || leaseReleased) return;
    leaseReleased = true;
    cerebellum.db.releaseSessionSlot({
      affinityKey: leasedSlot.affinityKey,
      provider: leasedSlot.provider,
      slot: leasedSlot.slot,
      ...opts
    });
  };

  try {
    const checkpoint =
      permission !== 'read-only' ? captureCheckpoint(resolvedCwd, 'direct-cockpit') : { ok: false, ref: '' };
    const initialSessionId = leasedSlot?.sessionId || '';
    const sessionHistory = Array.isArray(leasedSlot?.history) ? leasedSlot.history : [];
    const isResumed = Boolean(leasedSlot?.reused && (initialSessionId || sessionHistory.length > 0));
    const resident = !isResumed || shouldInjectHandoff ? cerebellum.memory.loadResidentBundle() : { files: [] };

    let fullPrompt = buildDirectPrompt({
      projectName,
      cwd: resolvedCwd,
      slot: leasedSlot?.slot ?? 0,
      isResumed,
      residentFiles: resident.files,
      handoffText,
      userPrompt: route.cleanedPrompt,
      permission
    });

    const effTimeout = settings.execution?.defaultTimeoutMs || 600_000;
    const effIdle = settings.execution?.idleTimeoutMs || 180_000;

    let usedResumed = isResumed;
    let adapterRes = await runTargetAdapter({
      target: route.target,
      prompt: fullPrompt,
      cwd: resolvedCwd,
      effort: route.effort || '',
      permission,
      toolsEnabled: permission !== 'read-only',
      sessionId: initialSessionId,
      history: sessionHistory,
      timeoutMs: effTimeout,
      idleTimeoutMs: effIdle,
      settings
    });

    if (!adapterRes.ok && leasedSlot?.reused && leasedSlot?.sessionId) {
      usedResumed = false;
      const fallbackResident = cerebellum.memory.loadResidentBundle();
      fullPrompt = buildDirectPrompt({
        projectName,
        cwd: resolvedCwd,
        slot: leasedSlot?.slot ?? 0,
        isResumed: false,
        residentFiles: fallbackResident.files,
        handoffText: handoff.found && inheritTranscript ? handoff.handoffText : handoffText,
        userPrompt: route.cleanedPrompt,
        permission
      });
      adapterRes = await runTargetAdapter({
        target: route.target,
        prompt: fullPrompt,
        cwd: resolvedCwd,
        effort: route.effort || '',
        permission,
        toolsEnabled: permission !== 'read-only',
        sessionId: '',
        history: [],
        timeoutMs: effTimeout,
        idleTimeoutMs: effIdle,
        settings
      });
    }

    if (!adapterRes.ok) {
      finishLease({ reset: Boolean(leasedSlot?.reused && leasedSlot?.sessionId) });
      const errMsg = adapterRes.error || '执行失败';
      const errRecord = cerebellum.db.appendDirectMessage({
        threadKey,
        role: 'assistant',
        content: `[执行失败] ${errMsg}`,
        target: route.target,
        modelName: adapterRes.modelName || route.target,
        effort: adapterRes.effort || route.effort || '',
        sessionSlot: leasedSlot ? leasedSlot.slot : null,
        sessionReused: usedResumed,
        durationMs: adapterRes.durationMs || 0,
        meta: {
          error: true,
          checkpointRef: checkpoint.ref || ''
        }
      });
      return {
        ok: false,
        threadKey,
        error: errMsg,
        turn: errRecord,
        messages: cerebellum.db.listDirectMessages(threadKey, 80)
      };
    }

    const activeSession = adapterRes.sessionId || initialSessionId || '';
    const replyText = adapterRes.text || '(已完成执行，未返回附加文本)';
    const touchedFiles = adapterRes.touchedFiles?.length
      ? adapterRes.touchedFiles
      : permission !== 'read-only'
        ? listChangedFiles(resolvedCwd)
        : [];

    finishLease({
      sessionId: activeSession,
      target: route.target,
      turnPair: {
        user: `[应急直连舱] ${route.cleanedPrompt.slice(0, 600)}`,
        assistant: replyText.slice(0, 1200)
      }
    });

    const assistantRecord = cerebellum.db.appendDirectMessage({
      threadKey,
      role: 'assistant',
      content: replyText,
      target: route.target,
      modelName: adapterRes.modelName || route.target,
      effort: adapterRes.effort || route.effort || '',
      sessionId: activeSession,
      sessionSlot: leasedSlot ? leasedSlot.slot : null,
      sessionReused: usedResumed,
      durationMs: adapterRes.durationMs || 0,
      touchedFiles,
      meta: {
        checkpointRef: checkpoint.ref || '',
        transcriptInjected: shouldInjectHandoff
      }
    });

    return {
      ok: true,
      threadKey,
      cwd: resolvedCwd,
      handoffUsed: shouldInjectHandoff,
      turn: assistantRecord,
      messages: cerebellum.db.listDirectMessages(threadKey, 80)
    };
  } finally {
    finishLease();
  }
}

export async function handoffDirectToMemory({ cerebellum, threadKey = '', cwd = '', conversationId = '' }) {
  const resolvedCwd = resolve(cwd || process.cwd());
  const projectRoot = resolveProjectRoot(resolvedCwd);
  const projectName = basename(projectRoot) || 'workspace';
  const effectiveThreadKey = threadKey || computeDirectThreadKey({ conversationId, cwd: resolvedCwd });
  const msgs = cerebellum.db.listDirectMessages(effectiveThreadKey, 30);

  if (!msgs.length) {
    return { ok: false, error: '当前应急直连舱暂无对话记录可沉淀。' };
  }

  const allTouched = new Set();
  const lines = [
    `## 应急直连舱交接记录（${projectName}）`,
    `- 线程标识: \`${effectiveThreadKey}\``,
    `- 工作区目录: \`${resolvedCwd}\``,
    `- 记录时间: ${new Date().toISOString()}`,
    '',
    '### 最近对话与结论'
  ];

  for (const m of msgs.slice(-16)) {
    for (const f of m.touchedFiles || []) {
      allTouched.add(f);
    }
    const label = m.role === 'user' ? '**用户指令**' : `**${m.modelName || m.target || '外部模型'}**`;
    const body = m.content.length > 800 ? `${m.content.slice(0, 800)}...(已截断)` : m.content;
    lines.push(`- ${label}：${body.replace(/\n+/g, ' ')}`);
  }

  if (allTouched.size > 0) {
    lines.push('', '### 涉及改动文件', ...[...allTouched].map((f) => `- \`${f}\``));
  }

  const summaryMarkdown = lines.join('\n');
  const slug = projectName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'workspace';
  const writeRes = cerebellum.memory.writeNote({
    scope: 'project',
    topic: `${slug}-direct-handoff`,
    title: `应急直连舱交接记录 (${projectName})`,
    description: 'Antigravity 额度耗尽期间通过应急直连舱完成的工作进展与文件交接',
    content: summaryMarkdown,
    append: false
  });
  const syncRes = await cerebellum.memory.syncMemory({ pullOnly: false }).catch(() => ({ mode: 'offline-local' }));

  return {
    ok: true,
    threadKey: effectiveThreadKey,
    writtenPaths: writeRes.writtenPaths || [],
    sync: syncRes,
    summaryMarkdown
  };
}
