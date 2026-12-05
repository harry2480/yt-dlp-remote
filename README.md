# YouTube Live Recorder（仮称）

外出先のスマートフォンから、Mac上で YouTube ライブ配信の即時録画・予約録画・録画停止・録画管理を行うためのセルフホスティング型システムです。録画エンジンには yt-dlp と FFmpeg を使い、録画データは Mac のローカルストレージに保存します。

- 外部クラウド（Vercel、Supabase など）には依存しません。
- 外部アクセスは Tailscale Serve 経由に限定し、インターネットへ公開しません。
- 月額維持費は原則0円です。

正式名称は未確定で、開発時の仮称を `YouTube Live Recorder` としています。

## ドキュメント

| 文書                                              | 内容                                         |
| ------------------------------------------------- | -------------------------------------------- |
| [要件定義](docs/要件定義.md)                      | 機能・非機能要件。プロジェクトの正本         |
| [アーキテクチャ](docs/architecture.md)            | 構成、処理フロー、状態管理、プロジェクト構成 |
| [API設計](docs/api.md)                            | REST API と SSE の仕様                       |
| [セットアップ](docs/setup.md)                     | 導入、Tailscale 設定、更新、アンインストール |
| [運用ガイド](docs/operations.md)                  | 常駐、ストレージ、電源、ログ、障害時の動作   |
| [iOS ショートカット](docs/ios-shortcut.md)        | iPhone の共有メニューから録画・予約を登録    |
| [トラブルシューティング](docs/troubleshooting.md) | 症状別の確認と対処                           |
| [セキュリティ](docs/security.md)                  | 認証、APIトークン、コマンド実行の安全対策    |
| [テスト方針](docs/testing.md)                     | 単体・結合・E2E・実機テストの方針            |
| [Loop Engineering](docs/loop-engineering.md)      | Issue から PR までを反復する運用（任意）     |

## 技術スタック

| 分類             | 採用                                   |
| ---------------- | -------------------------------------- |
| 言語・ランタイム | TypeScript / Node.js LTS               |
| フロントエンド   | React + Vite、Tailwind CSS / shadcn/ui |
| バックエンド     | Hono（REST + SSE）                     |
| DB               | SQLite（better-sqlite3）、Drizzle ORM  |
| 録画             | yt-dlp、FFmpeg / FFprobe               |
| 常駐・電源       | launchd（LaunchAgent）、caffeinate     |
| テスト           | Vitest、Playwright                     |
| Lint             | Biome                                  |
| パッケージ管理   | pnpm（workspace）                      |

## プロジェクト構成

```text
yt-dlp-remote/
├── apps/
│   ├── web/        # React + Vite のフロントエンド
│   └── server/     # Hono のバックエンド（録画・予約・API）
├── packages/
│   └── shared/     # 共有の型・スキーマ・定数
├── scripts/        # セットアップ・更新・バックアップ・診断
├── deploy/
│   └── launchd/    # LaunchAgent のテンプレート
├── tests/          # 結合・E2E・フィクスチャ
├── docs/           # 要件定義と設計・運用ドキュメント
└── scripts/loop-*.sh, scripts/merge-pr.sh   # 開発補助スクリプト
```

詳細は [アーキテクチャ](docs/architecture.md) §3 を参照してください。

## 開発

```sh
pnpm install
pnpm dev               # 開発サーバー起動
pnpm verify            # lint → typecheck → unit test → depcruise
pnpm test:unit         # 単体テスト
pnpm lint:fix          # 自動フォーマット
pnpm knip              # 未使用コード検出
```

`apps/web` は React + Vite、`apps/server` は Hono の構成です。ルートの各コマンドは workspace 内の全パッケージに対して実行されます。

## 状態

要件定義のフェーズ（[要件定義](docs/要件定義.md) §25）のうち、Phase 0（技術検証）から着手します。現時点では設計ドキュメントの整備段階です。
