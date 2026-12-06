# アーキテクチャ

本書は [要件定義](要件定義.md) の §2（アーキテクチャ）・§3（技術スタック）・§21（プロジェクト構成）を実装レベルに落とし込んだ設計書です。要件と本書が食い違う場合は要件定義を優先し、本書を更新します。

## 1. 全体構成

Mac上でWebアプリ・バックエンド・DB・録画スケジューラーをすべて動かすセルフホスティング構成です。外部クラウドには依存しません。

```
iPhone / PC (Safari / PWA / Browser)
        | HTTPS
Tailscale Serve (HTTPS終端)
        | localhost:3000
+-----------------------------------------+
| macOS                                   |
|  Hono / Node.js (127.0.0.1:3000)        |
|   ├─ React静的ファイル配信（SPA）        |
|   ├─ REST API (/api/v1)                 |
|   ├─ SSE (/api/v1/events)               |
|   └─ 認証・認可                         |
|  録画ワーカー・スケジューラー          |
|  SQLite (WAL)                           |
|  yt-dlp / FFmpeg / FFprobe              |
|  Local Storage (~/Movies/...)           |
+-----------------------------------------+
```

- フロントエンドはViteでビルドし、生成された静的ファイルをHonoが配信します。Vite開発サーバーは本番では使用しません。
- REST APIとフロントエンドは同一オリジンで提供します。
- Honoは `127.0.0.1` にのみバインドします。外部公開は Tailscale Serve 経由に限定します。

## 2. 技術スタック

| 分類              | 採用                                                                                               |
| ----------------- | -------------------------------------------------------------------------------------------------- |
| 言語 / ランタイム | TypeScript / Node.js LTS                                                                           |
| フロントエンド    | React + Vite、React Router、Tailwind CSS / shadcn/ui、Lucide、TanStack Query、React Hook Form、Zod |
| バックエンド      | Hono（REST + SSE）                                                                                 |
| DB                | SQLite（better-sqlite3）、ORM・マイグレーションは Drizzle ORM、WALモード                           |
| 日時              | date-fns / @date-fns/tz（DB保存はUTC、表示はAsia/Tokyo）                                           |
| 録画              | yt-dlp、FFmpeg / FFprobe、Node.js `child_process.spawn`                                            |
| 常駐・電源        | macOS launchd（LaunchAgent）、caffeinate                                                           |
| 秘密情報          | macOS Keychain                                                                                     |
| ログ              | Pino（構造化ログ）                                                                                 |
| テスト            | Vitest（単体・結合）、Playwright（E2E）                                                            |
| Lint / Format     | Biome                                                                                              |
| パッケージ管理    | pnpm（workspace）                                                                                  |
| CI                | GitHub Actions                                                                                     |

Redis、Docker、Kubernetes、外部メッセージキュー、外部DB、Vercel、Supabase、Cloudflare Tunnel は使用しません（要件定義 §2.4・§3）。

## 3. プロジェクト構成

pnpm workspace によるモノレポです（要件定義 §21）。

```
yt-dlp-remote/
  apps/
    web/                  # React + Vite のフロントエンド
      src/
        components/  features/  hooks/  routes/  lib/
      public/
      vite.config.ts
    server/               # Hono バックエンド
      src/
        api/  auth/  config/  database/  services/
        scheduler/  monitoring/  workers/  recording/  storage/
        notifications/  system/  events/  middleware/
        main.ts
  packages/
    shared/               # web と server で共有する型・スキーマ
      src/
        schemas/  types/  constants/
  scripts/
    setup/  install/  update/  uninstall/  backup/  doctor/  lib/
  deploy/
    launchd/              # LaunchAgent の plist テンプレート
  tests/
    integration/  e2e/  fixtures/
  docs/
```

- `apps/web` と `apps/server` は `packages/shared` にのみ依存し、互いを直接 import しません。API の入出力型は `packages/shared` に定義して共有します。
- `scripts/` のサブディレクトリはセットアップ・更新・バックアップ・診断の処理を分けるための配置です。`setup/`・`install/`（LaunchAgent の plist の生成）・`uninstall/`・`backup/`・`doctor/` を実装済みで、`update/` は未実装です。共通の処理は `scripts/lib/` に置きます（[setup.md](setup.md) §2）。

### 3.1 バックエンドの責務分割

