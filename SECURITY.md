# Security Policy & Privacy Architecture

## Credential & Data Isolation

Fleet is designed so that **zero user secrets, browser cookies, or personal memories ever live inside the plugin source or installed plugin code directory**:

1. **Runtime State Directory (`~/.gemini/antigravity/plugin_data/fleet/`)**:
   - `settings.json`: Local provider routing and optional custom API keys.
   - `fleet.sqlite`: Local L1 SQLite WAL blackboard.
   - `gemini-web/secrets.json`: Randomly generated loopback WebSocket/HTTP token (`0600` permissions on POSIX).
   - `gemini-web/profiles/<profileId>/`: Dedicated isolated Chromium/Edge user profile for Gemini Web sessions.
   - `gemini-web/extension/bootstrap.js`: Auto-generated runtime handshake file outside the source tree.
2. **L2 Shared Memory Nest (`~/Agent_collaboration/memory-nest/`)**:
   - Stored outside the plugin repository with a built-in Git `pre-push` hook that blocks accidental pushes to known public template repositories.
   - Always bind your Memory Nest `origin` to a **Private** Git repository if enabling cloud sync.
3. **Loopback & Workspace Boundaries**:
   - The Gemini Web Bridge binds strictly to `127.0.0.1` (loopback), validates `Host` and `Origin` headers against cross-site WebSocket hijacking (CSWSH) and localhost CSRF, and automatically redacts API keys/Bearer tokens (`redactSecrets`) from all ReAct tool outputs before forwarding receipts to Gemini Web.
   - Workspace file tools enforce lexical & realpath boundary checks (`security-policy.mjs`) and block destructive shell commands unless explicitly approved.
4. **Authentication & Anti-Bot Compliance**:
   - Fleet **never** automates Google sign-in, credentials entry, CAPTCHA solving, or anti-bot challenge bypasses. When a session requires authentication or human verification, the bridge immediately halts with `authRequired: true` so the user completes sign-in manually in the visible browser window.

## Reporting a Vulnerability

Please report security issues privately via **GitHub Security Advisories** ("Report a vulnerability" in the repository's **Security** tab) rather than opening a public issue. Include reproduction steps, affected OS/Node version, and impact assessment.
