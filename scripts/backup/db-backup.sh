#!/bin/bash
# DB のバックアップ・一覧・復元（docs/operations.md §7）
# Usage: scripts/backup/db-backup.sh [backup | list | restore <バックアップの名前>]
set -euo pipefail
cd "$(dirname "$0")/../.."
exec pnpm --filter server --silent db:backup "$@"