| ディレクトリ     | 責務                                                                                                                                    |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `api/`           | REST・SSEのルート定義、リクエスト検証（Zod）                                                                                            |
| `auth/`          | 単一ユーザー認証、セッション、APIトークン                                                                                               |
| `config/`        | 設定値の読み込み（§19）。Web UIから変更できない項目を管理                                                                               |
| `database/`      | SQLite接続、Drizzleスキーマ、マイグレーション、バックアップ                                                                             |
| `services/`      | 録画・予約のユースケース（状態遷移の判定を含む）、録画ファイルの自動削除の定期実行                                                      |
| `scheduler/`     | 予約の定期確認と録画ジョブ生成（§6）                                                                                                    |
| `monitoring/`    | チャンネル監視（FR-014・FR-015）。yt-dlp での配信状態の確認、確認間隔の計算、タイトルの絞り込み、監視する時間帯の判定                   |
| `workers/`       | 録画ジョブの取得と実行、再試行                                                                                                          |
| `recording/`     | yt-dlp / FFmpeg の起動、プロセス管理、進捗解析（§7）                                                                                    |
| `storage/`       | 保存先の構成（recordings / temporary / partial）、ファイル命名、許可ルート外へのパスの拒否、容量監視、自動削除の対象の判定（§8、§15.7） |
| `notifications/` | Outbox による非同期通知（§18）                                                                                                          |
| `system/`        | 依存ツール確認、電源・スリープ状態（§16）                                                                                               |
| `events/`        | SSE の配信                                                                                                                              |
| `middleware/`    | Origin検証、認証、リクエストID、エラー整形                                                                                              |
| `logging/`       | Pino による構造化ログ、ログ分類、機密情報のマスキング（§23）                                                                            |

録画エンジンは yt-dlp 依存をアダプターに閉じ込めます（要件定義 §20.3）。テスト用の模擬録画エンジンを同じインターフェースで実装します（§24.5）。

## 4. 処理フロー

### 4.1 即時録画（§2.3）

1. 利用者がWebアプリでYouTube URLを入力し、録画開始APIを呼びます。
2. Honoが認証・入力検証（動画IDの抽出と正規化）・重複確認を行います。
3. SQLiteに `recordings` を `queued` として登録し、トランザクションを確定します。
4. APIは `202 Accepted` と録画ジョブIDを返します。HTTP接続は維持しません。
5. 録画ワーカーがジョブを取得し、`spawn` で yt-dlp を起動します。
6. 進捗とステータスをSQLiteに反映し、SSEで配信します。
7. 録画が `recording` になった時点でタイトルが未設定なら、録画ワーカーが固定の oEmbed エンドポイント（§15.6、画面のプレビューと同じ取得部品）からタイトル・チャンネル名・サムネイルを非同期で取得し、タイトルが空の行に限って記録します（§8.3）。終了処理ではファイルを保存先へ移す前に取得の完了を最長 10 秒待ち、取得できていなければ `動画ID_録画開始日時` の名前で置きます。

### 4.2 予約録画（§2.3・§6）

1. Webアプリから予約APIを呼びます。
2. `schedules` にSQLiteで保存し、保存完了後に `201 Created` を返します。DB保存の完了をもって予約成立とします。
3. スケジューラーが1秒間隔で未実行予約を確認します。
4. 実行対象の予約からトランザクション内で録画ジョブを生成します。予約IDに対するジョブ生成は一意制約で二重生成を防ぎます。
   - 予約を `scheduled` の条件付きで `dispatched` に更新し、同じトランザクションで録画ジョブを作ります。メモリ上のタイマーは DB を確認するきっかけにだけ使います。
   - 開始日時から `missed_schedule_grace`（既定30分）以内なら遅延実行します。超えた予約と、終了時刻を過ぎた予約は `missed` にし、`events` に `schedule.missed` を記録します（§6.4）。
   - 同じ動画の録画が動いていて録画ジョブを作れない予約は `failed` にします。
   - 録画ジョブを作ったら録画ワーカーへ知らせ、周期を待たずに起動させます（§6.3 の2秒以内）。
5. 以降はスマートフォンとの通信を必要としません。

### 4.3 チャンネル監視と自動録画（§FR-014）

