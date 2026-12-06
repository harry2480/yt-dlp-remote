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

## 4. CI（§24.6）

GitHub Actionsで次を実行します。

- Biome（lint・format）
- TypeScript型チェック
- 単体テスト
- 結合テスト
- ビルド
- E2Eテスト

macOS固有の機能（launchd、Tailscale、Keychain、スリープ制御）はmacOS環境で別途検証します。

## 5. テストの配置

| 種類                  | 置き場所                                     | 実行コマンド                            |
| --------------------- | -------------------------------------------- | --------------------------------------- |
| 単体テスト（server）  | `apps/server/src/**/*.test.ts`（対象と同居） | `pnpm --filter server test:unit`        |
| 結合テスト（server）  | `apps/server/test/integration/**/*.test.ts`  | `pnpm --filter server test:integration` |
| 単体テスト（shared）  | `packages/shared/src/**/*.test.ts`           | `pnpm --filter @app/shared test:unit`   |
| E2E・共通フィクスチャ | `tests/e2e/`、`tests/fixtures/`              | 後続 Issue で整備                       |

### 5.1 結合テストの DB

結合テストは `apps/server/test/helpers/temp-database.ts` でテストごとに一時ディレクトリへ SQLite を作り、マイグレーションを適用してから使います。利用者の DB（`~/Library/Application Support/YouTubeLiveRecorder/` など）には触れません。CI では `pnpm test:integration` を `pnpm verify` の後に実行します。

## 6. 完了の基準

- 変更後は `pnpm verify` を実行し、すべて成功することを確認します。
- 録画に関わる変更では、模擬録画エンジンを使った結合テストを追加します。
- 状態遷移を変更した場合は、不正な遷移が拒否されることを単体テストで確認します。

## 7. 未決事項

- E2EのテストでPlaywrightを使う対象画面（スマートフォン幅の定義）
- カバレッジの目標値
