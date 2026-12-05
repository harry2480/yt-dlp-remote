#!/bin/bash
# LaunchAgent の plist を生成する（要件定義 §16.1、§22.2 の 11）。
#
# Usage: scripts/install/install-launchagent.sh [--load]
#   既定では plist を生成し、登録（launchctl bootstrap）のコマンドを表示するだけ。
#   --load を付けたときだけ、launchctl で登録し直す（利用者が明示的に実行する場合）。
#
# plist には秘密情報を書かない。YTLR_PUBLIC_ORIGIN・YTLR_PORT・保存先などの環境変数が
# 設定されていれば、その値を plist の EnvironmentVariables に書く。
set -euo pipefail

# shellcheck source=SCRIPTDIR/../lib/common.sh
. "$(dirname "$0")/../lib/common.sh"

usage() {
	printf 'Usage: %s [--load]\n' "$0"
}

LOAD=0
while [ $# -gt 0 ]; do
	case "$1" in
	--load) LOAD=1 ;;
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

if [ ! -f "$YTLR_PLIST_TEMPLATE" ]; then
	ytlr_error "テンプレートがありません: $YTLR_PLIST_TEMPLATE"
	exit 1
fi

NODE="$(ytlr_find_executable node "${YTLR_NODE_PATH:-}")"
if [ -z "$NODE" ]; then
	ytlr_error 'node が見つかりません。Node.js LTS を入れてください（brew install node）'
	exit 1
fi
if [ ! -e "$YTLR_SERVER_DIR/node_modules/tsx" ]; then
	ytlr_error "依存パッケージが入っていません。リポジトリのルートで pnpm install を実行してください"
	exit 1
fi

# 録画に使う実行ファイルを絶対パスで固定する。yt-dlp は FFmpeg を PATH から探すため、その場所も PATH に入れる
YTDLP="$(ytlr_find_executable yt-dlp "${YTLR_YTDLP_PATH:-}")"
FFMPEG="$(ytlr_find_executable ffmpeg "${YTLR_FFMPEG_PATH:-}")"
FFPROBE="$(ytlr_find_executable ffprobe "${YTLR_FFPROBE_PATH:-}")"

LAUNCH_PATH=''
add_path_dir() {
	local dir="$1"
	case ":$LAUNCH_PATH:" in
	*":$dir:"*) ;;
	*) LAUNCH_PATH="${LAUNCH_PATH:+$LAUNCH_PATH:}$dir" ;;
	esac
}
add_path_dir "$(dirname "$NODE")"
for tool in "$YTDLP" "$FFMPEG" "$FFPROBE"; do
	if [ -n "$tool" ]; then add_path_dir "$(dirname "$tool")"; fi
done
for dir in /usr/bin /bin /usr/sbin /sbin; do add_path_dir "$dir"; done

ENVIRONMENT="$(ytlr_plist_env_entry PATH "$LAUNCH_PATH")"
add_env() {
	local key="$1" value="$2"
	if [ -n "$value" ]; then
		ENVIRONMENT="$ENVIRONMENT
$(ytlr_plist_env_entry "$key" "$value")"
	fi
}
add_env YTLR_YTDLP_PATH "$YTDLP"
add_env YTLR_FFMPEG_PATH "$FFMPEG"
add_env YTLR_FFPROBE_PATH "$FFPROBE"
add_env YTLR_PUBLIC_ORIGIN "${YTLR_PUBLIC_ORIGIN:-}"
add_env YTLR_PORT "${YTLR_PORT:-}"
add_env YTLR_DATA_DIR "${YTLR_DATA_DIR:+$YTLR_DATA_PATH}"
add_env YTLR_LOG_DIR "${YTLR_LOG_DIR:+$YTLR_LOG_PATH}"
add_env YTLR_RECORDINGS_DIR "${YTLR_RECORDINGS_DIR:+$YTLR_RECORDINGS_PATH}"
add_env YTLR_WEB_DIR "${YTLR_WEB_DIR:-}"

for tool in yt-dlp:"$YTDLP" ffmpeg:"$FFMPEG" ffprobe:"$FFPROBE"; do
	if [ -z "${tool#*:}" ]; then
		ytlr_warn "${tool%%:*} が見つかりません。録画できないため、入れてから plist を作り直してください（brew install yt-dlp ffmpeg）"
	fi
done
if [ -z "${YTLR_PUBLIC_ORIGIN:-}" ]; then
	ytlr_warn 'YTLR_PUBLIC_ORIGIN が未設定です。Tailscale で公開する場合は、URL を設定して作り直してください（docs/security.md §4）'
fi

# 代入の形にして、値に書けない文字があれば set -e で止める
LABEL_XML="$(ytlr_xml_escape "$YTLR_LABEL")"
NODE_XML="$(ytlr_xml_escape "$NODE")"
SERVER_DIR_XML="$(ytlr_xml_escape "$YTLR_SERVER_DIR")"
LOG_DIR_XML="$(ytlr_xml_escape "$YTLR_LOG_PATH")"
RENDERED="$(
	ytlr_render_template "$YTLR_PLIST_TEMPLATE" \
		"LABEL=$LABEL_XML" \
		"NODE_PATH=$NODE_XML" \
		"SERVER_DIR=$SERVER_DIR_XML" \
		"LOG_DIR=$LOG_DIR_XML" \
		"ENVIRONMENT=$ENVIRONMENT"
)"
case "$RENDERED" in
*'{{'*)
	ytlr_error 'テンプレートに置き換えていない値が残っています'
	exit 1
	;;
esac

# launchd は StandardOutPath の親ディレクトリを作らないため、先に作る
ytlr_make_private_dir "$YTLR_LOG_PATH" 1
ytlr_make_private_dir "$YTLR_LOG_PATH/launchd" 0
mkdir -p "$YTLR_LAUNCH_AGENTS_PATH"

TEMPORARY="$(mktemp "$YTLR_LAUNCH_AGENTS_PATH/.$YTLR_LABEL.XXXXXX")"
trap 'rm -f "$TEMPORARY"' EXIT
printf '%s\n' "$RENDERED" >"$TEMPORARY"
# macOS では plutil で形式を確かめる（読み取りだけ）
if [ -x /usr/bin/plutil ]; then
	if ! /usr/bin/plutil -lint -s "$TEMPORARY"; then
		ytlr_error 'plist の形式が正しくありません'
		exit 1
	fi
fi
# launchd は、所有者以外が書き込める plist を読み込まない
chmod 644 "$TEMPORARY"
mv -f "$TEMPORARY" "$YTLR_PLIST_PATH"
trap - EXIT
ytlr_info "plist を生成しました: $YTLR_PLIST_PATH"

if [ "$LOAD" = "1" ]; then
	# 読み込み済みなら一度外してから、新しい plist で登録する
	"$YTLR_LAUNCHCTL_PATH" bootout "$YTLR_GUI_DOMAIN/$YTLR_LABEL" >/dev/null 2>&1 || true
	"$YTLR_LAUNCHCTL_PATH" bootstrap "$YTLR_GUI_DOMAIN" "$YTLR_PLIST_PATH"
	ytlr_info "LaunchAgent を登録しました（$YTLR_GUI_DOMAIN/${YTLR_LABEL}）"
else
	ytlr_info ''
	ytlr_info '登録はまだしていません。常駐させるには、次のコマンドを実行してください（すでに登録している場合は、先に 1 行目で外します）:'
	ytlr_info "  launchctl bootout $YTLR_GUI_DOMAIN/$YTLR_LABEL"
	ytlr_info "  launchctl bootstrap $YTLR_GUI_DOMAIN \"$YTLR_PLIST_PATH\""
fi
