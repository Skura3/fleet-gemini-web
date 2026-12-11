/**
 * Fleet structured action parsing + compact local-execution receipts.
 * Pure Node.js built-ins only (zero external dependencies).
 * Gradient truncation design follows dsh-bridge receipt.py:
 *   1) shrink git diff preview, 2) proportionally compress tool outputs
 *   (keep head/tail + [truncated]), never drop exit codes / touched files.
 */

export const FLEET_DONE_MARKER = '[FLEET:DONE]';

const ACTION_FENCE = 'fleet-action';
const MAX_ACTIONS_PER_TURN = 4;
const TRUNC_MARK = '\n...[truncated]...\n';
const HEAD_MARK = '\n...[truncated]';

const TOOL_SIGNATURES = {
  list_dir: '{"path":"relative/path"}',
  find_files: '{"pattern":"*name*","path":"optional dir"}',
  search_files: '{"query":"text","path":"optional dir"}',
  read_file: '{"path":"relative/path","startLine":1,"endLine":200}',
  write_file: '{"path":"relative/path","content":"full file text"}',
  edit_file: '{"path":"relative/path","target":"exact old text","replacement":"new text"}',
  run_command: '{"command":"shell command"}',
  web_search: '{"query":"search text","maxResults":6}',
  web_fetch: '{"url":"https://example.com/page"}'
};

/**
 * Minimal, token-lean bilingual tool protocol for Gemini Web.
 * @param {{permission?: string, allowedTools?: string[]}} opts
 * @returns {string}
 */
export function buildWebToolSystemInstruction({ permission = 'workspace-write', allowedTools = [] } = {}) {
  const tools = (Array.isArray(allowedTools) && allowedTools.length
    ? allowedTools.map(String)
    : Object.keys(TOOL_SIGNATURES));
  const toolLines = tools.map((t) => '- ' + t + (TOOL_SIGNATURES[t] ? ' args: ' + TOOL_SIGNATURES[t] : ''));
  return [
    '## Fleet Local Tool Protocol',
    'You are Gemini Web wired to a local Fleet executor. You cannot touch the filesystem yourself; the executor runs tools for you and returns a structured receipt.',
    'Workspace permission: ' + permission + ' (never request operations beyond it).',
    'Available tools:',
    ...toolLines,
    '',
    'Rules:',
    '1. To read/write local files, search code or run commands, output ONE fenced block labelled ' + ACTION_FENCE + ' with strict JSON: {"actions":[{"tool":"read_file","args":{"path":"..."}}]}. At most ' + MAX_ACTIONS_PER_TURN + ' actions per turn, then STOP and wait for the receipt.',
    '2. Never fabricate tool output; decide next steps only from the received receipt.',
    '3. When all operations are verified and you can deliver the final answer, output NO ' + ACTION_FENCE + ' block and append ' + FLEET_DONE_MARKER + ' at the very end.',
    '中文提示：需要本地读写/搜索/执行命令时，输出一个 ' + ACTION_FENCE + ' 代码块（单轮最多 ' + MAX_ACTIONS_PER_TURN + ' 个动作）并暂停等待回执；任务完成时直接给出最终总结，末尾附 ' + FLEET_DONE_MARKER + '。',
    '',
    'Example:',
    '```fleet-action',
    '{"actions":[{"tool":"read_file","args":{"path":"src/main.js"}}]}',
    '```'
  ].join('\n');
}

