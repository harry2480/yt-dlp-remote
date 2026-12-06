# テスト方針

要件定義 §24（テスト要件）に基づく方針です。

## 1. 種類と対象

| 種類            | 対象                                       | ツール                 |
| --------------- | ------------------------------------------ | ---------------------- |
| 単体テスト      | ロジック（純粋関数、状態遷移、判定）       | Vitest                 |
| 結合テスト      | API・DB・録画ワーカー・プロセス管理・認証  | Vitest                 |
| E2Eテスト       | 画面からの操作（スマートフォン相当の画面） | Playwright             |
| macOS実機テスト | launchd、Tailscale、Keychain、スリープ制御 | 手動（チェックリスト） |

### 1.1 単体テストの対象（§24.1）

- YouTube URLの正規化、動画IDの検証
- CLI引数の生成
- 画質の選択
- 日時変換
- 予約の実行判定、遅延実行の判定
- 状態遷移
- リトライ判定
- 停止理由の判定
- 重複録画の防止
- ファイルパスの検証
- ストレージ容量の判定
- 認証・トークンの検証

### 1.2 結合テストの対象（§24.2）

- APIからのジョブ登録
- 録画ワーカーの起動
- 予約からのジョブ生成
- SQLiteへの永続化
- 録画停止
- 子プロセスの管理
- ファイルの検証
- 異常終了からの復旧
- 重複リクエストの処理
- SSEの再接続
- 認証・認可、CSRF対策
- DBのバックアップと復元
- Discord通知

### 1.3 E2Eテストの対象（§24.3）

- スマートフォン相当の画面からの即時録画
- 時間指定録画、配信開始待機
- 予約の変更・キャンセル
- 録画停止、録画履歴の確認
- ストレージ容量の確認
- ログイン・ログアウト
- オフライン状態の表示
- 複数同時録画

スマートフォン相当の画面は、Playwright の `iPhone 13` の端末設定（画面 390×664、タッチ操作、モバイルの User-Agent）を Chromium で動かして再現します。実行方法と構成は §5.2 を参照してください。

## 2. 模擬録画エンジン（§24.5）

実際のYouTubeへのアクセスを必要としない模擬録画エンジンを実装し、テストで使います。次の状況を再現できるようにします。

- 正常録画
- 配信開始の遅延
- 進捗出力
- 異常終了
- 部分ファイルの生成
- 停止要求
- 通信障害
- 長時間実行

実装は `apps/server/test/fixtures/mock-ytdlp.mjs` です。yt-dlp と同じ引数を受け取り、`MOCK_YTDLP_SCENARIO`（`normal` / `delayed-start` / `crash` / `network-error` / `long` / `ignore-sigint`）で動作を切り替えます。結合テストでは `test/helpers/mock-engine.ts` の `createMockEngine()` で録画エンジンとして使います。
E2E では同じ模擬を `tests/e2e/support/mock-tool.mjs` から呼びます（§5.2）。

CIで実際のYouTube配信を使った録画試験は行いません。実配信での試験は、権利上問題のないテスト配信を使って手動で行います。

## 3. macOS実機テスト（§24.4）

CIでは検証できないため、リリース前に手動で確認します。

- 外出先のiPhoneからTailscale経由で接続し、モバイル回線から即時録画する
- 予約登録後にiPhoneを機内モードにする、またはTailscaleを切断する
- iOS ショートカットからの録画・予約の登録と、圏外での失敗表示（[ios-shortcut.md](ios-shortcut.md) §8）
- Macの画面ロック中・ディスプレイ消灯中に録画する
- 配信開始の遅延、録画中のネットワーク切断
- yt-dlp・FFmpegの異常終了
- バックエンドの異常終了、Mac再起動
- ディスク容量不足
- 録画停止後の動画ファイルをMac上の再生ソフトで確認（スマートフォンでの再生はP2のため対象外）
- チャンネル監視：実際の yt-dlp にチャンネルの `/live` の URL を渡したときの出力（配信中・配信なし・配信予定・メンバー限定、ライブの一覧を返すチャンネル）と、確認1回あたりの時間・アクセス量（[architecture.md](architecture.md) §4.3）
- アイドル時のCPU・メモリ計測
- 複数同時録画時の負荷計測

### 3.1 実施記録

本アプリを通さず、yt-dlp を手で実行して確かめた結果です（要件定義 §29.2）。確認元はシェルの履歴と、保存された動画ファイルです。コマンドの出力は残っていません。

