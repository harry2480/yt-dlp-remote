# セットアップ・更新・アンインストール

要件定義 §22（インストール・デプロイ）に基づく手順です。セットアップスクリプトはPhase 4で実装します。現時点では、ここに書く手順が完成時の目標です。

## 1. 前提

| 項目     | 内容                                                    |
| -------- | ------------------------------------------------------- |
| ホスト   | M5 MacBook Pro（24GB）、macOS                           |
| 操作端末 | iPhone（Safari）、Mac、その他ブラウザ端末               |
| 権限     | 一般ユーザー権限で実行。root権限での常駐は禁止（§15.9） |

必要なツール：

- Homebrew
- Node.js LTS
- pnpm
- Git
- yt-dlp
- FFmpeg / FFprobe
- Tailscale
- yt-dlpが要求する追加依存コンポーネント（実装時点の公式要件に従う）

## 2. セットアップの流れ

セットアップスクリプトは次の処理を自動化します。

1. macOSとCPUアーキテクチャを確認する
2. 依存ツールを確認する
3. 不足している依存ツールの導入を案内する
4. pnpm依存パッケージをインストールする
5. フロントエンドをビルドする
6. バックエンドをビルドする
7. 保存先ディレクトリを作成する
8. SQLiteを初期化する
9. DBマイグレーションを実行する（事前にバックアップを取得）
10. 初回管理者設定を行う
11. LaunchAgentを登録する
12. Webサーバーを起動する
13. ヘルスチェックを行う
14. Tailscale Serveの設定を案内する
15. アクセスURLを表示する

利用者の操作が必要な処理（管理者認証情報の登録、Tailscaleへのログイン、Tailnetの設定など）は、スクリプトの出力で明示します。

### 2.1 ディレクトリ

| 種類                   | パス                                                 |
| ---------------------- | ---------------------------------------------------- |
| 録画データ             | `~/Movies/YouTubeLiveRecorder/`                      |
| アプリケーションデータ | `~/Library/Application Support/YouTubeLiveRecorder/` |
| ログ                   | `~/Library/Logs/YouTubeLiveRecorder/`                |

詳細な構成は [operations.md](operations.md) §2 を参照してください。

### 2.2 起動と環境変数

`pnpm build` で Web UI をビルドし、`pnpm start` で起動します。サーバーは `127.0.0.1` だけで待ち受け、Web UI と API を同じオリジンで提供します。Web UI のビルド結果が無い場合は API だけを提供し、警告を記録します。

| 環境変数              | 内容                                                         | 既定値                                                                                   |
| --------------------- | ------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `YTLR_PORT`           | 待受ポート（待受アドレスは変更不可）                         | `3000`                                                                                   |
| `YTLR_PUBLIC_ORIGIN`  | 公開オリジン（Tailscale Serve の URL）。カンマ区切りで複数可 | 未設定（Origin のホスト一致で判定）                                                      |
| `YTLR_YTDLP_PATH`     | yt-dlp の絶対パス                                            | `/opt/homebrew/bin`、`/usr/local/bin` の順に探す                                         |
| `YTLR_FFMPEG_PATH`    | FFmpeg の絶対パス                                            | 同上                                                                                     |
| `YTLR_FFPROBE_PATH`   | FFprobe の絶対パス                                           | 同上                                                                                     |
| `YTLR_DATA_DIR`       | アプリケーションデータ（DB など）の置き場所                  | `~/Library/Application Support/YouTubeLiveRecorder`                                      |
| `YTLR_RECORDINGS_DIR` | 録画データの保存先の絶対パス                                 | `~/Movies/YouTubeLiveRecorder`                                                           |
| `YTLR_WEB_DIR`        | Web UI のビルド結果の絶対パス                                | `apps/web/dist`                                                                          |
| `YTLR_LOG_DIR`        | ログの置き場所                                               | `~/Library/Logs/YouTubeLiveRecorder`（`YTLR_DATA_DIR` を指定した場合はその下の `logs/`） |

画面から変更した設定（§19）は DB に保存され、次回の起動時に反映されます。

## 3. Tailscale

1. MacとiPhoneにTailscaleをインストールし、同一Tailnetに参加させます。
2. Webサーバーの起動後、Tailscale Serveを設定します。

```bash
tailscale serve --bg 3000
tailscale serve status
```

- コマンドの形式は、インストールしたmacOS版Tailscaleの配布形態とバージョンに合わせて確認します。
- HTTPS証明書の利用に必要なTailnet設定も確認します。
- Tailscale Funnelは使用しません。
- Tailscaleのアクセス制御で、許可した端末・利用者のみに限定します。

アクセスURLの例：`https://macbook-pro.example.ts.net`（実際のURLはTailnetの設定に依存します）。

## 4. 初回管理者設定

- 管理者の認証情報は、Mac上のローカルセットアップコマンドで登録します。
- Web UIやAPIから初回設定はできません。
- 初期認証情報の固定値は禁止です（[security.md](security.md) §2）。

## 5. 更新

録画中・ファイル処理中の更新は禁止します。

1. 録画がないことを確認する（ダッシュボードで録画中件数が0）
2. GitHubから変更を取得する
3. 依存パッケージを更新する
4. テストを実行する
5. ビルドする
6. DBバックアップを取得する
7. マイグレーションを実行する（旧バージョンとの互換性を事前に確認）
8. サービスを再起動する
9. ヘルスチェックを行う

更新に失敗した場合は、旧バージョンのリリース成果物とDBバックアップを使って復旧します（[troubleshooting.md](troubleshooting.md)）。

## 6. 依存ツールの更新

yt-dlpはYouTube側の仕様変更で動作しなくなる可能性があります。

- 現在のバージョンと実行ファイルパスを確認できること（`GET /system/dependencies`）
- 動作確認を行うこと
- 更新を案内すること
- 録画中の更新は禁止すること

Homebrew管理下のツールは、Homebrewで更新することを原則とします。

## 7. アンインストール

1. LaunchAgentを停止し、削除する
2. Tailscale Serveの設定を解除する
3. アプリケーションを削除する
4. 設定・DBを保持するか削除するかを選ぶ
5. 録画動画はデフォルトで保持する

Tailscale本体や、他のアプリケーションが利用している設定は削除しません。

## 8. 未決事項

- セットアップスクリプトの実装言語（シェルかNode.jsか）
- LaunchAgentの plist 生成方法（テンプレートかスクリプト生成か）
- Tailscale Serve のmacOS版での具体的なコマンド（Phase 0で検証）
