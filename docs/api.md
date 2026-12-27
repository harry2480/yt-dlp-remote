# API設計

要件定義 §11 に基づくREST API仕様です。実装前に確定させる項目は末尾の「未決事項」に分けています。

## 1. 共通仕様

- ベースパス：`/api/v1`
- 形式：JSON
- 同一オリジン。HTTPS経由（Tailscale Serve）
- 入力はZodで検証する（スキーマは `packages/shared/src/schemas` に置く）
- 認証・認可が必要。未認証は `401`
- 更新系APIは冪等性を考慮する（重複登録防止）
- 一覧APIはページネーションを持つ
- 変更系リクエストはOrigin検証を行う（[security.md](security.md) §4）
- 応答には既定で `Cache-Control: no-store` を付ける（エラー応答を含む）。個別に値を付ける応答（録画ファイルの配信は `private, no-cache`、SSE は `no-cache`）はその値を使う
- 録画APIは `202`、予約APIは `201` を返す

### 1.1 録画要求と取得完了の区別

`202 Accepted` は録画要求がDBに永続化されたことを意味します。動画取得の成功を意味しません。

`201 Created`（予約）も同様に、DB保存の完了をもって予約成立とします。予約の実行結果は予約取得APIまたはSSEで確認します。

### 1.2 エラー

| HTTP Status | 用途                                                   |
| ----------- | ------------------------------------------------------ |
| 400         | 入力不正                                               |
| 401         | 未認証                                                 |
| 403         | 権限不足（APIトークンのスコープ不足を含む）            |
| 404         | 対象なし                                               |
| 409         | 重複・状態競合（例：同一動画IDの録画が既に実行中）     |
| 422         | 実行条件不成立（例：依存ツールが不足、録画受付停止中） |
| 429         | リクエスト過多（ログイン試行の制限を含む）             |
| 500         | 内部エラー                                             |
| 503         | サービス利用不可（DB障害時の新規実行停止を含む）       |
| 507         | ストレージ容量不足                                     |

エラーレスポンスは次の形式です。リクエスト ID は全レスポンスの `X-Request-Id` ヘッダーで返し、ログと突き合わせられるようにします。`details` は入力検証の詳細など、必要な場合だけ付けます。内部エラー（500）では原因を返さず、ログにだけ記録します。

```json
{
	"error": {
		"code": "RECORDING_CONFLICT",
		"message": "同じ動画の録画または予約が既に登録されています"
	}
}
```

| code                      | HTTP | 意味                                                     |
| ------------------------- | ---- | -------------------------------------------------------- |
| `VALIDATION_ERROR`        | 400  | 入力形式の不正（`details` に Zod の検証結果）            |
| `INVALID_YOUTUBE_URL`     | 400  | 対応していない URL（`details.reason` に理由）            |
| `RECORDING_CONFLICT`      | 409  | 同一動画 ID の未完了の録画・予約がある（§9.11）          |
| `RECORDING_NOT_FOUND`     | 404  | 録画ジョブが存在しない                                   |
| `RECORDING_NOT_STOPPABLE` | 409  | 終了済みの録画を停止しようとした                         |
| `SCHEDULE_NOT_FOUND`      | 404  | 予約が存在しない                                         |
| `SCHEDULE_NOT_EDITABLE`   | 409  | 実行を開始した予約を変更・取消しようとした               |
| `SCHEDULE_IN_PAST`        | 400  | 録画開始日時が過去                                       |
| `INVALID_END_CONDITION`   | 400  | 終了時刻が録画開始日時以前                               |
| `STORAGE_FULL`            | 507  | 保存先の空き容量不足（`details` に空き容量と必要量）     |
| `STORAGE_CHECK_FAILED`    | 503  | 保存先の空き容量を確かめられない                         |
| `TOO_MANY_CONNECTIONS`    | 503  | SSE の同時接続数の上限に達した                           |
| `RECORDING_NOT_RETRYABLE` | 409  | 失敗・中断以外の録画を再実行しようとした                 |
| `RECORDING_ACTIVE`        | 409  | 未終了の録画の履歴・ファイルを削除しようとした           |
| `RECORDING_HAS_FILES`     | 409  | ファイルが残る録画の履歴を削除しようとした               |
| `FILE_NOT_FOUND`          | 404  | 録画ファイルが存在しない                                 |
| `FILE_NOT_DELETABLE`      | 409  | 削除できる場所にないファイルを削除しようとした           |
| `STORAGE_UNAVAILABLE`     | 503  | 保存先が設定されていない                                 |
| `SETTING_NOT_EDITABLE`    | 400  | 画面から変更できない設定を変更しようとした               |
| `INSUFFICIENT_SCOPE`      | 403  | API トークンのスコープ不足・トークンで使えない API       |
| `CHANNEL_CONFLICT`        | 409  | 同じチャンネル ID が登録済み                             |
| `CHANNEL_NOT_FOUND`       | 404  | チャンネルが存在しない                                   |
| `CHANNEL_RULE_NOT_FOUND`  | 404  | 定期録画ルールが存在しない（別のチャンネルのものを含む） |
| `API_TOKEN_NOT_FOUND`     | 404  | 失効させる API トークンが存在しない                      |
| `INTERNAL_ERROR`          | 500  | 内部エラー                                               |

## 2. 認証API

| Method | Endpoint           | 用途                                     |
| ------ | ------------------ | ---------------------------------------- |
| POST   | `/auth/login`      | ログイン（セッションCookieを発行）       |
| POST   | `/auth/logout`     | ログアウト（セッションを失効）           |
| GET    | `/auth/session`    | セッション確認                           |
| POST   | `/auth/password`   | パスワード変更（セッションでだけ使える） |
| GET    | `/auth/tokens`     | APIトークン一覧                          |
| POST   | `/auth/tokens`     | APIトークン発行（平文は発行時のみ返す）  |
| DELETE | `/auth/tokens/:id` | APIトークン失効                          |

初回の管理者設定はMac上のローカルセットアップコマンドで行い、APIからは行いません（§15.2）。

```sh
pnpm --filter server admin:set-password            # 対話入力（エコーしない）
printf '%s' "$PASSWORD" | pnpm --filter server admin:set-password --stdin
```

