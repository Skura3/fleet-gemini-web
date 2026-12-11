(() => {
  let state = null;
  let presets = [];
  let masterToggling = false;
  let directState = null;
  let directSending = false;
  let forceResyncNext = false;
  let activeWorkspaceUri = '';
  let directCwdTouched = false;

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  const ROLE_META = {
    brain: { name: '大脑中枢', desc: '任务规划、接口契约拆解与终审验收' },
    backend: { name: '主力后端', desc: '核心架构实现、并发控制与复杂逻辑' },
    scaffold: { name: '工程脚手架', desc: '环境搭建、目录初始化与常规编码' },
    fast_edit: { name: '轻量快改', desc: '配置生成、测试补全与低成本改写' },
    frontend_ui: { name: '前端与审美', desc: '网页界面、交互设计与视觉美化' },
    long_doc: { name: '深度文档', desc: 'Word / PDF 技术报告与长文撰写' },
    presentation: { name: '演示文稿', desc: 'PPT 大纲策划与视觉编排' },
    image_gen: { name: '图像生成', desc: '视觉素材生成（原生生图 + 外部插槽）' },
    video_gen: { name: '视频创作', desc: '旁白演示视频流与外部视频插槽' },
    reviewer: { name: '独立复核', desc: '交叉代码审查与风险核验' }
  };

  const EFFORT_CN = {
    default: '默认',
    none: '不思考',
    minimal: '极低',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最高'
  };

  function roleDisplayName(role) {
    return ROLE_META[role]?.name || role;
  }

  function roleDisplayDesc(role, cfg) {
    if (ROLE_META[role]?.desc) return ROLE_META[role].desc;
    return (cfg?.label || '').replace(/\s*\([^)]*\)\s*$/, '');
  }

  function switchTab(tabId) {
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabId));
    document.querySelectorAll('.panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabId}`));
  }

  const apiFetch = (path, payload) => {
    const fetcher = window.sidecar?.fetch || fetch;
    return fetcher(path, payload ? {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    } : { method: 'GET' }).then((r) => r.json());
  };

  const showToast = (msg) => {
    const el = document.getElementById('toast');
    el.textContent = msg;
    el.hidden = false;
    setTimeout(() => { el.hidden = true; }, 2800);
  };

  function getEffortSpecForTarget(targetValue) {
    const raw = String(targetValue || '');
    const sep = raw.indexOf('::');
    const provider = sep >= 0 ? raw.slice(0, sep) : raw;
    const modelId = sep >= 0 ? raw.slice(sep + 2) : '';

    if (provider === 'agy_native' || provider === 'multimodal_slot') {
      return { supported: [], defaultEffort: '', disabled: true };
    }
    if (provider === 'doubao') {
      const m = (state?.inventory?.catalogs?.doubao || []).find((x) => x.id === modelId);
      const supported = Array.isArray(m?.efforts) && m.efforts.length ? m.efforts : ['low', 'medium', 'high'];
      return { supported, defaultEffort: m?.default_effort || supported[0], disabled: false };
    }
    if (provider === 'agy') {
      const m = (state?.inventory?.catalogs?.agy || []).find((x) => x.id === modelId);
      const supported = Array.isArray(m?.efforts) && m.efforts.length ? m.efforts : ['low', 'medium', 'high'];
      return { supported, defaultEffort: m?.default_effort || 'high', disabled: false };
    }
    if (provider === 'gemini_web') {
      const m = (state?.inventory?.catalogs?.gemini_web || []).find((x) => x.id === modelId);
      const supported = Array.isArray(m?.efforts) && m.efforts.length ? m.efforts : ['low', 'medium', 'high'];
      return { supported, defaultEffort: m?.default_effort || 'high', disabled: false };
    }
    return {
      supported: ['default', 'none', 'low', 'medium', 'high', 'xhigh', 'max'],
      defaultEffort: 'default',
      disabled: false
    };
  }

  function renderEffortOptions(spec, selectedEffort) {
    if (spec.disabled || !spec.supported.length) {
      return {
        html: '<option value="" selected>无需设置</option>',
        effectiveValue: ''
      };
    }
    const chosen = spec.supported.includes(selectedEffort)
      ? selectedEffort
      : (spec.defaultEffort && spec.supported.includes(spec.defaultEffort) ? spec.defaultEffort : spec.supported[0]);
    const html = spec.supported
      .map((eff) => `<option value="${eff}" ${eff === chosen ? 'selected' : ''}>${EFFORT_CN[eff] || eff}</option>`)
      .join('');
    return { html, effectiveValue: chosen };
  }

  function buildTargetOptions() {
    if (!state) return [];
    const opts = [
      { value: 'agy::gemini-pro-orchestrator', label: 'Agy · Orchestrator (Carbon)' },
      { value: 'agy::gemini-pro-orchestrator-neon', label: 'Agy · Orchestrator (Neon)' },
      { value: 'agy::claude-opus-5-5-high', label: 'Agy · Claude Opus 5.5' },
      { value: 'agy::claude-sonnet-5-5-high', label: 'Agy · Claude Sonnet 5.5' },
      { value: 'agy::gemini-4-neon-high', label: 'Agy · Gemini 4 Neon' },
      { value: 'agy_native::image-generator', label: 'Agy · 原生 image-generator' },
      { value: 'multimodal_slot::video', label: '多模态插槽 / PPT 视频流' }
    ];

    if (state.settings?.providers?.gemini_web?.enabled !== false) {
      opts.push(
        { value: 'gemini_web::pro', label: 'Gemini Web · Pro (网页高阶思考 · 零API费)' },
        { value: 'gemini_web::flash', label: 'Gemini Web · Flash (网页极速响应 · 零API费)' },
        { value: 'gemini_web::task', label: 'Gemini Web · Task (网页自主任务 · 零API费)' },
        { value: 'gemini_web::search', label: 'Gemini Web · Search (/web 原生联网搜索)' }
      );
    }

    for (const m of state.inventory?.catalogs?.doubao || []) {
      opts.push({ value: `doubao::${m.id}`, label: `豆包 · ${m.name}` });
    }

    const dsReady = state.inventory?.providers?.deepseek?.hasApiKey || state.inventory?.providers?.deepseek?.dshPath;
    if (dsReady) {
      opts.push({ value: 'deepseek::deepseek-chat', label: 'DeepSeek · deepseek-chat' });
      opts.push({ value: 'deepseek::deepseek-reasoner', label: 'DeepSeek · deepseek-reasoner' });
    }

    for (const cp of state.inventory?.customProviders || []) {
      if (cp.enabled === false) continue;
      if (cp.id === 'deepseek' && dsReady) continue;
      const models = cp.models?.length ? cp.models : [cp.defaultModel || 'default'];
      for (const m of models) {
        opts.push({ value: `${cp.id}::${m}`, label: `${cp.name} · ${m}` });
      }
    }

    if (state.settings?.providers?.codex?.enabled) {
      opts.push({ value: 'codex::default', label: 'Codex CLI (已开启)' });
    }
    if (state.settings?.providers?.claude?.enabled) {
      opts.push({ value: 'claude::default', label: 'Claude CLI (已开启)' });
    }
    for (const ext of state.inventory?.externalAgents || []) {
      if (ext.installed && ext.enabled !== false) {
        opts.push({ value: `${ext.id}::default`, label: `ACP · ${ext.name}` });
      }
    }
    return opts;
  }

  function fillProviderForm(p) {
    document.getElementById('p-id').value = p.id || '';
    document.getElementById('p-name').value = p.name || '';
    document.getElementById('p-protocol').value = p.protocol || 'openai';
    document.getElementById('p-base-url').value = p.baseUrl || '';
    document.getElementById('p-api-key').value = p.apiKey || '';
    document.getElementById('p-default-model').value = p.defaultModel || (p.models && p.models[0]) || '';
    document.getElementById('p-default-effort').value = p.defaultEffort || 'default';
    document.getElementById('p-models').value = (p.models || []).join(', ');
    document.getElementById('provider-probe-result').hidden = true;
  }

  function readProviderForm() {
    const modelsRaw = document.getElementById('p-models').value;
    const models = modelsRaw.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
    const defModel = document.getElementById('p-default-model').value.trim();
    return {
      id: document.getElementById('p-id').value.trim(),
      name: document.getElementById('p-name').value.trim(),
      protocol: document.getElementById('p-protocol').value,
      baseUrl: document.getElementById('p-base-url').value.trim(),
      apiKey: document.getElementById('p-api-key').value.trim(),
      defaultModel: defModel || models[0] || '',
      defaultEffort: document.getElementById('p-default-effort').value || 'default',
      models,
      enabled: true
    };
  }

  function renderMasterSwitch() {
    const enabled = state?.settings?.enabled !== false;
    const dot = document.getElementById('brand-dot');
    const btn = document.getElementById('btn-master-toggle');
    const lbl = document.getElementById('master-toggle-label');
    const banner = document.getElementById('paused-banner');
    const statusLine = document.getElementById('status-line');

    dot.className = enabled ? 'dot' : 'dot off';
    btn.className = enabled ? 'power-switch on' : 'power-switch off';
    lbl.textContent = enabled ? '已启用协同 · 点击关闭' : '已关闭 · 点击启用';
    banner.hidden = enabled;

    const doubaoCount = state.inventory?.providers?.doubao?.modelsCount || 0;
    const customCount = (state.inventory?.customProviders || []).filter((p) => p.enabled !== false).length;
    statusLine.textContent = enabled
      ? `自动协同运行中 · 豆包 ${doubaoCount} 模型 · ${customCount} 第三方厂商 · 常驻记忆 ${state.memory?.residentBytes || 0}B`
      : '总开关已关闭 · 当前使用 Antigravity 原生模式';
  }

  function getGeminiWebState() {
    return state?.geminiWeb || state?.inventory?.providers?.gemini_web || null;
  }

  function isGeminiWebLoginRequired(authState) {
    const v = String(authState || '').toLowerCase();
    return v === 'login_required' || v === 'required';
  }

  function geminiWebBadge(gw) {
    if (gw?.running && isGeminiWebLoginRequired(gw.authState)) {
      return { cls: 'warn', txt: '待手动登录' };
    }
    if (gw?.running && gw.extensionConnected) {
      return { cls: 'ok', txt: `网页已连通${gw.activeModel ? ' · ' + gw.activeModel : ''}` };
    }
    if (gw?.running) {
      return { cls: 'standby', txt: '守护在线 · 待连扩展' };
    }
    return { cls: 'standby', txt: '未启动 (零常驻开销)' };
  }

  function renderProviders() {
    const grid = document.getElementById('provider-grid');
    grid.innerHTML = '';
    const provs = state.inventory?.providers || {};
    const gw = getGeminiWebState();
    const gwBadge = geminiWebBadge(gw);
    const gwEnabled = state.settings?.providers?.gemini_web?.enabled !== false;

    const builtInCards = [
      {
        key: 'doubao',
        title: '豆包工作 CLI (飞书)',
        badgeCls: provs.doubao?.available ? 'ok' : 'err',
        badgeTxt: provs.doubao?.available ? '在线就绪' : '未登录',
        desc: `${provs.doubao?.modelsCount || 0} 个模型可用（支持细粒度推理强度）`
      },
      {
        key: 'agy',
        title: 'Antigravity (主力大脑)',
        badgeCls: provs.agy?.available ? 'ok' : 'err',
        badgeTxt: provs.agy?.available ? '在线就绪' : '未就绪',
        desc: 'Orchestrator / Claude 5.5 / Gemini 4'
      },
      {
        key: 'deepseek',
        title: 'DeepSeek 直连 API / dsh',
        badgeCls: provs.deepseek?.hasApiKey ? 'ok' : 'standby',
        badgeTxt: provs.deepseek?.hasApiKey ? 'API 已配置' : (provs.deepseek?.dshPath ? '仅 dsh CLI' : '待配 API Key'),
        desc: provs.deepseek?.hasApiKey ? '可直接用 @deepseek 调用' : '点击下方按钮填入 API Key',
        actionBtn: provs.deepseek?.hasApiKey ? '' : '<button class="btn ghost small" data-open-preset="deepseek">配置 API Key</button>'
      },
      {
        key: 'codex',
        title: 'OpenAI Codex CLI',
        badgeCls: provs.codex?.enabled ? 'ok' : 'standby',
        badgeTxt: provs.codex?.enabled ? '已开启' : '额度保护中',
        desc: provs.codex?.note || '保留位置，保护免费额度',
        toggleable: true,
        enabled: Boolean(provs.codex?.enabled)
      },
      {
        key: 'claude',
        title: 'Claude Code CLI',
        badgeCls: provs.claude?.enabled ? 'ok' : 'standby',
        badgeTxt: provs.claude?.enabled ? '已开启' : '待机禁用',
        desc: provs.claude?.note || '本地 CLI 暂不可用',
        toggleable: true,
        enabled: Boolean(provs.claude?.enabled)
      },
      {
        key: 'gemini_web',
        title: 'Gemini 网页端桥接 (零 API 费)',
        badgeCls: gwBadge.cls,
        badgeTxt: gwBadge.txt,
        desc: '复用已登录的 Gemini 网页版 · Pro / Flash / Task / Search 四档',
        toggleable: true,
        enabled: gwEnabled
      }
    ];

    for (const c of builtInCards) {
      const card = document.createElement('div');
      card.className = 'card';
      card.innerHTML = `
        <div class="card-head">
          <strong>${c.title}</strong>
          <span class="badge ${c.badgeCls}">${c.badgeTxt}</span>
        </div>
        <div class="route-desc">${c.desc}</div>
        ${c.actionBtn ? `<div style="margin-top:8px">${c.actionBtn}</div>` : ''}
        ${c.toggleable ? `
          <label class="route-desc" style="display:flex;align-items:center;gap:6px;margin-top:8px;cursor:pointer">
            <input type="checkbox" data-toggle-provider="${c.key}" ${c.enabled ? 'checked' : ''} />
            <span>${c.enabled ? '已手动启用' : '保持休眠 (点击开启)'}</span>
          </label>
        ` : ''}
      `;
      grid.appendChild(card);
    }

    for (const cp of state.inventory?.customProviders || []) {
      if (cp.id === 'deepseek') continue;
      const card = document.createElement('div');
      card.className = 'card';
      const badgeCls = !cp.enabled ? 'standby' : cp.available ? 'ok' : 'err';
      const badgeTxt = !cp.enabled ? '已暂停' : cp.available ? 'API 就绪' : '缺 Key';
      card.innerHTML = `
        <div class="card-head">
          <strong>${cp.name}</strong>
          <span class="badge ${badgeCls}">${badgeTxt}</span>
        </div>
        <div class="route-desc"><code>@${cp.id}</code> · ${cp.protocol} · ${cp.models?.length || 0} 模型</div>
      `;
      grid.appendChild(card);
    }

    grid.querySelectorAll('[data-toggle-provider]').forEach((cb) => {
      cb.addEventListener('change', async (e) => {
        const key = e.target.getAttribute('data-toggle-provider');
        const nextEnabled = Boolean(e.target.checked);
        await apiFetch('/api/settings', { patch: { providers: { [key]: { enabled: nextEnabled } } } });
        showToast(`${key} 已${nextEnabled ? '启用' : '切换为休眠保护'}`);
        await refresh();
      });
    });

    grid.querySelectorAll('[data-open-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const pid = btn.getAttribute('data-open-preset');
        const preset = presets.find((x) => x.id === pid);
        if (preset) fillProviderForm(preset);
        switchTab('providers');
      });
    });
  }

  const GWEB_ACTIONS = [
    {
      action: 'start',
      payload: { launchBrowser: true, hidden: false },
      label: '启动引擎 & 浏览器',
      cls: 'primary',
      pending: '正在启动 Gemini 网页引擎与独立浏览器...',
      done: '引擎已启动，请在弹出的独立浏览器中登录 Google 账号'
    },
    {
      action: 'show_browser',
      payload: {},
      label: '唤出浏览器 (登录/查看)',
      cls: 'ghost',
      pending: '正在唤出浏览器窗口...',
      done: '浏览器已唤出，可在此登录或查看网页会话'
    },
    {
      action: 'hide_browser',
      payload: {},
      label: '后台隐身运行',
      cls: 'ghost',
      pending: '正在切换为后台隐身运行...',
      done: '已切换为后台隐身运行'
    },
    {
      action: 'new_chat',
      payload: {},
      label: '新开网页对话',
      cls: 'ghost',
      pending: '正在新开网页对话...',
      done: '已新开一个 Gemini 网页对话'
    },
    {
      action: 'reload_extension',
      payload: {},
      label: '热重载扩展',
      cls: 'ghost',
      pending: '正在热重载扩展...',
      done: '扩展已热重载'
    },
    {
      action: 'stop',
      payload: { stopBrowser: false },
      label: '停止引擎',
      cls: 'danger',
      pending: '正在停止 Gemini 网页引擎...',
      done: '引擎已停止（浏览器窗口保留，可随时重启）'
    }
  ];

  async function copyTextToClipboard(text) {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {
      // fall through to the legacy copy path
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    } catch {
      return false;
    }
  }

  async function runGeminiWebAction(spec) {
    showToast(spec.pending);
    let res = null;
    try {
      res = await apiFetch('/api/gemini-web/action', { action: spec.action, payload: spec.payload });
    } catch (err) {
      showToast(`操作失败: ${err?.message || err}`);
      return;
    }
    if (!res?.ok) {
      showToast(`操作失败: ${res?.error || '未知错误'}`);
    } else {
      const browserWarn =
        res?.browser && res.browser.ok === false
          ? `（浏览器启动失败: ${res.browser.error || '未知错误'}）`
          : '';
      showToast(`${spec.done}${browserWarn}`);
    }
    await refresh();
  }

  function renderGeminiWebPanel() {
    const body = document.getElementById('gweb-panel-body');
    if (!body) return;
    const badge = document.getElementById('gweb-engine-badge');

    const gw = getGeminiWebState();
    const cfg = state?.settings?.providers?.gemini_web || {};
    const running = Boolean(gw?.running);
    const badgeInfo = geminiWebBadge(gw);
    if (badge) {
      badge.className = `badge ${badgeInfo.cls}`;
      badge.textContent = badgeInfo.txt;
    }

    const source = gw?.source || 'none';
    const engineText = !running
      ? '未启动'
      : source === 'builtin'
        ? `内置 Node 引擎 :${gw.port || 18766}`
        : source === 'external'
          ? `外部兼容引擎 :${gw.port || 18765}`
          : '未知来源';

    const modelText = running
      ? `${gw.activeModel || '未上报'} · 思考档位 ${gw.thinkingLevel || '未上报'}`
      : '—';

    const metrics = gw?.sessionMetrics || {};
    const turnCount = Number(metrics.turnCount) || 0;
    const maxTurns = Number(cfg.maxTurnsBeforeHandoff) || 28;
    const chars = Number(metrics.estimatedChars) || 0;
    const maxChars = Number(cfg.maxCharsBeforeHandoff) || 180000;
    const ratio = Math.max(maxTurns > 0 ? turnCount / maxTurns : 0, maxChars > 0 ? chars / maxChars : 0);
    const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));
    const meterCls = pct >= 85 ? 'err' : pct >= 60 ? 'warn' : 'ok';
    const turnText = `${turnCount} / ${maxTurns} 轮 · ${chars.toLocaleString()} / ${maxChars.toLocaleString()} 字符`;

    const extText = !running
      ? '引擎未启动'
      : gw.extensionConnected
        ? '已连接'
        : isGeminiWebLoginRequired(gw.authState)
          ? '待手动登录 Google'
          : '等待扩展连接';

    const quotaBanner = String(gw?.quotaBanner || '').trim();
    const quotaHtml = quotaBanner
      ? `<div class="gweb-quota-banner">网页限额提示：${escapeHtml(quotaBanner)}</div>`
      : '';

    const extDir = gw?.runtimeExtDir || '';
    const dirHtml = extDir
      ? `
        <div class="gweb-path-row">
          <span class="hint">扩展运行时目录（Chrome 137+ 需手动 Load unpacked，Edge / Chromium 已自动挂载）:</span>
          <code id="gweb-ext-dir">${escapeHtml(extDir)}</code>
          <button class="btn ghost small" id="btn-gweb-copy-dir" type="button">复制路径</button>
        </div>
      `
      : '';

    const browserPref = String(cfg.browser || 'auto');
    const activeBrowserKind = String(gw?.browserInfo?.kind || '').toLowerCase();
    const isChromeWithoutExt =
      running &&
      !gw.extensionConnected &&
      (activeBrowserKind === 'chrome' || gw?.browserInfo?.supportsLoadExtensionFlag === false || (!activeBrowserKind && browserPref === 'chrome'));
    const chromeWarnHtml = isChromeWithoutExt
      ? `
        <div class="gweb-quota-banner" style="margin-top:8px;line-height:1.55">
          <div><strong>提示：Google Chrome 137+ 官方屏蔽了命令行自动挂载扩展</strong>，因此虽然网页已登录，但桥接扩展尚未加载。</div>
          <div style="margin-top:4px">
            • <strong>方式一（推荐 · 零手动操作）</strong>：<button class="btn primary small" id="btn-gweb-switch-edge" type="button" style="margin-left:4px">一键切回 Edge 自动挂载并重启浏览器</button>
          </div>
          <div style="margin-top:4px">
            • <strong>方式二（继续用 Chrome）</strong>：在打开的 Chrome 访问 <code>chrome://extensions</code> → 开启右上角「<strong>开发者模式</strong>」→ 点击「<strong>加载已解压的扩展程序</strong>」选择下方扩展运行时目录（仅首次需操作一次，后续永久生效）。
          </div>
        </div>
      `
      : '';
    const buttonsHtml = GWEB_ACTIONS.map(
      (a) => `<button class="btn ${a.cls} small" type="button" data-gweb-action="${a.action}">${a.label}</button>`
    ).join('');

    body.innerHTML = `
      <div class="gweb-kv-grid">
        <div class="gweb-kv"><span>引擎来源</span><strong>${escapeHtml(engineText)}</strong></div>
        <div class="gweb-kv"><span>网页模型 / 思考档位</span><strong>${escapeHtml(modelText)}</strong></div>
        <div class="gweb-kv"><span>会话轮次与字符水位</span><strong>${escapeHtml(turnText)}</strong></div>
        <div class="gweb-kv"><span>扩展连接</span><strong>${escapeHtml(extText)}</strong></div>
      </div>
      <div class="gweb-meter" title="当前网页会话水位（超过阈值将自动摘要换新窗）"><div class="gweb-meter-fill ${meterCls}" style="width:${pct}%"></div></div>
      ${quotaHtml}
      ${chromeWarnHtml}
      ${dirHtml}
      <div class="actions" style="margin-top:8px">${buttonsHtml}</div>
      <div class="gweb-config-row">
        <label class="field gweb-field">
          <span>浏览器偏好</span>
          <select id="gweb-browser-select">
            <option value="auto" ${browserPref === 'auto' ? 'selected' : ''}>自动 (推荐：优先 Edge / Chromium 免手动装扩展)</option>
            <option value="edge" ${browserPref === 'edge' ? 'selected' : ''}>Microsoft Edge (自动挂载扩展)</option>
            <option value="chrome" ${browserPref === 'chrome' ? 'selected' : ''}>Google Chrome (137+ 需首次在 chrome://extensions 加载一次)</option>
            <option value="chromium" ${browserPref === 'chromium' ? 'selected' : ''}>Chromium (自动挂载扩展)</option>
          </select>
        </label>
        <label class="route-desc gweb-check">
          <input type="checkbox" id="gweb-auto-handoff-cb" ${cfg.autoHandoff !== false ? 'checked' : ''} />
          <span>超长会话自动摘要换新窗 (Auto-Handoff)</span>
        </label>
        <button class="btn primary small" id="btn-gweb-apply-routes" type="button">一键套用省 AGY 额度推荐路由</button>
      </div>
      <div class="route-desc" style="margin-top:6px">推荐路由会把「独立复核」与「深度文档」切到网页端 Gemini Pro（推理强度 高），主力后端 / 工程脚手架 / 轻量快改仍保留豆包模型。</div>
    `;

    body.querySelectorAll('[data-gweb-action]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const spec = GWEB_ACTIONS.find((a) => a.action === btn.getAttribute('data-gweb-action'));
        if (spec) runGeminiWebAction(spec);
      });
    });

    document.getElementById('btn-gweb-copy-dir')?.addEventListener('click', async () => {
      const ok = await copyTextToClipboard(extDir);
      showToast(ok ? '已复制扩展运行时目录路径' : '复制失败，请手动选中路径复制');
    });

    document.getElementById('btn-gweb-switch-edge')?.addEventListener('click', async () => {
      await apiFetch('/api/settings', {
        patch: { providers: { gemini_web: { browser: 'auto', browserKind: 'auto' } } }
      });
      await runGeminiWebAction({ action: 'launch_browser', label: '切回 Edge 并启动浏览器' });
    });

    document.getElementById('gweb-browser-select')?.addEventListener('change', async (e) => {
      const browser = e.target.value || 'auto';
      await apiFetch('/api/settings', {
        patch: { providers: { gemini_web: { browser, browserKind: browser } } }
      });
      showToast(`Gemini 网页端浏览器偏好已保存：${browser}`);
      await refresh();
    });

    document.getElementById('gweb-auto-handoff-cb')?.addEventListener('change', async (e) => {
      const autoHandoff = Boolean(e.target.checked);
      await apiFetch('/api/settings', { patch: { providers: { gemini_web: { autoHandoff } } } });
      showToast(autoHandoff ? '已开启超长会话自动摘要换新窗' : '已关闭自动换窗（长会话将持续复用同一网页对话）');
      await refresh();
    });

    document.getElementById('btn-gweb-apply-routes')?.addEventListener('click', async () => {
      const doubaoReady = Boolean(state?.inventory?.providers?.doubao?.available);
      const nextRoleRoutes = doubaoReady
        ? {
            reviewer: { target: 'gemini_web::pro', effort: 'high' },
            long_doc: { target: 'gemini_web::pro', effort: 'high' }
          }
        : {
            backend: { target: 'gemini_web::pro', effort: 'high' },
            scaffold: { target: 'gemini_web::flash', effort: 'medium' },
            fast_edit: { target: 'gemini_web::flash', effort: 'low' },
            frontend_ui: { target: 'gemini_web::pro', effort: 'high' },
            long_doc: { target: 'gemini_web::pro', effort: 'high' },
            presentation: { target: 'gemini_web::pro', effort: 'high' },
            reviewer: { target: 'gemini_web::pro', effort: 'high' }
          };
      await apiFetch('/api/settings', {
        patch: {
          providers: { gemini_web: { enabled: true } },
          roleRoutes: nextRoleRoutes
        }
      });
      showToast(
        doubaoReady
          ? '已将「独立复核」与「深度文档」切到网页端 Gemini Pro，豆包继续负责后端 / 脚手架 / 快改'
          : '未检测到本地豆包 CLI：已将全部外部编码 / 复核 / 文档角色一键切换至零 API 费用的 Gemini Web'
      );
      await refresh();
    });
  }

  function renderPresetChips() {
    const box = document.getElementById('preset-chips');
    box.innerHTML = presets.map((p) => `<button class="chip-btn" type="button" data-preset-id="${p.id}">+ ${p.name}</button>`).join('');
    box.querySelectorAll('[data-preset-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const p = presets.find((x) => x.id === btn.dataset.presetId);
        if (!p) return;
        const existing = (state?.settings?.customProviders || []).find((x) => x.id === p.id);
        fillProviderForm(existing || p);
        showToast(`已载入预设：${p.name}，填入 API Key 后点击保存`);
      });
    });
  }

  function renderCustomProvidersList() {
    const list = state?.settings?.customProviders || [];
    document.getElementById('custom-provider-count').textContent = `${list.length} 个自定义厂商`;
    const box = document.getElementById('custom-provider-list');
    if (!list.length) {
      box.innerHTML = `<div class="meta-card">暂未导入第三方厂商 API。可在上方点击 <strong>+ DeepSeek 官方 / + 硅基流动 / + OpenRouter</strong> 等预设快速添加，或使用下方「CC-Switch / JSON 批量导入」。</div>`;
      return;
    }

    box.innerHTML = list.map((cp) => {
      const maskedKey = cp.apiKey ? `${cp.apiKey.slice(0, 6)}••••${cp.apiKey.slice(-4)}` : '未填 Key';
      const effText = cp.defaultEffort && cp.defaultEffort !== 'default' ? ` · 强度: ${EFFORT_CN[cp.defaultEffort] || cp.defaultEffort}` : '';
      return `
        <div class="card">
          <div class="card-head">
            <div>
              <strong>${cp.name}</strong>
              <span class="hint" style="margin-left:6px">@${cp.id} · ${cp.protocol}${effText}</span>
            </div>
            <span class="badge ${cp.enabled !== false ? 'ok' : 'standby'}">${cp.enabled !== false ? '启用中' : '已停用'}</span>
          </div>
          <div class="route-desc">URL: <code>${cp.baseUrl}</code> · Key: <code>${maskedKey}</code></div>
          <div class="route-desc" style="margin-top:3px">默认模型: <code>${cp.defaultModel || cp.models?.[0] || '-'}</code> · 共 ${cp.models?.length || 0} 个模型</div>
          <div class="actions" style="margin-top:8px">
            <button class="btn ghost small" data-cp-test="${cp.id}">测试连通</button>
            <button class="btn ghost small" data-cp-edit="${cp.id}">编辑</button>
            <button class="btn ghost small" data-cp-toggle="${cp.id}">${cp.enabled !== false ? '停用' : '启用'}</button>
            <button class="btn danger small" data-cp-del="${cp.id}">删除</button>
          </div>
        </div>
      `;
    }).join('');

    box.querySelectorAll('[data-cp-edit]').forEach((b) => {
      b.addEventListener('click', () => {
        const item = list.find((x) => x.id === b.dataset.cpEdit);
        if (item) fillProviderForm(item);
      });
    });

    box.querySelectorAll('[data-cp-del]').forEach((b) => {
      b.addEventListener('click', async () => {
        await apiFetch('/api/providers/delete', { id: b.dataset.cpDel });
        showToast(`已删除厂商 ${b.dataset.cpDel}`);
        await refresh();
      });
    });

    box.querySelectorAll('[data-cp-toggle]').forEach((b) => {
      b.addEventListener('click', async () => {
        const item = list.find((x) => x.id === b.dataset.cpToggle);
        if (!item) return;
        await apiFetch('/api/providers/upsert', { provider: { ...item, enabled: item.enabled === false } });
        showToast(`${item.name} 已${item.enabled === false ? '启用' : '停用'}`);
        await refresh();
      });
    });

    box.querySelectorAll('[data-cp-test]').forEach((b) => {
      b.addEventListener('click', async () => {
        showToast(`正在测试 ${b.dataset.cpTest}...`);
        const res = await apiFetch('/api/providers/test', { id: b.dataset.cpTest });
        showToast(res.ok ? `测试通过 (${res.latencyMs}ms): ${res.sample}` : `测试失败: ${res.error}`);
      });
    });
  }

  function renderRoutes() {
    const container = document.getElementById('route-list');
    container.innerHTML = '';
    const opts = buildTargetOptions();
    const routes = state.settings?.roleRoutes || {};

    for (const [role, cfg] of Object.entries(routes)) {
      const row = document.createElement('div');
      row.className = 'route-row';
      const hasMatch = opts.some((o) => o.value === cfg.target);
      const effectiveOpts = hasMatch ? opts : [...opts, { value: cfg.target, label: cfg.target }];
      const optionsHtml = effectiveOpts
        .map((o) => `<option value="${o.value}" ${o.value === cfg.target ? 'selected' : ''}>${o.label}</option>`)
        .join('');

      const spec = getEffortSpecForTarget(cfg.target);
      const effRendered = renderEffortOptions(spec, cfg.effort || '');

      row.innerHTML = `
        <div class="route-info">
          <div class="route-title">${roleDisplayName(role)}</div>
          <div class="route-desc">${roleDisplayDesc(role, cfg)}</div>
        </div>
        <div class="route-controls">
          <select class="model-select" data-route-role="${role}">${optionsHtml}</select>
          <div class="effort-wrap ${spec.disabled ? 'is-disabled' : ''}" data-effort-wrap="${role}">
            <span class="effort-label">推理强度</span>
            <select class="effort-select" data-route-effort="${role}" ${spec.disabled ? 'disabled' : ''}>
              ${effRendered.html}
            </select>
          </div>
        </div>
      `;

      const modelSel = row.querySelector(`[data-route-role="${role}"]`);
      const effortWrap = row.querySelector(`[data-effort-wrap="${role}"]`);
      const effortSel = row.querySelector(`[data-route-effort="${role}"]`);

      modelSel.addEventListener('change', async () => {
        const nextSpec = getEffortSpecForTarget(modelSel.value);
        const nextRendered = renderEffortOptions(nextSpec, effortSel.value);
        effortSel.innerHTML = nextRendered.html;
        effortSel.disabled = nextSpec.disabled;
        effortWrap.classList.toggle('is-disabled', nextSpec.disabled);

        await apiFetch('/api/settings', {
          patch: {
            roleRoutes: {
              [role]: {
                target: modelSel.value,
                effort: nextRendered.effectiveValue
              }
            }
          }
        });
        if (state.settings?.roleRoutes?.[role]) {
          state.settings.roleRoutes[role].target = modelSel.value;
          state.settings.roleRoutes[role].effort = nextRendered.effectiveValue;
        }
        const effBadge = nextRendered.effectiveValue ? `（推理强度：${EFFORT_CN[nextRendered.effectiveValue] || nextRendered.effectiveValue}）` : '';
        showToast(`已自动更新「${roleDisplayName(role)}」模型${effBadge}`);
      });

      effortSel.addEventListener('change', async () => {
        const nextEffort = effortSel.value;
        await apiFetch('/api/settings', {
          patch: {
            roleRoutes: {
              [role]: {
                target: modelSel.value,
                effort: nextEffort
              }
            }
          }
        });
        if (state.settings?.roleRoutes?.[role]) {
          state.settings.roleRoutes[role].effort = nextEffort;
        }
        showToast(`已将「${roleDisplayName(role)}」推理强度设为「${EFFORT_CN[nextEffort] || nextEffort}」`);
      });

      container.appendChild(row);
    }
  }

  function renderApprovalsBanner() {
    const box = document.getElementById('approvals-banner');
    if (!box) return;
    const pending = state?.pendingApprovals || [];
    if (!pending.length) {
      box.hidden = true;
      box.innerHTML = '';
      return;
    }
    box.hidden = false;
    box.innerHTML = pending
      .map(
        (a) => `
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <div>
            <strong>[高危操作待审批]</strong> <code>${escapeHtml(a.summary || a.toolName)}</code>
            <div class="route-desc">${escapeHtml(a.reason || '')} (Task: ${escapeHtml(a.taskId || '-')})</div>
          </div>
          <div class="actions">
            <button class="btn primary small" data-approve-id="${escapeHtml(a.id)}" data-approve-dec="allow">允许一次</button>
            <button class="btn danger small" data-approve-id="${escapeHtml(a.id)}" data-approve-dec="deny">拒绝拦截</button>
          </div>
        </div>
      `
      )
      .join('');

    box.querySelectorAll('[data-approve-id]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const approvalId = btn.getAttribute('data-approve-id');
        const decision = btn.getAttribute('data-approve-dec');
        await apiFetch('/api/approvals/resolve', { approvalId, decision });
        showToast(decision === 'allow' ? '已批准该次操作放行' : '已拒绝并拦截高危操作');
        await refresh();
      });
    });
  }

  function renderMixAndHealth() {
    const cbBlind = document.getElementById('cb-blind-review-mix');
    const cbSwarm = document.getElementById('cb-swarm-mix');
    const cbReviewWt = document.getElementById('cb-review-before-merge');
    if (cbBlind) cbBlind.checked = Boolean(state?.settings?.mixPolicy?.blindReviewMix);
    if (cbSwarm) cbSwarm.checked = Boolean(state?.settings?.mixPolicy?.swarmMix);
    if (cbReviewWt) cbReviewWt.checked = Boolean(state?.settings?.execution?.reviewBeforeMerge);

    const summaryEl = document.getElementById('health-ledger-summary');
    if (summaryEl) {
      const entries = Object.values(state?.modelHealth || {});
      const now = Date.now();
      const cooling = entries.filter((h) => Number(h.cooldownUntil) > now);
      const healthy = entries.filter((h) => h.status === 'ok' && (!h.cooldownUntil || Number(h.cooldownUntil) <= now));
      if (!entries.length) {
        summaryEl.textContent = '健康账本：暂无调用记录（运行中自动统计 EWMA 延迟并在 429/503 时冷却降级）';
      } else {
        const coolTxt = cooling.length
          ? ` · 冷却中: ${cooling.map((c) => `${c.target}(${Math.max(1, Math.round((c.cooldownUntil - now) / 1000))}s)`).join(', ')}`
          : ' · 当前无冷却模型';
        const sampleLatency = healthy
          .slice(0, 3)
          .map((h) => `${h.target.split('::')[1] || h.target}:${h.ewmaMs}ms`)
          .join(', ');
        summaryEl.textContent = `健康账本：已探测 ${entries.length} 个模型${sampleLatency ? ` (${sampleLatency})` : ''}${coolTxt}`;
      }
    }
  }

  function renderEcosystemBridge() {
    const summaryEl = document.getElementById('ecosystem-summary');
    const btnComp = document.getElementById('btn-toggle-companion');
    const gridEl = document.getElementById('external-agents-grid');
    if (!summaryEl || !gridEl) return;

    const extList = state?.inventory?.externalAgents || [];
    const installedCount = extList.filter((x) => x.installed).length;
    const modInstalled = Boolean(state?.powertoolsMod?.installed);
    const cdp = state?.cdpStatus;
    const cdpTxt = cdp?.reachable ? `CDP 端口 ${cdp.port} 已连接` : 'CDP 调试端口未开启 (右侧应急舱始终可用)';

    summaryEl.textContent = `已识别 ${installedCount}/${extList.length} 个本机 ACP Agent · Powertools 伴生桥接: ${modInstalled ? '已安装' : '未安装'} · ${cdpTxt}`;
    if (btnComp) {
      btnComp.textContent = modInstalled ? '卸载 Powertools 伴生桥接' : '安装 Powertools 伴生桥接';
    }

    gridEl.innerHTML = extList
      .map((ext) => {
        const statusDot = ext.installed ? '🟢' : '⚪';
        return `<span class="task-chip" title="${escapeHtml(ext.binaryPath || '未在 PATH 检测到')}">${statusDot} ${escapeHtml(ext.name)} (<code>@${escapeHtml(ext.id)}</code>)</span>`;
      })
      .join('');
  }

  function renderRuns() {
    const list = document.getElementById('runs-list');
    const runs = state.runs || [];
    if (!runs.length) {
      list.innerHTML = `<div class="meta-card">暂无协同 Run 记录。在 Antigravity 对话中下达复杂任务，大脑会自动通过 <code>fleet_run_dag</code> 拆解执行。</div>`;
      return;
    }
    list.innerHTML = runs.map((r) => `
      <div class="run-card">
        <div class="card-head">
          <strong>${escapeHtml(r.goal.slice(0, 72))}</strong>
          <span class="badge ${r.status === 'completed' ? 'ok' : r.status === 'failed' ? 'err' : 'standby'}">${escapeHtml(r.status)}</span>
        </div>
        <div class="route-desc">Run ID: ${escapeHtml(r.id)} · 目录: ${escapeHtml(r.cwd)}</div>
        <div style="margin-top:6px">
          ${(r.tasks || []).map((t) => {
            const slotTag = typeof t.meta?.sessionSlot === 'number'
              ? ` · 槽#${t.meta.sessionSlot}${t.meta.sessionReused ? '复用' : '新建'}`
              : '';
            const wtActive = t.worktreePath && (t.status === 'pending_review' || t.meta?.worktreeState === 'active' || t.meta?.worktreeState === 'conflict');
            const wtActions = wtActive
              ? ` <button class="btn ghost small" data-wt-diff="${escapeHtml(t.id)}">Diff</button>
                  <button class="btn primary small" data-wt-merge="${escapeHtml(t.id)}">三路合并</button>
                  <button class="btn danger small" data-wt-discard="${escapeHtml(t.id)}">丢弃</button>`
              : '';
            return `<span class="task-chip">${escapeHtml(t.id)} [${escapeHtml(roleDisplayName(t.role))}${escapeHtml(slotTag)}] → ${escapeHtml(t.status)}${wtActions}</span>`;
          }).join('')}
        </div>
      </div>
    `).join('');

    list.querySelectorAll('[data-wt-diff]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const taskId = btn.getAttribute('data-wt-diff');
        const res = await apiFetch('/api/worktree/diff', { taskId });
        const modal = document.getElementById('diff-preview-modal');
        if (!modal) return;
        modal.hidden = false;
        if (!res.ok) {
          modal.innerHTML = `<div class="route-desc">无法读取 Diff: ${escapeHtml(res.error || '')}</div>`;
          return;
        }
        modal.innerHTML = `
          <div class="card-head">
            <strong>Worktree Diff 预览 (${escapeHtml(taskId)})</strong>
            <div class="actions">
              <button class="btn primary small" id="btn-modal-merge">三路无痕合并 (apply --3way)</button>
              <button class="btn ghost small" id="btn-modal-close">关闭</button>
            </div>
          </div>
          <div class="route-desc">${escapeHtml(res.statText || '')}</div>
          <pre class="diff-code">${escapeHtml(res.diffPreview || '(无文件变更)')}</pre>
        `;
        document.getElementById('btn-modal-close')?.addEventListener('click', () => { modal.hidden = true; });
        document.getElementById('btn-modal-merge')?.addEventListener('click', async () => {
          const mRes = await apiFetch('/api/worktree/merge', { taskId, strategy: 'apply' });
          showToast(mRes.ok ? `已三路无痕合并 ${taskId}` : `合并冲突: ${mRes.error}`);
          if (mRes.ok) modal.hidden = true;
          await refresh();
        });
      });
    });

    list.querySelectorAll('[data-wt-merge]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const taskId = btn.getAttribute('data-wt-merge');
        const res = await apiFetch('/api/worktree/merge', { taskId, strategy: 'apply' });
        showToast(res.ok ? `已通过 git apply --3way 无痕合并 ${taskId}` : `合并失败: ${res.error}`);
        await refresh();
      });
    });

    list.querySelectorAll('[data-wt-discard]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const taskId = btn.getAttribute('data-wt-discard');
        await apiFetch('/api/worktree/discard', { taskId });
        showToast(`已丢弃并清理 ${taskId} 的临时 Worktree`);
        await refresh();
      });
    });
  }

  function renderMemory() {
    const m = state.memory || {};
    document.getElementById('memory-meta').innerHTML = `
      <div><strong>私有 Git 巢:</strong> <code>${m.nestDir || ''}</code></div>
      <div><strong>离线镜像缓存:</strong> <code>${m.cacheDir || ''}</code></div>
      <div class="route-desc" style="margin-top:4px">常驻层体积: ${m.residentBytes || 0} B · 布局校验: ${m.layout?.ok ? '通过' : '存在告警'} · 未读信箱: ${m.unreadCount || 0}</div>
    `;
  }

  function renderSlots() {
    const s = state.settings || {};
    const img = s.multimodalSlots?.image || {};
    const vid = s.multimodalSlots?.video || {};
    document.getElementById('slots-form').innerHTML = `
      <div class="card">
        <div class="route-title" style="margin-bottom:6px">外部生图 API 插槽 (Image Slot)</div>
        <div class="form-grid">
          <select id="img-mode">
            <option value="native" ${img.mode !== 'http' ? 'selected' : ''}>Antigravity 原生 image-generator (默认)</option>
            <option value="http" ${img.mode === 'http' ? 'selected' : ''}>外部 HTTP 生图 API</option>
          </select>
          <input id="img-url" type="text" placeholder="生图 API Endpoint" value="${img.endpoint || ''}" />
          <input id="img-key" type="password" placeholder="API Key" value="${img.apiKey || ''}" />
        </div>
      </div>
      <div class="card">
        <div class="route-title" style="margin-bottom:6px">外部视频 API 插槽 (Video Slot)</div>
        <div class="form-grid">
          <select id="vid-mode">
            <option value="native-ppt" ${vid.mode !== 'http' ? 'selected' : ''}>ppt-master 旁白视频流 (默认)</option>
            <option value="http" ${vid.mode === 'http' ? 'selected' : ''}>外部 HTTP 视频 API</option>
          </select>
          <input id="vid-url" type="text" placeholder="视频 API Endpoint" value="${vid.endpoint || ''}" />
          <input id="vid-key" type="password" placeholder="API Key" value="${vid.apiKey || ''}" />
        </div>
      </div>
    `;
  }

  function renderSessionPolicy() {
    const scope = state?.settings?.execution?.sessionScope || 'project';
    const sel = document.getElementById('session-scope-select');
    if (sel) sel.value = scope;
    const slots = state?.sessions || [];
    const busyCount = slots.filter((s) => s.status === 'busy').length;
    const meta = document.getElementById('session-pool-meta');
    if (meta) {
      meta.textContent = `已绑定 ${slots.length} 个持久会话槽位（运行中 ${busyCount}）· 并发超载时按需扩容`;
    }
  }

  function buildDirectTargetOptions() {
    const base = buildTargetOptions().filter(
      (o) =>
        !o.value.startsWith('agy::') &&
        !o.value.startsWith('agy_native::') &&
        !o.value.startsWith('multimodal_slot::')
    );
    const gweb = base.filter((o) => o.value.startsWith('gemini_web::'));
    const rest = base.filter((o) => !o.value.startsWith('gemini_web::'));
    return [...gweb, ...rest];
  }

  function renderDirectModelControls() {
    const modelSel = document.getElementById('direct-model-select');
    const effortSel = document.getElementById('direct-effort-select');
    if (!modelSel || !effortSel || !state) return;

    const opts = buildDirectTargetOptions();
    const prevModel = modelSel.value;
    const defaultExternal =
      opts.find((o) => o.value === state.settings?.roleRoutes?.backend?.target)?.value ||
      opts.find((o) => o.value === 'doubao::5101')?.value ||
      opts[0]?.value ||
      '';
    const chosenModel = opts.some((o) => o.value === prevModel) ? prevModel : defaultExternal;

    modelSel.innerHTML = opts
      .map((o) => `<option value="${escapeHtml(o.value)}" ${o.value === chosenModel ? 'selected' : ''}>${escapeHtml(o.label)}</option>`)
      .join('');

    const spec = getEffortSpecForTarget(chosenModel);
    const fallbackEff =
      chosenModel === state.settings?.roleRoutes?.backend?.target
        ? (state.settings?.roleRoutes?.backend?.effort || '')
        : '';
    const rendered = renderEffortOptions(spec, effortSel.value || fallbackEff);
    effortSel.innerHTML = rendered.html;
    effortSel.disabled = spec.disabled;
  }

  function renderDirectMessages(pendingPrompt = '') {
    const box = document.getElementById('direct-chat-box');
    if (!box) return;
    const msgs = directState?.messages || [];

    if (!msgs.length && !pendingPrompt) {
      box.innerHTML = `
        <div class="chat-empty">
          <strong>0 额度应急直连舱已就绪</strong><br />
          当 Antigravity 左侧配额耗尽时，可在此直接调用豆包（19 个模型）、DeepSeek 或已接入的第三方厂商 API。<br />
          系统会自动识别当前项目目录并继承左侧最近对话记录，同时复用同项目 <code>#0</code> 号子代理会话槽位（不另开新窗口）。
        </div>
      `;
      return;
    }

    const htmlParts = msgs.map((m) => {
      const isUser = m.role === 'user';
      const isErr = Boolean(m.meta?.error);
      const effCn = m.effort && EFFORT_CN[m.effort] ? ` · 强度:${EFFORT_CN[m.effort]}` : '';
      const slotText =
        typeof m.sessionSlot === 'number'
          ? ` · 槽#${m.sessionSlot}${m.sessionReused ? '复用' : '新建'}`
          : '';
      const durText = m.durationMs ? ` · ${(m.durationMs / 1000).toFixed(1)}s` : '';
      const headerLeft = isUser
        ? `<strong>你</strong>${m.meta?.transcriptInjected ? ' <span class="badge ok">已附加左侧上下文</span>' : ''}`
        : `<strong>${escapeHtml(m.modelName || m.target || '外部模型')}</strong><span>${escapeHtml(effCn + slotText + durText)}</span>`;
      const touched = Array.isArray(m.touchedFiles) && m.touchedFiles.length
        ? `<div class="touched-list">${m.touchedFiles.map((f) => `<span class="touched-pill">修改: ${escapeHtml(f)}</span>`).join('')}</div>`
        : '';

      return `
        <div class="msg-bubble ${isUser ? 'msg-user' : isErr ? 'msg-error' : 'msg-assistant'}">
          <div class="msg-meta">${headerLeft}</div>
          <pre class="msg-body">${escapeHtml(m.content)}</pre>
          ${touched}
        </div>
      `;
    });

    if (pendingPrompt) {
      htmlParts.push(`
        <div class="msg-bubble msg-user">
          <div class="msg-meta"><strong>你</strong></div>
          <pre class="msg-body">${escapeHtml(pendingPrompt)}</pre>
        </div>
        <div class="msg-bubble msg-pending">
          <div class="msg-meta"><strong>正在直连外部模型执行中...</strong><span>自动续接项目槽位</span></div>
          <pre class="msg-body">请稍候，执行结果将直接写入当前工作区与下方对话。</pre>
        </div>
      `);
    }

    box.innerHTML = htmlParts.join('');
    box.scrollTop = box.scrollHeight;
  }

  async function resolveHostWorkspaceUri() {
    if (activeWorkspaceUri) return activeWorkspaceUri;
    if (typeof window.sidecar?.getWorkspaceUris !== 'function') return '';
    try {
      const uris = await Promise.race([
        window.sidecar.getWorkspaceUris(),
        new Promise((r) => setTimeout(() => r([]), 450))
      ]);
      activeWorkspaceUri = Array.isArray(uris) && uris[0] ? uris[0] : '';
    } catch {
      // ignore outside host
    }
    return activeWorkspaceUri;
  }

  async function loadDirectState() {
    const workspaceUri = await resolveHostWorkspaceUri();
    const res = await apiFetch('/api/direct/state', {
      conversationId: window.sidecar?.conversationId || '',
      workspaceUri,
      cwd: directCwdTouched ? (document.getElementById('direct-cwd')?.value.trim() || '') : ''
    });
    if (res?.ok) {
      directState = res;
      renderDirectHeaderMeta();
      renderDirectMessages();
    }
  }

  function renderDirectHeaderMeta() {
    const ms = Number(directState?.handoff?.messageCount || 0);
    const metaText = document.getElementById('direct-thread-meta');
    const handoffBadge = document.getElementById('direct-handoff-status');
    const cwdInp = document.getElementById('direct-cwd');

    if (cwdInp && !directCwdTouched && directState?.cwd) {
      cwdInp.value = directState.cwd;
    }
    if (handoffBadge) {
      if (directState?.handoff?.found) {
        handoffBadge.className = 'badge ok';
        handoffBadge.textContent = `已捕获左侧上下文（${ms} 条对话记录）`;
      } else {
        handoffBadge.className = 'badge standby';
        handoffBadge.textContent = '未检测到左侧记录（将使用 L2 记忆）';
      }
    }
    if (metaText) {
      metaText.textContent = directState?.threadKey ? `线程: ${directState.threadKey}` : '就绪';
    }
  }

  async function refresh() {
    if (!presets.length) {
      const pr = await apiFetch('/api/providers/presets');
      presets = pr.presets || [];
    }
    state = await apiFetch('/api/overview');
    renderMasterSwitch();
    renderApprovalsBanner();
    renderProviders();
    renderGeminiWebPanel();
    renderMixAndHealth();
    renderSessionPolicy();
    renderPresetChips();
    renderCustomProvidersList();
    renderEcosystemBridge();
    renderRoutes();
    renderDirectModelControls();
    renderRuns();
    renderMemory();
    renderSlots();
    await loadDirectState();
  }

  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('btn-goto-import').addEventListener('click', () => switchTab('providers'));
  document.getElementById('btn-refresh').addEventListener('click', refresh);

  document.getElementById('session-scope-select').addEventListener('change', async (e) => {
    const scope = e.target.value || 'project';
    await apiFetch('/api/settings', {
      patch: {
        execution: {
          sessionScope: scope,
          reuseWorkerSessions: scope !== 'none'
        }
      }
    });
    const labels = {
      project: '同项目共用同一子代理会话',
      conversation: '同 Antigravity 对话共用同一子代理会话',
      none: '每次任务新建独立对话'
    };
    showToast(`会话策略已保存：${labels[scope] || scope}`);
    await refresh();
  });

  document.getElementById('btn-reset-sessions').addEventListener('click', async () => {
    await apiFetch('/api/sessions/reset', {});
    showToast('已重置子代理会话绑定池，下次任务将开启新会话');
    await refresh();
  });

  document.getElementById('btn-reset-health')?.addEventListener('click', async () => {
    await apiFetch('/api/health/reset', {});
    showToast('已清除全部模型冷却状态与历史错误计数');
    await refresh();
  });

  document.getElementById('cb-blind-review-mix')?.addEventListener('change', async (e) => {
    const blindReviewMix = Boolean(e.target.checked);
    await apiFetch('/api/settings', { patch: { mixPolicy: { blindReviewMix } } });
    showToast(blindReviewMix ? '已开启高风险/Review 多模型并发盲评' : '已关闭自动并发盲评');
    await refresh();
  });

  document.getElementById('cb-swarm-mix')?.addEventListener('change', async (e) => {
    const swarmMix = Boolean(e.target.checked);
    await apiFetch('/api/settings', { patch: { mixPolicy: { swarmMix } } });
    showToast(swarmMix ? '已开启 /swarm 蜂群混合外部军团模式' : '已关闭蜂群混合模式');
    await refresh();
  });

  document.getElementById('cb-review-before-merge')?.addEventListener('change', async (e) => {
    const reviewBeforeMerge = Boolean(e.target.checked);
    await apiFetch('/api/settings', { patch: { execution: { reviewBeforeMerge } } });
    showToast(reviewBeforeMerge ? '已开启 Worktree 先审 Diff 再三路合并模式' : '已恢复 Worktree 自动三路无痕合并');
    await refresh();
  });

  document.getElementById('btn-sync-powertools')?.addEventListener('click', async () => {
    const res = await apiFetch('/api/providers/sync-powertools', {});
    showToast(res.ok ? `已从 Powertools 同步 ${res.syncedCount} 个供应商` : `同步失败: ${res.error || ''}`);
    await refresh();
  });

  document.getElementById('btn-toggle-companion')?.addEventListener('click', async () => {
    const installed = Boolean(state?.powertoolsMod?.installed);
    const res = await apiFetch('/api/ecosystem/companion', { action: installed ? 'uninstall' : 'install' });
    showToast(
      res.ok
        ? installed
          ? '已卸载 Powertools 伴生桥接'
          : '已安装 agy-powertools-mods-fleet 伴生桥接！可在 Powertools 子智能体中选择 Fleet 模型'
        : `操作失败: ${res.error || ''}`
    );
    await refresh();
  });

  document.getElementById('btn-master-toggle').addEventListener('click', async () => {
    if (masterToggling || !state) return;
    masterToggling = true;
    try {
      const nextEnabled = state.settings?.enabled === false;
      await apiFetch('/api/settings', { patch: { enabled: nextEnabled } });
      showToast(nextEnabled ? '已启用 Fleet 自动协同编排' : '已关闭 Fleet 总开关，当前切换为原生模式');
      await refresh();
    } finally {
      masterToggling = false;
    }
  });

  document.getElementById('btn-toggle-key').addEventListener('click', () => {
    const inp = document.getElementById('p-api-key');
    const btn = document.getElementById('btn-toggle-key');
    if (inp.type === 'password') {
      inp.type = 'text';
      btn.textContent = '隐藏';
    } else {
      inp.type = 'password';
      btn.textContent = '显示';
    }
  });

  document.getElementById('btn-reset-provider-form').addEventListener('click', () => fillProviderForm({}));

  document.getElementById('btn-fetch-models').addEventListener('click', async () => {
    const box = document.getElementById('provider-probe-result');
    box.hidden = false;
    box.className = 'probe-result';
    box.textContent = '正在拉取模型列表...';
    const form = readProviderForm();
    const res = await apiFetch('/api/providers/fetch-models', { provider: form, id: form.id });
    if (res.ok && res.models?.length) {
      document.getElementById('p-models').value = res.models.join(', ');
      if (!document.getElementById('p-default-model').value.trim()) {
        document.getElementById('p-default-model').value = res.models[0];
      }
      box.className = 'probe-result ok';
      box.textContent = `成功拉取 ${res.models.length} 个模型`;
    } else {
      box.className = 'probe-result err';
      box.textContent = `拉取失败：${res.error || '未返回模型'}`;
    }
  });

  document.getElementById('btn-test-provider').addEventListener('click', async () => {
    const box = document.getElementById('provider-probe-result');
    box.hidden = false;
    box.className = 'probe-result';
    box.textContent = '正在测试连通性...';
    const form = readProviderForm();
    const res = await apiFetch('/api/providers/test', { provider: form, id: form.id });
    box.className = `probe-result ${res.ok ? 'ok' : 'err'}`;
    box.textContent = res.ok
      ? `连通成功！模型 ${res.model} · 延迟 ${res.latencyMs}ms · 回复: "${res.sample}"`
      : `连接失败：${res.error}`;
  });

  document.getElementById('btn-save-provider').addEventListener('click', async () => {
    const form = readProviderForm();
    if (!form.baseUrl || !form.id) {
      showToast('请填写厂商标识 ID 与 Base URL');
      return;
    }
    const res = await apiFetch('/api/providers/upsert', { provider: form });
    if (!res.ok) {
      showToast(`保存失败: ${res.error}`);
      return;
    }
    showToast(`已保存厂商 ${form.name || form.id}，现已在路由下拉和 @点名中生效`);
    await refresh();
  });

  document.getElementById('btn-import-providers').addEventListener('click', async () => {
    const rawText = document.getElementById('import-raw-text').value;
    const res = await apiFetch('/api/providers/import', { rawText });
    if (!res.ok) {
      showToast(`导入失败: ${res.error}`);
      return;
    }
    document.getElementById('import-raw-text').value = '';
    showToast(`成功导入 ${res.importedCount} 个厂商配置！`);
    await refresh();
  });

  document.getElementById('btn-save-routes').addEventListener('click', async () => {
    const patch = { roleRoutes: {} };
    document.querySelectorAll('[data-route-role]').forEach((sel) => {
      const role = sel.dataset.routeRole;
      const effSel = document.querySelector(`[data-route-effort="${role}"]`);
      patch.roleRoutes[role] = {
        target: sel.value,
        effort: effSel && !effSel.disabled ? effSel.value : ''
      };
    });
    await apiFetch('/api/settings', { patch });
    showToast('全部角色路由与推理强度已保存');
    await refresh();
  });

  document.getElementById('btn-save-slots').addEventListener('click', async () => {
    const patch = {
      multimodalSlots: {
        image: {
          mode: document.getElementById('img-mode').value,
          endpoint: document.getElementById('img-url').value.trim(),
          apiKey: document.getElementById('img-key').value.trim()
        },
        video: {
          mode: document.getElementById('vid-mode').value,
          endpoint: document.getElementById('vid-url').value.trim(),
          apiKey: document.getElementById('vid-key').value.trim()
        }
      }
    };
    await apiFetch('/api/settings', { patch });
    showToast('多模态插槽配置已保存');
    await refresh();
  });

  document.getElementById('btn-mem-sync').addEventListener('click', async () => {
    const res = await apiFetch('/api/memory/sync', { pullOnly: false });
    showToast(`记忆同步完成: ${res.mode}`);
    await refresh();
  });

  document.getElementById('btn-mem-search').addEventListener('click', async () => {
    const query = document.getElementById('mem-query').value.trim();
    const res = await apiFetch('/api/memory/search', { query });
    const box = document.getElementById('memory-results');
    box.innerHTML = (res.results || []).map((r) => `
      <div class="mem-item">
        <div class="card-head"><strong>${r.relPath}</strong><span class="hint">score: ${r.score}</span></div>
        <div class="route-desc">${r.description || ''}</div>
        <pre style="white-space:pre-wrap;font-size:11px;margin:6px 0 0">${r.excerpt.slice(0, 320)}</pre>
      </div>
    `).join('') || '<div class="meta-card">未检索到匹配记忆。</div>';
  });

  document.getElementById('direct-cwd').addEventListener('input', () => {
    directCwdTouched = true;
  });

  document.getElementById('direct-model-select').addEventListener('change', () => {
    const modelSel = document.getElementById('direct-model-select');
    const effortSel = document.getElementById('direct-effort-select');
    const spec = getEffortSpecForTarget(modelSel.value);
    const rendered = renderEffortOptions(spec, effortSel.value);
    effortSel.innerHTML = rendered.html;
    effortSel.disabled = spec.disabled;
  });

  async function sendDirectPrompt() {
    if (directSending) return;
    const input = document.getElementById('direct-input');
    const sendBtn = document.getElementById('btn-direct-send');
    const prompt = input.value.trim();
    if (!prompt) {
      showToast('请输入要发送的指令');
      return;
    }

    directSending = true;
    sendBtn.disabled = true;
    input.value = '';
    renderDirectMessages(prompt);

    try {
      const workspaceUri = await resolveHostWorkspaceUri();
      const target = document.getElementById('direct-model-select').value;
      const effortSel = document.getElementById('direct-effort-select');
      const effort = effortSel && !effortSel.disabled ? effortSel.value : '';
      const permission = document.getElementById('direct-perm-select').value || 'workspace-exec';
      const cwd = document.getElementById('direct-cwd').value.trim();
      const inheritTranscript = Boolean(document.getElementById('direct-inherit-cb').checked);

      const res = await apiFetch('/api/direct/send', {
        prompt,
        target,
        effort,
        cwd,
        workspaceUri,
        permission,
        conversationId: window.sidecar?.conversationId || '',
        inheritTranscript,
        forceResyncTranscript: forceResyncNext
      });

      forceResyncNext = false;
      if (Array.isArray(res?.messages)) {
        directState = {
          ...(directState || {}),
          threadKey: res.threadKey || directState?.threadKey || '',
          cwd: res.cwd || cwd || directState?.cwd || '',
          messages: res.messages
        };
      }
      renderDirectHeaderMeta();
      renderDirectMessages();
      if (!res?.ok) {
        showToast(`直连执行失败: ${res?.error || '未知错误'}`);
      } else {
        await refresh();
      }
    } finally {
      directSending = false;
      sendBtn.disabled = false;
    }
  }

  document.getElementById('btn-direct-send').addEventListener('click', sendDirectPrompt);
  document.getElementById('direct-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      sendDirectPrompt();
    }
  });

  document.getElementById('btn-direct-resync').addEventListener('click', async () => {
    forceResyncNext = true;
    await loadDirectState();
    showToast('已重读左侧上下文，下次发送将附带最新对话摘要');
  });

  document.getElementById('btn-direct-handoff').addEventListener('click', async () => {
    const cwd = document.getElementById('direct-cwd').value.trim() || directState?.cwd || '';
    const res = await apiFetch('/api/direct/handoff', {
      threadKey: directState?.threadKey || '',
      cwd,
      conversationId: window.sidecar?.conversationId || ''
    });
    if (!res?.ok) {
      showToast(res?.error || '沉淀失败');
      return;
    }
    showToast('已写入 L2 共享记忆巢并同步，左侧恢复额度后即可无缝衔接');
    await refresh();
  });

  document.getElementById('btn-direct-clear').addEventListener('click', async () => {
    if (!directState?.threadKey) return;
    await apiFetch('/api/direct/clear', { threadKey: directState.threadKey });
    directState.messages = [];
    renderDirectMessages();
    showToast('已清空当前直连对话记录');
  });

  if (typeof window.sidecar?.onWorkspaceChange === 'function') {
    window.sidecar.onWorkspaceChange((uris) => {
      activeWorkspaceUri = Array.isArray(uris) && uris[0] ? uris[0] : '';
      if (state) {
        loadDirectState().catch(() => {});
      }
    });
  }

  refresh().catch((err) => {
    document.getElementById('status-line').textContent = `初始化失败: ${err.message}`;
  });
})();
