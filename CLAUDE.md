# YouTube Live Recorder — Claude Code への指示

## 正本

- 仕様の正本は [docs/要件定義.md](docs/要件定義.md) です。実装や設計で迷ったら、まず要件定義の該当節を確認してください。
- 設計・運用の詳細は `docs/` 配下を参照してください（[architecture](docs/architecture.md)、[api](docs/api.md)、[security](docs/security.md) など）。
- 要件定義と設計書が矛盾する場合は、要件定義を優先し、設計書を直すか利用者に確認します。

## 利用者向けのコマンド

```sh
pnpm dev               # 開発サーバー起動
pnpm verify            # lint → typecheck → unit test → depcruise
pnpm test:unit         # 単体テスト
pnpm lint:fix          # 自動フォーマット
pnpm knip              # 未使用コード検出
```

Loop を使う場合は [docs/loop-engineering.md](docs/loop-engineering.md) の初期設定、Issue の信頼境界、auto-merge の条件に従ってください。Loop 関連コマンドは `.claude/commands/loop-*.md` に定義されています。

## 出力言語

- 利用者への応答・説明・質問・作業報告は日本語で書く。
- コードコメント、コミットメッセージ、PR、Issue、ドキュメントも日本語で書く。
- コード識別子（変数名・関数名・ファイル名）、コマンド、ライブラリ名、エラーメッセージの引用は原文のまま残す。
- Conventional Commits のプレフィックス（`feat:` `fix:` など）は英語のまま、説明を日本語にする。

## 構成

pnpm workspace の monorepo です（要件定義 §21）。

- `apps/web/`：React + Vite のフロントエンド
- `apps/server/`：Hono のバックエンド（REST API、SSE、録画ワーカー、スケジューラー）
- `packages/shared/`：web と server で共有する型・Zodスキーマ・定数
- `scripts/`、`deploy/launchd/`：セットアップ・運用スクリプトと LaunchAgent
- `tests/`：結合・E2E テストとフィクスチャ

依存方向：`apps/web` と `apps/server` は `packages/shared` にのみ依存し、互いを直接 import しません。

## 技術上の必須ルール

録画処理に関わるルールは、要件定義 §7 と §15 に従います。

- yt-dlp / FFmpeg の起動は `child_process.spawn` を使い、`shell: false` にする。実行ファイルは絶対パスで固定する。
- ユーザー入力をコマンド文字列として連結しない。URL の前には `--` を置く。
- yt-dlp は `--ignore-config` を付け、利用者の既存設定の影響を受けないようにする。
- 任意の URL をサーバーから取得しない。動画 ID を検証し、正規化した YouTube URL を再構築してから使う。
- 録画 API は `202 Accepted` を返す。HTTP 接続を録画完了まで維持しない。
- PID だけでプロセスの同一性を判断しない。プロセス開始時刻を照合する。
- 異常終了時の部分ファイルを自動削除しない。上書きを防止する。
- 録画中のファイルは削除・更新しない。
- 秘密情報（パスワード、セッショントークン、APIトークン、Webhook URL、Cookie、認証ヘッダー）をログに出力しない。
- 時刻は DB では UTC、表示は Asia/Tokyo。実行判定はサーバー時刻を基準にする。
- SQLite を予約の正本とする。予約をメモリ上のタイマーだけで管理しない。

## テスト

テスト方針は [docs/testing.md](docs/testing.md) に従います。

- 単体テスト：純粋な判定ロジック（URL 正規化、状態遷移、画質選択、遅延判定など）
- 結合テスト：API・SQLite・録画ワーカー・プロセス管理。実 YouTube へのアクセスを前提にしない
- 録画の試験には模擬録画エンジンを使う

## 品質チェック

- コード変更後は `pnpm verify` を実行し、全工程が成功することを確認する。
- 状態遷移や録画の起動・停止を変更した場合は、対応する単体テストと結合テストを追加する。

## 設計変更

- 技術スタック・構成・API を変更する場合は、まず要件定義と該当する設計書を更新する。
- 要件定義の「未確定事項」（§29）に関わる決定は、利用者に確認してから進める。
