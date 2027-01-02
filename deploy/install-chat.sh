#!/usr/bin/env bash
# 安装/更新 /chat 服务（可重复执行）。不碰主应用和 Caddy。
#   cd ~/APdemoPub && sudo bash deploy/install-chat.sh
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then echo "请用 root 运行（sudo bash deploy/install-chat.sh）"; exit 1; fi
REPO="$(cd "$(dirname "$0")/.." && pwd)"
APP_DIR="/opt/chat"
DATA_DIR="/var/lib/chat"
ENV_FILE="/etc/chat.env"

id chat >/dev/null 2>&1 || useradd --system --home-dir "$DATA_DIR" --shell /usr/sbin/nologin chat
mkdir -p "$APP_DIR" "$DATA_DIR"
for item in server public seed; do
  rsync -a --delete "$REPO/chat/$item/" "$APP_DIR/$item/"
done
chown -R root:root "$APP_DIR"
chmod -R go-w,a+rX "$APP_DIR"
chown chat:chat "$DATA_DIR"
chmod 700 "$DATA_DIR"

if [ ! -f "$ENV_FILE" ]; then
  (umask 077; printf '%s\n' '# 访问口令，至少 8 个字符' 'CHAT_PASSWORD=' '# DeepSeek 密钥' 'DEEPSEEK_API_KEY=' > "$ENV_FILE")
fi
chown root:root "$ENV_FILE"
chmod 600 "$ENV_FILE"

install -m 644 "$REPO/deploy/chat.service" /etc/systemd/system/chat.service
systemctl daemon-reload

if ! grep -qE '^CHAT_PASSWORD=.{8,}' "$ENV_FILE"; then
  echo "文件已装好。请先编辑 $ENV_FILE 填写口令和密钥，然后重新运行本脚本。"
  exit 0
fi
# 端口被别的程序占着就停下，不去抢
OWN_PID="$(systemctl show -p MainPID --value chat.service 2>/dev/null || true)"
HOLDER="$(ss -ltnpH 'sport = :3110' 2>/dev/null || true)"
if [ -n "$HOLDER" ] && ! grep -q "pid=${OWN_PID:-0}," <<<"$HOLDER"; then
  echo "端口 3110 已被别的程序占用，没有启动 chat："; echo "$HOLDER"; exit 1
fi
systemctl enable chat.service
systemctl restart chat.service
sleep 1
systemctl --no-pager --lines=5 status chat.service | head -12 || true
curl -fsS --max-time 10 -o /dev/null http://127.0.0.1:3110/chat/login && echo "chat 服务正常。" || { echo "服务没有响应，请看：journalctl -u chat -n 30"; exit 1; }
