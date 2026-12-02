# Gemeinsame Prüfungen für Update und Wiederherstellung.

env_value() {
  [[ -f "$ENV_FILE" ]] || return 0
  grep -E "^$1=" "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- || true
}

app_port() {
  local port="${PORT:-$(env_value PORT)}"
  port="${port:-3000}"
  [[ "$port" =~ ^[0-9]{1,5}$ ]] || return 1
  (( 10#$port >= 1 && 10#$port <= 65535 )) || return 1
  printf '%s\n' "$port"
}

app_version() {
  node -p 'require(process.argv[1]).version' "$APP_DIR/package.json"
}

migration_state() {
  local database="$1" table
  if [[ ! -f "$database" ]]; then
    printf '%s\n' 'keine Datenbank'
    return
  fi
  table="$(sqlite3 -readonly -cmd '.timeout 5000' "$database" "SELECT name FROM sqlite_master WHERE name = 'schema_migrations' AND type = 'table';")" || return 1
  if [[ -z "$table" ]]; then
    printf '%s\n' 'keine Migrationstabelle'
    return
  fi
  sqlite3 -readonly -cmd '.timeout 5000' "$database" 'SELECT name FROM schema_migrations ORDER BY name;'
}

wait_for_health() {
  local port="$1" version="$2" response
  for _ in $(seq 1 20); do
    if response="$(curl -fsS --max-time 2 "http://127.0.0.1:$port/api/health" 2>/dev/null)" &&
      node -e 'try {
        const health = JSON.parse(process.argv[1]);
        process.exitCode = health.status === "ok" && health.database === "ok" &&
          health.version === process.argv[2] ? 0 : 1;
      } catch { process.exitCode = 1; }' "$response" "$version"; then
      return 0
    fi
    sleep 1
  done
  return 1
}
