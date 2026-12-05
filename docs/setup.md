# セットアップ・更新・アンインストール

要件定義 §22（インストール・デプロイ）と §26（初期リリース受入条件）に基づく手順です。

- セットアップスクリプト（#54）と LaunchAgent の plist（#52）はまだありません。現時点では、§2 の手作業の手順で動かします。
- 実機（Mac・iPhone）で通しての確認をしていない手順には **【未検証】** と書きます。確かめたら印を外してください。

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

```bash
brew install node pnpm git yt-dlp ffmpeg
```

Tailscale は Mac App Store 版か公式サイトの配布物を入れ、iPhone にも入れて同じ Tailnet に参加させます。

## 2. セットアップ

### 2.1 現時点の手順（手作業）【未検証】

この手順は、まだ Mac で最初から通して確かめていません。

1. リポジトリを取得し、依存パッケージを入れる

   ```bash
   git clone <リポジトリのURL> yt-dlp-remote
   cd yt-dlp-remote
   pnpm install
   ```

2. Web UI をビルドする

   ```bash
   pnpm build
   ```

3. 管理者のパスワードを登録する（Mac 上でだけ行えます。§4）。DB が無ければ作り、マイグレーションを適用します

   ```bash
   pnpm --filter server admin:set-password
   ```

4. 診断コマンドで、依存ツールとディスクを確かめる（[operations.md](operations.md) §9）。この時点ではサーバーが動いていないため、Webサーバーは「失敗」、LaunchAgent・保存先は「注意」になります。手順6の後にもう一度実行し、すべてを確かめます

   ```bash
   scripts/doctor/doctor.sh
   ```

5. サーバーを起動する。保存先のディレクトリを作ります（未適用のマイグレーションがあれば、バックアップを取ってから適用します）

   ```bash
   YTLR_PUBLIC_ORIGIN=https://<Mac の名前>.<Tailnet 名>.ts.net pnpm start
   ```

6. ヘルスチェックを行う

   ```bash
   curl -s http://127.0.0.1:3000/api/v1/health
   ```

7. Tailscale Serve を設定し（§3）、iPhone の Safari でアクセス URL を開いてログインする 【未検証】

8. 常駐させる（LaunchAgent。#52 で plist を用意するまでは、端末で `pnpm start` を動かしたままにします）【未検証】

### 2.2 セットアップスクリプト（#54 で実装予定）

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

### 2.3 ディレクトリ

| 種類                   | パス                                                 |
| ---------------------- | ---------------------------------------------------- |
| 録画データ             | `~/Movies/YouTubeLiveRecorder/`                      |
| アプリケーションデータ | `~/Library/Application Support/YouTubeLiveRecorder/` |
| ログ                   | `~/Library/Logs/YouTubeLiveRecorder/`                |

詳細な構成は [operations.md](operations.md) §2 を参照してください。

### 2.4 起動と環境変数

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

- Tailscale で公開する本番では、`YTLR_PUBLIC_ORIGIN` を必ず設定します（[security.md](security.md) §4）。
- 画面から変更した設定（§19）は DB に保存され、次回の起動時に反映されます。

## 3. Tailscale

1. MacとiPhoneにTailscaleをインストールし、同一Tailnetに参加させます。
2. Webサーバーの起動後、Tailscale Serveを設定します。【未検証】

```bash
tailscale serve --bg 3000
tailscale serve status
```

- アプリも、セットアップの案内も、`tailscale serve` を自動では実行しません。利用者が自分で実行します。
- 手順は `scripts/setup/tailscale-serve-guide.sh` でも表示できます（`YTLR_PORT` のポートで表示します。表示するだけで、コマンドは実行しません）。
- サーバーは起動後に Tailscale の状態を確かめ、Serve が未設定ならアプリケーションログに上のコマンドを記録します。Funnel が有効なら警告を記録します。

- コマンドの形式は、インストールしたmacOS版Tailscaleの配布形態とバージョンに合わせて確認します。App Store 版の CLI は `/Applications/Tailscale.app/Contents/MacOS/Tailscale` にあります（診断コマンドが探します）。
- HTTPS証明書の利用に必要なTailnet設定（MagicDNS と HTTPS 証明書）も確認します。
- Tailscale Funnelは使用しません。
- Tailscaleのアクセス制御で、許可した端末・利用者のみに限定します。

### 3.1 接続状態の確認