- セットアップコマンドとサーバーの起動時に、データのルートと `database/` を 0700、DB ファイルと存在する `-wal`・`-shm` を 0600 にします（既存のものも絞ります）。
- パスワードは 12〜256 文字。Argon2id（m=19456, t=2, p=1）のハッシュだけを `settings` に保存します。Mac 上のコマンドで再設定すると、既存のセッションと API トークンはすべて失効します（画面からの変更は下記）。
- `POST /auth/login`（`{ "password": "..." }`）に成功すると `__Host-livekeeper_session` Cookie（HttpOnly・Secure・SameSite=Strict・Path=/、有効期限は設定 `session_expiration`、既定 30 日）を発行します。応答の `expiresAt` はその期限です。DB にはトークンの SHA-256 ハッシュだけを保存します。
- 失敗が 15 分間に 5 回に達すると、`429`（`TOO_MANY_LOGIN_ATTEMPTS`、`Retry-After` 付き）を返します。照合中の試行も回数に含めるので、並列に送っても上限を超えて照合されません。単一ユーザーのため接続元を問わず合算します。そのため、Tailnet 内の別の端末からの失敗で管理者が一時的にログインできなくなることがあります。このリスクは受け入れる設計です。急いで解除する場合はサーバーを再起動します（回数はメモリ上でだけ数えています）。
- パスワードは Unicode の NFC に正規化してから照合します（端末による濁点などの表現の違いを吸収します）。
- 管理者パスワードが未登録の場合と、保存されたハッシュが壊れていて照合できない場合は `503`（`ADMIN_NOT_CONFIGURED`）を返します。照合できない場合は失敗回数に数えず、security ログに `ADMIN_HASH_INVALID` を残します。
- 有効期間（`session_expiration`）はログインのたびに設定から読みます。有効期間を短くすると、既存のセッションも作成日時＋現在の有効期間を過ぎたものは無効になります（`401`）。`GET /auth/session` の `expiresAt` は、作成時の期限と作成日時＋現在の有効期間の早い方です。短くしたときは既存のセッションの期限を DB 上でも切り詰めるので、後で長く戻しても失効したセッションは復活しません。有効期間を長くしても、既存のセッションの期限は延びません。
- ログインのたびに、期限切れのセッション（作成日時＋現在の有効期間を過ぎたものを含む）と失効済みのセッションを削除します。
- `/auth/login`・`/auth/logout`・`/auth/session` 以外の API は、有効なセッションが無いと `401`（`UNAUTHENTICATED`）を返します。新しい API を追加したときに認証の付け忘れが起きないよう、`/api/v1/*` 全体を既定で保護しています。
- `POST /auth/password`（`{ "currentPassword": "...", "newPassword": "..." }`）でパスワードを変更します。成功すると `204` を返し、この要求のセッション以外をすべて失効させます。API トークンは失効させません。API トークンでは使えません（`403`）。
  - 現在のパスワードが違うときは `400`（`INVALID_CURRENT_PASSWORD`）。ログインと同じ試行回数制限で数え、上限に達すると `429`（`TOO_MANY_LOGIN_ATTEMPTS`）を返します。
  - 新しいパスワードが 12〜256 文字でないときは `400`（`PASSWORD_POLICY`）。
- 復旧コード（要件定義 §15.2）
  - `GET /auth/recovery-code` は `{ "issuedAt": "<ISO 8601>" | null }` を返します。
  - `POST /auth/recovery-code`（`{ "currentPassword": "..." }`）は `201` で `{ "code": "XXXX-XXXX-XXXX-XXXX-XXXX-XXXX", "issuedAt": "..." }` を返します（`Cache-Control: no-store`）。平文はこの応答でだけ返し、DB には SHA-256 のハッシュだけを保存します。発行し直すと前のコードは使えなくなります。現在のパスワードの誤りは `400`（`INVALID_CURRENT_PASSWORD`）、試行回数の上限は `429`。API トークンでは使えません（`403`）。
  - `POST /auth/reset-password`（`{ "recoveryCode": "...", "newPassword": "..." }`）はログインせずに使えます。成功すると `204` を返し、復旧コードを使えなくし、すべてのセッションを失効させます。API トークンは失効させません。コードは大文字・小文字、ハイフン・空白の有無を問いません。コードが違う・未発行のときは `400`（`INVALID_RECOVERY_CODE`）で、ログインと同じ試行回数制限で数えます。新しいパスワードの長さ違反は `400`（`PASSWORD_POLICY`、コードは消費しない）。
  - 復旧コードも無くした場合は、Mac 上で `pnpm --filter server admin:set-password` を実行して再設定します（すべてのセッション・API トークン・復旧コードが失効します）。
- 変更系リクエスト（GET / HEAD / OPTIONS 以外）は、`Origin` のホストがリクエスト先と一致する場合だけ受け付けます。`Origin` が無い場合は `Sec-Fetch-Site` が `same-origin` / `none` のときだけ受け付け、それ以外は `403`（`ORIGIN_NOT_ALLOWED`）を返し、security ログに記録します（§15.4）。
- 公開オリジン（例：`https://<mac>.<tailnet>.ts.net`）を設定すると、`Origin` がそれと完全に一致する場合だけ受け付けます。スキームまで比較し、Host ヘッダーは信用しません（DNS リバインディング対策）。公開オリジンは起動時に環境変数 `LIVEKEEPER_PUBLIC_ORIGIN`（カンマ区切りで複数可）から読みます。未設定のときは、起動時に security ログへ警告（`PUBLIC_ORIGIN_NOT_SET`）を残し、`GET /system` の `publicOriginConfigured` を `false` にします。

### 2.1 APIトークン

iOS ショートカットなどから、最小限の権限で録画・予約を登録するためのトークンです（§15.3、§9.7）。

- 発行・一覧・失効（`/auth/tokens`）はセッションでだけ使えます。API トークンでトークンを発行・失効することはできません（`403`）。
- `POST /auth/tokens`（`{ "name": "iPhone", "scopes": ["recordings:create"], "expiresInDays": 365 }`）は `201` を返し、平文のトークン（`token`、`livekeeper_` で始まる 48 文字）をこの応答でだけ返します（`Cache-Control: no-store`）。DB にはトークンの SHA-256 ハッシュだけを保存します。
  - `name`：1〜100 文字
  - `scopes`：下表から 1 つ以上（重複は不可）
  - `expiresInDays`：1〜3650 日。省略すると 365 日。無期限のトークンは発行しません。
- `GET /auth/tokens` は失効・期限切れを含む一覧（新しい順）を返します。平文のトークンは含めません。各項目は `id`・`name`・`scopes`・`createdAt`・`lastUsedAt`・`expiresAt`・`revokedAt` です。
- `DELETE /auth/tokens/:id` で個別に失効させます（失効後の項目を返します。既に失効していてもそのまま返します）。無ければ `404`（`API_TOKEN_NOT_FOUND`）。
- 使い方：`Authorization: Bearer <トークン>` を付けて送ります。このヘッダーがある要求は API トークンだけで認証し、Cookie は見ません。
  - トークンが正しくない・失効・期限切れ・形式違いのときは `401`（`UNAUTHENTICATED`、`WWW-Authenticate: Bearer`）を返します。
  - スコープが足りない、または API トークンで使えない API には `403`（`INSUFFICIENT_SCOPE`、`details.requiredScope`）を返します。
