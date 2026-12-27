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

livekeeper_refuse_root
livekeeper_resolve_paths
PORT="${LIVEKEEPER_PORT:-3000}"

livekeeper_info 'LiveKeeper をアンインストールします。'
livekeeper_info '録画中・ファイル処理中に止めると、録画が中断します。ダッシュボードで録画中の件数が 0 であることを確かめてください。'
if [ "$ASSUME_YES" != "1" ] && ! livekeeper_confirm '続けますか'; then
	livekeeper_info '中止しました。何も変更していません。'
	exit 1
fi

# plist を消す前に、インストール時の保存先を読む。いまの指定と食い違えば、設定・DB・ログは削除しない
# （録画データの保存先を取り違えて、その中を削除しないため）
PATHS_MISMATCH=0
#   $1: 環境変数名  $2: いまの解決後のパス  $3: いまの指定（無ければ空）
check_installed_path() {
	local installed
	installed="$(livekeeper_plist_env_value "$LIVEKEEPER_PLIST_PATH" "$1")"
	# plist に無ければ、インストール時は既定の場所（いまも指定が無ければ一致）
	if [ -z "$installed" ] && [ -z "$3" ]; then return 0; fi
	if [ "$installed" != "$2" ]; then
		PATHS_MISMATCH=1
		livekeeper_warn "$1 がインストール時（${installed:-既定の場所}）と違います（いま: ${2}）"
	fi
}
if [ -f "$LIVEKEEPER_PLIST_PATH" ] && grep -q '<key>EnvironmentVariables</key>' "$LIVEKEEPER_PLIST_PATH"; then
	check_installed_path LIVEKEEPER_DATA_DIR "$LIVEKEEPER_DATA_PATH" "${LIVEKEEPER_DATA_DIR:-}"
	check_installed_path LIVEKEEPER_LOG_DIR "$LIVEKEEPER_LOG_PATH" "${LIVEKEEPER_LOG_DIR:-}"
	check_installed_path LIVEKEEPER_RECORDINGS_DIR "$LIVEKEEPER_RECORDINGS_PATH" "${LIVEKEEPER_RECORDINGS_DIR:-}"
fi

livekeeper_step '1. LaunchAgent の停止と削除'
BOOTED_OUT=0
if "$LIVEKEEPER_LAUNCHCTL_PATH" print "$LIVEKEEPER_GUI_DOMAIN/$LIVEKEEPER_LABEL" >/dev/null 2>&1; then
	"$LIVEKEEPER_LAUNCHCTL_PATH" bootout "$LIVEKEEPER_GUI_DOMAIN/$LIVEKEEPER_LABEL"
	BOOTED_OUT=1
	livekeeper_info "LaunchAgent を停止しました（$LIVEKEEPER_GUI_DOMAIN/${LIVEKEEPER_LABEL}）"
else
	livekeeper_info 'LaunchAgent は登録されていません。'
fi
if [ -f "$LIVEKEEPER_PLIST_PATH" ]; then
	rm -f "$LIVEKEEPER_PLIST_PATH"
	livekeeper_info "plist を削除しました: $LIVEKEEPER_PLIST_PATH"
else
	livekeeper_info "plist はありません: $LIVEKEEPER_PLIST_PATH"
fi
# 停止の合図の後、録画の正常終了を待ってから止まる（plist の ExitTimeOut は 60 秒）。止まるまで待つ
SERVER_RUNNING=0
WAIT_SECONDS=0
if [ "$BOOTED_OUT" = "1" ]; then WAIT_SECONDS=70; fi
while livekeeper_server_running "$PORT"; do
	if [ "$WAIT_SECONDS" -le 0 ]; then
		SERVER_RUNNING=1
		livekeeper_warn "サーバーがまだ動いています（ポート ${PORT}）。端末で pnpm start を動かしている場合は Ctrl-C で止めてください"
		break
	fi
	sleep 1
	WAIT_SECONDS=$((WAIT_SECONDS - 1))
done

livekeeper_step '2. Tailscale Serve の設定の解除'
livekeeper_info '【利用者の操作】Tailscale Serve は自動では解除しません。他の用途の設定まで消さないよう、確かめてから解除してください:'
livekeeper_info '  tailscale serve status            # 設定を確かめる'
livekeeper_info '  tailscale serve --https=443 off   # このアプリの設定だけを外す（Tailscale の版によって形式が違います）'
livekeeper_info 'Serve をこのアプリだけで使っている場合は tailscale serve reset でも解除できます。Tailscale 本体は削除しません。'