- 診断コマンド（`scripts/doctor/doctor.sh`）：Tailscale の接続、Serve がこのサーバーのポートを公開しているか、Funnel が無効か を表示します。Tailnet 上の名前や IP アドレスは表示しません。
- ログイン後の画面（ホームの「Tailscale」）：接続状態（接続中・接続していません・不明）、Serve と Funnel の状態、Serve が未設定のときは設定コマンドを表示します（API は `GET /api/v1/system` の `tailscale`。[api.md](api.md) §5.1）。
- 認証の無いヘルスチェック（`/api/v1/health`）には Tailscale の状態を出しません。
- tailscale の CLI が見つからない・失敗した場合は「不明」と表示し、サーバーは動き続けます。
- 状態は `tailscale status --json` と `tailscale serve status --json` の出力から読みます。macOS 版の CLI でこの形式のとおりに出力されるかは確かめていません。【未検証】（#58）

アクセスURLの例：`https://macbook-pro.example.ts.net`（実際のURLはTailnetの設定に依存します）。

### 3.2 iPhone のホーム画面に追加する（PWA）【未検証】

1. Safari でアクセス URL を開き、ログインする
2. 共有メニューの「ホーム画面に追加」を選ぶ
3. ホーム画面から開くと、Safari とは Cookie が別になるため、もう一度ログインする

Mac に接続できないときは「Macに接続できません」の画面を表示します（§12.9）。

### 3.3 iOS ショートカット【未検証】

YouTube アプリの共有メニューから録画・予約を登録するショートカットは、[ios-shortcut.md](ios-shortcut.md) の手順で iPhone で組み立てます（`.shortcut` ファイルは配布しません）。

## 4. 初回管理者設定

- 管理者の認証情報は、Mac上のローカルセットアップコマンドで登録します（`pnpm --filter server admin:set-password`。手順は [api.md](api.md) §2）。
- Web UIやAPIから初回設定はできません。
- 初期認証情報の固定値は禁止です（[security.md](security.md) §2）。
- パスワードを変えると、すべてのセッションと API トークンを失効します。

## 5. 更新【未検証】

録画中・ファイル処理中の更新は禁止します（§22.4）。

1. 録画が無いことを確かめる。ダッシュボードの録画中の件数が 0 であること。設定画面の「依存ツール」に録画中の警告が出ていないこと。API なら `GET /api/v1/system` の `activeRecordings` が 0 であること
2. 予約の開始が近くないことを確かめる（更新の途中で予約の開始時刻になると、再起動の後に遅延または期限切れとして扱われます。[operations.md](operations.md) §6.2）
3. GitHubから変更を取得する

   ```bash
   git switch main
   git pull
   ```

4. 依存パッケージを更新する

   ```bash
   pnpm install --frozen-lockfile
   ```

5. テストを実行する

   ```bash
   pnpm verify
   ```

6. ビルドする

   ```bash
   pnpm build
   ```

7. DBバックアップを取得する

   ```bash
   pnpm --filter server db:backup
   ```

8. サービスを再起動する。#52 で LaunchAgent を用意するまでは、端末の `pnpm start` を Ctrl-C で止め、§2.1 の手順5と同じコマンド（`YTLR_PUBLIC_ORIGIN` を付けて）で起動し直します。マイグレーションは起動のときに実行し、その直前にもバックアップ（`pre-migration`）を取ります。マイグレーションを含む更新では、旧バージョンとの互換性を事前に確認します（旧バージョンに戻すときは、マイグレーション前のバックアップを復元します）
9. ヘルスチェックを行う（`curl -s http://127.0.0.1:3000/api/v1/health`）。診断コマンドでも確かめる

更新に失敗した場合は、旧バージョンのコミットに戻し、DBバックアップを使って復旧します（[troubleshooting.md](troubleshooting.md) §3・§4）。

## 6. 依存ツールの更新

yt-dlpはYouTube側の仕様変更で動作しなくなる可能性があります。手順は [operations.md](operations.md) §1.3 にまとめています。

- 現在のバージョン・実行ファイルパス・実行できるかを、設定画面の「依存ツール」で確認できます（`GET /system/dependencies`）
- Homebrew で入れたものは、画面に表示される `brew upgrade <formula>` で更新します
- 録画中の更新は禁止します（画面は警告を出し、更新の案内を隠します）

## 7. アンインストール 【未検証】

1. 録画が無いことを確かめる
2. LaunchAgentを停止し、削除する（#52 で用意するまでは、`pnpm start` を止める）
3. Tailscale Serveの設定を解除する（`tailscale serve reset`。他の用途で使っている Serve の設定があれば、それだけを残す）
4. アプリケーション（リポジトリのディレクトリ）を削除する
5. 設定・DBを保持するか削除するかを選ぶ（`~/Library/Application Support/YouTubeLiveRecorder/`、`~/Library/Logs/YouTubeLiveRecorder/`）
6. 録画動画（`~/Movies/YouTubeLiveRecorder/`）はデフォルトで保持する
7. Keychain の Discord Webhook URL（サービス名 `com.local.youtube-live-recorder`）が不要なら削除する

Tailscale本体や、他のアプリケーションが利用している設定は削除しません。

## 8. 初期リリース受入条件の確認（§26）