- 使うたびに最終利用日時（`lastUsedAt`）を記録します（1 分以内の再利用では更新を間引きます）。
- 管理者パスワードを変更すると、セッションとあわせてすべての API トークンを失効させます（セッションを奪われた間に発行されたトークンを残さないため）。変更後はトークンを発行し直します。
- 不正なトークンの警告（security ログの `API_TOKEN_INVALID`）は 1 分に 1 件に間引き、間引いた件数を `suppressedCount` に残します。
- API トークンで使える詳細の API（`/:id`）は、ID が UUID の形式のものに限ります。将来 1 段の API を足しても、表に載せない限りトークンでは使えません。
- API トークンの要求（`Authorization` ヘッダー付き）は Origin 検証の対象外です。ブラウザは別オリジンから `Authorization` ヘッダーを付けて送れず（CORS を許可していない）、認証に Cookie を使わないため CSRF になりません。ログインなどセッションなしで使える API は、ヘッダーがあっても従来どおり Origin を検証します。
- トークンの平文・失敗時の値はログに出しません。`livekeeper_` で始まる文字列はマスキングの対象です。

| スコープ            | 使える API                               |
| ------------------- | ---------------------------------------- |
| `recordings:create` | `POST /recordings`（録画の登録）         |
| `recordings:read`   | `GET /recordings`、`GET /recordings/:id` |
| `schedules:create`  | `POST /schedules`（予約の登録）          |
| `schedules:read`    | `GET /schedules`、`GET /schedules/:id`   |

上記以外の API（停止・削除・再実行・録画ログ・設定・システム・SSE・メタデータ取得・トークンの管理）は、API トークンでは使えません。iOS ショートカットには `recordings:create`（必要なら `schedules:create`）だけを付けます。ショートカットの組み立て手順は [ios-shortcut.md](ios-shortcut.md) にあります。

## 3. 録画API

| Method | Endpoint                                 | 用途                                     |
| ------ | ---------------------------------------- | ---------------------------------------- |
| GET    | `/recordings`                            | 録画一覧（検索・絞り込み・並び替え）     |
| POST   | `/recordings`                            | 即時録画                                 |
| GET    | `/recordings/:id`                        | 録画詳細                                 |
| PATCH  | `/recordings/:id`                        | 保護の付け外し（自動削除の対象外にする） |
| POST   | `/recordings/:id/stop`                   | 録画停止                                 |
| POST   | `/recordings/:id/retry`                  | 再実行                                   |
| DELETE | `/recordings/:id`                        | 履歴削除（動画ファイルは削除しない）     |
| DELETE | `/recordings/:id/files/:fileId`          | ファイル削除（録画中のファイルは不可）   |
| GET    | `/recordings/:id/logs`                   | 録画ログ                                 |
| GET    | `/recordings/:id/files/:fileId/video`    | 動画再生（Range 対応）                   |
| GET    | `/recordings/:id/files/:fileId/download` | 動画のダウンロード（Range 対応）         |

録画履歴の削除と動画ファイルの削除は別のAPIです（§FR-011）。

### 3.1 録画開始リクエスト例

```json
{
	"url": "https://www.youtube.com/watch?v=VIDEO_ID",
	"quality": "1080p",
	"liveFromStart": true,
	"waitForLive": true,
	"endCondition": {
		"type": "stream_end"
	}
}
```

入力の型は `packages/shared/src/schemas/recording.ts`（Zod）で定義し、web と server で共有します。省略時の既定値は `quality: "1080p"`、`liveFromStart: true`、`waitForLive: true`、`endCondition: { "type": "stream_end" }`、`notificationEnabled: false` です（§19）。`endCondition.type` は `stream_end` / `end_at`（`endAt` にオフセット付き ISO 8601）/ `duration`（`durationSeconds`、24 時間以内）/ `manual` です。

成功時は `202 Accepted` と `{ "id": "<録画ジョブID>", "status": "queued" }` を返します。録画は録画ワーカーが DB から取得して実行し、API は完了を待ちません。

### 3.2 停止・再実行

- `POST /recordings/:id/stop`：停止要求を記録し、`202` と `{ "id", "status" }` を返します（§FR-007）。
  - 実行中のジョブは `stopping` にし、録画ワーカーが録画プロセスへ SIGINT を送ります。`graceful_stop_timeout`（既定 30 秒）以内に終了しなければ、プロセスグループへ SIGKILL を送ります。
  - シグナルを送る前に、PID と OS 上のプロセス開始時刻（`ps -o lstart`）を照合します。一致しなければシグナルを送らず、`PROCESS_MISMATCH` をログに残します（§7.2）。
  - ps 自体が失敗して開始時刻を調べられない場合は、まだ回収していない子プロセスのハンドルを根拠にシグナルを送ります。子プロセスは回収されるまで PID が再利用されないためです。開始時刻による照合は、再起動後の復旧（#38）で前回のプロセスを扱うときに必須になります。
  - 実行前（`queued`）のジョブは、そのまま `cancelled` にします。
  - 停止理由は `user_requested` として記録し、自動で再試行しません（§7.5）。停止後に有効なファイルがあれば `completed` になります。
  - 既に `stopping` のジョブには同じ応答を返します。終了済みのジョブと、後処理中（`processing`）のジョブには `409`（`RECORDING_NOT_STOPPABLE`）、存在しないジョブには `404`（`RECORDING_NOT_FOUND`）を返します。
- `POST /recordings/:id/retry`：失敗（`failed`）・中断（`interrupted`）した録画ジョブを、同じ設定のまま `queued` に戻し、`202` と `{ "id", "status" }` を返します。
  - 対象は状態遷移表で `queued` へ戻せる `failed` / `interrupted` だけです。`partial` / `missed` / `completed` / `cancelled` と未終了のジョブには `409`（`RECORDING_NOT_RETRYABLE`、`details.status`）を返します。終了時刻（`end_at`）を過ぎた録画も、すぐ `missed` になるため `409`（`RECORDING_NOT_RETRYABLE`、`details.reason: "end_passed"`）を返します。再起動時の復旧で前回の録画プロセスが止まったことを確かめられなかった録画（`errorCode: ORPHAN_UNVERIFIED`）も、二重に録画しないため `details.reason: "orphan_unverified"` で拒否します。`partial` と `missed` を対象に加えるかは未決です（§7）。
  - 自動リトライの回数（`retryCount`）、前回のエラー、停止理由、開始・終了日時を消します。待機期限は再実行した時刻から数えます。試行番号は前回の続きから振ります。
  - 同じ動画の未終了の録画があれば `409`（`RECORDING_CONFLICT`）を返します（§9.11）。空き容量が不足していれば `507`（`STORAGE_FULL`）を返します。
  - 手動停止済みのジョブは自動リトライしません（§7.5）。利用者がこの API で再実行することはできます。

