#!/bin/bash
# 初期セットアップ（要件定義 §22.2）。リポジトリのルートで、ログインしている一般ユーザーが実行する。
#
# Usage: scripts/setup/setup.sh [--load]
#   --load  LaunchAgent を launchctl で登録し、起動してヘルスチェックまで行う。
#           付けない場合は plist を生成し、登録のコマンドを表示するだけ（登録は利用者が行う）。
#
# - 依存ツール（yt-dlp・FFmpeg など）は自動で入れない。足りなければ導入のコマンドを表示して止まる
# - 管理者パスワードは、管理者設定のコマンドが端末から直接読む。このスクリプトは値を受け取らず、ログにも出さない
# - Tailscale Serve は設定しない。設定のコマンドを表示する（§22.3）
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

livekeeper_refuse_root
livekeeper_resolve_paths
PORT="${LIVEKEEPER_PORT:-3000}"

livekeeper_step '1. macOS と CPU アーキテクチャの確認'
OS_NAME="$(uname -s)"
ARCH="$(uname -m)"
if [ "$OS_NAME" != "Darwin" ]; then
	livekeeper_error "macOS 専用です（この環境: ${OS_NAME}）"
	exit 1
fi
case "$ARCH" in
arm64) livekeeper_info "macOS（Apple シリコン / ${ARCH}）" ;;
x86_64) livekeeper_info "macOS（Intel / ${ARCH}）。想定の環境は Apple シリコンです" ;;
*)
	livekeeper_error "対応していない CPU アーキテクチャです: $ARCH"
	exit 1
	;;
esac

livekeeper_step '2. 依存ツールの確認'
MISSING_FORMULAS=''
NODE="$(livekeeper_find_executable node "${LIVEKEEPER_NODE_PATH:-}")"
PNPM="$(livekeeper_find_executable pnpm '')"
GIT="$(livekeeper_find_executable git '')"
YTDLP="$(livekeeper_find_executable yt-dlp "${LIVEKEEPER_YTDLP_PATH:-}")"
FFMPEG="$(livekeeper_find_executable ffmpeg "${LIVEKEEPER_FFMPEG_PATH:-}")"
FFPROBE="$(livekeeper_find_executable ffprobe "${LIVEKEEPER_FFPROBE_PATH:-}")"
TAILSCALE="$(livekeeper_find_tailscale)"

report_tool() {
	local name="$1" found="$2" formula="$3"
	if [ -n "$found" ]; then
		livekeeper_info "  OK      $name: $found"
	else
		livekeeper_info "  不足    $name"
		case " $MISSING_FORMULAS " in
		*" $formula "*) ;;
		*) MISSING_FORMULAS="${MISSING_FORMULAS:+$MISSING_FORMULAS }$formula" ;;
		esac
	fi
}
report_tool node "$NODE" node
report_tool pnpm "$PNPM" pnpm
report_tool git "$GIT" git
report_tool yt-dlp "$YTDLP" yt-dlp
report_tool ffmpeg "$FFMPEG" ffmpeg
report_tool ffprobe "$FFPROBE" ffmpeg
if [ -n "$TAILSCALE" ]; then
	livekeeper_info "  OK      tailscale: $TAILSCALE"
else
	livekeeper_info '  注意    tailscale が見つかりません（外出先から使うには必要です）'
fi

livekeeper_step '3. 依存ツールの導入案内'
if [ -n "$MISSING_FORMULAS" ]; then
	livekeeper_error '足りない依存ツールがあります。このスクリプトは自動では入れません。次のコマンドで入れてから、もう一度実行してください:'
	livekeeper_info "  brew install $MISSING_FORMULAS"
	livekeeper_info 'Homebrew が無い場合は https://brew.sh/ の手順で入れてください。'
	exit 1
fi
NODE_MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 22 ] || [ $((NODE_MAJOR % 2)) -ne 0 ]; then
	livekeeper_warn "Node.js $NODE_MAJOR は LTS ではありません。22 以降の偶数の版（LTS）を使ってください"
fi
if [ -z "$TAILSCALE" ]; then
	livekeeper_info 'Tailscale は Mac App Store 版か公式サイトの配布物を入れ、iPhone と同じ Tailnet に参加させてください（docs/setup.md §3）。'
else
	livekeeper_info '依存ツールはそろっています。'
fi

livekeeper_step 'サーバーの稼働状態の確認'
# 録画中に依存パッケージやビルド結果を入れ替えないよう、サーバーが動いていれば止める（§22.4）
if livekeeper_server_running "$PORT"; then
	livekeeper_error 'サーバーが動いているため、中止しました。何も変更していません'
	livekeeper_info '録画・ファイル処理が無いことを確かめ、サーバーを止めてから、もう一度実行してください:'
	livekeeper_info "  launchctl bootout $LIVEKEEPER_GUI_DOMAIN/$LIVEKEEPER_LABEL   # LaunchAgent で動かしている場合"
	livekeeper_info '  （端末で pnpm start を動かしている場合は Ctrl-C で止めます）'
	livekeeper_info "止めても続く場合は、$LIVEKEEPER_DATA_PATH/runtime/server-<PID>.json の PID のプロセスを確かめてください。"
	exit 1
fi
livekeeper_info 'サーバーは動いていません。'

cd "$LIVEKEEPER_REPO_DIR"

livekeeper_step '4. pnpm 依存パッケージのインストール'
"$PNPM" install --frozen-lockfile

livekeeper_step '5. フロントエンドのビルド'
"$PNPM" run build

livekeeper_step '6. バックエンドの確認'
# バックエンドは tsx で TypeScript を直接実行するため、ビルドの成果物は作らない。型の検査で代える
"$PNPM" --filter server typecheck