| 確認日                 | 項目                                          | 結果                                                                                                                       | 関連 Issue |
| ---------------------- | --------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------- |
| 2026-06-18〜2026-11-21 | YouTube ライブの録画                          | 確認済み。`yt-dlp --live-from-start <URL>` で 7 件の配信を録画し、0.2〜3 GB の動画ファイルができた                         | #17        |
| 2026-06-18〜2026-11-21 | 配信開始時点からの録画（`--live-from-start`） | 確認済み。上記 7 件で使用した。配信ごとの DVR 設定の違いや、遡れなかったときのフォールバックは確かめていない               | #17        |
| 2026-06-18〜2026-11-21 | FFmpeg による映像と音声の結合                 | 確認済み。上記の録画で、yt-dlp が FFmpeg を使って MP4・MKV・WebM に結合した                                                | #17・#18   |
| －                     | 配信開始待機（`--wait-for-video`）            | 未確認                                                                                                                     | #17        |
| 2026-06-18〜2026-11-21 | 録画停止（SIGINT）での動画生成と終了時間      | 動画の生成は確認済み（利用者の報告）。録画中に Ctrl+C で止めても、再生できる動画が残った。止まるまでの時間は記録していない | #18        |
| －                     | 親の終了後に FFmpeg 子プロセスが残らないこと  | 未確認                                                                                                                     | #18        |
| －                     | 異常終了後の部分ファイルの読み取り            | 未確認                                                                                                                     | #18        |

- 確認したときの yt-dlp のバージョンは記録が残っていません。Homebrew の yt-dlp を随時更新して使っていました。2026-12-06 時点の版は yt-dlp 2026.08.19、FFmpeg 8.1.1（どちらも `/opt/homebrew/bin`）です。
- 本アプリの最低版は yt-dlp 2025.03.21 です（[security.md](security.md) §5）。

## 4. CI（§24.6）

GitHub Actionsで次を実行します。

- Biome（lint・format）
- TypeScript型チェック
- 単体テスト
- 結合テスト
- ビルド
- E2Eテスト（`pnpm verify` の中で実行する）

E2E の Chromium は、Playwright のバージョンをキーに `~/.cache/ms-playwright` をキャッシュし、ヘッドレス用のシェル（`--only-shell`）だけを入れて取得量を抑えます。OS のライブラリはキャッシュできないため、毎回 `playwright install-deps` で入れます。失敗したときは `playwright-report/` と `test-results/`（トレース・スクリーンショット）を成果物として 7 日間残します。

macOS固有の機能（launchd、Tailscale、Keychain、スリープ制御）はmacOS環境で別途検証します。

## 5. テストの配置

| 種類                 | 置き場所                                     | 実行コマンド                            |
| -------------------- | -------------------------------------------- | --------------------------------------- |
| 単体テスト（server） | `apps/server/src/**/*.test.ts`（対象と同居） | `pnpm --filter server test:unit`        |
| 結合テスト（server） | `apps/server/test/integration/**/*.test.ts`  | `pnpm --filter server test:integration` |
| 単体テスト（shared） | `packages/shared/src/**/*.test.ts`           | `pnpm --filter @app/shared test:unit`   |
| E2E                  | `tests/e2e/{機能名}.spec.ts`                 | `pnpm test:e2e`                         |

### 5.1 結合テストの DB

結合テストは `apps/server/test/helpers/temp-database.ts` でテストごとに一時ディレクトリへ SQLite を作り、マイグレーションを適用してから使います。利用者の DB（`~/Library/Application Support/YouTubeLiveRecorder/` など）には触れません。CI では `pnpm test:integration` を `pnpm verify` の後に実行します。

### 5.2 E2E

#### 前提

初回（と `@playwright/test` の更新後）に Chromium を入れます。

```sh
pnpm exec playwright install chromium
```

#### 実行

```sh
pnpm test:e2e                                            # すべて（pnpm verify にも含む）
pnpm exec playwright test tests/e2e --grep "予約"         # 名前で絞る
pnpm exec playwright test tests/e2e/recording.spec.ts --headed  # ブラウザを表示して動かす
pnpm exec playwright show-trace test-results/<テスト名>/trace.zip  # 失敗したテストのトレースを見る
```

1 回の実行は 1〜2 分です。時間指定録画のテストは、分単位の開始日時になるまで最大 70 秒ほど待ち、そのあと配信開始の模擬の待機（20 秒）を待ちます。

#### 構成

| ファイル                                   | 役割                                                                                                 |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| `playwright.config.ts`                     | 端末（iPhone 13 相当・Chromium）、タイムゾーン（Asia/Tokyo）、サーバーの起動（`webServer`）          |
| `tests/e2e/support/start-server.mjs`       | 一時ディレクトリを用意し、画面をビルドして、本番と同じ `node --import tsx src/main.ts` で起動する    |
| `tests/e2e/support/mock-tool.mjs`          | 模擬の yt-dlp・FFmpeg・FFprobe（§2 の模擬を呼ぶ）。動画 ID の先頭 1 文字で録画の動作を選ぶ           |
| `tests/e2e/support/configure-settings.mjs` | 起動前に一時 DB の設定を E2E 向けにする（最低空き容量）                                              |
| `tests/e2e/support/environment.ts`         | ポート（空いているものを選ぶ。`YTLR_E2E_PORT` で固定）・一時ディレクトリ・テスト用の管理者パスワード |
| `tests/e2e/support/fixtures.ts`            | 外部への通信の遮断、動画情報の取得の差し替え、ログインと後片付け                                     |
| `tests/e2e/support/pages.ts`               | 画面の操作（ボトムナビ、録画・予約の登録、一覧の行の取り出し）                                       |