livekeeper_step '3. 設定・DB・ログ'
livekeeper_info "  アプリケーションデータ: $LIVEKEEPER_DATA_PATH"
livekeeper_info "  ログ                  : $LIVEKEEPER_LOG_PATH"
if [ "$DELETE_DATA" != "1" ] && [ "$ASSUME_YES" != "1" ]; then
	if livekeeper_confirm '設定・DB（バックアップを含む）・ログを削除しますか。削除すると元に戻せません'; then
		DELETE_DATA=1
	fi
fi

# 削除してよい場所かを確かめる。正規のパス（「.」「..」・シンボリックリンクを解決したもの）で判定する。
# シンボリックリンクはリンク先の中身を削除し、リンク自体は残す。
# - 許可：既定の場所か、セットアップで印（$LIVEKEEPER_MARKER_FILE）を置いた場所だけ
# - 禁止：ルート、ホーム・リポジトリ・録画データの保存先そのもの、それらを含む場所、録画データの保存先の中、
#   録画ファイル・部分ファイルを含む場所
HOME_CANONICAL="$(livekeeper_canonical_dir "$HOME")"
RECORDINGS_CANONICAL="$(livekeeper_canonical_dir "$LIVEKEEPER_RECORDINGS_PATH")"
DEFAULT_DATA_CANONICAL="$(livekeeper_canonical_dir "$HOME/Library/Application Support/LiveKeeper")"
DEFAULT_LOG_CANONICAL="$(livekeeper_canonical_dir "$HOME/Library/Logs/LiveKeeper")"
safe_to_delete() {
	local target="$1" protected
	case "$target" in
	'' | /) return 1 ;;
	/*) ;;
	*) return 1 ;;
	esac
	if [ ! -f "$target/$LIVEKEEPER_MARKER_FILE" ] &&
		[ "$target" != "$DEFAULT_DATA_CANONICAL" ] && [ "$target" != "$DEFAULT_LOG_CANONICAL" ]; then
		return 1
	fi
	if [ -n "$(find "$target" \( -name '*.mp4' -o -name '*.mkv' -o -name '*.m4a' -o -name '*.webm' -o -name '*.part' \) -print -quit 2>/dev/null)" ]; then
		return 1
	fi
	for protected in "$HOME_CANONICAL" "$LIVEKEEPER_REPO_DIR" "$RECORDINGS_CANONICAL"; do
		if [ -n "$protected" ] && livekeeper_path_within "$protected" "$target"; then return 1; fi
	done
	# 録画データの保存先の中（partial/ など）も削除しない。部分ファイルは自動で削除しない
	if [ -n "$RECORDINGS_CANONICAL" ] && livekeeper_path_within "$target" "$RECORDINGS_CANONICAL"; then
		return 1
	fi
	return 0
}

if [ "$DELETE_DATA" = "1" ] && [ "$PATHS_MISMATCH" = "1" ]; then
	livekeeper_warn 'インストール時と保存先の指定が違うため、設定・DB・ログは削除しませんでした。インストール時と同じ指定で、もう一度実行してください'
elif [ "$DELETE_DATA" = "1" ] && [ "$SERVER_RUNNING" = "1" ]; then
	livekeeper_warn 'サーバーが動いているため、設定・DB・ログは削除しませんでした。サーバーを止めてから、もう一度実行してください'
elif [ "$DELETE_DATA" = "1" ]; then
	for target in "$LIVEKEEPER_DATA_PATH" "$LIVEKEEPER_LOG_PATH"; do
		if [ ! -e "$target" ]; then
			livekeeper_info "  ありません: $target"
			continue
		fi
		canonical="$(livekeeper_canonical_dir "$target")"
		if [ -n "$canonical" ] && safe_to_delete "$canonical"; then
			rm -rf -- "$canonical"
			livekeeper_info "  削除しました: $target"
		else
			livekeeper_warn "このアプリの場所と確かめられない（既定の場所でも印 $LIVEKEEPER_MARKER_FILE も無い）か、ホーム・リポジトリ・録画データ（保存先・録画ファイル）を含むため削除しません: $target"
		fi
	done
else
	livekeeper_info '設定・DB・ログは残しました。'
fi

livekeeper_step '4. 録画動画'
livekeeper_info "録画動画は削除していません: $LIVEKEEPER_RECORDINGS_PATH"
livekeeper_info '不要な場合は、内容を確かめてから Finder などで削除してください。'

livekeeper_step '5. 残りの手順（利用者の操作）'
livekeeper_info 'Discord 通知の Webhook URL を Keychain に登録していた場合、不要なら次のコマンドで削除します:'
livekeeper_info "  security delete-generic-password -s $LIVEKEEPER_LABEL -a discord-webhook-url"
livekeeper_info "アプリケーション（リポジトリ）は自動では削除しません。不要なら $LIVEKEEPER_REPO_DIR を削除してください。"
livekeeper_info ''
livekeeper_info 'アンインストールが終わりました。'
