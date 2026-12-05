---
allowed-tools: Bash(*), Read, Write, Edit, Glob, Grep
description: プロジェクトの初期セットアップ（前提ツールの確認からDB初期化・開発サーバー起動まで）
---

## タスク

Mac をクリーンインストールした直後の人でもプロジェクトを動かせるよう、前提ツールの確認・導入から依存パッケージのインストール、動作確認までを行う。手順の正本は [docs/setup.md](../../docs/setup.md)。

各ステップでコマンドの存在を確認し、未インストールなら案内またはインストールする。進捗は都度報告する。

### Step 1: Homebrew

`brew --version` で確認する。未インストールなら利用者に確認してからインストールする。

### Step 2: Node.js（LTS）

`node --version` で確認する。未インストール、または LTS 未満なら `brew install node` を案内する。

### Step 3: pnpm

`pnpm --version` で確認する。未インストールなら `corepack enable` を実行する。corepack が使えない場合は `brew install pnpm` を案内する。

### Step 4: 録画関連ツール

次を確認し、不足していれば導入を案内する（インストールは利用者の確認後に行う）。

- `yt-dlp --version`（`brew install yt-dlp`）
- `ffmpeg -version` と `ffprobe -version`（`brew install ffmpeg`）
- Tailscale（`tailscale version`。Mac版アプリの導入とログインは利用者の操作）

### Step 5: 依存パッケージ

`pnpm install` を実行する。`--frozen-lockfile` が必要な場合は指定する。

### Step 6: 検証

`pnpm verify` を実行し、すべて成功することを確認する。失敗した場合は原因を報告し、修正は利用者の確認後に行う。

### Step 7: 未実装の手順の案内

次は現時点で未実装のため、利用者に案内だけ行う。

- DBの初期化（Drizzle マイグレーション）
- 初回管理者設定（ローカルセットアップコマンド）
- LaunchAgent の登録
- Tailscale Serve の設定

### 完了報告

- 新規にインストールしたツールの一覧
- 未実装の手順の一覧（Step 7）
- 次のコマンド：`pnpm dev`
