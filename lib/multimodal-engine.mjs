import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { resolveBinary } from './binary-resolver.mjs';
import { PLUGIN_ROOT } from './paths.mjs';

const execFileAsync = promisify(execFile);

function resolvePythonInvocation(settings = {}) {
  if (process.platform === 'win32') {
    const py = resolveBinary('python', settings) || resolveBinary('python3', settings);
    if (py) return { bin: py, prefixArgs: [] };
    const pyLauncher = resolveBinary('py', settings);
    if (pyLauncher) return { bin: pyLauncher, prefixArgs: ['-3'] };
    return { bin: 'python', prefixArgs: [] };
  }
  return {
    bin: resolveBinary('python3', settings) || resolveBinary('python', settings) || 'python3',
    prefixArgs: []
  };
}

export async function renderDocument({
  markdown,
  inputPath = '',
  outDocx,
  outPdf = '',
  title = '',
  subtitle = '',
  baseDir = process.cwd(),
  settings = {}
}) {
  const pySpec = resolvePythonInvocation(settings);
  const renderer = join(PLUGIN_ROOT, 'scripts', 'doc-render.py');
  const resolvedDocx = resolve(outDocx);
  mkdirSync(dirname(resolvedDocx), { recursive: true });

  let actualInput = inputPath ? resolve(inputPath) : '';
  let tempMd = '';
  if (!actualInput) {
    tempMd = `${resolvedDocx}.source.md`;
    writeFileSync(tempMd, String(markdown || ''), 'utf8');
    actualInput = tempMd;
  }

  const args = [...pySpec.prefixArgs, renderer, '--input', actualInput, '--out-docx', resolvedDocx, '--base-dir', resolve(baseDir)];
  if (outPdf) args.push('--out-pdf', resolve(outPdf));
  if (title) args.push('--title', title);
  if (subtitle) args.push('--subtitle', subtitle);

  try {
    const { stdout } = await execFileAsync(pySpec.bin, args, {
      encoding: 'utf8',
      timeout: 90_000,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true
    });
    const parsed = JSON.parse(stdout.trim().split(/\r?\n/).pop() || '{}');
    return {
      ok: Boolean(parsed.ok && existsSync(resolvedDocx)),
      docxPath: resolvedDocx,
      pdfPath: parsed.pdf_rendered ? resolve(outPdf) : '',
      pdfRendered: Boolean(parsed.pdf_rendered)
    };
  } catch (err) {
    return {
      ok: false,
      error: err?.stderr || err?.message || String(err)
    };
  }
}

/**
 * Resolve multimodal routing plan:
 * - Image: uses configured external HTTP slot if enabled & endpoint set, else directs Antigravity brain to use `image-generator`
 * - Video: uses external HTTP slot if set, else directs to ppt-master narrated video pipeline
 * - Presentation: pairs Kimi K3.1 Pro + installed `ppt-master` skill
 */
export async function executeMultimodalSlot({ kind, prompt, outFile = '', settings = {} }) {
  const slot = settings?.multimodalSlots?.[kind] || {};
  if (slot.mode === 'http' && slot.endpoint && slot.apiKey) {
    const resp = await fetch(slot.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${slot.apiKey}`,
        ...(slot.headers || {})
      },
      body: JSON.stringify({
        model: slot.model || undefined,
        prompt
      })
    });
    const text = await resp.text();
    if (!resp.ok) {
      return { ok: false, kind, mode: 'http', error: `HTTP ${resp.status}: ${text.slice(0, 400)}` };
    }
    return { ok: true, kind, mode: 'http', response: text, outFile };
  }

  if (kind === 'image') {
    return {
      ok: true,
      kind: 'image',
      mode: 'native-delegation',
      instruction: `外部生图插槽当前为原生模式 (mode=${slot.mode || 'native'})。请大脑直接调用 Antigravity 内置 subagent \`image-generator\` 生成视觉素材，并在配置好自定义生图 API 后在 Fleet 侧栏切换到 http 模式。`
    };
  }

  if (kind === 'video') {
    return {
      ok: true,
      kind: 'video',
      mode: 'native-ppt-video',
      instruction: `外部视频插槽当前为原生模式 (mode=${slot.mode || 'native-ppt'})。建议先由 Kimi K3.1 Pro + \`ppt-master\` 生成可编辑演示文稿，再通过 \`ppt-master\` 旁白/动画导出链路生成自运行视频。`
    };
  }

  return { ok: false, kind, error: `Unsupported multimodal kind: ${kind}` };
}