1. 監視ループは30秒ごとに、有効なチャンネルのうち確認の時期が来たものを DB から読みます。時期は `last_checked_at` と `consecutive_errors` から決めます（SQLite を正本にし、メモリ上のタイマーはきっかけにだけ使います）。
   - 基本の間隔は `channel_check_interval`（既定5分）です。エラーが続くチャンネルは連続エラー1回ごとに間隔を2倍にし、60分を上限にします。確認に成功すれば連続エラー数を0に戻し、基本の間隔に戻ります。
   - サーバーを再起動しても、最後に確認した時刻から間隔を数えます（再起動のたびに全チャンネルを確認し直しません）。
   - 定期録画ルール（§FR-015、`channel_rules`）で、確認する時間帯を絞ります。有効なルール（`enabled` が真のもの）が無いチャンネルは常に確認し、あればどれかのルールの時間帯の中だけ確認します。有効期限を過ぎたルールも数え続け、どの時間帯にも入らないものとして扱うため、有効なルールがすべて期限切れのチャンネルは確認しません（利用者の判断）。時間帯の外のチャンネルは `last_checked_at` を更新しないため、時間帯に入った直後の一巡で（間隔が過ぎていれば）すぐに確認します。
   - 時間帯の判定は `packages/shared/src/channel-rule-window.ts` の純粋関数で行います（画面の表示も同じ関数で分類します）。サーバー時刻を、設定の `timezone` に関係なく Asia/Tokyo（夏時間なし、+09:00 固定）の壁時計に直し、今日と前日に始まる時間帯（長さは最長24時間）を調べます。曜日と有効期限は開始時刻の日付で判定し、日をまたぐ時間帯も扱います。開始時刻ちょうどは中、終了時刻ちょうどは外です。
   - ルールは DB から毎回読みます（メモリ上に予約やタイマーを作りません）。ルールの変更は次の一巡から反映されます。
2. チャンネルは1件ずつ順に確認します（同時に問い合わせません）。確認の直前にチャンネルとルールを DB から読み直し、一巡の途中で無効化・削除されたもの、時間帯の外になったものは飛ばします。YouTube の API キーは使いません。
3. 確認では、検証済みのチャンネル ID から `https://www.youtube.com/channel/<ID>/live` を組み立て、yt-dlp を `spawn`（`shell: false`、絶対パス）で起動します（§15.5・§15.6）。引数は `--ignore-config --no-playlist --flat-playlist --dump-single-json --skip-download --ignore-no-formats-error --no-warnings --socket-timeout 20 -- <URL>` です。
   - 時間の上限は60秒、標準出力の上限は8MBです。超えたら確認プロセスを止め、エラーとして記録します。
   - 出力の JSON の `live_status` が `is_live`（無ければ `is_live` が真）で、`availability` が `public`、`channel_id` が監視しているチャンネルと同じもののだけを録画の対象にします。配信予定の枠（`is_upcoming`）、メンバー限定・限定公開・公開範囲が分からないもの、別のチャンネルの動画は対象にしません。
   - 「The channel is not currently live」で終わった場合は配信していない、「This live event will begin in …」などで終わった場合は配信予定として、確認の成功とみなします。それ以外の失敗は `last_error` に記録します。記録する文言は失敗の種類ごとの固定の文と、yt-dlp のエラーの最後の1行（機密情報をマスクし、長さを切ったもの）です。
   - `/live` が1本の動画に解決されず、ライブの一覧（playlist）を返すチャンネルがあります（yt-dlp の `youtube/_tab.py` のテスト「Channel with a real live tab」）。この場合は一覧の先頭10件のうち、`live_status` が `is_live`（無ければ `is_live` が真）で動画 ID が正しいものを最大3件まで候補にします。一覧の項目には公開範囲やチャンネル ID が無いため、候補ごとに検証済みの ID から組み立てた `https://www.youtube.com/watch?v=<ID>` で、同じ引数・時間の上限・出力の上限・中止の決まりに従ってもう一度 yt-dlp に問い合わせ、公開・配信中・`channel_id` が一致することを確かめてから録画の対象にします（`channel_id` が無いものも対象にしません）。候補が無ければ配信していないとみなします。候補を1件も確かめられず、うち1件でも確認に失敗したときはエラーとして記録します。
   - 【未検証】実際の yt-dlp でチャンネルの `/live` がどう返るか（配信中・配信なし・配信予定・メンバー限定、ライブの一覧を返すチャンネルの一覧の項目に `live_status` が入るか）は、実機で確かめていません（#58）。上の扱いは yt-dlp の公式の仕様と実装（テストを含む）に合わせたものです。
