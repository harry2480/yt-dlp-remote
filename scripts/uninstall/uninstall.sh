#!/bin/bash
# アンインストール（要件定義 §22.6）。ログインしている一般ユーザーが実行する。
#
# Usage: scripts/uninstall/uninstall.sh [--yes] [--delete-data]
#   --yes          最初の確認（録画中でないこと）を省く。設定・DB は残す
#   --delete-data  設定・DB・ログを確認なしで削除する
#
# - LaunchAgent を停止し、plist を削除する
# - 設定・DB・ログは既定で残し、削除するかを確認する
# - 録画動画は削除しない
# - Tailscale Serve の解除・Keychain の項目の削除・リポジトリの削除は、コマンドを表示する。
#   Tailscale 本体や、他のアプリケーションが使っている設定を消さないため、自動では行わない
set -euo pipefail

# shellcheck source=SCRIPTDIR/../lib/common.sh
. "$(dirname "$0")/../lib/common.sh"

usage() {
	printf 'Usage: %s [--yes] [--delete-data]\n' "$0"
}

ASSUME_YES=0
DELETE_DATA=0
while [ $# -gt 0 ]; do
	case "$1" in
	--yes) ASSUME_YES=1 ;;
	--delete-data) DELETE_DATA=1 ;;
	-h | --help)
		usage
		exit 0
		;;
	*)
		usage >&2
		exit 2
		;;
	esac
	shift
done

ytlr_refuse_root
ytlr_resolve_paths
PORT="${YTLR_PORT:-3000}"

ytlr_info 'YouTube Live Recorder をアンインストールします。'
ytlr_info '録画中・ファイル処理中に止めると、録画が中断します。ダッシュボードで録画中の件数が 0 であることを確かめてください。'
if [ "$ASSUME_YES" != "1" ] && ! ytlr_confirm '続けますか'; then
	ytlr_info '中止しました。何も変更していません。'
	exit 1
fi

ytlr_step '1. LaunchAgent の停止と削除'
if "$YTLR_LAUNCHCTL_PATH" print "$YTLR_GUI_DOMAIN/$YTLR_LABEL" >/dev/null 2>&1; then
	"$YTLR_LAUNCHCTL_PATH" bootout "$YTLR_GUI_DOMAIN/$YTLR_LABEL"
	ytlr_info "LaunchAgent を停止しました（$YTLR_GUI_DOMAIN/${YTLR_LABEL}）"
else
	ytlr_info 'LaunchAgent は登録されていません。'
fi
if [ -f "$YTLR_PLIST_PATH" ]; then
	rm -f "$YTLR_PLIST_PATH"
	ytlr_info "plist を削除しました: $YTLR_PLIST_PATH"
else
	ytlr_info "plist はありません: $YTLR_PLIST_PATH"
fi
SERVER_RUNNING=0
if /usr/bin/curl -fsS --max-time 2 "http://127.0.0.1:$PORT/api/v1/health" >/dev/null 2>&1; then
	SERVER_RUNNING=1
	ytlr_warn "サーバーがまだ動いています（ポート ${PORT}）。端末で pnpm start を動かしている場合は Ctrl-C で止めてください"
fi

ytlr_step '2. Tailscale Serve の設定の解除'
ytlr_info '【利用者の操作】Tailscale Serve は自動では解除しません。他の用途の設定まで消さないよう、確かめてから解除してください:'
ytlr_info '  tailscale serve status            # 設定を確かめる'
ytlr_info '  tailscale serve --https=443 off   # このアプリの設定だけを外す（Tailscale の版によって形式が違います）'
ytlr_info 'Serve をこのアプリだけで使っている場合は tailscale serve reset でも解除できます。Tailscale 本体は削除しません。'

ytlr_step '3. 設定・DB・ログ'
ytlr_info "  アプリケーションデータ: $YTLR_DATA_PATH"
ytlr_info "  ログ                  : $YTLR_LOG_PATH"
if [ "$DELETE_DATA" != "1" ] && [ "$ASSUME_YES" != "1" ]; then
	if ytlr_confirm '設定・DB（バックアップを含む）・ログを削除しますか。削除すると元に戻せません'; then
		DELETE_DATA=1
	fi
fi

# 削除してよい場所かを確かめる（空・ルート・ホームそのものは消さない）
safe_to_delete() {
	local target="$1"
	case "$target" in
	'' | / | "$HOME" | "$HOME/") return 1 ;;
	/*) return 0 ;;
	*) return 1 ;;
	esac
}

if [ "$DELETE_DATA" = "1" ] && [ "$SERVER_RUNNING" = "1" ]; then
	ytlr_warn 'サーバーが動いているため、設定・DB・ログは削除しませんでした。サーバーを止めてから、もう一度実行してください'
elif [ "$DELETE_DATA" = "1" ]; then
	for target in "$YTLR_DATA_PATH" "$YTLR_LOG_PATH"; do
		if [ ! -e "$target" ]; then
			ytlr_info "  ありません: $target"
		elif safe_to_delete "$target"; then
			rm -rf -- "$target"
			ytlr_info "  削除しました: $target"
		else
			ytlr_warn "削除しない場所です: $target"
		fi
	done
else
	ytlr_info '設定・DB・ログは残しました。'
fi

ytlr_step '4. 録画動画'
ytlr_info "録画動画は削除していません: $YTLR_RECORDINGS_PATH"
ytlr_info '不要な場合は、内容を確かめてから Finder などで削除してください。'

ytlr_step '5. 残りの手順（利用者の操作）'
ytlr_info 'Discord 通知の Webhook URL を Keychain に登録していた場合、不要なら次のコマンドで削除します:'
ytlr_info "  security delete-generic-password -s $YTLR_LABEL -a discord-webhook-url"
ytlr_info "アプリケーション（リポジトリ）は自動では削除しません。不要なら $YTLR_REPO_DIR を削除してください。"
ytlr_info ''
ytlr_info 'アンインストールが終わりました。'
