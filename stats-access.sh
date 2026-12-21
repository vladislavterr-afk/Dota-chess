#!/usr/bin/env bash
# Run from the server checkout. Never print the token or database password.
set -euo pipefail
cd "$(dirname "$0")"
[[ -f .env ]] || { echo 'Сначала настройте сервер игры.' >&2; exit 1; }
read -rp 'Telegram ID владельца статистики: ' owner
if [[ ! $owner =~ ^[1-9][0-9]{0,15}$ ]]; then
  echo 'Нужен один числовой ID. Файл не изменён.' >&2
  exit 1
fi
found=$(docker compose exec -T db psql -XAt -v ON_ERROR_STOP=1 -U chess -d chess -c "SELECT count(*) FROM players WHERE id='tg$owner'")
[[ $found == 1 ]] || { echo 'Проверьте ID и зайдите через Telegram. Файл не изменён.' >&2; exit 1; }
umask 077
tmp=$(mktemp ./.env.stats.XXXXXX)
trap 'rm -f -- "$tmp"' EXIT
awk '!/^[[:space:]]*(export[[:space:]]+)?STATS_TELEGRAM_IDS[[:space:]]*=/' .env > "$tmp"
printf 'STATS_TELEGRAM_IDS=%s\n' "$owner" >> "$tmp"
mv -- "$tmp" .env
docker compose up -d --build --no-deps --wait game
