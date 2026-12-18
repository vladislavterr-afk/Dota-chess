#!/bin/bash
# Existing Ubuntu host Nginx. Run from the checkout with sudo bash nginx.sh.
set -euo pipefail
cd "$(dirname "$0")"
fail(){ echo "$*" >&2; exit 1; }
[[ $EUID == 0 ]] || fail 'Запусти sudo bash nginx.sh'
domain=$(sed -n 's/^DOMAIN=//p' .env)
[[ $domain =~ ^([a-z0-9][a-z0-9-]*\.)+[a-z]{2,}$ ]] || fail 'Проверь DOMAIN в .env'
site=/etc/nginx/sites-enabled/zz-dota-chess.conf
root=/var/www/dota-chess-acme
cert=/etc/letsencrypt/live/$domain
marker="# Dota Chess managed by nginx.sh for $domain"
override=compose.override.yaml
for file in "$site" "$override"; do
  [[ ! -L "$file" ]] || fail "Уже есть ссылка $file"
  if [[ -e "$file" ]]; then
    [[ $(head -1 "$file") == "$marker" ]] || fail "Чужой файл $file оставлен без изменений"
  fi
done
nginx -t
systemctl is-active --quiet nginx || fail 'Nginx не запущен'
[[ -d /etc/nginx/sites-enabled ]] || fail 'Нет sites-enabled'
if [[ ! -f $site ]] && nginx -T 2>/dev/null | awk -v d="$domain" '$1=="server_name" && index($0,d){x=1} END{exit !x}'; then
  fail "В Nginx уже настроен $domain"
fi
if ! command -v certbot >/dev/null; then
  apt-get update
  apt-get install -y certbot
fi
work=$(mktemp -d)
changed=0
cleanup(){
  if [[ $changed == 1 ]]; then
    if [[ -f $work/previous ]]; then
      cp "$work/previous" "$site"
    else
      rm -f "$site"
    fi
    nginx -t && systemctl reload nginx
  fi
  rm -rf "$work"
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
if [[ -f $site ]]; then cp "$site" "$work/previous"; fi
cat > "$work/override" <<EOF
$marker
services:
  game:
    ports: ["127.0.0.1:13080:3000"]
  proxy:
    profiles: ["standalone"]
EOF
docker compose -f compose.yaml -f "$work/override" config -q
install -m 644 "$work/override" "$override"
docker compose up -d --wait game
[[ $(curl -fsS --max-time 8 http://127.0.0.1:13080/health) == ok ]] || fail 'Нет ответа от игры'
install -d -m 755 "$root/.well-known/acme-challenge"
apply_site(){
  changed=1
  install -m 644 "$work/site" "$site"
  nginx -t
  systemctl reload nginx
  sleep 1
}
cat > "$work/site" <<EOF
$marker
server {
    listen 80;
    listen [::]:80;
    server_name $domain;
    location ^~ /.well-known/acme-challenge/ { root $root; }
    location / { return 301 https://$domain\$request_uri; }
}
EOF
if [[ ! -s $cert/fullchain.pem || ! -s $cert/privkey.pem ]]; then
  apply_site
  echo "Условия Let’s Encrypt https://letsencrypt.org/repository/ (регистрация без email)"
  read -rp "Если согласен, введи yes: " answer
  [[ $answer == yes ]] || fail "Установка HTTPS отменена"
  certbot certonly --webroot -w "$root" --cert-name "$domain" -d "$domain" \
    --non-interactive --agree-tos --register-unsafely-without-email --keep-until-expiring
fi
cat >> "$work/site" <<EOF
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name $domain;
    ssl_certificate $cert/fullchain.pem;
    ssl_certificate_key $cert/privkey.pem;
    location / {
        proxy_pass http://127.0.0.1:13080;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_read_timeout 120s;
    }
}
EOF
apply_site
[[ $(curl --resolve "$domain:443:127.0.0.1" -fsS --max-time 10 "https://$domain/health") == ok ]] || fail 'Проверка HTTPS не прошла'
changed=0
hook=/etc/letsencrypt/renewal-hooks/deploy/dota-chess-nginx
if [[ ! -e $hook && ! -L $hook ]]; then
  printf '%s\n' '#!/bin/sh' 'nginx -t && systemctl reload nginx' > "$work/hook"
  install -D -m 755 "$work/hook" "$hook"
fi
echo "Готово https://$domain/"
