# セットアップ・更新・アンインストール

要件定義 §22（インストール・デプロイ）と §26（初期リリース受入条件）に基づく手順です。

- セットアップは `scripts/setup/setup.sh`、LaunchAgent の plist の生成は `scripts/install/install-launchagent.sh`、アンインストールは `scripts/uninstall/uninstall.sh` で行います（§2.1・§7）。
- スクリプトの処理は、一時ディレクトリと偽のコマンドを使う結合テストで確かめています（`apps/server/test/integration/deploy/`）。実際の Mac でのセットアップと launchd の動きは 2026-12-06 に確かめました（[testing.md](testing.md) §3.3）。ログイン時の自動起動・アンインストールは、まだ確かめていません（#58）。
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
- yt-dlp（2025.03.21 以降。プラグインを読み込ませない `--no-plugin-dirs` を使うため。docs/security.md §5）
- FFmpeg / FFprobe（同じディレクトリに置く。yt-dlp は FFmpeg と同じディレクトリの FFprobe を使うため）
- yt-dlp が使う JavaScript ランタイム（deno など）を入れる場合は、yt-dlp・FFmpeg と同じディレクトリ（Homebrew なら `/opt/homebrew/bin`）か `/usr/bin`・`/bin` に置く。録画時の子プロセスの `PATH` はこれらのディレクトリだけに絞るため、ほかの場所にあると yt-dlp から見えず、取得が劣化することがある（docs/security.md §5）
- Tailscale
- yt-dlpが要求する追加依存コンポーネント（実装時点の公式要件に従う）

```bash
brew install node pnpm git yt-dlp ffmpeg
```

Tailscale は Mac App Store 版か公式サイトの配布物を入れ、iPhone にも入れて同じ Tailnet に参加させます。

## 2. セットアップ

### 2.1 セットアップスクリプト

リポジトリを取得し、そのディレクトリでセットアップスクリプトを実行します。root 権限（`sudo`）では実行しません。

```bash
git clone <リポジトリのURL> yt-dlp-remote
cd yt-dlp-remote
scripts/setup/setup.sh          # plist を生成し、登録のコマンドを表示する
scripts/setup/setup.sh --load   # 登録・起動・ヘルスチェックまで行う
```

スクリプトは要件定義 §22.2 の手順を次のように行います。【利用者の操作】と表示された手順は、利用者が行います。

| §22.2 の手順                            | スクリプトの処理                                                                                                                                                                                          |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. macOS・CPU の確認                    | `uname` で macOS（Apple シリコン・Intel）かを確かめる。それ以外では止まる                                                                                                                                 |
| 2. 依存ツールの確認                     | node・pnpm・git・yt-dlp・ffmpeg・ffprobe・tailscale を探す（環境変数 `LIVEKEEPER_*_PATH` → `PATH` → `/opt/homebrew/bin`・`/usr/local/bin`）                                                               |
| 3. 依存ツールの導入案内                 | 足りなければ `brew install ...` を表示して止まる。**自動では入れない**。Tailscale が無い場合は案内だけで続ける                                                                                            |
| （稼働状態の確認）                      | サーバーが動いていれば（ヘルスチェックに応答する、または `runtime/server-<PID>.json` の PID のプロセスが生きている）、何も変更せずに止まる。録画中に依存パッケージやビルド結果を入れ替えないため（§22.4） |
| 4. pnpm 依存パッケージ                  | `pnpm install --frozen-lockfile`                                                                                                                                                                          |
| 5. フロントエンドのビルド               | `pnpm run build`                                                                                                                                                                                          |
| 6. バックエンドのビルド                 | バックエンドは tsx で TypeScript を直接実行するため成果物は作らず、`pnpm --filter server typecheck` で型を検査する                                                                                        |
| 7. ディレクトリ作成                     | アプリケーションデータ・ログ・録画データのディレクトリを 0700 で作る                                                                                                                                      |
| 8〜10. SQLite・マイグレーション・管理者 | DB が無ければ `pnpm --filter server admin:set-password` を実行する（DB の作成とマイグレーションを含む）。DB があれば、パスワードを設定し直すかを確かめる（既定はしない）                                  |
| 11. LaunchAgent 登録                    | `scripts/install/install-launchagent.sh` で plist を生成する。`--load` のときだけ `launchctl bootstrap` で登録する                                                                                        |
| 12〜13. 起動・ヘルスチェック            | `--load` のときは、LaunchAgent が起動したサーバーの `/api/v1/health` を 30 秒まで待つ。付けないときは、登録と確認のコマンドを表示する                                                                     |
| 14. Tailscale Serve の案内              | `tailscale serve --bg <ポート>` などのコマンドを表示する。**自動では実行しない**（§22.3）                                                                                                                 |
| 15. アクセス URL                        | `tailscale status --json` の自分の名前（DNSName）だけを読み、`https://<名前>` を表示する                                                                                                                  |