### 3.3 一覧・詳細・ログ

- `GET /recordings`：`{ items, total }` を返します。`total` は絞り込み後の総数です。
  - 絞り込み：`status`（カンマ区切りで複数指定）、`videoId`（11文字の動画ID）、`scheduleId`（予約から作られた録画。カンマ区切りで 100 件まで。予約画面で使う）、`title`（タイトルの部分一致。`%` と `_` は文字として扱う）、`channel`（チャンネル名の部分一致）。
  - 並び替え：`sort` は `createdAt`（既定）/ `startedAt` / `finishedAt` / `size`（削除していないファイルの合計サイズ）、`order` は `desc`（既定）/ `asc`。未開始・未終了で日時が無い録画は、向きにかかわらず末尾に置きます。
  - ページネーション：`limit`（既定 100、最大 500）と `offset` のオフセット方式です。
- `GET /recordings/:id`：録画と、ファイルの一覧（`files`）を返します。終わった録画は、ファイルが実際にあるかを確かめ、アプリの外で移動・削除されていれば `availabilityStatus` を `missing` にします（履歴は消しません、§8.6）。戻ってきたファイルは `available` に戻します。ファイルはサーバー上の絶対パスを返さず、ファイル名（`fileName`）と保存先ルートからのディレクトリ（`directory`）だけを返します（§15.7）。`playable` は、ブラウザでそのまま再生できる形式（コンテナが mp4・m4v・mov・webm で、映像のコーデックが分かっていれば H.264・HEVC・VP8・VP9・AV1）かを表します。
- 一覧・詳細の録画には `protected`（保護。自動削除の対象外にする、§3.5）を含めます。
- `GET /recordings/:id/logs`：試行ごとの結果（`attempts`）と、録画に関するイベント（`events`、新しいもの 1,000 件までを古い順に）を返します。yt-dlp の出力そのものは保存しておらず、返しません。

### 3.4 履歴とファイルの削除

録画履歴の削除と動画ファイルの削除は別の API です（§FR-011）。

- `DELETE /recordings/:id/files/:fileId`：ファイルを削除し、`200` とファイルを返します。
  - 終了した録画の、保存先ルートの `recordings/` か `partial/` にある通常のファイルだけを削除します。未終了（録画中・後処理中を含む）の録画のファイルには `409`（`RECORDING_ACTIVE`）、一時ディレクトリ（`temporary/`）・保存先の外・シンボリックリンクには `409`（`FILE_NOT_DELETABLE`）を返します（§15.7）。
  - パスはリクエストで受け取らず、DB のファイルIDから引きます。別の録画のファイルIDには `404`（`FILE_NOT_FOUND`）を返します。
  - ファイルの行は消さず `availabilityStatus` を `deleted` にします。削除済みのファイルに再送しても同じ応答を返します。ファイルが既に無い場合も `deleted` にします。
- `GET /recordings/:id/files/:fileId/video`：動画ファイルをそのまま返します（FR-012）。トランスコードはしません。
  - HTTP Range Request に対応します（`Accept-Ranges: bytes`）。単一の範囲（`bytes=a-b`、`bytes=a-`、`bytes=-n`）には `206` と `Content-Range` を返し、ファイルの外を指す範囲には `416`（`Content-Range: bytes */<大きさ>`）を返します。複数の範囲や解釈できない値は、指定が無いものとして全体を `200` で返します。`HEAD` にも応じます。
  - `Content-Disposition: inline`、`Cache-Control: private, no-cache` を付けます。
  - 終了した録画の、保存先ルートの `recordings/` か `partial/` にある動画（`fileType` が `video`）だけを返します。未終了の録画は `409`（`RECORDING_ACTIVE`）、部分ファイル（`.part`）・一時ディレクトリ・保存先の外・シンボリックリンクは `403`（`FILE_NOT_ACCESSIBLE`）、ブラウザで再生できない形式は `415`（`UNSUPPORTED_MEDIA`。画面ではダウンロードか Mac 上での再生を案内します）、削除済み・別の録画のファイルは `404`（`FILE_NOT_FOUND`）、ファイルがディスクに無ければ `404`（`FILE_MISSING`）を返します。
  - パスはリクエストで受け取らず、DB のファイルIDから引きます。検証の後にシンボリックリンクへ差し替えられても辿らないよう、`O_NOFOLLOW` で開きます（§15.7）。
  - セッションでのみ使えます（API トークンでは使えません）。
- `GET /recordings/:id/files/:fileId/download`：動画ファイルを `Content-Disposition: attachment` で返します（FR-013）。
  - 対象と検証は `video` と同じです（終了した録画の、`recordings/`・`partial/` にある動画だけ。録画中・後処理中の録画は `409`、部分ファイル（`.part`）は `403`）。ブラウザで再生できない形式（mkv など）もダウンロードできます。
  - Range Request に対応します（途中から再開できます）。`If-Range` が今のファイルの `Last-Modified` と違えば、範囲を無視して全体を `200` で返します（`video` も同じ）。ファイル名は `filename*`（UTF-8）で渡します。
  - セッションでのみ使えます（API トークンでは使えません）。
- `DELETE /recordings/:id`：録画履歴を削除し、`204` を返します。動画ファイルは削除しません。
  - 削除していないファイルが残っている録画には `409`（`RECORDING_HAS_FILES`、`details.fileIds`）を返します。ファイルの行を消すと、そのファイルを API（ファイルID）から管理できなくなるためです。先にファイルを削除します。
  - 未終了の録画には `409`（`RECORDING_ACTIVE`）を返します。
  - 試行の記録は一緒に削除し、イベントは録画との関連を外して残します。削除したことを `recording.history_deleted` イベントに残します。

### 3.5 保護と自動削除

- `PATCH /recordings/:id`（`{ "protected": true }`）：録画に保護を付け外しし、`200` と録画（一覧と同じ形）を返します（要件定義 §8.5）。
  - 変えられるのは `protected` だけです。ほかの項目・未知の項目・真偽値でない値には `400`（`VALIDATION_ERROR`）、無い録画には `404`（`RECORDING_NOT_FOUND`）を返します。
  - どの状態の録画にも付けられます（録画中に付けておけば、終わった後も自動削除しません）。保護は手動のファイル削除・履歴削除を止めません。
  - 値が変わったときだけ `recording.protected` / `recording.unprotected` イベントを記録し、SSE へ録画の今の状態の `recording.*`（`completed` なら `recording.completed`）を送ります。画面はそれで一覧・詳細を取り直します。§14.1 に種別の無い状態（`waiting`・`starting`・`processing`）では送りません。同じ値を再送しても同じ応答を返します。
  - セッションでのみ使えます（API トークンでは使えません）。
