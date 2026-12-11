# Fleet — Antigravity 多平台「大脑 · 小脑 · 手脚」智能体协同插件

> **零 `node_modules` 外部依赖 · 原生跨平台（Windows 10/11 · Ubuntu 22.04+ · macOS） · 零 API 费用 Gemini 网页端桥接 · 双层跨设备记忆巢**
>
> [English Documentation (README.en.md)](./README.en.md) · [Windows 安装指南](./WINDOWS_INSTALL_GUIDE.md) · [Ubuntu / Linux 安装指南](./UBUNTU_2204_UPDATE_GUIDE.md) · [安全与隐私架构](./SECURITY.md)

**Fleet (`fleet`)** 是专为 **Google Antigravity 2.0+** 打造的多平台 Agent 协同编排插件，提供**右侧原生控制台面板**、**MCP 编排引擎 (`fleet_orchestrator`)**、**独立命令行 (`fleet`)** 与 **0 额度应急直连舱**。

它的核心设计目标只有两个：**大幅节省 Antigravity 云端模型额度与 Token 消耗**，同时通过异构多模型分工与机械验证闭环提升复杂工程任务的交付质量。

---

## 核心架构与特性

```
┌───────────────────────────────────────────────────────────────────────────┐
│  大脑 Brain (Antigravity 主对话: Gemini / Claude Orchestrator)             │
│  职责：需求澄清 · 接口契约定义 · DAG 拆解 · 最终 Diff 与视觉验收             │
└───────────────────────────────────┬───────────────────────────────────────┘
                                    │ MCP (fleet_orchestrator)
┌───────────────────────────────────▼───────────────────────────────────────┐
│  小脑 Cerebellum (纯 Node.js 原生调度中枢 · SQLite WAL · Git Worktree)     │
│  职责：10 角色路由 + 推理强度控制 · 会话槽位复用 · verifyCmd 零 Token 自修  │
│        冷却健康降级 · 三路 Diff 审批门禁 · 密钥自动脱敏 · L1/L2 双层记忆    │
└───────┬───────────────────┬─────────────────────┬─────────────────────────┘
        │                   │                     │
┌───────▼────────┐ ┌────────▼──────────┐ ┌────────▼─────────────────────────┐
│ Gemini Web 桥接 │ │ 豆包 / ACP CLI 池 │ │ 四协议第三方 API 中心             │
│ (零 API 费用)   │ │ 豆包 19 模型 CLI  │ │ OpenAI / Anthropic / Gemini /    │
│ 独立浏览器 +    │ │ Claude / Codex /  │ │ DeepSeek / OpenRouter / 硅基流动 /│
│ 免构建 MV3 扩展 │ │ Gemini / Qwen CLI │ │ 火山方舟 / 智谱 / 百炼 / Ollama  │
└────────────────┘ └───────────────────┘ └──────────────────────────────────┘
```

### 八大亮点

1. **Gemini 网页端零 API 费用额度引擎 (`@gemini_web` / `@gweb`)**：
   - 纯 Node.js 内置 RFC 6455 WebSocket + Loopback HTTP 守护进程（`127.0.0.1:18766`），搭配**免构建 Manifest V3 浏览器扩展**与独立浏览器 Profile（自动优先识别 Edge / Chromium 以支持 `--load-extension` 自动挂载）。
   - 支持网页端 `Pro` / `Flash` / `Task` / `/web` 原生联网搜索与剪贴板识图，内置 **ReAct 结构化回执工具循环**（读写本地代码、执行验证命令、密钥自动脱敏）与超长会话**自动摘要换新窗 (`Auto-Handoff`)**。
   - **即使你没有安装任何第三方 CLI、也没有购买任何 API Key**，只要有 Google 账号即可零 API 费用驱动本地开发与代码审查。