- 管理者パスワードは、管理者設定のコマンドが端末から直接読みます（入力は表示しません）。セットアップスクリプトは値を受け取らず、ログにも出しません。
- 公開オリジン `LIVEKEEPER_PUBLIC_ORIGIN` を指定しなかった場合は、Tailscale の名前から `https://<名前>` を決めて plist に書きます。Tailscale にログインしていないと決められないため、ログインしてからもう一度実行するか、`LIVEKEEPER_PUBLIC_ORIGIN=https://... scripts/setup/setup.sh` のように指定します。
- `LIVEKEEPER_DATA_DIR` などの置き場所を相対パスで指定した場合は、実行したディレクトリを基準に絶対パスにしてから、管理者設定と plist に渡します。
- 何度実行しても構いません。plist は毎回作り直します（作り直した plist は、登録し直すまで反映されません。§2.2）。
- 終わったら診断コマンド（`scripts/doctor/doctor.sh`）で状態を確かめます（[operations.md](operations.md) §9）。

### 2.2 LaunchAgent（常駐）

LaunchAgent の plist は、テンプレート `deploy/launchd/com.local.livekeeper.plist.template` の値を置き換えて生成します。生成した plist は直接編集せず、スクリプトで作り直します。

```bash
scripts/install/install-launchagent.sh          # plist を生成し、登録のコマンドを表示する
scripts/install/install-launchagent.sh --load   # 生成して、launchctl で登録し直す
```

- 出力先は `~/Library/LaunchAgents/com.local.livekeeper.plist` です。
- 登録（`launchctl bootstrap`）は利用者が行います。`--load` を付けたときだけ、スクリプトが登録し直します（登録済みなら先に `launchctl bootout` で外します）。

  ```bash
  launchctl bootout gui/$(id -u)/com.local.livekeeper     # 登録済みなら外す
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.local.livekeeper.plist
  ```

- plist に書く内容（詳細は [operations.md](operations.md) §1.1）：
  - 実行するコマンド：`<node の絶対パス> --import tsx <リポジトリ>/apps/server/src/main.ts`（作業ディレクトリは `apps/server`）
  - 環境変数：`PATH`（node・yt-dlp・FFmpeg の場所と `/usr/bin` など）、`LIVEKEEPER_YTDLP_PATH`・`LIVEKEEPER_FFMPEG_PATH`・`LIVEKEEPER_FFPROBE_PATH`（見つけた絶対パス）。実行時に設定されていれば `LIVEKEEPER_PUBLIC_ORIGIN`・`LIVEKEEPER_PORT`・`LIVEKEEPER_DATA_DIR`・`LIVEKEEPER_LOG_DIR`・`LIVEKEEPER_RECORDINGS_DIR`・`LIVEKEEPER_WEB_DIR` も書きます
  - 秘密情報（パスワード、Webhook URL など）は書きません
- node の場所が変わったとき（Node.js の更新でパスが変わる場合や、バージョン管理ツールを使っている場合）、yt-dlp・FFmpeg を入れ直したとき、リポジトリを移動したときは、plist を作り直して登録し直します。
- 次の環境変数で置き場所を差し替えられます（テスト用）：`LIVEKEEPER_LAUNCH_AGENTS_DIR`（plist の置き場所）、`LIVEKEEPER_LAUNCHCTL`（launchctl の絶対パス）、`LIVEKEEPER_NODE_PATH`（node の絶対パス）、`LIVEKEEPER_TAILSCALE_PATH`。

### 2.3 ディレクトリ