サーバーの起動（`start-server.mjs`）は次のとおりです。本番の起動経路に E2E 専用の分岐は入れず、環境変数だけを差し替えます。

1. 一時ディレクトリ（`$TMPDIR/ytlr-e2e-*`）に `data/`（DB・ログ、`YTLR_DATA_DIR`）・`recordings/`（`YTLR_RECORDINGS_DIR`）・`web/`（`YTLR_WEB_DIR`）・`bin/` を作る
2. `bin/` に yt-dlp・ffmpeg・ffprobe のラッパーを書き、`YTLR_YTDLP_PATH` などに絶対パスで渡す。ラッパーは node を絶対パスで呼ぶ（サーバーは子プロセスの PATH を絞るため）
3. 画面を `web/` へビルドする（`apps/web/dist` は動いている本番が配信している可能性があるため触らない）
4. `set-admin-password --stdin` でテスト用の管理者パスワードを一時 DB に設定する
5. `configure-settings.mjs` が本番と同じ設定サービスで、最低空き容量を設定できる最小値（1GB）にする。手元や CI の空きが少なくても録画を始められるようにするため
6. サーバーを `127.0.0.1:<ポート>` で起動する。ポートは設定の読み込み時に空いているものを OS に選ばせ（`YTLR_E2E_PORT` を指定すればそれを使う）、別の worktree の E2E と同時に動かしてもぶつからないようにする。`YTLR_PUBLIC_ORIGIN` は `http://127.0.0.1:<ポート>`
7. Playwright が終了の合図（SIGTERM）をプロセスグループに送ると、サーバーを止めて一時ディレクトリを消す

Playwright の親プロセスが SIGKILL などで落ちると、サーバーや一時ディレクトリが残ることがあります。次で確かめて片付けます（一時ディレクトリには E2E のデータしか入っていません）。

```sh
pgrep -fl 'tests/e2e/support/start-server.mjs|src/main.ts'   # 残ったプロセスを探す
ps eww <PID> | grep -o 'YTLR_DATA_DIR=[^ ]*'                  # E2E のサーバーなら ytlr-e2e-* を指す
kill <PID>                                                    # SIGTERM で止める（サーバーは録画を止めてから終わる）
ls -d "${TMPDIR:-/tmp}"/ytlr-e2e-*                           # 残った一時ディレクトリ。サーバーを止めてから消す
```

本番のサーバー（LaunchAgent）も `src/main.ts` で動くため、`pkill` でまとめて止めず、`YTLR_DATA_DIR` で E2E のサーバーだと確かめてから止めてください。

模擬録画エンジンの動作は、テストで作る動画 ID（`uniqueVideoId()`）の先頭 1 文字で選びます。サーバーは秘密情報を渡さないよう子プロセスへ環境変数を引き継がない（要件定義 §15）ため、`MOCK_YTDLP_SCENARIO` はラッパーの中で決めます。

| 先頭 | 動作                                                    | 使うテスト                       |
| ---- | ------------------------------------------------------- | -------------------------------- |
| `L`  | `long`：止められるまで録画を続ける                      | 即時録画・録画停止・複数同時録画 |
| `W`  | `delayed-start`：配信開始を 20 秒待ってから録画を続ける | 配信開始待機・時間指定録画       |
| `N`  | `normal`：すぐに録画を終えて正常終了する                | 履歴確認、予約の変更・取消       |

#### 実 YouTube へ接続しないための決まり

- サーバーの録画・依存ツールの確認は、すべて模擬のラッパーを呼ぶ
- 画面から外部のオリジン（YouTube のサムネイルなど）への通信は、`page.route` で止める
- 動画情報の取得（`POST /api/v1/metadata/resolve`）は、サーバーが YouTube の oEmbed を呼ぶため、ブラウザ側で「情報を取得できなかった」応答に差し替える（登録はできる。要件定義 §12.4）
- Service Worker は止める（`page.route` で差し替えられなくなるため）

#### 書き方

- 置き場所は `tests/e2e/{機能名}.spec.ts`。ロケーターは `getByRole`・`getByLabel`・`getByText` を優先し、テスト専用の `data-testid` は使わない。足りないラベルは、アクセシビリティの改善として画面に足す
- 作るデータは `uniqueVideoId()` で一意にする
- 待ち合わせは `expect(...).toContainText()` などの web-first assertion で行い、固定の sleep は使わない
- 録画の同時実行数の上限（既定 3）を共有する 1 つのサーバーを使うため、テストは 1 つずつ順に動かす。`loggedInPage` を使うと、テストの終わりに残った録画を止める

## 6. 完了の基準

- 変更後は `pnpm verify` を実行し、すべて成功することを確認します。
- 録画に関わる変更では、模擬録画エンジンを使った結合テストを追加します。
- 状態遷移を変更した場合は、不正な遷移が拒否されることを単体テストで確認します。

## 7. 未決事項

- カバレッジの目標値
