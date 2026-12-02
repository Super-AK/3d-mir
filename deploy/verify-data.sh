#!/usr/bin/env bash
# 3D-MIR – Integrität und verwaiste Datensätze prüfen. Ausgabe nur mit Anzahlen.
set -Eeuo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${ENV_FILE:-/etc/3d-mir/3d-mir.env}"
source "$SCRIPT_DIR/runtime.sh"

usage() {
  printf '%s\n' 'Aufruf: deploy/verify-data.sh [--database DATEI | --backup ARCHIV]'
}

case "$#:${1:-}" in
  0:)
    data_dir="${DATA_DIR:-$(env_value DATA_DIR)}"
    data_dir="${data_dir:-/var/lib/3d-mir}"
    database="${DB_PATH:-$(env_value DB_PATH)}"
    database="${database:-$data_dir/db/3d-mir.sqlite}"
    ;;
  2:--database) database="$2" ;;
  2:--backup)
    archive="$(realpath -m -- "$2")"
    [[ -f "$archive" ]] || { echo 'Die Sicherungsdatei fehlt.' >&2; exit 2; }
    umask 077
    stage="$(mktemp -d)"
    trap 'rm -rf -- "$stage"' EXIT
    database="$stage/3d-mir.sqlite"
    # Nur die Datenbank auslesen. Konfiguration, Schlüssel und Uploads bleiben im Archiv.
    tar -xOzf "$archive" -- ./db/3d-mir.sqlite > "$database"
    ;;
  1:--help|1:-h) usage; exit 0 ;;
  *) usage >&2; exit 2 ;;
esac

database="$(realpath -m -- "$database")"
[[ -r "$database" && -s "$database" ]] || { echo 'Die Datenbank fehlt oder ist nicht lesbar.' >&2; exit 2; }
sqlite=(sqlite3 -readonly -bail -batch -separator ': ' -cmd '.timeout 5000' "$database")

if [[ "$("${sqlite[@]}" 'PRAGMA integrity_check;')" != ok ]]; then
  echo 'SQLite-Integritätsprüfung fehlgeschlagen.' >&2
  exit 1
fi
echo 'SQLite-Integrität: OK'

has_customer_schema="$("${sqlite[@]}" "SELECT count(*) FROM sqlite_schema
  WHERE type = 'table' AND name IN ('schema_migrations', 'orders', 'customers',
    'customer_accounts', 'customer_sessions', 'customer_auth_tokens');")"
if [[ "$has_customer_schema" != 6 ]]; then
  echo 'Das Archiv enthält kein unterstütztes 3D-MIR-Kundenschema.' >&2
  exit 2
fi

violations="$("${sqlite[@]}" "SELECT printf('%s → %s (Fremdschlüssel %d)', \"table\", parent, fkid), count(*)
  FROM pragma_foreign_key_check GROUP BY \"table\", parent, fkid ORDER BY \"table\", parent, fkid;")"
if [[ -n "$violations" ]]; then
  printf 'Fremdschlüsselverletzungen nach Beziehung:\n%s\n' "$violations"
else
  echo 'Fremdschlüssel: OK'
fi

counts="$("${sqlite[@]}" <<'SQL'
SELECT 'Bestellungen ohne Kundenzuordnung', count(*) FROM orders WHERE customer_id IS NULL
UNION ALL
SELECT 'Bestellungen mit unbekanntem Kunden', count(*)
  FROM orders o LEFT JOIN customers c ON c.id = o.customer_id
  WHERE o.customer_id IS NOT NULL AND c.id IS NULL
UNION ALL
SELECT 'Mehrfach verwendete normalisierte Kundenadressen', count(*) FROM (
  SELECT lower(trim(email)) FROM customers WHERE status <> 'anonymized' AND trim(email) <> ''
  GROUP BY lower(trim(email)) HAVING count(*) > 1
)
UNION ALL
SELECT 'Aktive Konten mit Passwort ohne bestätigte Adresse', count(*)
  FROM customer_accounts a JOIN customers c ON c.id = a.customer_id
  WHERE c.status = 'active' AND a.password_hash <> '' AND c.email_verified_at IS NULL
UNION ALL
SELECT 'Aktive Sitzungen inaktiver Kunden', count(*)
  FROM customer_sessions s JOIN customers c ON c.id = s.customer_id
  WHERE c.status <> 'active' AND s.expires_at > datetime('now')
UNION ALL
SELECT 'Offene Bestätigungslinks mit abweichender Adresse', count(*)
  FROM customer_auth_tokens t JOIN customers c ON c.id = t.customer_id
  WHERE t.kind = 'verify' AND t.used_at IS NULL AND t.expires_at > datetime('now') AND t.payload <> c.email;
SQL
)"
printf '%s\n' "$counts"

# Abweichungen werden gemeldet. Auch ältere zulässige Bestellungen ohne Kundenzuordnung können dabei auffallen.
if [[ -n "$violations" ]] || awk -F ': ' '$NF + 0 > 0 {found=1} END {exit !found}' <<< "$counts"; then
  exit 1
fi