| 種類                   | パス                                        |
| ---------------------- | ------------------------------------------- |
| 録画データ             | `~/Movies/LiveKeeper/`                      |
| アプリケーションデータ | `~/Library/Application Support/LiveKeeper/` |
| ログ                   | `~/Library/Logs/LiveKeeper/`                |

詳細な構成は [operations.md](operations.md) §2 を参照してください。

### 2.4 起動と環境変数

`pnpm build` で Web UI をビルドし、`pnpm start` で起動します。サーバーは `127.0.0.1` だけで待ち受け、Web UI と API を同じオリジンで提供します。Web UI のビルド結果が無い場合は API だけを提供し、警告を記録します。

| 環境変数                     | 内容                                                                                                                             | 既定値                                                                                |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `LIVEKEEPER_PORT`            | 待受ポート（待受アドレスは変更不可）                                                                                             | `3000`                                                                                |
| `LIVEKEEPER_PUBLIC_ORIGIN`   | 公開オリジン（Tailscale Serve の URL）。カンマ区切りで複数可                                                                     | 未設定（Origin のホスト一致で判定）                                                   |
| `LIVEKEEPER_YTDLP_PATH`      | yt-dlp の絶対パス                                                                                                                | `/opt/homebrew/bin`、`/usr/local/bin` の順に探す                                      |
| `LIVEKEEPER_FFMPEG_PATH`     | FFmpeg の絶対パス                                                                                                                | 同上                                                                                  |
| `LIVEKEEPER_FFPROBE_PATH`    | FFprobe の絶対パス                                                                                                               | 同上                                                                                  |
| `LIVEKEEPER_DATA_DIR`        | アプリケーションデータ（DB など）の置き場所                                                                                      | `~/Library/Application Support/LiveKeeper`                                            |
| `LIVEKEEPER_RECORDINGS_DIR`  | 録画データの保存先の絶対パス                                                                                                     | `~/Movies/LiveKeeper`                                                                 |
| `LIVEKEEPER_WEB_DIR`         | Web UI のビルド結果の絶対パス                                                                                                    | `apps/web/dist`                                                                       |
| `LIVEKEEPER_LOG_DIR`         | ログの置き場所                                                                                                                   | `~/Library/Logs/LiveKeeper`（`LIVEKEEPER_DATA_DIR` を指定した場合はその下の `logs/`） |
| `LIVEKEEPER_METADATA_LOOKUP` | テスト用。`off` で動画のメタデータ（oEmbed）を取得しない。録画のタイトルは記録せず、画面のプレビューも「取得できなかった」になる | `on`                                                                                  |

- Tailscale で公開する本番では、`LIVEKEEPER_PUBLIC_ORIGIN` を必ず設定します（[security.md](security.md) §4）。
- 画面から変更した設定（§19）は DB に保存され、次回の起動時に反映されます。

## 3. Tailscale

1. MacとiPhoneにTailscaleをインストールし、同一Tailnetに参加させます。
2. Webサーバーの起動後、Tailscale Serveを設定します。初めて使う Tailnet では、`tailscale serve` が管理画面で Serve を有効にする URL を表示して待ちます。その URL を開いて有効にすると、設定が続きます（Tailscale 1.102.3 で確認。[testing.md](testing.md) §3.3）。

```bash
tailscale serve --bg 3000
tailscale serve status
```

- アプリも、セットアップの案内も、`tailscale serve` を自動では実行しません。利用者が自分で実行します。
- 手順は `scripts/setup/tailscale-serve-guide.sh` でも表示できます（`LIVEKEEPER_PORT` のポートで表示します。表示するだけで、コマンドは実行しません）。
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

8. サービスを再起動する（`launchctl kickstart -k gui/$(id -u)/com.local.livekeeper`。LaunchAgent を使わずに端末で `pnpm start` を動かしている場合は、Ctrl-C で止めて `LIVEKEEPER_PUBLIC_ORIGIN` を付けて起動し直します）。マイグレーションは起動のときに実行し、その直前にもバックアップ（`pre-migration`）を取ります。マイグレーションを含む更新では、旧バージョンとの互換性を事前に確認します（旧バージョンに戻すときは、マイグレーション前のバックアップを復元します）
9. ヘルスチェックを行う（`curl -s http://127.0.0.1:3000/api/v1/health`）。診断コマンドでも確かめる

更新に失敗した場合は、旧バージョンのコミットに戻し、DBバックアップを使って復旧します（[troubleshooting.md](troubleshooting.md) §3・§4）。

