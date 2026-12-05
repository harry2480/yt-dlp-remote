---
description: 常駐・運用まわり（LaunchAgent、caffeinate、ログ、バックアップ）の修正を行う
---

## タスク

1. [docs/operations.md](../../docs/operations.md) と [docs/setup.md](../../docs/setup.md) を読み、常駐・電源・保存先・更新手順を把握する。
2. 変更が LaunchAgent（`deploy/launchd/`）、`scripts/`、DBバックアップに関わる場合は、要件定義 §16、§22、§9.12 を確認する。
3. 利用者の指示に従って実装する。

### 注意

- 録画中の更新・再起動は禁止。実機での確認が必要な変更は、確認手順を報告に含める。
- root 権限での常駐はしない（§15.9）。
- 変更後は `pnpm verify` を実行する。
