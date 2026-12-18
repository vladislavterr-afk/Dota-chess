#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")"
if [[ $EUID != 0 ]]; then echo "Запусти sudo bash install.sh"; exit 1; fi
umask 077
if [[ ! -f .env ]]; then
  read -rp "Домен без https:// (например chess.duckdns.org): " domain
  domain=${domain,,}
  [[ $domain =~ ^([a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$ ]] || { echo "Проверь домен"; exit 1; }
  getent ahostsv4 "$domain" | awk 'NR==1{print "IPv4:",$1}'
  read -rsp "Токен Telegram-бота (Enter для гостевого режима): " token
  echo
  [[ -z "$token" || "$token" =~ ^[0-9]+:[A-Za-z0-9_-]+$ ]] || { echo "Неверный формат токена"; exit 1; }
  printf 'DOMAIN=%s\nBOT_TOKEN=%s\nDB_PASSWORD=%s\n' "$domain" "$token" "$(openssl rand -hex 32)" > .env
fi
chmod 600 .env
domain=$(sed -n 's/^DOMAIN=//p' .env)
if ! command -v docker >/dev/null; then
  apt-get update
  apt-get install -y docker.io docker-compose-v2
elif ! docker compose version >/dev/null 2>&1; then
  apt-get update
  apt-get install -y docker-compose-v2
fi
systemctl enable --now docker
docker compose up -d --build --wait
echo "Проверяю сертификат…"
for i in {1..24}; do
  if curl -fsS --max-time 5 "https://$domain/health" | grep -qx ok; then
    echo "Игра запущена https://$domain/"
    exit 0
  fi
  sleep 5
done
echo "Проверь DNS, порты 80/443 и sudo docker compose logs --tail 30 proxy"
exit 1
