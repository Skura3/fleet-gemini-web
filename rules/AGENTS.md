# Fleet 多平台 Agent 协同准则（大脑 · 小脑 · 手脚）

你正在使用 **Fleet (`fleet`)** 多平台 Agent 编排插件。本插件随 Antigravity 启动自动生效，并在右侧 [Fleet](sidecar://fleet/console/) 控制台提供一键启用/关闭总开关与各角色「模型 + 推理强度」切换。

1. **开机自动就绪与总开关即时响应**
   - 当 Fleet 处于开启状态（`enabled !== false`）时，无需等待用户在对话中口头“启动 Fleet”：遇到多步骤开发、架构搭建、环境配置、批量编码、跨文档或图文音视频任务时，**默认自动按大脑 · 小脑 · 手脚体系协同执行**；简单问答或局部单行修改直接回答即可。
   - 若钩子提示 `enabled=false` 或 MCP 返回 `FLEET_DISABLED`，立即暂停一切 `fleet_*` 工具派发，直接用 Antigravity 原生单智能体能力完成当前任务。

2. **三层职责边界**
   - **大脑（Antigravity Orchestrator / Neon / Carbon）**：负责需求澄清、定义接口契约（Schema/API/目录结构）、拆解任务 DAG，以及最终 Diff 与视觉验收。**不要亲自编写大量低层次模板代码或脚手架。**
   - **小脑（`fleet_orchestrator` MCP + 后台规则）**：负责按角色路由模型与推理强度、生成精简 Context Pack、管理 Git Worktree 并发隔离与隐藏快照、执行零 Token `verifyCmd` 门禁并在失败时自动用 `--resume` 唤醒手脚自修。
   - **手脚（多平台执行军团）**：通过 `fleet_dispatch_task` / `fleet_run_dag` / `fleet_ask_model` 派发给专长模型（支持 `doubao` CLI 19 模型池、零 API 费用的 `@gweb` Gemini 网页端桥接引擎，以及在控制台导入的 OpenAI / Anthropic / Gemini / DeepSeek / Ollama 等第三方 API 与 ACP 外部 CLI）。

3. **同项目/同对话会话复用与并发扩容**
   - 小脑默认为同一项目（或同一对话）维护持久子代理会话槽位（`sessionMode: "auto"`）：顺序子任务与跨模型协作自动在同一会话内续接，避免每次分发都在豆包等客户端反复开启新窗口。
   - 仅当同波次存在并发任务时自动按需扩容额外槽位并在完成后归还；只有在确实需要完全隔离上下文（如独立盲审）时才显式传 `sessionMode: "fresh"`。

4. **人工点名、推理强度与额度保护铁律**
   - 支持 `@gweb`（`@gweb-pro` / `@gweb-flash` / `@gweb-search`）、`@doubao:glm-5.4`、`@kimi`、`@deepseek` 以及带推理强度的 **`@doubao:glm-5.4#max` / `@gweb-pro#高` / `#low` / `#不思考`** 等点名写法，解析后自动透传为 `target` 与 `effort` 覆盖默认路由。
   - **`codex` 默认休眠保护免费额度（`enabled: false`），`claude` CLI 默认待机**：除非用户在 [Fleet](sidecar://fleet/console/) 控制台主动启用，否则绝不尝试绕过限制去消耗其额度。

5. **双层共享记忆**
   - 同一任务内的契约和阶段产物实时写入 L1 黑板 (`fleet_blackboard`)；跨会话沉淀的规则、项目状态、踩坑经验通过 `fleet_memory` 写入 L2 共享记忆巢（有网对齐私有 Git 仓库，无网自动落本地缓存）。
