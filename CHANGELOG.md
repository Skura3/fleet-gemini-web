# Changelog

All notable changes to Fleet are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.0] - 2026-12-10

### Added

- **Pure-Node.js Gemini Web Bridge daemon** on `127.0.0.1:18766`, combining loopback HTTP endpoints with an RFC 6455 WebSocket implementation built entirely on Node.js standard-library modules.
- **Buildless Manifest V3 browser extension** for Gemini Web, with DOM selectors decoupled into a hot-updatable `selectors.json` so UI changes do not require rebuilding the extension.
- **Dedicated browser profile launcher and visibility controller**, including isolated session storage and start, show, hide, and stop controls from the Fleet console.
- **ReAct workspace tool loop with structured local-execution receipts.** Gemini Web can request file reads, writes, edits, and permitted verification commands; compact receipts preserve status, exit codes, commands, touched files, and bounded diffs.
- **Secret redaction for ReAct receipts**, preventing configured provider keys, bearer tokens, and secret-like values from being forwarded in local tool output.
- **Auto-Handoff context rollover** for long Gemini Web sessions: summarize the existing conversation and continue in a fresh chat before context growth degrades reliability.
- **Gemini Web panel and smart route preset in the Console UI.** The recommended preset adapts to local capabilities, routing work to Gemini Web when Doubao CLI is absent and balancing CLI and web roles when it is available.
- **Open-source cross-platform CI and packaging**, covering Windows, Ubuntu/Linux, and macOS installation and test workflows.

### Changed

- Gemini Web is available as a first-class role-routing target through `@gweb` / `@gemini_web`, including Pro, Flash, Task, and `/web` modes.
- Bridge state, extension handshakes, and browser profiles remain under the runtime data directory rather than the plugin source tree.

### Security

- The bridge remains loopback-only with token authentication and request-provenance checks.
- Google authentication and human-verification challenges still require manual completion in a visible browser window; no sign-in, CAPTCHA, or anti-bot bypass is automated.

## [1.1.0]

### Added

- **P0 — L0 dynamic health ledger and cooldown fallback:** per-target latency EWMA, consecutive-error tracking, provider-directed cooldown parsing, transient-error classification, and healthy fallback selection with family-aware prioritization.
- **P1 — Workspace security policy:** lexical and realpath boundary enforcement, sensitive-path detection, permission-tiered command checks, command auditing, and secret redaction.
- **P1 — Three-way Git Worktree review:** isolated parallel task execution, merge-gated `reviewBeforeMerge` diffs, and rejection/rework flows before changes reach the primary workspace.
- **P2 — Quorum blind review:** parallel independent reviews using fresh model contexts, with early termination once the configured quorum has completed.
- **P3 — ACP external CLI adapter:** preset discovery, binary probing, lightweight JSON-RPC 2.0 over NDJSON stdio, session resume/load/new fallback, streamed updates, and policy-aware permission requests.
- **Powertools provider sharing and companion mod:** reusable provider configuration, companion installation, and an adapter bridge for external agents and supported model pools.
- **Native web search and fetch tools** for agents whose active permission profile allows web access.
- **Ubuntu 22.04 multi-version Node discovery**, including fnm, nvm, Volta, Mise, asdf, common global package-manager directories, and system paths, with an explicit Node >= 22.13 runtime check.

### Changed

- Local-tool results are rendered as size-bounded structured receipts with gradient truncation, preserving actionable metadata while reducing unnecessary token use.
- Installation now persists newly introduced settings defaults while retaining existing user values during in-place upgrades.
- Console sidecar configuration receives a build stamp so updated sidecars can be hot-reloaded.

### Security

- Destructive commands, credential directories, workspace escapes, and other sensitive operations follow the active permission profile instead of being implicitly allowed.
- External ACP permission requests are evaluated locally before an allow or reject outcome is returned.

## [1.0.0]

### Added

- **Initial Brain–Cerebellum–Limbs multi-agent orchestrator** for Antigravity, with contract-driven task decomposition, role-based execution, and centralized acceptance.
- **Ten-role routing with reasoning-effort control**, covering planning, backend, scaffolding, fast edits, frontend/UI, long documents, presentations, image generation, video generation, and review.
- **Session slot pooling** for reusable provider sessions and lower orchestration overhead.
- **Four-protocol custom API hub** for OpenAI Chat Completions, OpenAI Responses, Anthropic Messages, and Google Gemini, plus hosted-provider and local Ollama presets.
- **Zero-quota Direct Cockpit** for continuing work through Gemini Web, local CLIs, or configured API providers when the primary Antigravity conversation is unavailable.
- **L1 SQLite WAL blackboard** for task-local contracts, progress, and artifacts.
- **L2 dual-mode Git Memory Nest** for cross-session and cross-machine project knowledge, with private-remote synchronization and offline local operation.
- **OOXML/PDF document renderer** for local document and report generation, with optional Python and LibreOffice integration.
- Native Antigravity console sidecar, `fleet_orchestrator` MCP entry point, lifecycle hooks, and the standalone `fleet` CLI.
- Cross-platform Windows and POSIX install/uninstall scripts and an automated Node.js test suite.