4. 対象の配信があれば、トランザクションの中でチャンネルの設定を読み直し、次の順に判断して録画ジョブを作ります。
   - チャンネルが削除・無効化されていれば作りません。
   - 定期録画ルールを読み直し、作成する時刻（サーバー時刻）で時間帯の中かを判定し直します。確認（最大60秒と候補の再確認）の間に時間帯が終わった、またはルールの変更で対象外になった場合は作りません（理由 `outside_window` を debug ログに出します）。録画中の録画は止めません。
   - タイトルの絞り込み：NFKC で正規化し小文字にそろえた部分一致です。含むキーワードのどれか1つに一致すれば対象（指定が無ければすべて対象）、除外キーワードに一致すれば対象にしません。正規表現は使いません。
   - 同じ `video_id` の録画が状態を問わず1件でもあれば作りません（自動では録り直しません）。録画の履歴を削除した動画も、`events` の `recording.history_deleted`（`payload.videoId`）から判断して作りません。この判定は `events` の索引を使わない走査ですが、配信を検知して同じ動画の録画が無いときだけ行い、50万件で1回あたり十数ミリ秒です。同じ動画の未実行の予約があるときも作りません（予約の側で録画します）。
   - 録画ジョブは `schedule_id` を NULL、`channel_id` に監視元のチャンネル、画質はチャンネルの `quality`、保存先は既定、終了条件は配信終了まで（`stream_end`）、配信開始の待機なし、配信開始時点からの録画は設定の `default_live_from_start`、通知は有効にして作ります。`events` に `recording.requested`（`payload.source` が `channel_monitor`）を記録します。
5. 作った録画ジョブは SSE の `recording.created` で知らせ、録画ワーカーへ知らせます。以降は即時録画と同じく、録画ワーカーが同時実行の上限などに従って実行します。
6. サーバーの停止時は、監視ループを止め、実行中の確認プロセスを止めてから（SIGKILL。確認はファイルを書かないため）録画ワーカーを止めます。止めた確認はエラーとして数えません。
7. チャンネルを削除しても自動録画の履歴は残します（`recordings.channel_id` は `ON DELETE SET NULL`）。チャンネルの定期録画ルールは削除します（`channel_rules.channel_id` は `ON DELETE CASCADE`）。
8. 時間帯が終わっても、作った録画ジョブ・録画中の録画は止めません（配信終了まで録画します）。定期録画ルールから予約（`schedules`）を前もって作ることもしません。

この監視は、配信開始を待つ処理（§FR-003 の「独自ポーリングを行わない」）とは別の処理です。

### 4.4 録画停止（§FR-007）

停止要求をDBに記録し、ジョブを `stopping` にします。録画プロセスへ正常終了を促し、子プロセスの終了を確認します。必要に応じて結合・修復を行い、FFprobeで検証してから結果を保存します。強制終了は `graceful_stop_timeout`（既定30秒）を超えた場合に限ります。

`--live-from-start` の録画は、yt-dlp が断片を並行して取得している間 SIGINT で止まらないため、`graceful_stop_timeout` 後の SIGKILL で終わります（実機で確認。[testing.md](testing.md) §3.2）。このとき映像と音声は形式別の部分ファイル（`<動画ID>.f<番号>.<拡張子>.part`）のまま残るので、録画後の処理でこれも結合します（要件定義 §7.7）。

## 5. 状態管理

### 5.1 予約ステータス（§10.1）

`scheduled` → `dispatched`（録画ジョブ生成済み）。他に `cancelled`、`missed`、`failed`。予約の最終的な録画結果は関連する `recordings` から取得します。

### 5.2 録画ステータス（§10.2・§10.3）

基本経路は次のとおりです。

```
queued → waiting → starting → recording → stopping → processing → completed
```

一時的な障害は `retrying` を経由して再実行します。復旧不能な障害は `partial` / `failed` / `interrupted` のいずれかに遷移します。その他に `cancelled`、`missed` があります。

不正な遷移は拒否します。遷移の判定はサービス層の純粋な関数に集約し、単体テストで検証します。

### 5.3 停止理由（§10.4）

ステータスとは別に `stop_reason` を保持します。`stream_ended`、`user_requested`、`scheduled_end`、`duration_limit`、`maximum_duration`、`disk_full`、`network_error`、`process_error`、`host_shutdown`、`unknown` があります。利用者が停止し、有効な動画ファイルが生成された場合は `completed` として扱えます。

