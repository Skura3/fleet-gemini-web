---
name: fleet-multimodal
description: >-
  Use when creating images, videos, PowerPoint decks (PPTX), Word (.docx),
  PDF reports, or aesthetic frontend/web UIs through Fleet's multimodal and
  document routing pipeline.
---

# Fleet 多模态、审美前端与办公文档协同手册

针对生图、视频、PPT、Word/PDF 创作以及高审美网页设计，按照以下组合链路协同执行：

## 1. 网页与前端视觉美化 (`frontend_ui` + `browser`)
- 先用 `fleet_dispatch_task({ role: "frontend_ui", ... })` 由审美专精模型（默认 `Kimi K3.1 Pro`，也可在控制台切换或结合 Antigravity 内置 `Claude Sonnet 5.5` / `Gemini 4 Neon`）实现组件与 CSS；
- 页面启动后，大脑直接调用 Antigravity 内置 `browser` 子智能体打开本地地址做真实视觉走查与交互验收。

## 2. 生图与视频创作 (`image_gen` / `video_gen`)
- 先调用 `fleet_render_doc({ action: "multimodal_slot", slotKind: "image" | "video" })` 检查用户是否已在控制台配置外部生图/视频 HTTP API 插槽：
  - 若已配置 `http` 插槽，小脑直接请求外部插槽生成；
  - 若为默认的 `native` 模式：生图直接委派给 Antigravity 内置 `image-generator` 子智能体生成本地 PNG/JPG；视频演示则走 `ppt-master` 旁白自运行视频工作流。

## 3. PPT 演示文稿创作 (`presentation` + `ppt-master`)
- 先用 `fleet_dispatch_task({ role: "long_doc" | "presentation", ... })` 产出结构化大纲与每页视觉脚本；
- 如有配图需求先调 `image-generator` 生成配图；
- 随后严格加载并遵循本机已安装的 `ppt-master` 技能流程生成可编辑 `.pptx`。

## 4. Word (`.docx`) 与 `.pdf` 精美排版报告
- 先由 `long_doc` 角色（默认 `Kimi K3.1 Pro`）撰写结构化 Markdown（支持 1~4 级标题、表格、callout 引用块、代码块和 `![caption](path/to/img.png)` 本地插图）；
- 然后调用 `fleet_render_doc({ action: "render_doc", markdown: ..., outDocx: ".../report.docx", outPdf: ".../report.pdf", title: "...", subtitle: "...", baseDir: "..." })`，由小脑本地 OOXML 引擎 + LibreOffice 直接输出排版精美的 `.docx` 与 `.pdf`。
