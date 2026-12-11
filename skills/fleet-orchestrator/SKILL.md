---
name: fleet-orchestrator
description: >-
  Use when orchestrating multi-step coding, environment setup, refactoring, or
  cross-model collaboration in Antigravity via Fleet's Brain-Cerebellum-Limbs
  architecture (fleet_dispatch_task, fleet_run_dag, fleet_blackboard, fleet_memory).
---

# Fleet 多平台大脑-小脑-手脚协同编排手册

## 1. 什么时候调用 Fleet 而不是单打独斗
- 涉及 **多模块并行开发、项目脚手架搭建、批量测试补全、跨文件重构、需要独立交叉审查** 的任务；
- 用户明确要求调用外部平台（如豆包 CLI 下的 `GLM 5.4`、`Qwen 4 Max`、`Kimi K3.1 Pro`、`DeepSeek V4 Pro/Flash`）或使用了 `@<model>` 点名语法；
- 需要查阅或沉淀跨会话、跨工具的长期项目记忆。

## 2. 大脑标准作业流程 (SOP)

1. **检查舰队与记忆**：
   - 先确认上下文需求：需要历史背景时调 `fleet_memory({ action: "search", query: "..." })` 按需检索，不要一次性加载全部记忆。
   - 不确定当前模型开关或路由表时调 `fleet_status`。
2. **先定契约再派单**：
   - 在调用 `fleet_run_dag` 前，由大脑把接口定义、文件归属、数据结构、验收标准写进 `contract` 参数（小脑会自动写入 L1 SQLite 黑板并注入给所有手脚，避免各改各的导致接口对不上）。
3. **按专长选 Role 并必带 `verifyCmd`**：
   - `scaffold`（默认 Qwen 4 Max）：初始化目录、环境搭建、基础 CRUD 模块。
   - `backend`（默认 GLM 5.4）：核心业务逻辑、并发控制、数据层与算法。
   - `fast_edit`（默认 DeepSeek V4.1 Flash）：低成本快速配置、单元测试生成、小修小补。
   - `frontend_ui`（默认 Kimi K3.1 Pro）：界面结构、样式美化与交互实现。
   - `reviewer`（默认 DeepSeek V4 Pro）：独立交叉评审 diff 与安全隐患。
   - **关键技巧**：尽量为每个编码任务附带确定性的机械验证命令 `verifyCmd`（如 `node --test ...` 或 `npm run typecheck`）。手脚写完后小脑会自动跑一遍，若报错会自动用同一个 `sessionId` (`--resume`) 让手脚自己修好，再汇报给大脑！
4. **终审与记忆沉淀**：
   - 全部任务完成后，大脑检视最终变更与 `fleet_run_inspect` 结果，并在确认无误后调 `fleet_memory({ action: "write", scope: "project", ... })` 沉淀本次架构决策与踩坑经验。
