#!/bin/bash
# ローカル診断（docs/operations.md §9）
# Usage: scripts/doctor/doctor.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
exec pnpm --filter server --silent run doctor "$@"
