#!/usr/bin/env bash
# 安装/更新 focus 站点的 Caddy 配置，不影响同一台服务器上的其他站点：
#   cd ~/APdemoPub && sudo bash deploy/install-caddy.sh
# 做的事：①备份现有 /etc/caddy 配置；②把 focus 站点写到 /etc/caddy/conf.d/focus.caddy；
# ③主文件 /etc/caddy/Caddyfile 只在“还没有 import conf.d”时才改成新写法（旧内容先备份）；
# ④检查配置，通过才重载；检查失败则自动恢复备份，不动线上。
set -euo pipefail
if [ "$(id -u)" -ne 0 ]; then echo "请用 root 运行（sudo bash deploy/install-caddy.sh）"; exit 1; fi
HERE="$(cd "$(dirname "$0")" && pwd)"
MAIN="${CADDY_MAIN:-/etc/caddy/Caddyfile}"      # 这三个变量只给测试用，正常不用设
CONF_D="${CADDY_CONF_D:-/etc/caddy/conf.d}"
IMPORT_LINE='import /etc/caddy/conf.d/*.caddy'
STAMP="$(date +%Y%m%d-%H%M%S)"
BAK="${CADDY_BACKUP_ROOT:-/root}/caddy-backup-$STAMP"

mkdir -p "$BAK" "$CONF_D"
[ -f "$MAIN" ] && cp -a "$MAIN" "$BAK/Caddyfile"
cp -a "$CONF_D/." "$BAK/conf.d/" 2>/dev/null || true
echo "已备份到 $BAK"

restore() {
  echo "配置检查没通过，正在恢复备份…"
  [ -f "$BAK/Caddyfile" ] && cp -a "$BAK/Caddyfile" "$MAIN"
  if [ -f "$BAK/focus.caddy.prev" ]; then cp -a "$BAK/focus.caddy.prev" "$CONF_D/focus.caddy"; else rm -f "$CONF_D/focus.caddy"; fi
  exit 1
}

[ -f "$CONF_D/focus.caddy" ] && cp -a "$CONF_D/focus.caddy" "$BAK/focus.caddy.prev"
install -m 644 "$HERE/focus.caddy" "$CONF_D/focus.caddy"

if [ ! -f "$MAIN" ] || ! grep -qxF "$IMPORT_LINE" "$MAIN"; then
  # 主文件还是旧写法（站点直接写在里面）或不存在：换成只含 import 的新主文件。
  # 旧文件里如果有 focus 以外的站点，请手动把它们各自放到 conf.d/ 下（旧文件已备份在上面的目录）。
  if [ -f "$MAIN" ] && grep -E '^[^[:space:]#}].*\{[[:space:]]*$' "$MAIN" | grep -vqE '^(focus|apdemo)\.locprof\.com[[:space:]]*\{'; then
    echo "警告：旧的 $MAIN 里除了 focus 还有别的站点块，请确认它们已经迁到 $CONF_D/ 下，否则会停止服务。旧文件备份在 $BAK/Caddyfile。"
  fi
  install -m 644 "$HERE/Caddyfile" "$MAIN"
fi

caddy validate --config "$MAIN" || restore
systemctl enable caddy
if systemctl is-active --quiet caddy; then systemctl reload caddy; else systemctl restart caddy; fi
echo "Caddy 配置已更新。focus 站点在 $CONF_D/focus.caddy；其他站点把各自的 .caddy 文件放进 $CONF_D/ 即可。"
