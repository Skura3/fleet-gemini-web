# Contributing to Fleet

Thanks for contributing to **Fleet**!

## Development Requirements

- **Node.js `>= 22.13.0`** (Node 22 LTS or Node 24 recommended; required for built-in `node:sqlite`).
- **Zero `node_modules` runtime dependency rule**: All core runtime modules (`lib/`, `bin/`, `scripts/`, `sidecars/`, `extension/`) must use pure Node.js built-ins and buildless browser APIs so users can install Fleet offline or across restricted environments without `npm install`.
- **Pure Unix `LF (\n)` line endings**: Keep all `.mjs`, `.js`, `.sh`, `.py`, `.json`, and `.md` files in `LF` so shebang execution works seamlessly on Linux, macOS, WSL, and Windows.

## Local Installation & Testing

```bash
# Run the full 13-suite cross-platform automated test matrix
node --no-warnings --test "tests/*.test.mjs"

# Install into local Antigravity (Linux / macOS)
bash ./install.sh

# Install into local Antigravity (Windows PowerShell)
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

## Pre-PR Checklist

1. Ensure `node --no-warnings --test "tests/*.test.mjs"` passes 100%.
2. Never commit personal paths, API keys, `settings.json`, `secrets.json`, or browser profile data.
3. Keep disabled-by-default quota locks (`codex`, `claude`) and Google sign-in/CAPTCHA compliance guardrails intact.