- 録画ファイルの自動削除は、設定 `auto_delete_recordings`（既定 `false`）が有効なときだけ動きます。API はありません（サーバーが定期的に行います。[architecture.md](architecture.md) §8.2）。削除したファイルは `availabilityStatus` が `deleted` になり、録画のログに `recording.file_auto_deleted`（`payload` は `fileId`・`fileType`・`fileSize`・`retentionDays`）が残ります。録画の履歴は残ります。ファイルを削除した録画については、SSE へ `recording.completed` をもう一度送ります。

## 4. 予約API

| Method | Endpoint                   | 用途                         |
| ------ | -------------------------- | ---------------------------- |
| GET    | `/schedules`               | 予約一覧（時系列順）         |
| POST   | `/schedules`               | 予約作成                     |
| GET    | `/schedules/:id`           | 予約詳細                     |
| PATCH  | `/schedules/:id`           | 予約変更（未実行の予約のみ） |
| DELETE | `/schedules/:id`           | 予約取消（未実行の予約のみ） |
| POST   | `/schedules/:id/duplicate` | 予約複製                     |

実行を開始した予約は変更・取消できません。録画停止で制御します（§FR-010）。

### 4.1 予約リクエスト例

```json
{
	"url": "https://www.youtube.com/watch?v=VIDEO_ID",
	"scheduledAt": "2026-12-20T18:00:00+09:00",
	"quality": "1080p",
	"liveFromStart": true,
	"waitForLive": true,
	"maxWaitSeconds": 7200,
	"endCondition": {
		"type": "stream_end"
	}
}
```

`scheduledAt` はタイムゾーン付きで受け取り、UTCでDBに保存します。

### 4.2 予約 API の動作

- `POST /schedules`：SQLite への保存が完了してから `201` と予約を返します（§11.7）。
  - `scheduledAt` が現在より 60 秒以上前なら `400`（`SCHEDULE_IN_PAST`）を返します。
  - 終了時刻（`end_at`）が `scheduledAt` 以前なら `400`（`INVALID_END_CONDITION`）を返します。
- `GET /schedules`：開始日時の昇順で返します。`status`（カンマ区切りで複数指定）、`order`（`asc` / `desc`、既定 `asc`）、`limit`（既定 100、最大 500）、`offset` を指定できます。
- `PATCH /schedules/:id`：`scheduled` の予約だけを変更できます。URL（動画）は変えられません。`dispatched` などの予約には `409`（`SCHEDULE_NOT_EDITABLE`）を返します。
- `DELETE /schedules/:id`：予約を物理削除せず `cancelled` にし、予約を返します。
- `POST /schedules/:id/duplicate`：同じ設定で新しい予約を作ります。`scheduledAt` だけを変えられます。終了時刻指定（`end_at`）の予約は、開始日時を動かした分だけ終了時刻も動かします（録画する長さを保つ）。
- 同じ動画の未完了の予約、または未終了の録画があれば `409`（`RECORDING_CONFLICT`）を返します（§9.11）。`details` に、重複している予約の ID（`scheduleId`）と録画の ID（`recordingId`）を含めます。

### 4.3 冪等性

冪等性キー（ヘッダー）は使わず、DB の一意制約と状態の条件付き更新で扱います。

- `POST /schedules`・`POST /schedules/:id/duplicate`：同じ動画の予約が既にあり、内容（開始日時・終了条件・画質などすべて）が同じ場合は、同じ要求の再送とみなします。新しく登録せず、既存の予約を `200` で返します。内容が違う場合は `409` です。
  - 照合の対象は、未実行（`scheduled`）の予約と、10 分以内に作られて実行を始めた（`dispatched`）予約です。再送が届く前にスケジューラーが実行を始めても、登録済みの予約を返します。
  - 再送の照合は入力の検証より先に行います。登録済みの予約は、再送が遅れて届いても過去の日時として拒否しません。
  - 複製では、複製元の予約そのものは再送とみなしません（複製できなかったことを成功として返さないため）。
- `PATCH`：同じ内容を再送しても結果は変わりません。
- `DELETE`：取消済みの予約に再送しても、同じ予約を `200` で返します。

この方式にした理由は次のとおりです。

- 単一ユーザーのアプリでは、同じ動画の予約は 1 件までという一意制約（§9.11）で二重登録を防げる。
- 冪等性キーを保存するテーブルを増やさずに済む。
- iPhone で通信が切れて再送した場合も、成功した予約をそのまま受け取れる。

既知の制約：dispatched から 10 分を過ぎた再送や、内容を変えた再送は `409` になります。クライアントは `details` の `scheduleId` で、自分が登録した予約かを確かめられます。

## 5. システムAPI

| Method | Endpoint               | 用途                                                     |
| ------ | ---------------------- | -------------------------------------------------------- |
| GET    | `/system`              | システム情報                                             |
| GET    | `/health`              | ヘルスチェック                                           |
| GET    | `/system/storage`      | ストレージ情報                                           |
| GET    | `/system/dependencies` | 依存ツール情報（バージョン・実行ファイルパス・更新案内） |
| GET    | `/settings`            | 設定取得                                                 |
| PATCH  | `/settings`            | 設定変更（Web UIから変更不可の項目は除く）               |
| GET    | `/events`              | SSE（録画・予約・システムの状態通知）                    |
| POST   | `/metadata/resolve`    | YouTubeメタデータ取得                                    |

`/metadata/resolve` は利用者が指定した任意URLを取得しません。動画IDを検証し、許可された形式のURLを再構築してから取得します（[security.md](security.md) §6）。

- `POST /metadata/resolve`（`{ "url": "..." }`）：URL から動画 ID を取り出し、`{ videoId, url, metadata }` を返します。`url` は動画 ID から組み立て直した正規の URL です。
  - 対応していない URL には `400`（`INVALID_YOUTUBE_URL`）を返し、外部へは問い合わせません。
  - メタデータは、正規の URL を固定の oEmbed エンドポイント（`https://www.youtube.com/oembed`）に問い合わせて取得します。リダイレクトは追わず、5 秒で打ち切り、64 KB を超える応答は捨てます。
  - `metadata` は `{ title, channelName, thumbnailUrl }` です。サムネイルの URL は応答の値を使わず、動画 ID から `https://i.ytimg.com/vi/<id>/hqdefault.jpg` を組み立てます。
  - 取得できない場合（非公開・削除済み・通信の失敗）は `metadata: null` の `200` を返します。画面はメタデータの取得失敗だけを理由に登録を止めません（§12.4）。
  - 取得できた結果は 10 分間（最大 200 件）サーバーのメモリで使い回します。