function tryParseActionJson(bodyText, isFleetAction) {
  const trimmed = String(bodyText || '').trim();
  if (!trimmed) return null;
  // Tolerate ```json blocks only when they clearly carry an "actions" payload.
  if (!isFleetAction && !/"actions"\s*:/.test(trimmed)) return null;
  let obj;
  try { obj = JSON.parse(trimmed); } catch (_) { return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  if (!Array.isArray(obj.actions) || obj.actions.length === 0) return null;
  const out = [];
  for (const a of obj.actions) {
    if (!a || typeof a !== 'object' || Array.isArray(a)) return null;
    if (typeof a.tool !== 'string' || !a.tool.trim()) return null;
    const args = a.args == null ? {} : a.args;
    if (typeof args !== 'object' || Array.isArray(args)) return null;
    out.push({ tool: a.tool.trim(), args });
  }
  return out;
}

/**
 * Extract ```fleet-action blocks (with a strict-JSON ```json fallback).
 * Invalid action blocks are kept verbatim in cleanText so nothing is silently lost.
 * @param {string} markdownText
 * @returns {{actions: Array<{tool: string, args: object}>, cleanText: string, hasDoneMarker: boolean}}
 */
export function parseFleetActionBlocks(markdownText) {
  const text = String(markdownText == null ? '' : markdownText);
  const lines = text.split('\n');
  const actions = [];
  const keep = [];
  let i = 0;
  while (i < lines.length) {
    const open = lines[i].match(/^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)\s*$/);
    if (!open) { keep.push(lines[i]); i++; continue; }
    const fence = open[1];
    const lang = (open[2] || '').toLowerCase();
    const closeRe = new RegExp('^\\s{0,3}' + fence[0] + '{' + fence.length + ',}\\s*$');
    let j = i + 1;
    const body = [];
    while (j < lines.length && !closeRe.test(lines[j])) { body.push(lines[j]); j++; }
    const closed = j < lines.length;
    let consumed = false;
    if (closed && (lang === ACTION_FENCE || lang === 'json')) {
      const parsed = tryParseActionJson(body.join('\n'), lang === ACTION_FENCE);
      if (parsed) { actions.push(...parsed); consumed = true; }
    }
    if (!consumed) keep.push(...lines.slice(i, closed ? j + 1 : j));
    i = closed ? j + 1 : j;
  }
  const cleanText = keep.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { actions, cleanText, hasDoneMarker: cleanText.includes(FLEET_DONE_MARKER) };
}

/* ---------------- receipt rendering ---------------- */

function firstLine(s) {
  const t = String(s == null ? '' : s).trim();
  const idx = t.indexOf('\n');
  return (idx === -1 ? t : t.slice(0, idx)).slice(0, 160);
}

function normalizeToolResult(r) {
  const o = (r && typeof r === 'object') ? r : { output: String(r == null ? '' : r) };
  const tool = String(o.tool || o.name || 'tool');
  const ok = o.ok !== undefined ? !!o.ok : !o.error;
  const rawExit = o.exitCode != null ? o.exitCode : o.exit_code;
  const exitCode = rawExit != null && Number.isFinite(Number(rawExit)) ? Number(rawExit) : null;
  const error = o.error ? String(o.error) : '';
  let output = o.output != null ? o.output : (o.stdout != null ? o.stdout : '');
  if (typeof output !== 'string') {
    try { output = JSON.stringify(output, null, 2); } catch (_) { output = String(output); }
  }
  if (o.stderr) output += (output ? '\n' : '') + String(o.stderr);
  return { tool, ok, exitCode, error, output: output.trim() };
}

function normalizeCommand(c) {
  if (c && typeof c === 'object') {
    const exit = c.exitCode != null ? c.exitCode : (c.exit_code != null ? c.exit_code : '?');
    return { command: String(c.command || c.cmd || ''), exitCode: exit };
  }
  return { command: String(c == null ? '' : c), exitCode: '?' };
}

function truncateMiddle(text, limit) {
  if (text.length <= limit) return text;
  if (limit <= TRUNC_MARK.length + 8) return text.slice(0, Math.max(0, limit));
  const room = limit - TRUNC_MARK.length;
  const head = Math.floor(room * 0.6);
  const tail = room - head;
  return text.slice(0, head) + TRUNC_MARK + text.slice(text.length - tail);
}

function truncateHead(text, limit) {
  if (text.length <= limit) return text;
  if (limit <= HEAD_MARK.length + 8) return text.slice(0, Math.max(0, limit));
  return text.slice(0, limit - HEAD_MARK.length) + HEAD_MARK;
}

function fenceFor(body) {
  return /^`{3,}/m.test(body) ? '````' : '```';
}

/**
 * Build a structured Markdown receipt, guaranteed <= maxChars (floor 800).
 * Gradient truncation order: gitDiffPreview -> tool output bodies (head+tail)
 * -> drop bodies. Header, tool ok/error + exit codes, touched files, commands
 * and the reminder footer are preserved whenever the budget allows.
 */