2. **全平台 10 角色分工 + 7 档推理强度联动**：
   - 为 `brain`、`backend`、`scaffold`、`fast_edit`、`frontend_ui`、`long_doc`、`presentation`、`image_gen`、`video_gen`、`reviewer` 独立绑定模型与推理强度（`不思考 / 极低 / 低 / 中 / 高 / 极高 / 最高`）。
   - 支持对话内即时点名覆盖：`@gweb-pro#高`、`@doubao:glm-5.4#最高`、`@deepseek`、`@kimi`。
3. **CC-Switch 风格四协议 API 中心 & Powertools 互通**：
   - 原生支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages、Google Gemini `v1beta` 四大协议，内置 DeepSeek、硅基流动、火山方舟、智谱、百炼、Kimi、OpenRouter、Ollama 等预设，支持一键粘贴导入 CC-Switch JSON 或 `.env`。
4. **豆包 19 模型 CLI 池 & ACP 外部 Agent 适配**：
   - 若本机安装了豆包 CLI，自动识别 `GLM 5.4`、`Qwen 4 Max`、`DeepSeek V4 Pro/Flash`、`Kimi K3.1 Pro`、`MiniMax M4` 等 19 个模型；同时支持接入标准 ACP 协议 CLI Agent，并对 `codex` / `claude` CLI 提供**默认休眠额度保护锁**。
5. **Git Worktree 并发沙箱 + 零 Token `verifyCmd` 自修闭环**：
   - 并发任务自动在独立 Git Worktree 中隔离执行，支持合并前 3-way Diff 审查与打回重做；子任务完成后自动执行 `verifyCmd`（如单元测试/类型检查），失败时直接 `--resume` 原会话自修，不消耗主对话大脑 Token。
6. **异构多模型并发早停盲评 (`fleet_parallel_review`)**：
   - 一键向多个不同厂商模型并发发起独立上下文盲审（`sessionMode: "fresh"`），支持 `quorum` 法定人数早停。
7. **0 额度应急直连舱（右侧面板「直连对话」）**：
   - 当 Antigravity 主对话云端额度耗尽时，可在右侧 Fleet 面板一键继承左侧当前对话上下文与工作区目录，切换至 `Gemini Web`、豆包或任意第三方 API 继续改代码，并一键沉淀回记忆巢。
8. **L1 SQLite 黑板 + L2 跨设备双模记忆巢**：
   - 任务内契约与产物实时写入 L1 SQLite WAL 黑板；跨会话架构决策与踩坑经验写入 `~/Agent_collaboration/memory-nest`（支持绑定私有 Git 仓库在 Windows 与 Ubuntu/macOS 多机间双向自动同步，无网自动降级本地离线镜像）。

---

## 环境要求

| 组件 | 是否必需 | 说明 |
| :--- | :---: | :--- |
| **Antigravity IDE** | 必需 | Antigravity 2.0+（Windows 10/11、Ubuntu 22.04+/Linux 或 macOS） |
| **Node.js `>= 22.13.0`** | 必需 | 推荐 **Node 22 LTS** 或 **Node 24**（依赖内置 `node:sqlite`，零 `npm install`） |
| **Git** | 推荐 | 用于并发 Git Worktree 沙箱隔离与 L2 记忆巢多机同步 |
| **Edge / Chromium / Chrome** | 可选 | 用于启用 `@gweb` Gemini 网页端零 API 费用桥接（推荐 Edge 或 Chromium，支持自动挂载扩展） |
| **豆包 CLI / 第三方 API Key** | 可选 | 可按需启用豆包 CLI、配置 DeepSeek/OpenRouter/Ollama 等 API，或纯用 Gemini Web 免费运行 |
| **Python `>= 3.8` + LibreOffice** | 可选 | 仅在需要本地离线渲染 `.docx` / `.pdf` 图文报告时使用 |

---

## 快速安装

### 方式一：把提示词直接发给 Antigravity 自动安装（最省心）

将本仓库克隆或下载解压到任意目录后，打开你的 Antigravity，直接发送以下提示词：