## 6. 依存ツールの更新

yt-dlpはYouTube側の仕様変更で動作しなくなる可能性があります。手順は [operations.md](operations.md) §1.3 にまとめています。

- 現在のバージョン・実行ファイルパス・実行できるかを、設定画面の「依存ツール」で確認できます（`GET /system/dependencies`）
- Homebrew で入れたものは、画面に表示される `brew upgrade <formula>` で更新します
- 録画中の更新は禁止します（画面は警告を出し、更新の案内を隠します）

## 7. アンインストール 【未検証】

```bash
scripts/uninstall/uninstall.sh                 # 確認しながら進める
scripts/uninstall/uninstall.sh --yes           # 確認を省く（設定・DB は残す）
scripts/uninstall/uninstall.sh --delete-data   # 設定・DB・ログを確認なしで削除する
```

1. 録画中・ファイル処理中でないことを確かめるよう表示し、続けるかを確かめる（`--yes` で省く）
2. LaunchAgent を停止し（`launchctl bootout`。登録されている場合だけ）、plist を削除する
3. Tailscale Serve の設定を解除するコマンドを表示する。他の用途の設定や Tailscale 本体を消さないよう、**自動では解除しない**（§22.6）。このアプリだけで Serve を使っている場合は `tailscale serve reset` でも解除できます
4. 設定・DB（バックアップを含む）・ログを削除するかを確かめる。**既定は残す**。削除を選んでも、次の場合は削除しない
   - サーバーがまだ動いている（LaunchAgent を停止した場合は、止まるまで 70 秒まで待つ）
   - 削除する場所が、ルート・ホーム・リポジトリ・録画データの保存先そのものか、それらを含むか、録画データの保存先の中（`partial/` など）にある（「.」「..」・シンボリックリンクを解決してから判定する）
   - 削除する場所が、既定の場所（`~/Library/Application Support/LiveKeeper`・`~/Library/Logs/LiveKeeper`）でも、セットアップが置く印（`.livekeeper`）のある場所でもない。印は、セットアップが新しく作ったか空のディレクトリにだけ置く（既存の共有ディレクトリは削除しない）
   - 削除する場所に録画ファイル・部分ファイル（`.mp4`・`.mkv`・`.m4a`・`.webm`・`.part`）がある
   - 保存先の指定（`LIVEKEEPER_DATA_DIR`・`LIVEKEEPER_LOG_DIR`・`LIVEKEEPER_RECORDINGS_DIR`）が、インストール時の plist と違う。インストール時と同じ指定で実行し直す
   - シンボリックリンクの場合は、リンク先の中身を削除し、リンク自体は残す
5. 録画動画（`~/Movies/LiveKeeper/`）は削除しない
6. Keychain の Discord Webhook URL（サービス名 `com.local.livekeeper`）を削除するコマンドを表示する
7. アプリケーション（リポジトリのディレクトリ）は削除しない。不要なら利用者が削除する

Tailscale本体や、他のアプリケーションが利用している設定は削除しません。

## 8. 初期リリース受入条件の確認（§26）

受入条件ごとに、確かめる方法と、確かめた状態を書きます。「自動テスト」は結合テスト・単体テストで確かめているもの、【未検証】は実機で確かめていないものです。

