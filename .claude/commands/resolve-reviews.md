---
allowed-tools: Bash(git:*), Bash(gh:*), Edit, Read, Glob, Grep
argument-hint: <PR番号>
description: 指定したPRの未解決レビューコメントに対応する
---

## 現在の状況

- 対象PR番号: $ARGUMENTS
- 現在のブランチ: !`git branch --show-current`
- リポジトリ: !`gh repo view --json nameWithOwner --jq .nameWithOwner`

## タスク

1. **PR情報の取得**：`gh pr view $ARGUMENTS` で存在を確認する。存在しなければ報告して終了する。
2. **ブランチの切り替え**：PRのブランチと現在のブランチが異なれば、`gh pr checkout $ARGUMENTS` で切り替える。
3. **未解決スレッドの取得**：上の「リポジトリ」の owner と name を使い、GraphQL で `isResolved == false` のレビュースレッドを取得する。PR全体のレビュー（CHANGES_REQUESTED / COMMENTED）も `gh api repos/{owner}/{repo}/pulls/$ARGUMENTS/reviews` で取得する。
4. **分析**：コード修正、質問への回答、設計に関する指摘に分類する。
5. **対応**：
   - コード修正：該当ファイルを読み、修正する。関連ドキュメント（[docs/architecture.md](../../docs/architecture.md) など）を確認する。
   - 質問：利用者に回答内容を確認してから PR にコメントする。
   - 判断が必要：利用者に報告し、方針を確認する。
6. **コミット・プッシュ**：修正があれば `fix: address review comments on PR #$ARGUMENTS` のような日本語のメッセージでコミットし、プッシュする。
7. **報告**：対応済み・未対応（理由付き）・次のアクションを報告する。

## 注意事項

- `isResolved == true` のスレッドは対応済みとして処理しない。
- 意図が不明な指摘は解釈せず利用者に確認する。
- 大きな設計変更は、修正前に利用者の承認を得る。
- 修正後は `pnpm verify` を実行する。