### 5.4 DB の制約（§9.11）

スキーマは `apps/server/src/database/schema.ts`、マイグレーションは `apps/server/src/database/migrations/` にあります（`pnpm --filter server db:generate` で生成）。

- 日時は UTC の UNIX ミリ秒（integer）で保存します。
- 接続時に WAL モード・外部キー制約・`busy_timeout` を有効にします。
- `recordings.schedule_id` の一意制約で、同じ予約から録画ジョブを二重に生成しません。
- 同一動画 ID について、未終了の録画（queued〜processing）は部分一意制約、未実行の予約（scheduled）も部分一意制約で 1 件までにします。
- 「未実行の予約」と「未終了の録画」が同じ動画 ID で同時に存在することは、テーブルをまたぐためトリガー（`ACTIVE_VIDEO_CONFLICT`）で拒否します。予約から生成した録画（`schedule_id` が一致）は、同じトランザクションで予約を `dispatched` にするため対象外です。`dispatched` の予約は、紐づく録画が未終了の間だけ未完了とみなします（要件定義 §9.11）。
- 重複による拒否は `isActiveVideoConflict()` で判定し、API では 409 に変換します。
- 予約は物理削除せず `cancelled` にします（録画から参照されている予約の削除は外部キーで拒否）。ファイル行が残る録画の削除も拒否します。履歴の削除方式は #32 で決めます。
- マイグレーションは外部キー制約を外して適用し、最後に `foreign_key_check` で整合性を確認します。テーブルを作り直すマイグレーションの後は、重複防止のトリガーも作り直します。
- ステータス・品質・終了条件・停止理由は CHECK 制約で定義外の値を拒否します。
- 即時録画の実行条件（終了条件、待機、保存先など）も `recordings` に保持します。

## 6. プロセス管理（§7.2）

録画ジョブごとに次の情報を管理します。

- PID、プロセスグループID、プロセス開始時刻
- 録画ジョブID、実行引数、作業ディレクトリ
- 終了コード、終了シグナル

PIDだけでプロセスの同一性を判断しません。再起動後に既存PIDへ信号を送る前に、プロセス開始時刻を照合します。一致しない場合は無関係なプロセスとして扱い、停止しません。

`starting` 状態と実行識別情報を使い、DB更新とプロセス起動の不整合を復旧時に照合します（§17.2）。厳密なexactly-once実行は保証せず、重複起動の防止と復旧照合を実装します。

### 6.1 再起動時の復旧（§17.1〜17.3）

バックエンドが落ちた後は、録画プロセスの標準出力へ再接続できず、終了コードも受け取れません。そのため実行中として記録されたジョブ（`waiting` / `starting` / `recording` / `retrying` / `stopping` / `processing`）は管理を再開せず、`interrupted` として確定させます。

1. 録画ワーカーの `start()` は、最初に復旧（`recover()`）を行います。復旧が終わるまで待機キューのジョブを取得しません。これにより、同じジョブが二重に起動することを防ぎます。
2. 最後の試行が終了を記録していなければ、記録した PID を ps で調べます（判定は `recording/recovery-policy.ts`）。PID は録画プロセスの起動直後、開始時刻を調べる前に記録します。
   - 開始時刻が一致したプロセスは前回の録画プロセスです。プロセスグループへ SIGINT を送り、猶予時間内に終わらなければ SIGKILL を送ります。シグナルの前には毎回、開始時刻を照合します。リーダー（yt-dlp）が終わっても同じグループのプロセス（ffmpeg など）が残っていれば、グループが終わるまで待ちます。
   - 開始時刻が一致しない（PID が再利用された）場合、またはプロセスが無い場合は、シグナルを送りません。
   - 開始時刻を記録できていない場合と、ps が失敗した場合は、同一性を確かめられません。シグナルを送らず、書き込み中かもしれないファイルも動かしません。
3. 一時ディレクトリのファイルを `recording_files` に登録し、`partial/` へ移します。部分ファイルは削除しません。
4. ジョブを `interrupted`（停止理由は記録済みのものか `host_shutdown`、`errorCode` は `INTERRUPTED_BY_RESTART`）にし、`recording.recovered` イベントに元の `errorCode` とともに残します。試行の終了はジョブを確定させた後に記録するため、復旧の途中で落ちても次の起動で照合し直せます。
   - 前回の録画プロセスが止まったことを確かめられない場合は `errorCode` を `ORPHAN_UNVERIFIED` にします。再実行 API はこのジョブを拒否します（二重に録画しないため）。
