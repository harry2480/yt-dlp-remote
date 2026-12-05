---
description: 指定された機能のE2Eテストを作成する (project)
---

## 対象

$ARGUMENTS

## タスク

指定された機能のE2Eテストを Playwright で作成する。テスト方針は [docs/testing.md](../../docs/testing.md) §1.3 に従う。

### 1. 対象の特定

- 引数がある場合：その機能を対象にする
- 引数がない場合：`git diff --name-only` と `git diff --name-only develop...HEAD` から、`apps/web/src/` の画面変更を抽出する

### 2. 対象機能の調査

- 画面のルート、主要な UI 要素、利用者ができる操作を確認する
- 関連する要件定義の節（`docs/要件定義.md`）を確認する

### 3. テストケースの設計

E2Eは画面表示と主要な操作フローに絞る。細かい判定やエッジケースは単体テストで扱う。

- 読み込み：画面が表示され、既存データが正しく出る
- 操作：予約の作成・変更・キャンセル、録画の開始・停止など、主要な操作が完了する

スマートフォン幅の表示も確認する。

### 4. 実装

- 配置先：`tests/e2e/{機能名}.spec.ts`
- ロケーターは `getByRole`、`getByLabel`、`getByText` を優先する
- 実際の YouTube へアクセスしない。録画は模擬録画エンジンを使う
- 作成するデータは一意にする（例：`test-${Date.now()}`）

### 5. 実行

`pnpm exec playwright test tests/e2e --grep "{テスト名}"` で実行する。
