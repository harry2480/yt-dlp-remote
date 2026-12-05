#!/bin/bash
# セットアップ・LaunchAgent の登録・アンインストールで共有する処理（要件定義 §16.1、§22）。
# source して使う。macOS 標準の bash 3.2 で動くように書く（連想配列などを使わない）。
#
# テストや検証のため、次の環境変数で置き場所や実行ファイルを差し替えられる。
#   HOME                     既定の置き場所の基準
#   YTLR_DATA_DIR            アプリケーションデータ（サーバーと同じ変数）
#   YTLR_LOG_DIR             ログ（サーバーと同じ変数）
#   YTLR_RECORDINGS_DIR      録画データ（サーバーと同じ変数）
#   YTLR_LAUNCH_AGENTS_DIR   plist の置き場所（既定 ~/Library/LaunchAgents）
#   YTLR_LAUNCHCTL           launchctl の絶対パス（既定 /bin/launchctl）
#   YTLR_NODE_PATH           node の絶対パス（既定は PATH から探す）

# 変数は source した側で使う
# shellcheck disable=SC2034
YTLR_LABEL='com.local.youtube-live-recorder'

# リポジトリのルート（このファイルは scripts/lib/ にある）
YTLR_REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
YTLR_SERVER_DIR="$YTLR_REPO_DIR/apps/server"
YTLR_PLIST_TEMPLATE="$YTLR_REPO_DIR/deploy/launchd/$YTLR_LABEL.plist.template"

ytlr_info() { printf '%s\n' "$*"; }
ytlr_warn() { printf '注意: %s\n' "$*" >&2; }
ytlr_error() { printf 'エラー: %s\n' "$*" >&2; }
ytlr_step() { printf '\n== %s\n' "$*"; }

# root では動かさない（§15.9）
ytlr_refuse_root() {
	if [ "$(id -u)" = "0" ]; then
		ytlr_error 'root 権限では実行できません。ログインしている一般ユーザーで実行してください（sudo を付けない）'
		exit 1
	fi
}