5. `shutdown()` は実行中の復旧が終わるのを待ちます。
6. 未実行の予約は、スケジューラーの起動直後の確認で、遅延の許容時間（`missed_schedule_grace`）に従って実行するか `missed` にします（§4.2）。

中断したジョブを自動で録画し直すことはしません。利用者が再実行 API（api.md §3.2）で再実行します。

## 7. 時刻管理（§6.5）

- DBに保存する時刻はUTCです。
- UIの表示は Asia/Tokyo です。
- 実行判定の基準はサーバー時刻です。スマートフォンの端末時刻は使用しません。
- 録画の経過時間には単調増加時計を使います。

## 8. 同時実行の制御（§FR-008）

- 同時録画の上限は既定3件です（設定で変更可能）。
- 同一動画IDのアクティブな録画は部分一意制約で禁止します。
- 上限に達した録画は待機キューに入ります。待機期限を超えた場合は `missed` にします。
  - 待機期限は `missed_schedule_grace`（既定30分、§6.4）です。待機キューに入った時刻（`requested_at`）から数えます。予約由来のジョブは、スケジューラーが遅延実行の許容時間を判定してから登録します。失敗した録画を再実行する場合は、待機キューに戻す時に `requested_at` を更新します。
  - 終了時刻（`end_at`）を過ぎたジョブは、空き枠があっても起動せず `missed` にします（§6.4）。
  - `missed` にしたジョブには `error_code` に `QUEUE_WAIT_EXPIRED` または `END_TIME_PASSED` を記録します。
- キューからは予約録画を優先して取り出します。同じ種類の中では基準時刻の古い順です。実行中の録画は自動的に中断しません。
- 再試行を待っているジョブも枠を使っているものとして数え、その枠を新しいジョブに渡しません。再試行の待機を終えたジョブは、新しいジョブより先に起動します。
- 判定は `apps/server/src/workers/queue-policy.ts` の純粋関数にまとめ、ワーカーは取得のたびにその結果に従います。
- 配信開始待ちは録画ジョブとは別に、同時監視数（既定5件）で制御します。

### 8.1 保存先の容量（§8.4・§8.5）

- 新しい録画を始めるのに必要な空き容量は「`minimum_free_disk`（既定10GB）＋結合の作業領域」です。作業領域は、実行中（再試行待ちを含む）の録画の一時ファイル（`temporary/<録画ID>/`）の合計と同じ大きさと見積もります。移せずに残ったファイルや異常終了の残りは数えません。
- 録画中は最低空き容量だけを見ます。作業領域まで見ると、録画が進むほど使える容量が半分に近づくためです。
- 録画 API は、入力の検証の後に空き容量を確かめます。不足していれば `507 STORAGE_FULL` を返し、`events` に `storage.insufficient` を記録します。確かめられなければ `503 STORAGE_CHECK_FAILED` を返します。
- 録画ワーカーは、録画（再試行を含む）を始める前に空き容量を確かめます。不足していればジョブを `queued` のまま待たせます。待機期限を過ぎたら `missed`（`error_code` は `STORAGE_FULL`）にします。不足に切り替わったときに1回だけ `events` に記録し、SSE の `system.storage_warning` で知らせます。
- 空き容量は `storage_check_interval`（既定10秒）ごとに確かめ直します。それより新しい結果は使い回します。最低空き容量を下回ったら、実行中の録画を停止処理（SIGINT）で `disk_full` として終わらせます。録画済みのデータは削除しません。
- 容量を確かめられない場合は、録画データを守るため新しい録画を始めません。

### 8.2 録画ファイルの自動削除（§8.5）

