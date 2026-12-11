#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

resolve_node_bin() {
  local fnm_root="${FNM_DIR:-$HOME/.local/share/fnm}"
  local nvm_root="${NVM_DIR:-$HOME/.nvm}"
  local volta_root="${VOLTA_HOME:-$HOME/.volta}"
  local cand dir
  local candidates=()

  # Explicit override first, then fnm aliases, then installed versions newest-first,
  # then nvm/volta/mise/asdf, and only then system dirs and PATH. This keeps Ubuntu
  # 22.04's apt node (v12/v18) from shadowing an installed Node 22/24.
  candidates+=("${FLEET_BIN_NODE:-}")
  candidates+=("${fnm_root}/aliases/default/bin/node")
  candidates+=("$HOME/.fnm/aliases/default/bin/node")

  for dir in "$fnm_root" "$HOME/.fnm"; do
    while IFS= read -r cand; do
      [ -n "$cand" ] && candidates+=("$cand")
    done < <(ls -d "$dir"/node-versions/*/installation/bin/node 2>/dev/null | sort -Vr || true)
  done

  while IFS= read -r cand; do
    [ -n "$cand" ] && candidates+=("$cand")
  done < <(ls -d "${nvm_root}"/versions/node/*/bin/node 2>/dev/null | sort -Vr || true)

  candidates+=("${volta_root}/bin/node")
  candidates+=("$HOME/.local/share/mise/shims/node")
  candidates+=("$HOME/.asdf/shims/node")
  candidates+=("/usr/local/bin/node")
  candidates+=("/snap/bin/node")
  candidates+=("$(command -v node 2>/dev/null || true)")

  for cand in "${candidates[@]}"; do
    if [ -n "$cand" ] && [ -x "$cand" ]; then
      if "$cand" -e 'const [M,m]=process.versions.node.split(".").map(Number);process.exit(M>22||(M===22&&m>=13)?0:1)' 2>/dev/null; then
        realpath "$cand" 2>/dev/null || printf '%s' "$cand"
        return 0
      fi
    fi
  done
  return 1
}

NODE_BIN="$(resolve_node_bin || true)"
if [ -z "$NODE_BIN" ]; then
  echo "ERROR: node >= 22.13 is required but not found." >&2
  echo "Ubuntu 22.04 apt ships Node 12/18, which is too old for node:sqlite." >&2
  echo "Install a modern Node with either:" >&2
  echo "  fnm install 22 && fnm default 22" >&2
  echo "  nvm install 22 && nvm alias default 22" >&2
  echo "or point FLEET_BIN_NODE at an existing Node >= 22.13 binary." >&2
  exit 1
fi

# Best-effort exec bits so a git checkout / zip extraction on Linux stays runnable.
chmod +x "${SRC_DIR}/install.sh" "${SRC_DIR}/uninstall.sh" 2>/dev/null || true
chmod +x "${SRC_DIR}"/bin/*.mjs "${SRC_DIR}"/scripts/*.mjs "${SRC_DIR}"/scripts/*.py 2>/dev/null || true

exec "${NODE_BIN}" --no-warnings "${SRC_DIR}/scripts/install.mjs" "$@"
