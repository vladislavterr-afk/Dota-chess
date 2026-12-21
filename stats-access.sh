#!/usr/bin/env bash
# Run from the server checkout. Never print the token or database password.
set -euo pipefail
cd "$(dirname "$0")"
[[ -f .env ]] || { echo 'Сначала настройте сервер игры.' >&2; exit 1; }
read -rp 'Telegram ID первого разработчика: ' first
read -rp 'Telegram ID второго разработчика: ' second
if [[ ! $first =~ ^[1-9][0-9]{0,15}$ || ! $second =~ ^[1-9][0-9]{0,15}$ || $first == "$second" ]]; then
  echo 'Нужны два разных числовых ID. Файл не изменён.' >&2
  exit 1
fi
found=$(docker compose exec -T db psql -XAt -v ON_ERROR_STOP=1 -U chess -d chess -c "SELECT count(*) FROM players WHERE id IN ('tg$first','tg$second')")
[[ $found == 2 ]] || { echo 'Проверьте ID и зайдите оба через Telegram. Файл не изменён.' >&2; exit 1; }
umask 077
tmp=$(mktemp ./.env.stats.XXXXXX)
trap 'rm -f -- "$tmp"' EXIT
awk '!/^[[:space:]]*(export[[:space:]]+)?STATS_TELEGRAM_IDS[[:space:]]*=/' .env > "$tmp"
printf 'STATS_TELEGRAM_IDS=%s,%s\n' "$first" "$second" >> "$tmp"
mv -- "$tmp" .env
docker compose up -d --no-deps --wait game
