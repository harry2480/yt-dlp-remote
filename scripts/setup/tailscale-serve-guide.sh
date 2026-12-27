#!/bin/bash
# Tailscale Serve の設定手順を表示する（要件定義 §22.3、docs/setup.md §3）
# 表示するだけで、tailscale のコマンドは実行しない。設定は利用者が自分で行う。
# Usage: scripts/setup/tailscale-serve-guide.sh
set -euo pipefail

port="${LIVEKEEPER_PORT:-3000}"
if ! [[ "$port" =~ ^[0-9]{1,5}$ ]]; then
	echo "LIVEKEEPER_PORT が正しくありません（数字で指定してください）" >&2
	exit 2
fi

cat <<EOF
Tailscale Serve の設定手順（自動では実行しません）

1. Mac と iPhone で Tailscale にログインし、同じ Tailnet に参加させます。
2. Tailnet の管理画面で MagicDNS と HTTPS 証明書を有効にします。
3. Web サーバーを起動したあと、Mac の端末で次を実行します。

     tailscale serve --bg ${port}

4. 設定を確かめます。

     tailscale serve status

5. 診断コマンドで、接続・Serve・Funnel の状態を確かめます。

     scripts/doctor/doctor.sh

- Tailscale Funnel（インターネットへの公開）は使いません。
- App Store 版の CLI は /Applications/Tailscale.app/Contents/MacOS/Tailscale にあります。
  tailscale コマンドが無い場合は、このパスに置き換えて実行してください。
- コマンドの形式は macOS 版 Tailscale の版によって異なる場合があります【未検証】。
EOF