export function formatStructuredReceipt({
  step = 1,
  maxSteps = 8,
  durationMs = 0,
  status = 'ok',
  toolResults = [],
  touchedFiles = [],
  commandsRun = [],
  gitDiffStat = '',
  gitDiffPreview = '',
  maxChars = 6000
} = {}) {
  const budget = Math.max(800, Math.floor(Number(maxChars) || 6000));
  const header = '[Fleet Local Receipt | step: ' + step + '/' + maxSteps + ' | status: ' + status + ' | duration: ' + (Number(durationMs) / 1000).toFixed(1) + 's]';
  const footer = '[Fleet Reminder] 请审阅以上本地执行回执。如需继续操作请输出下一个 ```fleet-action 代码块；如任务已完成请直接给出最终总结并在末尾写 [FLEET:DONE]。';

  const tools = (Array.isArray(toolResults) ? toolResults : []).map(normalizeToolResult);
  const files = (Array.isArray(touchedFiles) ? touchedFiles : []).map((f) => String(f)).filter(Boolean);
  const commands = (Array.isArray(commandsRun) ? commandsRun : []).map(normalizeCommand);
  const stat = String(gitDiffStat || '').trim();
  const preview = String(gitDiffPreview || '').trim();

  const toolMeta = (t) => '- ' + t.tool + ': ' + (t.ok ? 'ok' : 'error')
    + (t.exitCode != null ? ' (exit: ' + t.exitCode + ')' : '')
    + (t.error ? ' — ' + firstLine(t.error) : '');

  function assemble(outputs, previewText) {
    const parts = [header, ''];
    if (tools.length) {
      parts.push('### Tool Outputs');
      tools.forEach((t, idx) => {
        parts.push(toolMeta(t));
        const body = outputs[idx];
        if (body) {
          const fence = fenceFor(body);
          parts.push(fence, body, fence);
        }
      });
      parts.push('');
    }
    if (files.length) {
      parts.push('### Files Touched');
      for (const f of files) parts.push('- ' + f);
      parts.push('');
    }
    if (commands.length) {
      parts.push('### Commands Run');
      for (const c of commands) parts.push('- `' + c.command + '` (exit: ' + c.exitCode + ')');
      parts.push('');
    }
    if (stat || previewText) {
      parts.push('### Git Changes');
      if (stat) parts.push('```', stat, '```');
      if (previewText) parts.push('```diff', previewText, '```');
      parts.push('');
    }
    parts.push(footer);
    return parts.join('\n');
  }

  const fullOutputs = tools.map((t) => t.output);

  // Fast path: everything fits.
  let receipt = assemble(fullOutputs, preview);
  if (receipt.length <= budget) return receipt;

  // Stage 1: shrink (head-keeping) or drop the git diff preview first.
  let previewText = preview;
  if (preview) {
    const baseLen = assemble(fullOutputs, '').length;
    // Measure the exact section/fence overhead with a 1-char probe so the
    // truncated preview lands precisely on the budget instead of overshooting.
    const overhead = assemble(fullOutputs, 'x').length - baseLen - 1;
    const allowance = budget - baseLen - overhead;
    previewText = allowance >= 80 ? truncateHead(preview, allowance) : '';
    receipt = assemble(fullOutputs, previewText);
    if (receipt.length <= budget) return receipt;
    previewText = '';
  }

  // Stage 2: proportionally compress each tool output (keep head + tail).
  const fixedLen = assemble(tools.map(() => ''), '').length;
  const overhead = 10 * Math.max(1, tools.length); // fences / newlines / markers
  const available = Math.max(0, budget - fixedLen - overhead);
  const totalOut = fullOutputs.reduce((sum, o) => sum + o.length, 0) || 1;
  let outputs = fullOutputs.map((o) => {
    if (!o) return '';
    const share = Math.max(40, Math.floor(available * (o.length / totalOut)));
    return o.length <= share ? o : truncateMiddle(o, share);
  });
  receipt = assemble(outputs, '');
  if (receipt.length <= budget) return receipt;

  // Stage 3: iteratively shrink bodies further; meta lines stay intact.
  for (let round = 0; round < 8 && receipt.length > budget; round++) {
    outputs = outputs.map((o) => (o.length > 60 ? truncateMiddle(o, Math.max(40, Math.floor(o.length * 0.6))) : o));
    receipt = assemble(outputs, '');
  }
  if (receipt.length <= budget) return receipt;

  // Stage 4 (pathological sizes): drop output bodies, keep status/exit lines.
  receipt = assemble(tools.map(() => ''), '');
  if (receipt.length <= budget) return receipt;

  // Last resort: hard head+tail slice so the hard cap always holds.
  return truncateMiddle(receipt, budget);
}