### 5.1 システム API の動作

- `GET /health`：認証なしで応答します（監視・起動確認のため）。DB を読めれば `200` と `{ "status": "ok" }`、読めなければ `503` と `{ "status": "error" }` を返します。構成や内部の情報は含めません（Tailscale の接続状態・保存先のパス・依存ツールの状態も含めません）。
- `GET /system`：`version`、`serverTime`（UTC）、`timezone`、`startedAt`、`uptimeSeconds`、`nodeVersion`、`platform`、`activeRecordings`（未終了の録画数）、`power`、`tailscale`、`publicOriginConfigured` を返します。
  - `publicOriginConfigured`：公開オリジン（`LIVEKEEPER_PUBLIC_ORIGIN`）を設定しているか。`false` なら、画面の Tailscale の欄に設定を促す警告を出します（§2）。
  - `power` は電源とスリープ防止の状態（§16.3）です：`{ onBattery, batteryPercent, mode, preventOnBattery, active }`。`onBattery`・`batteryPercent` は調べられなければ `null` です。`active` は caffeinate でスリープを防いでいるかどうかです。スリープ防止を動かしていない場合（テストなど）は `power: null` です。
  - `tailscale` は Tailscale の状態（要件定義 §11.5・§22.3）です：`{ state, backendState, cliFound, serve, funnel, dnsName, serveCommand, checkedAt }`。Tailscale を調べない構成（テストなど）では `tailscale: null` です。
    - `state`：`connected`（接続中）・`disconnected`（ログインしていない・停止中など）・`unknown`（CLI が無い、実行に失敗した、出力を読めない）。`backendState` は CLI が返した状態名（例：`Running`、`NeedsLogin`、`Stopped`）で、読めなければ `null` です。`cliFound` は tailscale の CLI が決まった場所に見つかったかどうかです。
    - `serve`：Tailscale Serve がこのサーバーのポートへ転送しているか（`configured` / `not_configured` / `unknown`）。`funnel`：Tailscale Funnel が有効か（`off` / `on` / `unknown`）。接続していないときは、どちらも `unknown` です。
    - `dnsName`：この Mac の Tailnet 上の名前（例：`mac.example.ts.net`）。アクセス URL と `LIVEKEEPER_PUBLIC_ORIGIN` の案内に使います。読めなければ `null` です。Tailnet 名を含むため、認証の無い `/health` には出しません。
    - `serveCommand`：Serve を設定するコマンド（例：`tailscale serve --bg 3000`）。画面で案内するだけで、サーバーからは実行しません。
    - CLI（`tailscale status --json`・`tailscale serve status --json`）はシェルを介さず絶対パスで起動し、3 秒で打ち切ります。結果は 30 秒間使い回し、期限が切れたあとは確かめ直している間も前回の結果を返します（`checkedAt` は確かめた時刻）。CLI の出力（IP アドレス・認証 URL など）はそのまま返さず、上の項目だけを取り出します。CLI の失敗で応答を失敗にはしません。
    - macOS 版の CLI の出力形式（`BackendState`・`Self.DNSName`・Serve 設定の `Web`・`AllowFunnel`・`Foreground`）は公開されている CLI の JSON に合わせたもので、実機では確かめていません。【未検証】（#58）
- `GET /system/storage`：保存先ルート（`root`）、`freeBytes`、`minimumFreeBytes`、`requiredBytes`、`workingBytes`、`canStartRecording`、`belowMinimum` を返します。容量を確かめられなければ `503`（`STORAGE_CHECK_FAILED`）です。
- `GET /system/dependencies`：yt-dlp・FFmpeg・FFprobe の `name`、`path`（絶対パス）、`version`、`status`（`available` / `not_configured` / `unavailable`）を返します。
  - バージョンはシェルを介さずに調べます。yt-dlp には `--ignore-config` を付けます。利用者の環境変数は引き継ぎません。
  - 返すのは出力の 1 行目から取り出したバージョンだけです。ビルド構成やエラー出力は返しません。結果は 60 秒間使い回します。`?refresh=true` を付けると、使い回さずに確かめ直します（画面の「実行できるか確かめ直す」）。
  - バージョンの表示（`--version` など）を実行できたかで、実行できるかを判定します（`status`）。
  - `managedBy`：実行ファイルの実体（シンボリックリンクの先）が Homebrew の `Cellar/<formula>/` にあれば `homebrew`、それ以外は `other`。パスが無いとき・絶対パスでないときは `null`。
  - `updateCommand`：Homebrew 管理のときだけ更新のコマンド（`brew upgrade <formula>`。formula は実体のパスから取り出すため、FFprobe は `ffmpeg`、版を固定して入れたものは `ffmpeg@7` などになる）。画面で案内するだけで、サーバーからは実行しません（自動更新は対象外）。
  - `updateAllowed`：録画中（`queued`・`waiting`・`starting`・`recording` など未終了の録画がある）なら `false`。画面は更新しないよう警告し、更新の案内を出しません（§22.5）。
  - `checkedAt`：確かめた時刻。

### 5.2 設定 API

- `GET /settings`：`{ settings, readOnly }` を返します。`settings` は §19 の設定名をそのままキーにします。単位は、時間が秒（`channel_check_interval` も秒）、`log_retention`・`db_backup_retention`・`auto_delete_retention_days`・`session_expiration` が日、`db_backup_interval` が時間、`minimum_free_disk` がバイトです。
- `PATCH /settings`：変更する項目だけを送ります。保存後の `{ settings, readOnly }` を返します。
  - `timezone` は IANA のタイムゾーン名を正規の表記（例: `Asia/Tokyo`）にして保存します。`+09:00` のようなオフセット表記は受け付けません。
  - `server_host`・`server_port` は変更できません。`400`（`SETTING_NOT_EDITABLE`、`details.keys`）を返します（§19）。保存先の許可ルートは設定項目に含めず、API から変更できません（§15.7）。
  - 未知の項目、範囲外の値、`retry_max_delay` が `retry_initial_delay` より短くなる変更には `400`（`VALIDATION_ERROR`）を返します。
  - `channel_check_interval` は 3 分（180 秒）未満と 60 分（3600 秒）を超える値を `400`（`VALIDATION_ERROR`）にします（要件定義 FR-014・§19。エラーが続くチャンネルの間隔を 60 分まで延ばすため、基本の間隔の上限も 60 分にしています）。
  - `auto_delete_retention_days`（自動削除までの保持日数、既定 30 日）は 1〜3650 日の整数です。範囲は要件定義に無いため、実装で決めました。
  - DB には既定値と違う項目だけを保存し（既定値に戻した項目は消します）、変更した項目名を `settings.updated` イベントに残します。保存値が壊れていれば既定値を使います。
  - 変更した設定を動いている録画ワーカーなどへ反映するのは、起動処理の配線（#42）で行います。`auto_delete_recordings`・`auto_delete_retention_days` は、自動削除の確認（1 時間ごと）のたびに読み直すため、再起動しなくても次の確認から使われます。

