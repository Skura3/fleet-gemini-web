# Fleet — Brain · Cerebellum · Limbs Orchestration for Antigravity

> Cross-platform multi-agent orchestration, a Gemini Web bridge that requires no paid API key, and shared project memory.
>
> **Zero external npm dependencies · Windows 10/11 · Ubuntu 22.04+ / Linux · macOS · MIT**

Fleet is a multi-agent orchestration plugin for **Google Antigravity 2.0+**. It combines a native side-panel console, the `fleet_orchestrator` MCP server, and the standalone `fleet` CLI.

Its goal is practical: reduce consumption of Antigravity cloud model quota while improving complex engineering work through heterogeneous model routing, isolated execution, independent review, and mechanical verification.

[中文文档](./README.md) · [Windows installation guide](./WINDOWS_INSTALL_GUIDE.md) · [Ubuntu / Linux guide](./UBUNTU_2204_UPDATE_GUIDE.md) · [Security and privacy](./SECURITY.md) · [Changelog](./CHANGELOG.md)

## Overview and Architecture

The **Brain** plans and accepts work. The **Cerebellum** routes tasks, enforces gates, and maintains memory. The **Limbs** execute through Gemini Web, local CLIs, ACP agents, or API providers.

```text
┌──────────────────────────────────────────────────────────────────────┐
│ Brain — Antigravity conversation (Gemini / Claude orchestrator)      │
│ Clarify requirements · define contracts · split DAG · accept results │
└──────────────────────────────────┬───────────────────────────────────┘
                                   │ MCP: fleet_orchestrator
┌──────────────────────────────────▼───────────────────────────────────┐
│ Cerebellum — pure Node.js scheduler, SQLite WAL, Git Worktree       │
│ 10 role routes · effort control · session slots · health cooldowns  │
│ verifyCmd self-repair · 3-way review · redaction · L1/L2 memory     │
└───────────────┬───────────────────┬───────────────────┬─────────────┘
                │                   │                   │
┌───────────────▼──────────────┐ ┌──▼───────────────┐ ┌─▼──────────────┐
│ Gemini Web bridge            │ │ CLI / ACP pool   │ │ Custom API hub │
│ Loopback HTTP + RFC 6455 WS  │ │ Doubao 19 models │ │ OpenAI         │
│ Buildless MV3 extension      │ │ ACP agents       │ │ Anthropic      │
│ ReAct local tool loop        │ │ Quota locks      │ │ Gemini/Ollama  │
└──────────────────────────────┘ └──────────────────┘ └────────────────┘
```

## Key Highlights

1. **Gemini Web MV3 bridge without paid API billing — `@gweb` / `@gemini_web`**
   - A pure-Node.js loopback daemon at `127.0.0.1:18766`, using built-in HTTP and RFC 6455 WebSocket support, works with a buildless Manifest V3 extension and a dedicated browser profile.
   - Gemini Web Pro, Flash, Task, and `/web` modes support a **ReAct local tool loop**: read and edit workspace files, run permitted verification commands, and return compact structured receipts with secret redaction.
   - **Auto-Handoff** summarizes long web sessions and continues in a fresh chat. No third-party CLI or API key is required; a manually signed-in Google account is enough. Normal web-service terms and limits still apply.

2. **Ten role routes with seven reasoning-effort tiers**
   - Route `brain`, `backend`, `scaffold`, `fast_edit`, `frontend_ui`, `long_doc`, `presentation`, `image_gen`, `video_gen`, and `reviewer` independently.
   - Choose `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` effort. Override a route inline, for example `@gweb-pro#high` or `@doubao:glm-5.4#max`.

3. **Four-family custom API hub**
   - Configure OpenAI Chat Completions or Responses, Anthropic Messages, Google Gemini `v1beta`, and Ollama-compatible local endpoints without adding SDK dependencies.
   - Presets cover common hosted and local providers. CC-Switch JSON and `.env` imports simplify migration; Powertools sharing exposes configured providers to companion workflows.

