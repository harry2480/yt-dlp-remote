#!/bin/bash
# セットアップ・LaunchAgent の登録・アンインストールで共有する処理（要件定義 §16.1、§22）。
# source して使う。macOS 標準の bash 3.2 で動くように書く（連想配列などを使わない）。
#
# テストや検証のため、次の環境変数で置き場所や実行ファイルを差し替えられる。
#   HOME                     既定の置き場所の基準
#   LIVEKEEPER_DATA_DIR            アプリケーションデータ（サーバーと同じ変数）
#   LIVEKEEPER_LOG_DIR             ログ（サーバーと同じ変数）
#   LIVEKEEPER_RECORDINGS_DIR      録画データ（サーバーと同じ変数）
#   LIVEKEEPER_LAUNCH_AGENTS_DIR   plist の置き場所（既定 ~/Library/LaunchAgents）
#   LIVEKEEPER_LAUNCHCTL           launchctl の絶対パス（既定 /bin/launchctl）
#   LIVEKEEPER_NODE_PATH           node の絶対パス（既定は PATH から探す）

# 変数は source した側で使う
# shellcheck disable=SC2034
LIVEKEEPER_LABEL='com.local.livekeeper'

# リポジトリのルート（このファイルは scripts/lib/ にある）
LIVEKEEPER_REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd -P)"
LIVEKEEPER_SERVER_DIR="$LIVEKEEPER_REPO_DIR/apps/server"
LIVEKEEPER_PLIST_TEMPLATE="$LIVEKEEPER_REPO_DIR/deploy/launchd/$LIVEKEEPER_LABEL.plist.template"

livekeeper_info() { printf '%s\n' "$*"; }
livekeeper_warn() { printf '注意: %s\n' "$*" >&2; }
livekeeper_error() { printf 'エラー: %s\n' "$*" >&2; }
livekeeper_step() { printf '\n== %s\n' "$*"; }

# root では動かさない（§15.9）
livekeeper_refuse_root() {
	if [ "$(id -u)" = "0" ]; then
		livekeeper_error 'root 権限では実行できません。ログインしている一般ユーザーで実行してください（sudo を付けない）'
		exit 1
	fi
}

