#!/usr/bin/env bash
set -euo pipefail
TARGET_DIR="${1:?Usage: apply_solution.sh <target_workspace_dir>}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cp -r "${ROOT}/solution/reference/src/"* "${TARGET_DIR}/src/"
echo "[apply_solution.sh] Applied reference solution to ${TARGET_DIR}"
