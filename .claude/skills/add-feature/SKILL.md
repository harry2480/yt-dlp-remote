---
description: 新しい機能を追加する。要件定義の該当節を確認し、shared・server・web の各モジュールを揃えて生成する
---

# 機能追加スキル

利用者が「〇〇な機能を作って」と指示したときに適用する。まず [docs/要件定義.md](../../../docs/要件定義.md) の該当節（§5 機能要件、§11 API、§12 UI）を確認し、要件に合わない場合は実装前に利用者に確認する。

## 生成するファイル

1. **共有の型・スキーマ**（`packages/shared/src/schemas/{name}.schema.ts`、`types/`）
   - API の入出力を Zod スキーマで定義し、型を導出する
2. **サーバー側**（`apps/server/src/`）
   - `services/{name}.service.ts`：ユースケース。状態遷移の判定を含む
   - `database/`：テーブルが必要な場合は [db-table](../db-table/SKILL.md) を参照
   - `api/{name}.route.ts`：Zod で入力を検証し、service を呼ぶ。認証ミドルウェアを通す
   - 録画に関わる処理は `recording/`、`workers/`、`scheduler/` に置く
3. **フロントエンド**（`apps/web/src/`）
   - `features/{name}/`：画面のコンポーネントと TanStack Query のフック
   - `routes/`：ルートを追加する（[add-page](../add-page/SKILL.md) を参照）
4. **テスト**
   - 単体：`tests/` 配下、または対象パッケージのテストディレクトリ（判定ロジックは必須）
   - 結合：API と SQLite を通す流れ
   - E2E：主要な操作フローがある場合のみ（[e2e](../../commands/e2e.md)）

## ルール

- 依存方向：`apps/web` と `apps/server` は `packages/shared` のみに依存する。互いを直接 import しない。
- 録画エンジン（yt-dlp / FFmpeg）は `recording/` の外から直接呼ばない。
- 外部から任意のコマンド・URL・ファイルパスを受け取らない（[security.md](../../../docs/security.md)）。
- 時刻は DB では UTC、表示は Asia/Tokyo。
- 変更後は `pnpm verify` を実行する。