- **Windows 10 / 11 用户**（详见 [WINDOWS_INSTALL_GUIDE.md](./WINDOWS_INSTALL_GUIDE.md)）：
  ```text
  请帮我安装并验证当前目录（或指定路径）下的 Fleet 多智能体协同插件：
  1. 将源码放到 "$env:USERPROFILE\Agent_collaboration\fleet"（确保目录下直接包含 plugin.json 和 install.ps1）。
  2. 确认使用 Node.js >= 22.13，在该目录执行：powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
  3. 运行全量测试验证：node --no-warnings --test "tests/*.test.mjs"
  4. 运行 node --no-warnings .\bin\fleet.mjs status 查看就绪渠道，并给我打开右侧面板的入口 [Fleet](sidecar://fleet/console/)。
  ```

- **Ubuntu 22.04+ / Linux / macOS 用户**（详见 [UBUNTU_2204_UPDATE_GUIDE.md](./UBUNTU_2204_UPDATE_GUIDE.md)）：
  ```text
  请帮我安装并验证 Fleet 多智能体协同插件：
  1. 将源码放到 "$HOME/Agent_collaboration/fleet"（确保目录下直接包含 plugin.json 和 install.sh）。
  2. 确认使用 Node.js >= 22.13（若通过 fnm/nvm 安装请优先选用 v22.13+ 或 v24），执行：chmod +x ./install.sh && bash ./install.sh
  3. 运行全量测试验证：node --no-warnings --test "tests/*.test.mjs"
  4. 运行 node --no-warnings ./bin/fleet.mjs status 查看就绪渠道，并给我打开右侧面板的入口 [Fleet](sidecar://fleet/console/)。
  ```

### 方式二：终端一键命令行安装