受入条件ごとに、確かめる方法と、確かめた状態を書きます。「自動テスト」は結合テスト・単体テストで確かめているもの、【未検証】は実機で確かめていないものです。

| 受入条件                                        | 確かめる方法                                                                       | 状態                     |
| ----------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------ |
| Mac上でWebアプリをセルフホスティングできる      | §2.1 の手順で起動し、ヘルスチェックが通る                                          | 【未検証】               |
| 外部ホスティングサービスを必要としない          | 構成（[architecture.md](architecture.md)）。外部へは YouTube と Discord だけ       | 設計で確認               |
| Tailscale経由で外出先からアクセスできる         | モバイル回線の iPhone から、アクセス URL を開く                                    | 【未検証】               |
| iPhoneのSafariから操作できる                    | iPhone の Safari で即時録画・予約・履歴を操作する                                  | 【未検証】               |
| ターミナルを開かずにyt-dlpを実行できる          | 画面から録画を開始する                                                             | 自動テスト（模擬）       |
| 即時録画を開始できる                            | 画面の「新規録画」                                                                 | 自動テスト（模擬）       |
| 指定日時に録画を開始できる                      | 予約を登録し、開始時刻に録画が始まる                                               | 自動テスト（模擬）       |
| 配信開始の遅延に対応できる                      | 配信待機（`waiting`）の最大待機時間                                                | 自動テスト（模擬）       |
| スマートフォンが圏外・電源OFFでも予約録画できる | 予約後に iPhone の通信を切る                                                       | 【未検証】（設計で確認） |
| Tailscale切断後も録画を継続できる               | 録画中に Tailscale を切る                                                          | 【未検証】               |
| Macの画面ロック中に録画できる                   | 画面をロックして予約録画を待つ（[operations.md](operations.md) §5）                | 【未検証】               |
| 録画停止操作が可能である                        | 録画詳細の「停止」                                                                 | 自動テスト（模擬）       |
| 複数配信を同時録画できる                        | 同時実行の上限まで録画を開始する                                                   | 自動テスト（模擬）       |
| 同一動画IDの重複録画を防止できる                | 同じ URL を 2 回登録する                                                           | 自動テスト               |
| 録画品質を指定できる                            | 画質を選んで録画する                                                               | 自動テスト（引数）       |
| 対応配信で配信開始時点から録画できる            | 配信中のライブを `liveFromStart` で録画する                                        | 【未検証】               |
| 録画データをMacに直接保存できる                 | `~/Movies/YouTubeLiveRecorder/recordings/` に保存される                            | 自動テスト（模擬）       |
| 録画状況をリアルタイムに確認できる              | ダッシュボード（SSE）                                                              | 自動テスト               |
| 録画履歴を確認できる                            | 履歴の画面                                                                         | 自動テスト               |
| バックエンド再起動後も予約情報が保持される      | 予約を登録してサーバーを再起動する                                                 | 自動テスト               |
| 異常終了時に取得済みデータが保持される          | 録画中にサーバーを強制終了する                                                     | 自動テスト（模擬）       |
| ディスク容量不足時に安全に停止できる            | 最低空き容量を大きく設定する                                                       | 自動テスト               |
| ログから失敗原因を確認できる                    | 録画詳細の「ログ」、ログファイル                                                   | 自動テスト               |
| Macログイン時にサービスが自動起動する           | LaunchAgent（#52）                                                                 | 未実装                   |
| 未認証ユーザーが録画APIを操作できない           | ログインせずに API を呼ぶ                                                          | 自動テスト               |
| 外部から任意コマンドを実行できない              | spawn は `shell: false`・引数の配列・`--`（[security.md](security.md) §5）         | 自動テスト               |
| 任意のOSファイルを取得・削除できない            | ファイル ID 経由だけ・保存先の検証（[security.md](security.md) §8）                | 自動テスト               |
| Webサーバーをインターネットへ直接公開しない     | `127.0.0.1` だけで待ち受け、Funnel を使わない                                      | 自動テスト（待受）       |
| アイドル時のCPU・メモリ使用量を測定している     | アクティビティモニタ等で測る                                                       | 【未検証】（未測定）     |
| セットアップ・更新・復旧手順が文書化されている  | この文書、[operations.md](operations.md)、[troubleshooting.md](troubleshooting.md) | 文書あり（一部未検証）   |

## 9. 決定事項と未決事項

決定事項（要件定義 §29.5）：

- セットアップスクリプトはシェルスクリプトで作ります（#54）
- LaunchAgent の plist は、テンプレートの値をスクリプトが置き換えて生成します（#52・#54）
- アンインストールは設定と DB を既定で残し、削除するかを確認します（#54）

未決事項：

- Tailscale Serve のmacOS版での具体的なコマンドと、CLI の出力形式（状態の読み取り）（#58 で実機で検証する）