# 絶対パスに直す（存在しないパスでも使えるように、ディレクトリ部分だけを解決しない）
livekeeper_absolute() {
	case "$1" in
	/*) printf '%s' "$1" ;;
	*) printf '%s/%s' "$(pwd -P)" "$1" ;;
	esac
}

# サーバーと同じ規則で置き場所を決める（apps/server/src/config/paths.ts、logging/log-files.ts）
# このアプリのディレクトリであることを示す印。アンインストールでは、印があるか既定の場所のときだけ削除する
LIVEKEEPER_MARKER_FILE='.livekeeper'

livekeeper_resolve_paths() {
	if [ -z "${HOME:-}" ]; then
		livekeeper_error 'HOME が設定されていません'
		exit 1
	fi
	# $(...) は末尾の改行を取り除くため、改行などを含むパスは別の場所を指してしまう。受け付けない
	local name
	for name in HOME LIVEKEEPER_DATA_DIR LIVEKEEPER_LOG_DIR LIVEKEEPER_RECORDINGS_DIR LIVEKEEPER_WEB_DIR LIVEKEEPER_LAUNCH_AGENTS_DIR; do
		case "${!name:-}" in
		*[[:cntrl:]]*)
			livekeeper_error "$name に改行などの制御文字が含まれています"
			exit 1
			;;
		esac
	done
	if [ -n "${LIVEKEEPER_DATA_DIR:-}" ]; then
		LIVEKEEPER_DATA_PATH="$(livekeeper_absolute "$LIVEKEEPER_DATA_DIR")"
	else
		LIVEKEEPER_DATA_PATH="$HOME/Library/Application Support/LiveKeeper"
	fi
	if [ -n "${LIVEKEEPER_LOG_DIR:-}" ]; then
		LIVEKEEPER_LOG_PATH="$(livekeeper_absolute "$LIVEKEEPER_LOG_DIR")"
	elif [ -n "${LIVEKEEPER_DATA_DIR:-}" ]; then
		LIVEKEEPER_LOG_PATH="$LIVEKEEPER_DATA_PATH/logs"
	else
		LIVEKEEPER_LOG_PATH="$HOME/Library/Logs/LiveKeeper"
	fi
	if [ -n "${LIVEKEEPER_RECORDINGS_DIR:-}" ]; then
		LIVEKEEPER_RECORDINGS_PATH="$(livekeeper_absolute "$LIVEKEEPER_RECORDINGS_DIR")"
	else
		LIVEKEEPER_RECORDINGS_PATH="$HOME/Movies/LiveKeeper"
	fi
	# 相対パスで指定された値は、絶対パスにして子プロセス（管理者設定のコマンドや plist の生成）へ渡す。
	# スクリプトは途中でリポジトリのルートへ移動するため、相対パスのままでは別の場所を指してしまう
	if [ -n "${LIVEKEEPER_DATA_DIR:-}" ]; then export LIVEKEEPER_DATA_DIR="$LIVEKEEPER_DATA_PATH"; fi
	if [ -n "${LIVEKEEPER_LOG_DIR:-}" ]; then export LIVEKEEPER_LOG_DIR="$LIVEKEEPER_LOG_PATH"; fi
	if [ -n "${LIVEKEEPER_RECORDINGS_DIR:-}" ]; then export LIVEKEEPER_RECORDINGS_DIR="$LIVEKEEPER_RECORDINGS_PATH"; fi
	if [ -n "${LIVEKEEPER_WEB_DIR:-}" ]; then
		LIVEKEEPER_WEB_DIR="$(livekeeper_absolute "$LIVEKEEPER_WEB_DIR")"
		export LIVEKEEPER_WEB_DIR
	fi
	LIVEKEEPER_LAUNCH_AGENTS_PATH="$(livekeeper_absolute "${LIVEKEEPER_LAUNCH_AGENTS_DIR:-$HOME/Library/LaunchAgents}")"
	if [ -n "${LIVEKEEPER_LAUNCH_AGENTS_DIR:-}" ]; then export LIVEKEEPER_LAUNCH_AGENTS_DIR="$LIVEKEEPER_LAUNCH_AGENTS_PATH"; fi
	LIVEKEEPER_PLIST_PATH="$LIVEKEEPER_LAUNCH_AGENTS_PATH/$LIVEKEEPER_LABEL.plist"
	LIVEKEEPER_LAUNCHCTL_PATH="${LIVEKEEPER_LAUNCHCTL:-/bin/launchctl}"
	LIVEKEEPER_GUI_DOMAIN="gui/$(id -u)"
}

# 実行ファイルを探す。環境変数の指定 → PATH → Homebrew の既定の場所の順。見つからなければ空
#   $1: コマンド名  $2: 指定に使う環境変数の値
livekeeper_find_executable() {
	local name="$1" configured="${2:-}" found=''
	if [ -n "$configured" ]; then
		if [ -x "$configured" ]; then
			printf '%s' "$(livekeeper_absolute "$configured")"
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
livekeeper_find_tailscale() {
	local found
	found="$(livekeeper_find_executable tailscale "${LIVEKEEPER_TAILSCALE_PATH:-}")"
	if [ -z "$found" ] && [ -z "${LIVEKEEPER_TAILSCALE_PATH:-}" ] &&
		[ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]; then
		found='/Applications/Tailscale.app/Contents/MacOS/Tailscale'
	fi
	printf '%s' "$found"
}

# plist の string に入れる値を XML の文字参照に直す。改行などの制御文字は受け付けない
livekeeper_xml_escape() {
	local value="$1"
	case "$value" in
	*[[:cntrl:]]*)
		livekeeper_error "plist に書けない文字（改行など）が含まれています: $value"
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
livekeeper_plist_env_entry() {
	local key value
	key="$(livekeeper_xml_escape "$1")" || return 1
	value="$(livekeeper_xml_escape "$2")" || return 1
	printf '\t\t<key>%s</key>\n\t\t<string>%s</string>\n' "$key" "$value"
}

# テンプレートの {{名前}} を置き換えて標準出力に書く。値はすでに XML の文字参照に直したもの。
# awk の gsub は置換文字列の & を特別に扱うため、index と substr で文字どおりに置き換える
#   $1: テンプレート  以降: 名前=値 の組
livekeeper_render_template() {
	local template="$1"
	shift
	local names='' pair name
	for pair in "$@"; do
		name="${pair%%=*}"
		export "LIVEKEEPER_RENDER_$name=${pair#*=}"
		names="$names $name"
	done
	LIVEKEEPER_RENDER_NAMES="$names" awk '
		function replace_all(text, token, value,    out, i) {
			out = ""
			while ((i = index(text, token)) > 0) {
				out = out substr(text, 1, i - 1) value
				text = substr(text, i + length(token))
			}
			return out text
		}
		BEGIN { count = split(ENVIRON["LIVEKEEPER_RENDER_NAMES"], names, " ") }
		{
			line = $0
			for (n = 1; n <= count; n++) {
				line = replace_all(line, "{{" names[n] "}}", ENVIRON["LIVEKEEPER_RENDER_" names[n]])
			}
			print line
		}
	' "$template"
	for name in $names; do
		unset "LIVEKEEPER_RENDER_$name"
	done
}

# 実在するディレクトリの正規の絶対パス（シンボリックリンク・「.」・「..」を解決したもの）。
# ディレクトリでなければ空
# ディレクトリを作る。新しく作ったときだけ権限を 700 にする（既存の共有ディレクトリの権限は変えない）。
# 印は、新しく作ったか空のディレクトリにだけ置く。既存の共有ディレクトリ（他のアプリのログなど）に印を置くと、
# アンインストールでその中身ごと削除してしまうため
#   $1: ディレクトリ  $2: 1 なら印を置く
livekeeper_make_private_dir() {
	local created=0
	if [ ! -d "$1" ]; then
		mkdir -p "$1"
		chmod 700 "$1"
		created=1
	fi
	if [ "${2:-0}" != "1" ] || [ -e "$1/$LIVEKEEPER_MARKER_FILE" ]; then return 0; fi
	if [ "$created" = "1" ] || [ -z "$(find "$1" -mindepth 1 -print -quit 2>/dev/null)" ]; then
		printf 'LiveKeeper のディレクトリです。アンインストールで削除してよい場所の目印にします。\n' >"$1/$LIVEKEEPER_MARKER_FILE"
	else
		livekeeper_warn "既存のディレクトリのため、アンインストールでは削除しません: $1"
	fi
}

# plist の EnvironmentVariables から値を読む（XML の文字参照は元に戻す）。無ければ空
#   $1: plist のパス  $2: 環境変数名
livekeeper_plist_env_value() {
	awk -v key="<key>$2</key>" '
		found {
			if (match($0, /<string>.*<\/string>/)) { print substr($0, RSTART + 8, RLENGTH - 17) }
			exit
		}
		index($0, key) { found = 1 }
	' "$1" | sed -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&quot;/"/g' -e "s/&apos;/'/g" -e 's/&amp;/\&/g'
}

livekeeper_canonical_dir() {
	(cd -P -- "$1" 2>/dev/null && pwd -P) || true
}

# $1 が $2 と同じ場所か、$2 の下にあるか（どちらも正規のパスを渡す）
livekeeper_path_within() {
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
livekeeper_server_running() {
	local port="$1" file pid
	if /usr/bin/curl -fsS --max-time 2 "http://127.0.0.1:$port/api/v1/health" >/dev/null 2>&1; then
		return 0
	fi
	for file in "$LIVEKEEPER_DATA_PATH"/runtime/server-*.json; do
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
livekeeper_confirm() {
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