4. **Optional Doubao 19-model CLI pool and ACP external agents**
   - When Doubao CLI is installed, Fleet discovers its available model pool and uses it for parallel implementation and review.
   - Standard ACP-compatible coding agents can join the same routing layer. Codex and Claude integrations ship with **quota-protection locks** and remain disabled until explicitly enabled.

5. **Git Worktree isolation with mechanical self-repair**
   - Parallel tasks can execute in separate worktrees. A three-way diff review (`reviewBeforeMerge`) gates merging and allows changes to be sent back for revision.
   - After a subtask, `verifyCmd` runs tests or type checks directly. On failure, Fleet resumes the same worker session for repair instead of spending Brain tokens on routine debugging.

6. **Parallel blind review with quorum early stop**
   - `fleet_parallel_review` sends independent, fresh-context reviews to heterogeneous models and can finish as soon as the configured quorum is reached.

7. **Zero-quota Direct Emergency Cockpit**
   - When the main Antigravity conversation is unavailable or out of quota, the Fleet console can carry its context and workspace into Gemini Web, Doubao, or a configured API provider, then save the outcome back to project memory.

8. **L1 SQLite blackboard + L2 dual-mode Git Memory Nest**
   - L1 stores live contracts, status, and artifacts in a local SQLite WAL blackboard.
   - L2 preserves reusable decisions and lessons outside the source tree, with private-Git synchronization across machines and an offline local mode when the network is unavailable.

## Prerequisites

| Component | Required? | Notes |
| --- | :---: | --- |
| **Antigravity 2.0+** | Yes | Windows 10/11, Ubuntu 22.04+/Linux, or macOS |
| **Node.js >= 22.13.0** | Yes | Node 22 LTS or Node 24 recommended; built-in `node:sqlite` means no `npm install` |
| **Git** | Recommended | Worktree isolation and Memory Nest synchronization |
| **Edge, Chromium, or Chrome** | Optional | Required only for `@gweb`; Edge or Chromium is recommended for automatic extension loading |
| **Doubao CLI / provider API keys** | Optional | Add only the providers you want; pure Gemini Web mode needs neither |
| **Python >= 3.8 + LibreOffice** | Optional | Only for local offline DOCX/PDF rendering |

## Quick Start

### Windows 10/11

```powershell
git clone https://github.com/Skura3/fleet-gemini-web.git "$env:USERPROFILE\Agent_collaboration\fleet"
Set-Location "$env:USERPROFILE\Agent_collaboration\fleet"
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1

node --no-warnings --test "tests/*.test.mjs"
node --no-warnings .\bin\fleet.mjs status
```

### Ubuntu 22.04+ / Linux / macOS

```bash
git clone https://github.com/Skura3/fleet-gemini-web.git "$HOME/Agent_collaboration/fleet"
cd "$HOME/Agent_collaboration/fleet"
bash ./install.sh

node --no-warnings --test "tests/*.test.mjs"
node --no-warnings ./bin/fleet.mjs status
```

On Ubuntu, the installer probes fnm, nvm, Volta, Mise, asdf, and common system locations, and verifies that the selected runtime is Node 22.13 or newer. If an older distribution package is the only Node runtime found, install a current release with `fnm install 22` or `nvm install 22` first.

The installer deploys the plugin under `~/.gemini/config/plugins/fleet` and initializes local runtime state under `~/.gemini/antigravity/plugin_data/fleet`. Restart Antigravity once if the Fleet icon does not appear in the right sidebar.

### Prompt-driven installation in Antigravity

Clone or extract this repository, open its directory in Antigravity, and send:

```text
Install and verify the Fleet plugin from this checkout:
1. Detect the operating system and run install.ps1 on Windows or install.sh on Linux/macOS.
2. Verify that the selected Node.js runtime is >= 22.13.
3. Run: node --no-warnings --test "tests/*.test.mjs"
4. Run: node --no-warnings ./bin/fleet.mjs status
5. Show the Fleet right-side console entry point and summarize any missing optional prerequisites.
Do not modify files outside the installation and runtime directories.
```

## Three Out-of-the-Box Workflows

Open the **Fleet** console in the Antigravity right sidebar.

### 1. Pure Gemini Web — no CLI or API key

1. Open the **Gemini Web** card and choose **Start engine & browser**.
2. Sign in to Google manually in the dedicated visible browser window. The session remains in its local, isolated browser profile.
3. Apply the recommended quota-saving route preset. If Doubao CLI is absent, external coding, review, and document roles route to Gemini Web Pro or Flash automatically.
4. Address a task with `@gweb`, or let the role route select it. Local actions return through the structured ReAct receipt loop.

### 2. Custom API or local Ollama

1. Open the custom provider hub and add a preset such as DeepSeek, OpenRouter, or Ollama.
2. Enter the endpoint and API key when required, or import an existing CC-Switch / `.env` configuration.
3. Save, then assign the provider to a role or invoke it inline with `@provider`.

Ollama and other local endpoints need no hosted API key when the local service itself does not require one.

### 3. Hybrid CLI + Gemini Web

1. Install and sign in to Doubao CLI, then let Fleet discover its model pool.
2. Use CLI models for high-throughput implementation and frontend work.
3. Apply the recommended route preset to assign long-document generation and independent review to Gemini Web, reducing consumption of Antigravity conversation quota.

## CLI Quick Reference

After installation, the `fleet` launcher is available on the user path where supported. You can always substitute `node --no-warnings ./bin/fleet.mjs` for `fleet` from the repository.

```bash
# Providers, role routes, and memory status
fleet status

# Gemini Web bridge and dedicated browser
fleet gweb status
fleet gweb start
fleet gweb hide
fleet gweb show
fleet gweb new-chat
fleet gweb stop

# Dispatch work and request independent review
fleet dispatch --role fast_edit --cwd . --prompt "Add boundary tests for utils" --verify "npm test"
fleet review --cwd . --prompt "Review current changes for concurrency and security risks"

# Search and synchronize shared project memory
fleet memory search "architecture conventions"
fleet memory sync

# Run the cross-platform test suite
npm test
```

## Security and Compliance Guardrails

- **Secrets stay outside the source tree.** API keys, bridge tokens, browser profiles, and SQLite state live under the local runtime data directory, not in the plugin repository.
- **Loopback by default.** The Gemini Web bridge binds to `127.0.0.1`, requires a random local token, and validates request provenance to reduce cross-site WebSocket hijacking and localhost CSRF risk.
- **Workspace boundaries are enforced.** File tools apply lexical and realpath checks. Sensitive paths and destructive commands are denied or require approval according to the active permission profile.
- **Receipts are redacted.** Known API keys, bearer tokens, and secret-like values are removed before local tool output is forwarded to Gemini Web.
- **Authentication is never bypassed.** Fleet does not automate Google sign-in, enter credentials, solve CAPTCHAs, or evade anti-bot controls. An authentication challenge stops the turn with `authRequired` so you can complete it manually.
- **Quota protection is opt-in.** Codex and Claude integrations are disabled by default and never silently consume their quota.
- **Keep synchronized memory private.** If Memory Nest cloud sync is enabled, use a private Git remote. A pre-push guard helps prevent accidental pushes to public template repositories.

See [SECURITY.md](./SECURITY.md) for the storage layout and vulnerability-reporting process.

## Uninstall

Uninstalling preserves settings and project memory by default. Use `--purge` only when you also intend to remove Fleet runtime data.

```powershell
# Windows
powershell -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1
```

```bash
# Linux / macOS
bash ./uninstall.sh
```

## License

Fleet is released under the [MIT License](./LICENSE). Issues and pull requests are welcome.