**Windows 10 / 11 (PowerShell)：**
```powershell
git clone https://github.com/Skura3/fleet-gemini-web.git "$env:USERPROFILE\Agent_collaboration\fleet"
cd "$env:USERPROFILE\Agent_collaboration\fleet"
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

**Ubuntu 22.04+ / Linux / macOS (Bash / Zsh)：**
```bash
git clone https://github.com/Skura3/fleet-gemini-web.git "$HOME/Agent_collaboration/fleet"
cd "$HOME/Agent_collaboration/fleet"
bash ./install.sh
```

> **提示**：安装脚本会自动将插件部署至 `~/.gemini/config/plugins/fleet`，并在 `~/.gemini/antigravity/plugin_data/fleet/` 初始化你的本地独立配置与 SQLite 黑板。首次安装后若右侧栏尚未显示 **Fleet** 图标，重启一次 Antigravity 客户端即可加载。

---

## 三种开箱即用流派（任选其一或自由混搭）

打开 Antigravity 右侧边栏 **Fleet** 控制台（或在对话中点击 `[Fleet](sidecar://fleet/console/)`）：

1. **零成本纯 Gemini 网页端流派（无需任何 CLI 与 API Key）**：
   - 在控制台「**Gemini 网页端额度引擎（零 API 费用）**」卡片点击 **「启动引擎 & 浏览器」**；
   - 在弹出的独立浏览器窗口中**手动登录一次你的 Google 账号**（登录态持久保存在本地独立 Profile 中）；
   - 点击 **「一键套用省 AGY 额度推荐路由」**：若本机未安装豆包 CLI，系统会自动将全部外部编码、复核、文档角色一键切换至 `Gemini Web Pro / Flash`！
2. **第三方 API / 本地 Ollama 混搭流派**：
   - 在控制台「**第三方 API 渠道中心**」点击预设芯片（如 `+ DeepSeek`、`+ 硅基流动`、`+ OpenRouter`、`+ Ollama`），填入 API Key（或粘贴 CC-Switch 配置）并保存，即可在角色路由表或对话 `@provider` 中直接调用。
3. **豆包 CLI + Gemini Web 黄金双引擎流派**：
   - 本机已安装并登录 `doubao` CLI 时，默认由 `GLM 5.4` / `Qwen 4 Max` / `DeepSeek V4.1 Flash` / `Kimi K3.1 Pro` 承担高并发编码与前端审美，点击 **「一键套用省 AGY 额度推荐路由」** 可将高消耗的长文档与独立代码复核交给零费用的网页端 `Gemini Pro`。

---

## 常用 CLI 命令

安装完成后，`~/.local/bin/fleet`（Windows 下同步生成 `%APPDATA%\npm\fleet.cmd`）可直接在终端调用：

```bash
# 查看所有模型渠道、角色路由表与记忆巢状态
fleet status

# 管理 Gemini 网页端零 API 费用桥接引擎
fleet gweb status
fleet gweb start          # 启动后台守护进程并拉起独立浏览器
fleet gweb hide           # 将独立浏览器隐藏至后台运行
fleet gweb show           # 重新唤出独立浏览器窗口
fleet gweb new-chat       # 开启全新网页对话窗口
fleet gweb stop           # 停止守护进程

# 命令行直接派发单任务或多模型并发盲评
fleet dispatch --role fast_edit --cwd . --prompt "为 utils 模块补充边界单元测试" --verify "npm test"
fleet review --cwd . --prompt "审查当前变更的并发与安全风险"

# 检索与同步 L2 共享记忆巢
fleet memory search "架构规范"
fleet memory sync
```

---

## 目录结构

```text
fleet/
├── plugin.json                 # Antigravity 插件清单
├── mcp_config.json             # MCP Server 入口模板（安装时自动绑定本机 Node >=22.13）
├── hooks.json                  # 会话生命周期钩子模板（SessionStart / PreInvocation / Stop）
├── install.ps1 / install.sh    # Windows 与 Linux/macOS 一键安装/热升级脚本
├── uninstall.ps1 / uninstall.sh# 安全卸载脚本（默认保留记忆巢与用户配置，--purge 彻底清理）
├── bin/                        # fleet CLI 与 Powertools 伴生适配器入口
├── extension/gemini-web/       # 免构建 Manifest V3 浏览器扩展（selectors.json 解耦热更新）
├── lib/                        # 小脑核心调度、RFC6455 WS、浏览器控制、Worktree、安全策略与适配器
├── rules/AGENTS.md             # 注入 Antigravity 大脑的三层协同准则
├── scripts/                    # MCP 服务端、生命周期钩子、守护进程与离线 Word/PDF 渲染器
├── sidecars/console/           # Antigravity 右侧原生可视化控制台前后端
├── skills/                     # fleet-orchestrator 与 fleet-multimodal 技能手册
└── tests/                      # 13 套跨平台自动化测试套件（140+ 用例）
```

---

## 隐私、安全与合规红线

- **代码与个人数据物理隔离**：所有 API Key、网页登录 Profile、随机桥接 Token 与 SQLite 黑板均只存储在用户本机 `~/.gemini/antigravity/plugin_data/fleet/` 下，绝不写入插件源码目录。
- **合规认证守则**：Gemini 网页端桥接**绝不**自动点击、填写或绕过 Google 登录、验证码（CAPTCHA）或人机校验；遇到未登录或验证挑战时立即暂停并提示用户在可见浏览器窗口手动完成。
- **额度保护锁**：`codex` 与 `claude` CLI 默认处于禁用休眠状态（`enabled: false`），除非用户在控制台主动开启，绝不静默消耗额度。

---

## 卸载插件

```powershell
# Windows（保留用户配置与记忆巢）
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1

# Linux / macOS（保留用户配置与记忆巢；如需连同 plugin_data 配置一并清除可加 --purge）
bash ./uninstall.sh
```

---

## 开源许可

本项目基于 [MIT License](./LICENSE) 开源。欢迎提交 Issue 与 Pull Request！
