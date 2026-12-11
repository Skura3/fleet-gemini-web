#!/usr/bin/env bash
set -euo pipefail

SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

resolve_node_bin() {
  local fnm_root="${FNM_DIR:-$HOME/.local/share/fnm}"
  local nvm_root="${NVM_DIR:-$HOME/.nvm}"
  local volta_root="${VOLTA_HOME:-$HOME/.volta}"
  local cand dir
  local candidates=()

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
if [ -n "$NODE_BIN" ]; then
  exec "${NODE_BIN}" --no-warnings "${SRC_DIR}/scripts/uninstall.mjs" "$@"
fi

rm -rf "${HOME}/.gemini/config/plugins/fleet" "${HOME}/.local/bin/fleet"
rm -rf "${HOME}/.gemini/config/plugins/agy-powertools-mods-fleet"
if [ "${1:-}" = "--purge" ]; then
  rm -rf "${HOME}/.gemini/antigravity/plugin_data/fleet"
fi
echo "OK Fleet plugin uninstalled."
