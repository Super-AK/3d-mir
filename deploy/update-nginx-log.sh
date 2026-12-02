#!/usr/bin/env bash
# 3D-MIR – Zugriffslog im bestehenden VHost auf Pfade ohne Query umstellen.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-/etc/3d-mir/3d-mir.env}"
source "$SCRIPT_DIR/runtime.sh"

die() { printf 'Fehler: %s\n' "$*" >&2; exit 1; }
[[ ${EUID} -eq 0 ]] || die 'Bitte mit sudo ausführen.'
domain="${DOMAIN:-3d-mir.de}"
site_name="${NGINX_SITE_NAME:-$domain.conf}"
[[ "$domain" =~ ^[a-zA-Z0-9][a-zA-Z0-9.-]*$ ]] || die 'Ungültige Domain.'
[[ "$site_name" =~ ^[a-zA-Z0-9][a-zA-Z0-9._-]*$ ]] || die 'Ungültiger VHost-Dateiname.'
site="/etc/nginx/sites-available/$site_name"
enabled="/etc/nginx/sites-enabled/$site_name"
[[ -f "$site" && ! -L "$site" && "$(realpath -e -- "$enabled")" == "$site" ]] || die 'Der ausgewählte VHost ist nicht aktiv.'

port="$(app_port)" || die 'Ungültiger Anwendungsport.'
format_name="mir3d_$port"
format="$(sed -n '/^log_format mir3d___PORT__ /,+1p' "$SCRIPT_DIR/nginx.conf.tpl" | sed "s/__PORT__/$port/g")"
[[ "$format" == "log_format $format_name "* ]] || die 'Log-Format fehlt in der Vorlage.'
log_file='/var/log/nginx/3d-mir-access.log'

nginx -t || die 'Die bisherige NGINX-Konfiguration ist fehlerhaft.'
work="$(mktemp -d)"
replacement=''
trap 'rm -rf -- "$work"; if [[ -n "$replacement" ]]; then rm -f -- "$replacement"; fi' EXIT
cp -p -- "$site" "$work/original"

if grep -Eq '^[[:space:]]*log_format[[:space:]]' "$work/original"; then
  existing="$(sed -n '/^[[:space:]]*log_format[[:space:]]/,/;[[:space:]]*$/p' "$work/original")"
  [[ "$existing" == "$format" ]] || die 'Der VHost hat ein abweichendes eigenes Log-Format.'
else
  printf '%s\n\n' "$format" > "$work/candidate"
fi

if ! awk -v domain="$domain" -v log_file="$log_file" -v format_name="$format_name" '
  $1 == "include" && $2 != "/etc/letsencrypt/options-ssl-nginx.conf;" { unsupported = 1 }
  $1 == "access_log" && $2 != "off;" {
    if ($2 == log_file && $3 == format_name ";") next
    unsupported = 1
  }
  $1 == "server_name" {
    names = $0
    sub(/[[:space:]]*#.*/, "", names)
    if (names !~ /;[[:space:]]*$/) unsupported = 1
    sub(/;[[:space:]]*$/, "", names)
    sub(/^[[:space:]]*server_name[[:space:]]+/, "", names)
    count = split(names, name, /[[:space:]]+/)
    for (i = 1; i <= count; i++) {
      if (name[i] != domain && name[i] != "www." domain) unsupported = 1
    }
    matched++
    print
    print "    access_log " log_file " " format_name ";"
    next
  }
  { print }
  END { if (!matched || unsupported) exit 1 }
' "$work/original" >> "$work/candidate"; then
  die 'VHost mit abweichenden Domains, Includes oder Logs. Bitte zuerst manuell prüfen.'
fi

if cmp -s -- "$work/original" "$work/candidate"; then
  echo 'Das bereinigte Log-Format ist bereits aktiv.'
  exit 0
fi

cmp -s -- "$site" "$work/original" || die 'Der aktive VHost wurde parallel geändert.'
install -d -m 0700 /root/backups
backup="$(mktemp "/root/backups/nginx-log-$domain.XXXXXX.conf")"
cat "$work/original" > "$backup"

replace_site() {
  replacement="$(mktemp "/etc/nginx/sites-available/.$site_name.XXXXXX")"
  cp --preserve=mode,ownership -- "$work/original" "$replacement"
  cat "$1" > "$replacement"
  mv -fT -- "$replacement" "$site"
  replacement=''
}

replace_site "$work/candidate"
if ! nginx -t; then
  replace_site "$work/original"
  die 'Syntaxprüfung fehlgeschlagen. Die vorige Konfiguration ist wiederhergestellt.'
fi
if ! systemctl reload nginx; then
  replace_site "$work/original"
  systemctl reload nginx || true
  die 'Reload fehlgeschlagen. Die vorige Konfiguration ist wiederhergestellt.'
fi
printf 'NGINX-Logformat aktualisiert. Sicherung: %s\n' "$backup"
