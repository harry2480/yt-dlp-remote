---
description: 外部ツールや外部サービスとの連携を追加する。インターフェース、本番実装、模擬実装の3点セットで生成する
---

# 外部連携追加スキル

利用者が「〇〇ツールを使いたい」「〇〇と連携して」と指示したときに適用する。

## 前提

- 外部クラウドサービスは採用しない（Vercel、Supabase、クラウドストレージなどは対象外）。対象は主に録画エンジン（yt-dlp、FFmpeg）、macOS の機能（Keychain、launchd、caffeinate）、Discord Webhook（P1、任意）。
- 外部依存はアダプターに閉じ込め、テストでは模擬実装に差し替える（要件定義 §20.3、§24.5）。

## 生成するファイル

1. **インターフェース**（`apps/server/src/{対象モジュール}/{name}.port.ts`）
   - 操作を抽象化した名前にする（ツール名を含めない）
2. **本番実装**（`apps/server/src/{対象モジュール}/{provider}-{name}.adapter.ts`）
   - `child_process.spawn` を使う場合は `shell: false`、絶対パス、固定引数（[security.md](../../../docs/security.md) §5）
   - タイムアウトと終了コードの記録を行う
3. **模擬実装**（`apps/server/src/{対象モジュール}/fake-{name}.adapter.ts`）
   - 正常録画、配信開始の遅延、異常終了、部分ファイル生成、通信障害を再現できるようにする（要件定義 §24.5）
4. **組み立て**（`apps/server/src/config/`）
   - 設定値（環境変数や設定DB）で本番と模擬を切り替える。模擬は本番環境で有効にしない
5. **テスト**：模擬実装で結合テストを書く

## ルール

- 任意の CLI 引数、任意の URL、任意のパスを外部から受け付けない。
- 秘密情報（トークン、Webhook URL）は Keychain に保存し、ログに出さない。
- 依存ツールのバージョンを `GET /system/dependencies` で確認できるようにする。
- 変更後は `pnpm verify` を実行する。