## 6. SSE

`GET /api/v1/events` で接続します。

| イベント                                                                                        | 内容                   |
| ----------------------------------------------------------------------------------------------- | ---------------------- |
| `recording.created` / `started` / `progress` / `stopping` / `completed` / `failed` / `retrying` | 録画の状態変化         |
| `schedule.created` / `updated` / `cancelled` / `dispatched`                                     | 予約の状態変化         |
| `system.storage_warning` / `system.status`                                                      | 容量警告・システム状態 |

- 進捗通知は最大1秒に1回とします。
- ハートビートを定期送信します（既定15秒）。
- 切断時はクライアントが自動再接続し、再接続後にAPIで最新状態を取得します。
- SSEの切断によって録画を停止しません。
- イベント履歴を無制限に保持しません。

### 6.1 イベントの形式

各メッセージは `event:` に種別、`data:` に JSON を入れて送ります。イベントは状態の変化を知らせるだけです。詳細は API から取り直します。

| 種別                             | `data`                                                                                                      |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `recording.*`（progress を除く） | `{ recordingId, status }`（`status` は変化後のステータス）                                                  |
| `recording.progress`             | `{ recordingId, message }`（yt-dlp の `[download]` 進捗行のみ。パスや URL を含む行は送らない。最大200文字） |
| `schedule.*`                     | `{ scheduleId, status }`                                                                                    |
| `system.status`                  | `{ serverTime }`（接続直後と、スリープ防止の状態が変わったときに送る）                                      |
| `system.storage_warning`         | `{ freeBytes, minimumFreeBytes, requiredBytes }`（`requiredBytes` は新しい録画に必要な空き容量）            |
| `heartbeat`                      | `{ serverTime }`（ハートビート）                                                                            |

録画のステータスと種別の対応は次のとおりです。`waiting`・`starting`・`processing` は通知しません。

| ステータス                            | 種別                  |
| ------------------------------------- | --------------------- |
| `queued`                              | `recording.created`   |
| `recording`                           | `recording.started`   |
| `stopping`                            | `recording.stopping`  |
| `retrying`                            | `recording.retrying`  |
| `completed` / `partial` / `cancelled` | `recording.completed` |
| `failed` / `interrupted` / `missed`   | `recording.failed`    |

`recording.updated` はステータスを変えずに録画の情報が変わったとき（録画開始時に取得したタイトル・チャンネル名・サムネイルを記録したとき。要件定義 §8.3）に送ります。`status` はその時点のステータスです。画面は録画の一覧・詳細を取り直します。

### 6.2 接続の制御

- サーバーはイベントを保持せず、その時点の接続へ送るだけです。接続していなかった間の変化は API で取得します。
- 同時接続数は20件までです。超えた接続には `503 TOO_MANY_CONNECTIONS` を返します。
- 送信が追いつかない接続（未送信が100件を超えた接続）はサーバーから切断します。クライアントは再接続して API で最新の状態を取得します。
- ハートビートのたびにセッションを確かめ、ログアウト・期限切れで失効していれば切断します。

## 7. チャンネルAPI

監視するチャンネルと定期録画ルール（監視する時間帯）の登録・管理（要件定義 FR-014・FR-015、§9.10・§9.10.1）。監視と自動録画はサーバーの監視ループが行います（[architecture.md](architecture.md) §4.3）。

| Method | Endpoint                      | 用途                                         |
| ------ | ----------------------------- | -------------------------------------------- |
| GET    | `/channels`                   | チャンネル一覧（登録した順）                 |
| POST   | `/channels`                   | チャンネル登録                               |
| GET    | `/channels/:id`               | チャンネル詳細                               |
| PATCH  | `/channels/:id`               | チャンネル変更（有効・無効の切り替えを含む） |
| DELETE | `/channels/:id`               | チャンネル削除                               |
| GET    | `/channels/:id/rules`         | 定期録画ルール一覧（登録した順）             |
| POST   | `/channels/:id/rules`         | 定期録画ルール登録                           |
| PATCH  | `/channels/:id/rules/:ruleId` | 定期録画ルール変更                           |
| DELETE | `/channels/:id/rules/:ruleId` | 定期録画ルール削除                           |

セッションでのみ使えます（API トークンのスコープはありません）。変更系の要求は Origin を検証します。

### 7.1 登録リクエスト例

```json
{
	"youtubeChannelId": "UCxxxxxxxxxxxxxxxxxxxxxx",
	"name": "配信者の名前",
	"enabled": true,
	"quality": "1080p",
	"includeKeywords": ["歌枠", "ゲーム"],
	"excludeKeywords": ["切り抜き"]
}
```

- `youtubeChannelId`：必須。`^UC[A-Za-z0-9_-]{22}$` に一致するチャンネル ID だけを受け付けます（要件定義 §15.6）。URL や @ハンドルは受け付けません（画面では `https://www.youtube.com/channel/<ID>` の URL から ID を取り出して送ります）。サーバーはこの値から外部へ問い合わせません。
- `name`：必須。表示用の名前（前後の空白を除いて 1〜100 文字）。サーバーは YouTube からチャンネル名を取得しません。
- `enabled`（既定 `true`）、`quality`（既定 `1080p`。録画 API と同じ値）。
- `includeKeywords`・`excludeKeywords`（既定 `[]`）：文字列の配列。1 つ 100 文字まで、それぞれ 50 個まで。前後の空白を除き、空のものと重複を除いて保存します。照合（部分一致・NFKC で正規化・大文字小文字を区別しない）は監視の処理で行います。
- 未知の項目は `400`（`VALIDATION_ERROR`）です。

### 7.2 チャンネル API の動作

