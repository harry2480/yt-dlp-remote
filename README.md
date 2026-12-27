# LiveKeeper

外出先のスマートフォンから、Mac上で YouTube ライブ配信の即時録画・予約録画・録画停止・録画管理を行うためのセルフホスティング型システムです。録画エンジンには yt-dlp と FFmpeg を使い、録画データは Mac のローカルストレージに保存します。

- 外部クラウド（Vercel、Supabase など）には依存しません。
- 外部アクセスは Tailscale Serve 経由に限定し、インターネットへ公開しません。
- 月額維持費は原則0円です。

## できること

| 機能             | 内容                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------ |
| 即時録画         | URL を貼るだけで録画を始める。配信前なら開始を待ってから録る（待つ時間は最長 24 時間）     |
| 予約録画         | 日時を指定して録画を始める。配信予定の枠に合わせて、少し前から待たせておける               |
| チャンネル監視   | 登録したチャンネルの配信を見つけて自動で録る。タイトルのキーワードや監視する時間帯で絞れる |
| 録画の管理       | 録画中の進み具合の表示、停止、履歴、再生、ダウンロード、古い録画の自動削除                 |
| 通知             | 録画の開始・完了・失敗などを Discord に送る（任意）                                        |
| スマホからの操作 | Tailscale 経由でブラウザから操作する。ホーム画面に追加でき、iOS ショートカットにも対応     |

録画が途中で失敗したときは自動で再試行し、途中までのファイルは消さずに残します。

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
├── scripts/        # セットアップ・更新・バックアップ・診断・開発補助（loop-*.sh など）
├── deploy/
│   └── launchd/    # LaunchAgent のテンプレート
├── tests/          # 結合・E2E・フィクスチャ
└── docs/           # 要件定義と設計・運用ドキュメント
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

Mac に常駐させて、日常の録画に使っています。導入と更新の手順は [セットアップ](docs/setup.md)、日々の運用は [運用ガイド](docs/operations.md) を参照してください。

実機でまだ確かめていない項目は、各ドキュメントに「未検証」と書いてあります。