- 設定 `auto_delete_recordings`（既定 `false`）が有効なときだけ、終了日時（`recordings.finished_at`）から `auto_delete_retention_days`（既定 30 日、1〜3650 日）を過ぎた `completed` の録画の動画ファイルを削除します。
- 起動時と 1 時間ごとに実行します（DB の定期バックアップの確認と同じ間隔。`services/auto-delete-service.ts`）。設定は実行のたびに DB から読み直すため、無効にすれば再起動を待たずに止まります。
- 削除は同期処理のため、1 回の実行で削除するファイルは 50 件（`MAX_DELETIONS_PER_RUN`）までにし、残りは次の実行に回します（終了日時の古い録画から）。
- 対象の判定は純粋関数（`storage/auto-delete-policy.ts`）にまとめています。
  - `completed` 以外（部分録画 `partial`・中断 `interrupted`・失敗・録画中・後処理中など）、保護（`recordings.protected`）を付けた録画、終了日時の無い録画は削除しません。
  - 検証に失敗したファイル（`verification_status` が `failed`）を 1 つでも持つ録画は、どのファイルも削除しません。
  - 完了した録画でも、削除するのは保存先の `recordings/` にある `file_type` が `video` のファイルだけです。部分ファイル（`.part`、結合の元にしたファイル）、`partial/` に置いたファイル（前の試行の動画など）、`temporary/` に残ったファイルは削除しません（CLAUDE.md「部分ファイルを自動削除しない」）。
  - 空き容量は判定に使いません。
- 削除の直前に、録画とファイルを DB から読み直して判定し直します（判定の後に保護を付けられた場合など）。録画ワーカーが扱っている録画も除きます。
- 削除前の検証は手動の削除と同じです（`recordings/` の中の、シンボリックリンクでない通常ファイルであること、dev/ino の照合。[security.md](security.md) §4）。自動削除ではさらに、保存先ルートの中にあることも確かめます（`recordings/` 自体が保存先の外へのシンボリックリンクでも消さない）。
- 削除したファイルの行は消さず `availability_status` を `deleted` にし、`recording.file_auto_deleted` イベントを記録します。録画の行（履歴）は残します。
- ファイルを削除した（または `missing` にした）録画は、既存の SSE イベント `recording.completed` をもう一度送ります。画面は録画の一覧・詳細を取り直します（新しいイベント種別は作りません、§14.1）。
- 未検証（`unverified`）の動画も対象です（FFprobe が無い環境で自動削除が働かなくならないように）。後処理中に停止して検証されないまま `completed` になった動画も対象になります。
- 削除できないファイル（`recordings/` の外への逸脱、シンボリックリンク、差し替え）の `FILE_NOT_DELETABLE` 警告は、同じファイルについてプロセスの中で 1 回だけ出します。
- ファイルが既に無ければ、自動削除したことにせず `missing` にします（アプリの外で消えたもの、§8.6）。保存先が見えない（外付けが外れている）ときは何もしません。

## 9. 依存関係のルール

- `apps/web` は `packages/shared` のみに依存します。
- `apps/server` は `packages/shared` のみに依存します。
- `recording/` 以外のモジュールは yt-dlp / FFmpeg を直接呼び出しません。
- 録画エンジンの実装はアダプターとして差し替え可能にします。

web・server・shared 間の依存方向と循環依存は、ルートの `.dependency-cruiser.cjs` で `pnpm depcruise`（`pnpm verify` に含む）が検証します。

### 9.1 フロントエンドを React + Vite で構成する理由

- 本アプリは Mac 上の Hono が API と画面を同一オリジンで配信します（§1）。画面はビルド済みの静的ファイルで足り、サーバーサイドレンダリングや Node.js の常駐サーバーを画面のために追加する必要がありません。
- Vite の出力（`apps/web/dist`）を Hono が配信するだけで済み、常駐プロセスを Hono の1つに保てます（要件定義 §20.2）。
- テンプレート由来の Next.js + Prisma（jokes サンプル）は要件定義 §3・§21 の構成と一致しないため削除しました。DB は server 側の Drizzle ORM + SQLite に一本化します。
- UI の共通部品は shadcn/ui の設定（`apps/web/components.json`）とテーマ（`src/styles/globals.css`）だけを残し、部品そのものは画面の実装時（#42 以降）に必要な分だけ追加します。

## 10. 未決事項

- 画面の状態管理の詳細（TanStack Query のキー設計）
- 録画エンジンの具体的なインターフェース
- 採用するSSEライブラリの有無
- 結合（FFmpeg concat）の互換性判定ロジック
- 再起動で中断した録画を、配信が続いていれば自動で録画し直すか（現在は `interrupted` にして利用者の再実行を待つ）

これらは Phase 0（技術検証）の結果を見て決定し、本書に反映します（要件定義 §29.2）。