# 絶対パスに直す（存在しないパスでも使えるように、ディレクトリ部分だけを解決しない）
ytlr_absolute() {
	case "$1" in
	/*) printf '%s' "$1" ;;
	*) printf '%s/%s' "$(pwd -P)" "$1" ;;
	esac
}

# サーバーと同じ規則で置き場所を決める（apps/server/src/config/paths.ts、logging/log-files.ts）
# このアプリのディレクトリであることを示す印。アンインストールでは、印があるか既定の場所のときだけ削除する
YTLR_MARKER_FILE='.youtube-live-recorder'

ytlr_resolve_paths() {
	if [ -z "${HOME:-}" ]; then
		ytlr_error 'HOME が設定されていません'
		exit 1
	fi
	# $(...) は末尾の改行を取り除くため、改行などを含むパスは別の場所を指してしまう。受け付けない
	local name
	for name in HOME YTLR_DATA_DIR YTLR_LOG_DIR YTLR_RECORDINGS_DIR YTLR_WEB_DIR YTLR_LAUNCH_AGENTS_DIR; do
		case "${!name:-}" in
		*[[:cntrl:]]*)
			ytlr_error "$name に改行などの制御文字が含まれています"
			exit 1
			;;
		esac
	done
	if [ -n "${YTLR_DATA_DIR:-}" ]; then
		YTLR_DATA_PATH="$(ytlr_absolute "$YTLR_DATA_DIR")"
	else
		YTLR_DATA_PATH="$HOME/Library/Application Support/YouTubeLiveRecorder"
	fi
	if [ -n "${YTLR_LOG_DIR:-}" ]; then
		YTLR_LOG_PATH="$(ytlr_absolute "$YTLR_LOG_DIR")"
	elif [ -n "${YTLR_DATA_DIR:-}" ]; then
		YTLR_LOG_PATH="$YTLR_DATA_PATH/logs"
	else
		YTLR_LOG_PATH="$HOME/Library/Logs/YouTubeLiveRecorder"
	fi
	if [ -n "${YTLR_RECORDINGS_DIR:-}" ]; then
		YTLR_RECORDINGS_PATH="$(ytlr_absolute "$YTLR_RECORDINGS_DIR")"
	else
		YTLR_RECORDINGS_PATH="$HOME/Movies/YouTubeLiveRecorder"
	fi
	# 相対パスで指定された値は、絶対パスにして子プロセス（管理者設定のコマンドや plist の生成）へ渡す。
	# スクリプトは途中でリポジトリのルートへ移動するため、相対パスのままでは別の場所を指してしまう
	if [ -n "${YTLR_DATA_DIR:-}" ]; then export YTLR_DATA_DIR="$YTLR_DATA_PATH"; fi
	if [ -n "${YTLR_LOG_DIR:-}" ]; then export YTLR_LOG_DIR="$YTLR_LOG_PATH"; fi
	if [ -n "${YTLR_RECORDINGS_DIR:-}" ]; then export YTLR_RECORDINGS_DIR="$YTLR_RECORDINGS_PATH"; fi
	if [ -n "${YTLR_WEB_DIR:-}" ]; then
		YTLR_WEB_DIR="$(ytlr_absolute "$YTLR_WEB_DIR")"
		export YTLR_WEB_DIR
	fi
	YTLR_LAUNCH_AGENTS_PATH="$(ytlr_absolute "${YTLR_LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}")"
	if [ -n "${YTLR_LAUNCH_AGENTS_DIR:-}" ]; then export YTLR_LAUNCH_AGENTS_DIR="$YTLR_LAUNCH_AGENTS_PATH"; fi
	YTLR_PLIST_PATH="$YTLR_LAUNCH_AGENTS_PATH/$YTLR_LABEL.plist"
	YTLR_LAUNCHCTL_PATH="${YTLR_LAUNCHCTL:-/bin/launchctl}"
	YTLR_GUI_DOMAIN="gui/$(id -u)"
}

# 実行ファイルを探す。環境変数の指定 → PATH → Homebrew の既定の場所の順。見つからなければ空
#   $1: コマンド名  $2: 指定に使う環境変数の値
ytlr_find_executable() {
	local name="$1" configured="${2:-}" found=''
	if [ -n "$configured" ]; then
		if [ -x "$configured" ]; then
			printf '%s' "$(ytlr_absolute "$configured")"
		fi
		return 0
	fi
	found="$(command -v "$name" 2>/dev/null || true)"
	case "$found" in
	/*)
		printf '%s' "$found"
		return 0
		;;
	esac
	for dir in /opt/homebrew/bin /usr/local/bin; do
		if [ -x "$dir/$name" ]; then
			printf '%s' "$dir/$name"
			return 0
		fi
	done
	return 0
}

# Tailscale の CLI（Homebrew 版、または App Store 版の同梱 CLI）
ytlr_find_tailscale() {
	local found
	found="$(ytlr_find_executable tailscale "${YTLR_TAILSCALE_PATH:-}")"
	if [ -z "$found" ] && [ -z "${YTLR_TAILSCALE_PATH:-}" ] &&
		[ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]; then
		found='/Applications/Tailscale.app/Contents/MacOS/Tailscale'
	fi
	printf '%s' "$found"
}

# plist の string に入れる値を XML の文字参照に直す。改行などの制御文字は受け付けない
ytlr_xml_escape() {
	local value="$1"
	case "$value" in
	*[[:cntrl:]]*)
		ytlr_error "plist に書けない文字（改行など）が含まれています: $value"
		return 1
		;;
	esac
	# bash 5.2 以降は ${var//a/b} の b に含まれる & が一致した文字列を表すため、sed で置き換える
	printf '%s\n' "$value" | sed \
		-e 's/&/\&amp;/g' \
		-e 's/</\&lt;/g' \
		-e 's/>/\&gt;/g' \
		-e 's/"/\&quot;/g' \
		-e "s/'/\\&apos;/g"
}

# EnvironmentVariables の 1 項目
ytlr_plist_env_entry() {
	local key value
	key="$(ytlr_xml_escape "$1")" || return 1
	value="$(ytlr_xml_escape "$2")" || return 1
	printf '\t\t<key>%s</key>\n\t\t<string>%s</string>\n' "$key" "$value"
}

# テンプレートの {{名前}} を置き換えて標準出力に書く。値はすでに XML の文字参照に直したもの。
# awk の gsub は置換文字列の & を特別に扱うため、index と substr で文字どおりに置き換える
#   $1: テンプレート  以降: 名前=値 の組
ytlr_render_template() {
	local template="$1"
	shift
	local names='' pair name
	for pair in "$@"; do
		name="${pair%%=*}"
		export "YTLR_RENDER_$name=${pair#*=}"
		names="$names $name"
	done
	YTLR_RENDER_NAMES="$names" awk '
		function replace_all(text, token, value,    out, i) {
			out = ""
			while ((i = index(text, token)) > 0) {
				out = out substr(text, 1, i - 1) value
				text = substr(text, i + length(token))
			}
			return out text
		}
		BEGIN { count = split(ENVIRON["YTLR_RENDER_NAMES"], names, " ") }
		{
			line = $0
			for (n = 1; n <= count; n++) {
				line = replace_all(line, "{{" names[n] "}}", ENVIRON["YTLR_RENDER_" names[n]])
			}
			print line
		}
	' "$template"
	for name in $names; do
		unset "YTLR_RENDER_$name"
	done
}

# 実在するディレクトリの正規の絶対パス（シンボリックリンク・「.」・「..」を解決したもの）。
# ディレクトリでなければ空
# ディレクトリを作る。新しく作ったときだけ権限を 700 にする（既存の共有ディレクトリの権限は変えない）。
# 印は、新しく作ったか空のディレクトリにだけ置く。既存の共有ディレクトリ（他のアプリのログなど）に印を置くと、
# アンインストールでその中身ごと削除してしまうため
#   $1: ディレクトリ  $2: 1 なら印を置く
ytlr_make_private_dir() {
	local created=0
	if [ ! -d "$1" ]; then
		mkdir -p "$1"
		chmod 700 "$1"
		created=1
	fi
	if [ "${2:-0}" != "1" ] || [ -e "$1/$YTLR_MARKER_FILE" ]; then return 0; fi
	if [ "$created" = "1" ] || [ -z "$(find "$1" -mindepth 1 -print -quit 2>/dev/null)" ]; then
		printf 'YouTube Live Recorder のディレクトリです。アンインストールで削除してよい場所の目印にします。\n' >"$1/$YTLR_MARKER_FILE"
	else
		ytlr_warn "既存のディレクトリのため、アンインストールでは削除しません: $1"
	fi
}

# plist の EnvironmentVariables から値を読む（XML の文字参照は元に戻す）。無ければ空
#   $1: plist のパス  $2: 環境変数名
ytlr_plist_env_value() {
	awk -v key="<key>$2</key>" '
		found {
			if (match($0, /<string>.*<\/string>/)) { print substr($0, RSTART + 8, RLENGTH - 17) }
			exit
		}
		index($0, key) { found = 1 }
	' "$1" | sed -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&quot;/"/g' -e "s/&apos;/'/g" -e 's/&amp;/\&/g'
}

ytlr_canonical_dir() {
	(cd -P -- "$1" 2>/dev/null && pwd -P) || true
}

# $1 が $2 と同じ場所か、$2 の下にあるか（どちらも正規のパスを渡す）
ytlr_path_within() {
	local child="$1" parent="$2"
	if [ "$parent" = "/" ]; then return 0; fi
	case "$child/" in
	"$parent"/*) return 0 ;;
	esac
	return 1
}

# サーバーが動いているか。ヘルスチェックに応答するか、サーバーが起動時に書く
# runtime/server-<PID>.json の PID のプロセスが生きていれば、動いているとみなす。
# PID が再利用されている場合も「動いている」に倒す（録画中の変更を防ぐ側）
#   $1: ポート
ytlr_server_running() {
	local port="$1" file pid
	if /usr/bin/curl -fsS --max-time 2 "http://127.0.0.1:$port/api/v1/health" >/dev/null 2>&1; then
		return 0
	fi
	for file in "$YTLR_DATA_PATH"/runtime/server-*.json; do
		[ -f "$file" ] || continue
		pid="${file##*/server-}"
		pid="${pid%.json}"
		case "$pid" in
		'' | *[!0-9]*) continue ;;
		esac
		if kill -0 "$pid" 2>/dev/null; then return 0; fi
	done
	return 1
}

# y/N の確認。既定は「いいえ」。入力が無い（EOF）ときも「いいえ」
ytlr_confirm() {
	local answer=''
	printf '%s [y/N]: ' "$1"
	if ! IFS= read -r answer; then
		printf '\n'
		return 1
	fi
	case "$answer" in
	y | Y | yes | YES | Yes) return 0 ;;
	*) return 1 ;;
	esac
}