livekeeper_step '7. ディレクトリの作成'
# 設定・DB とログには印を置く（アンインストールで削除してよい場所の判定に使う）。録画データの保存先には置かない
livekeeper_make_private_dir "$LIVEKEEPER_DATA_PATH" 1
livekeeper_make_private_dir "$LIVEKEEPER_LOG_PATH" 1
livekeeper_make_private_dir "$LIVEKEEPER_RECORDINGS_PATH" 0
for dir in "$LIVEKEEPER_DATA_PATH" "$LIVEKEEPER_LOG_PATH" "$LIVEKEEPER_RECORDINGS_PATH"; do
	livekeeper_info "  $dir"
done

livekeeper_step '8〜10. SQLite の初期化・マイグレーション・初回管理者設定'
DATABASE_FILE="$LIVEKEEPER_DATA_PATH/database/app.sqlite"
RUN_ADMIN=0
if [ -f "$DATABASE_FILE" ]; then
	livekeeper_info "データベースがあります: $DATABASE_FILE"
	livekeeper_info 'マイグレーションはサーバーの起動時に、バックアップを取ってから適用します。'
	if livekeeper_confirm '管理者パスワードを設定し直しますか'; then RUN_ADMIN=1; fi
else
	RUN_ADMIN=1
fi
if [ "$RUN_ADMIN" = "1" ]; then
	livekeeper_info '【利用者の操作】管理者パスワードを入力してください。入力した文字は表示されず、ログにも残りません。'
	livekeeper_info 'データベースが無ければ作成し、マイグレーションを適用します。'
	"$PNPM" --filter server --silent admin:set-password
fi

livekeeper_step 'Tailscale の URL の確認'
ACCESS_URL=''
if [ -n "$TAILSCALE" ]; then
	# 自分の名前（DNSName）だけを取り出す。ほかの出力は表示しない
	DNS_NAME="$("$TAILSCALE" status --json 2>/dev/null | "$NODE" -e '
		let text = "";
		process.stdin.on("data", (chunk) => (text += chunk));
		process.stdin.on("end", () => {
			try {
				const name = JSON.parse(text)?.Self?.DNSName ?? "";
				if (/^[A-Za-z0-9.-]+$/.test(name)) process.stdout.write(name.replace(/\.$/, ""));
			} catch {}
		});
	' 2>/dev/null || true)"
	if [ -n "$DNS_NAME" ]; then ACCESS_URL="https://$DNS_NAME"; fi
fi
if [ -z "${LIVEKEEPER_PUBLIC_ORIGIN:-}" ] && [ -n "$ACCESS_URL" ]; then
	export LIVEKEEPER_PUBLIC_ORIGIN="$ACCESS_URL"
	livekeeper_info "公開オリジン（LIVEKEEPER_PUBLIC_ORIGIN）を $ACCESS_URL にします。"
elif [ -n "${LIVEKEEPER_PUBLIC_ORIGIN:-}" ]; then
	livekeeper_info "公開オリジン（LIVEKEEPER_PUBLIC_ORIGIN）: $LIVEKEEPER_PUBLIC_ORIGIN"
else
	livekeeper_warn 'Tailscale の URL が分かりません。Tailscale にログインしてから、LIVEKEEPER_PUBLIC_ORIGIN を付けてもう一度実行してください'
fi

livekeeper_step '11. LaunchAgent の登録'
if [ "$LOAD" = "1" ]; then
	"$LIVEKEEPER_REPO_DIR/scripts/install/install-launchagent.sh" --load
else
	"$LIVEKEEPER_REPO_DIR/scripts/install/install-launchagent.sh"
fi

livekeeper_step '12〜13. Web サーバーの起動とヘルスチェック'
HEALTH_URL="http://127.0.0.1:$PORT/api/v1/health"
if [ "$LOAD" = "1" ]; then
	livekeeper_info 'LaunchAgent がサーバーを起動するのを待っています…'
	HEALTHY=0
	for _ in $(seq 1 30); do
		if /usr/bin/curl -fsS --max-time 2 "$HEALTH_URL" >/dev/null 2>&1; then
			HEALTHY=1
			break
		fi
		sleep 1
	done
	if [ "$HEALTHY" = "1" ]; then
		livekeeper_info "ヘルスチェックに成功しました（${HEALTH_URL}）"
	else
		livekeeper_error "ヘルスチェックに応答がありません。$LIVEKEEPER_LOG_PATH/launchd/stderr.log とアプリケーションログを確認してください"
		exit 1
	fi
else
	livekeeper_info '【利用者の操作】上に表示した launchctl bootstrap のコマンドで登録すると、サーバーが起動します。'
	livekeeper_info "起動したら、ヘルスチェックで確かめてください: curl -s $HEALTH_URL"
fi

livekeeper_step '14. Tailscale Serve の設定案内'
livekeeper_info '【利用者の操作】Tailscale Serve は自動では設定しません。次のコマンドを実行してください（コマンドの形式は Tailscale の版に合わせて確かめてください）:'
livekeeper_info "  tailscale serve --bg $PORT"
livekeeper_info '  tailscale serve status'
livekeeper_info 'Tailnet の設定で MagicDNS と HTTPS 証明書を有効にしてください。Funnel は使いません。'

livekeeper_step '15. アクセス URL'
if [ -n "$ACCESS_URL" ]; then
	livekeeper_info "  $ACCESS_URL"
else
	livekeeper_info '  https://<Mac の名前>.<Tailnet 名>.ts.net（Tailscale にログインすると分かります）'
fi
livekeeper_info ''
livekeeper_info 'セットアップが終わりました。scripts/doctor/doctor.sh で状態を確かめられます。'