| 受入条件                                        | 確かめる方法                                                                       | 状態                                        |
| ----------------------------------------------- | ---------------------------------------------------------------------------------- | ------------------------------------------- |
| Mac上でWebアプリをセルフホスティングできる      | §2.1 の手順で起動し、ヘルスチェックが通る                                          | 実機で確認                                  |
| 外部ホスティングサービスを必要としない          | 構成（[architecture.md](architecture.md)）。外部へは YouTube と Discord だけ       | 設計で確認                                  |
| Tailscale経由で外出先からアクセスできる         | モバイル回線の iPhone から、アクセス URL を開く                                    | 【未検証】                                  |
| iPhoneのSafariから操作できる                    | iPhone の Safari で即時録画・予約・履歴を操作する                                  | 【未検証】                                  |
| ターミナルを開かずにyt-dlpを実行できる          | 画面から録画を開始する                                                             | 自動テスト（模擬）                          |
| 即時録画を開始できる                            | 画面の「新規録画」                                                                 | 自動テスト（模擬）                          |
| 指定日時に録画を開始できる                      | 予約を登録し、開始時刻に録画が始まる                                               | 自動テスト（模擬）                          |
| 配信開始の遅延に対応できる                      | 配信待機（`waiting`）の最大待機時間                                                | 自動テスト（模擬）                          |
| スマートフォンが圏外・電源OFFでも予約録画できる | 予約後に iPhone の通信を切る                                                       | 【未検証】（設計で確認）                    |
| Tailscale切断後も録画を継続できる               | 録画中に Tailscale を切る                                                          | 【未検証】                                  |
| Macの画面ロック中に録画できる                   | 画面をロックして予約録画を待つ（[operations.md](operations.md) §5）                | 【未検証】                                  |
| 録画停止操作が可能である                        | 録画詳細の「停止」、ホームの「録画中・待機中」の各行の「停止」                     | 自動テスト（模擬）                          |
| 複数配信を同時録画できる                        | 同時実行の上限まで録画を開始する                                                   | 自動テスト（模擬）                          |
| 同一動画IDの重複録画を防止できる                | 同じ URL を 2 回登録する                                                           | 自動テスト                                  |
| 録画品質を指定できる                            | 画質を選んで録画する                                                               | 自動テスト（引数）                          |
| 対応配信で配信開始時点から録画できる            | 配信中のライブを `liveFromStart` で録画する                                        | 実機で確認                                  |
| 録画データをMacに直接保存できる                 | `~/Movies/LiveKeeper/recordings/` に保存される                                     | 自動テスト（模擬）                          |
| 録画状況をリアルタイムに確認できる              | ダッシュボード（SSE）                                                              | 自動テスト                                  |
| 録画履歴を確認できる                            | 履歴の画面                                                                         | 自動テスト                                  |
| バックエンド再起動後も予約情報が保持される      | 予約を登録してサーバーを再起動する                                                 | 自動テスト                                  |
| 異常終了時に取得済みデータが保持される          | 録画中にサーバーを強制終了する                                                     | 自動テスト（模擬）                          |
| ディスク容量不足時に安全に停止できる            | 最低空き容量を大きく設定する                                                       | 自動テスト                                  |
| ログから失敗原因を確認できる                    | 録画詳細の「ログ」、ログファイル                                                   | 自動テスト                                  |
| Macログイン時にサービスが自動起動する           | LaunchAgent（§2.2）。plist の内容は自動テスト、launchd での動作は実機（#58）       | 【未検証】                                  |
| 未認証ユーザーが録画APIを操作できない           | ログインせずに API を呼ぶ                                                          | 自動テスト                                  |
| 外部から任意コマンドを実行できない              | spawn は `shell: false`・引数の配列・`--`（[security.md](security.md) §5）         | 自動テスト                                  |
| 任意のOSファイルを取得・削除できない            | ファイル ID 経由だけ・保存先の検証（[security.md](security.md) §8）                | 自動テスト                                  |
| Webサーバーをインターネットへ直接公開しない     | `127.0.0.1` だけで待ち受け、Funnel を使わない                                      | 自動テスト（待受）                          |
| アイドル時のCPU・メモリ使用量を測定している     | アクティビティモニタ等で測る                                                       | 実機で測定（[testing.md](testing.md) §3.3） |
| セットアップ・更新・復旧手順が文書化されている  | この文書、[operations.md](operations.md)、[troubleshooting.md](troubleshooting.md) | 文書あり（一部未検証）                      |

## 9. 決定事項と未決事項

決定事項（要件定義 §29.5）：

- セットアップスクリプトはシェルスクリプトで作ります（#54）
- LaunchAgent の plist は、テンプレートの値をスクリプトが置き換えて生成します（#52・#54）
- LaunchAgent は異常終了のときだけ 30 秒おいて再起動し、10 分間に 5 回異常終了したら起動をやめます（#52。[operations.md](operations.md) §1.1）
- launchctl での登録は利用者が行います。スクリプトは `--load` を付けたときだけ登録します
- アンインストールは設定と DB を既定で残し、削除するかを確認します（#54）

未決事項：

- Tailscale Serve のmacOS版での具体的なコマンドと、CLI の出力形式（状態の読み取り）（#58 で実機で検証する）