- 応答は `{ id, youtubeChannelId, name, url, enabled, quality, includeKeywords, excludeKeywords, lastCheckedAt, lastError, consecutiveErrors, createdAt, updatedAt }` です。`url` はチャンネル ID から組み立てた `https://www.youtube.com/channel/<ID>` です。日時は UTC の ISO 8601 で、`lastCheckedAt` は未確認なら `null` です。
- `POST /channels`：SQLite への保存が完了してから `201` とチャンネルを返します。同じチャンネル ID が登録済みなら `409`（`CHANNEL_CONFLICT`、`details.channelId` に登録済みのチャンネルの ID）を返します。
- `GET /channels`：`{ items }` を登録した順に返します。登録数は少ない前提のため、ページネーションはありません。
- `PATCH /channels/:id`：`name`・`enabled`・`quality`・`includeKeywords`・`excludeKeywords` のうち変更する項目だけを送ります。チャンネル ID は変えられません（`400`）。有効・無効の切り替えは `{ "enabled": false }` のように送ります。監視の状態（`lastCheckedAt`・`lastError`・`consecutiveErrors`）は変えません。同じ内容を再送しても設定値は変わりません（`updatedAt` とイベントは記録します）。
- `DELETE /channels/:id`：チャンネルを削除し、`204` を返します。録画済みの動画や履歴には影響しません（自動録画の `channel_id` は NULL になります）。チャンネルの定期録画ルールも削除します（`ON DELETE CASCADE`）。削除済みのチャンネルには `404`（`CHANNEL_NOT_FOUND`）を返します。
- 登録・変更・削除は `channel.created`・`channel.updated`・`channel.deleted` イベント（events テーブル）に残します。SSE には流しません。
- 監視間隔は設定の `channel_check_interval`（秒、既定 300、180〜3600）です（§5.2）。設定の変更はサーバーの再起動後に反映されます。

### 7.3 監視の状態と自動録画

- `lastCheckedAt`：最後に確認した日時です。確認に成功しても失敗しても更新します（サーバーの停止で打ち切った確認では更新しません）。
- `lastError`：最後の確認が失敗したときの内容です。成功すると `null` に戻ります。失敗の種類ごとの固定の文に、yt-dlp のエラーの最後の 1 行（機密情報をマスクし、長さを切ったもの）を付けます。配信していない・配信予定の枠はエラーではありません。
- `consecutiveErrors`：連続した失敗の回数です。成功すると 0 に戻ります。次の確認までの間隔は `channel_check_interval × 2^consecutiveErrors`（上限 60 分）です。
- 公開で配信中の動画を検知すると、録画 API と同じ録画ジョブを作ります（`schedule_id` は NULL、終了条件は配信終了まで、画質はチャンネルの `quality`）。録画の一覧・詳細・停止は録画 API（§3）で扱います。作成は SSE の `recording.created` で知らせます。録画の履歴を削除した動画も、自動では録り直しません。
- 監視の状態（`lastCheckedAt` など）の更新は SSE に流しません。画面はチャンネル一覧を取り直したときに最新の状態を表示します。

### 7.4 定期録画ルール（監視する時間帯）

チャンネルを監視する時間帯を指定します（要件定義 FR-015）。予約は前もって作らず、時間帯の中で配信を検知したときに録画を作ります（§7.3）。

```json
{
	"daysOfWeek": [5, 6],
	"startTime": "23:00",
	"durationMinutes": 180,
	"validUntil": "2027-03-31",
	"enabled": true
}
```

- `daysOfWeek`：必須。曜日の配列（0 が日曜、6 が土曜）。1つ以上。重複を除いて昇順に保存します。7つすべてなら毎日です。
- `startTime`：必須。開始時刻（Asia/Tokyo の `HH:mm`、`00:00`〜`23:59`）。
- `durationMinutes`：必須。時間帯の長さ（分、1〜1440）。日をまたいでもかまいません（例：`23:00` から180分なら翌 `2:00` まで）。
- `validUntil`（既定 `null`）：有効期限（Asia/Tokyo の日付 `YYYY-MM-DD`）。その日の終わりまで有効です。`null` なら無期限です。過去の日付も受け付けます（期限切れのルールとして扱います。下の「監視への反映」を参照）。
- `enabled`（既定 `true`）：ルールを使うかどうか。
- 未知の項目は `400`（`VALIDATION_ERROR`）です。

動作：

- 応答は `{ id, channelId, daysOfWeek, startTime, durationMinutes, validUntil, enabled, createdAt, updatedAt }` です。`createdAt`・`updatedAt` は UTC の ISO 8601 です。
- `GET /channels/:id/rules`：`{ items }` を登録した順に返します。ページネーションはありません。
- `POST /channels/:id/rules`：SQLite への保存が完了してから `201` とルールを返します。1つのチャンネルに複数のルールを付けられます。
- `PATCH /channels/:id/rules/:ruleId`：変更する項目だけを送ります。`{ "validUntil": null }` で無期限に戻せます。
- `DELETE /channels/:id/rules/:ruleId`：ルールを削除し、`204` を返します。
- チャンネルが無ければ `404`（`CHANNEL_NOT_FOUND`）、ルールが無い・別のチャンネルのルールなら `404`（`CHANNEL_RULE_NOT_FOUND`）を返します。
- 登録・変更・削除は `channel_rule.created`・`channel_rule.updated`・`channel_rule.deleted` イベント（events テーブル、`payload` に `channelId`・`ruleId`）に残します。SSE には流しません。
- ルールの変更は次の監視の一巡（30秒ごと）から反映されます。ルールの変更・削除や時間帯の終わりで、録画中の録画は止めません。

監視への反映：

- 有効なルール（`enabled` が真のもの）が無いチャンネルは、チャンネルが有効な間は常に確認します。有効なルールが1件でもあれば、どれかのルールの時間帯の中だけ確認します。
- 有効期限を過ぎたルールも有効なルールとして数え、どの時間帯にも入らないものとして扱います。有効なルールがすべて期限切れのチャンネルは確認しません。期限を延ばすかルールを削除すると再開します。無効なルールしか無いチャンネルは常に確認します（要件定義 FR-015、利用者の判断）。
- 曜日と有効期限は、時間帯の開始時刻の日付（Asia/Tokyo）で判定します。期限の日に始まった時間帯は、日をまたいでも終わりまで続きます。
- 判定はサーバー時刻を基準にし、Asia/Tokyo（夏時間なし、+09:00）の壁時計に直して行います。設定の `timezone` に関係なく Asia/Tokyo 固定です。画面の「監視する時間帯」の説明も、同じ判定（`@app/shared` の `channelMonitoringState`）で表示します。

## 8. 未決事項

- エラーレスポンスの具体的なJSON形式
- 冪等性キーの仕組み：予約 API は DB の一意制約と内容の一致で扱う（§4.3）。録画 API の扱いは未決
- ページネーションの方式：録画・予約の一覧はオフセット方式（`limit` / `offset`）で実装済み。件数が増えた場合にカーソル方式へ移るかは未決
- 再実行の対象に `partial` / `missed` を加えるか（現在は `failed` / `interrupted` のみ）
- ファイルが残る録画の履歴を、ファイルを残したまま消せるようにするか（論理削除など。現在は先にファイルの削除を求める）
- APIバージョニングの移行方針（`/api/v2` を併存させるかどうか）
