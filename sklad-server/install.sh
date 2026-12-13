#!/usr/bin/env bash
# Установщик серверной программы «Онлайн Склад».
# Запускать на сервере из распакованной папки:  bash install.sh
set -e

SRC="$(cd "$(dirname "$0")" && pwd)"
DST=/opt/sklad

echo "== Онлайн Склад: установка на сервер =="

# 1. Узнаём внешний IP сервера (для адреса сайта без покупки домена)
IP="$(curl -s https://api.ipify.org || curl -s https://ifconfig.me || true)"
if [ -z "$IP" ]; then
  IP="$(hostname -I | awk '{print $1}')"
fi
HOST="$(echo "$IP" | tr '.' '-').sslip.io"
echo "IP сервера: $IP"
echo "Адрес сайта будет: https://$HOST"

# 2. Отдельный пользователь для безопасности (программа не работает под root)
if ! id sklad >/dev/null 2>&1; then
  useradd -r -s /usr/sbin/nologin -d "$DST" sklad
fi

# 3. Копируем файлы программы
mkdir -p "$DST"
cp -f "$SRC/server.js" "$DST/server.js"
mkdir -p "$DST/app"
cp -rf "$SRC/app/." "$DST/app/"
mkdir -p "$DST/data" "$DST/backups"
chown -R sklad:sklad "$DST"

# 4. Служба systemd — программа сама запускается и перезапускается
NODE="$(command -v node || echo /usr/bin/node)"
echo "node: $NODE"
cat >/etc/systemd/system/sklad.service <<UNIT
[Unit]
Description=Онлайн Склад сервер
After=network.target

[Service]
WorkingDirectory=$DST
ExecStart=$NODE $DST/server.js
Restart=always
RestartSec=3
User=sklad
Group=sklad
Environment=PORT=3000
Environment=DATA=$DST/data
Environment=APP=$DST/app
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=$DST/data
PrivateTmp=true

[Install]
WantedBy=multi-user.target
UNIT

systemctl daemon-reload
systemctl enable sklad >/dev/null 2>&1 || true
systemctl restart sklad

# 5. Caddy — бесплатный HTTPS
mkdir -p /etc/caddy
if [ -f /etc/caddy/Caddyfile ]; then
  echo "Caddyfile уже существует — не трогаем (домен сохранён)."
else
  cat >/etc/caddy/Caddyfile <<CADDY
$HOST {
    encode gzip
    reverse_proxy 127.0.0.1:3000
}
CADDY
fi
systemctl reload caddy 2>/dev/null || systemctl restart caddy

# 6. Ежедневная резервная копия через systemd-таймер (хранится 14 последних)
cat >/opt/sklad/backup.sh <<'BK'
#!/bin/sh
d=/opt/sklad/backups
mkdir -p "$d"
tar czf "$d/sklad-$(date +%F-%H%M).tgz" -C /opt/sklad data 2>/dev/null
ls -1t "$d"/sklad-*.tgz 2>/dev/null | tail -n +15 | xargs -r rm -f
BK
chmod +x /opt/sklad/backup.sh
cat >/etc/systemd/system/sklad-backup.service <<'SVC'
[Unit]
Description=Резервная копия Онлайн Склад
[Service]
Type=oneshot
ExecStart=/bin/sh /opt/sklad/backup.sh
SVC
cat >/etc/systemd/system/sklad-backup.timer <<'TMR'
[Unit]
Description=Ежедневная резервная копия Онлайн Склад
[Timer]
OnCalendar=*-*-* 02:30:00
Persistent=true
[Install]
WantedBy=timers.target
TMR
systemctl daemon-reload
systemctl enable --now sklad-backup.timer >/dev/null 2>&1 || true
/bin/sh /opt/sklad/backup.sh || true

echo
echo "================================================"
echo "  Готово! Программа установлена и запущена."
echo
echo "  Адрес приложения:  https://$HOST"
echo
echo "  Первый раз HTTPS-сертификат выдаётся 10-30 секунд —"
echo "  если сайт сразу не открылся, подождите полминуты и обновите."
echo
echo "  Проверить, что сервер работает:  systemctl status sklad"
echo "  Посмотреть журнал:               journalctl -u sklad -e"
echo "================================================"
