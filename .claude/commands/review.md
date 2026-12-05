---
description: 現在の変更に対して設計レビューを行う (project)
---

## 現在の状況

- 現在のブランチ: !`git branch --show-current`
- 変更ファイル: !`git diff --name-only HEAD~1 2>/dev/null || git diff --name-only --cached 2>/dev/null || git diff --name-only`

## タスク

現在のブランチの変更に対して設計レビューを行う。

1. **変更内容の把握**：`git diff` で差分を取得し、必要なら関連ファイルも読む。
2. **参照するドキュメント**：変更対象に応じて次を読む。
   - 録画・プロセス管理（`apps/server/src/recording/`、`workers/`）：[docs/architecture.md](../../docs/architecture.md) §4〜§6、要件定義 §7
   - API（`apps/server/src/api/`、`packages/shared/`）：[docs/api.md](../../docs/api.md)
   - 認証・ファイル・コマンド実行：[docs/security.md](../../docs/security.md)
   - 運用・保存先・ログ：[docs/operations.md](../../docs/operations.md)
3. **観点**
   - 要件定義との整合（状態遷移、停止理由、保存先、時刻の扱い）
   - 依存方向：`apps/web` と `apps/server` は `packages/shared` のみに依存しているか
   - セキュリティ：`shell: false`、URL の再構築、`--` の使用、秘密情報のログ出力がないか
   - 録画の保護：録画中ファイルの削除、部分ファイルの自動削除、上書きがないか
   - テスト：状態遷移・録画経路に対応するテストがあるか
4. **結果報告**

```
## レビュー結果

### ✅ 良い点
- ...

### ⚠️ 改善提案
- **[ファイル名:行番号]** 問題の説明
  - 提案: ...

### ❌ 要修正
- **[ファイル名:行番号]** 問題の説明
  - 理由: ...
  - 修正案: ...
```

重大な問題がなければ「✅ 設計上の問題は見つかりませんでした」と報告する。
