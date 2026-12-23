#!/usr/bin/env bash
# Checks everything `make dev` needs and says how to fix what is missing.
set -uo pipefail
cd "$(dirname "$0")/.."

failures=0
ok() { printf '  ok    %s\n' "$1"; }
note() { printf '  note  %s\n' "$1"; }
fail() { printf '  FAIL  %s\n        %s\n' "$1" "$2"; failures=$((failures + 1)); }
setting() { sed -n "s/^$1=//p" .env 2>/dev/null | tail -1; }
at_least() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; }

echo "Required"
if ! command -v docker >/dev/null; then
  fail "Docker is not installed" "Install Docker Desktop, or Docker Engine with the Compose plugin: https://docs.docker.com/get-docker/"
elif ! docker info >/dev/null 2>&1; then
  fail "Docker is installed but not running" "Start Docker Desktop or the docker service. On Linux, also check that your user is in the docker group."
else
  ok "Docker $(docker version --format '{{.Server.Version}}')"
  compose=$(docker compose version --short 2>/dev/null | sed 's/^v//')
  if [ -z "$compose" ]; then
    fail "The Compose plugin is missing" "Install it: https://docs.docker.com/compose/install/"
  elif at_least "$compose" 2.24.0; then
    ok "Docker Compose $compose"
  else
    fail "Docker Compose $compose is too old" "Version 2.24 or newer is needed."
  fi
  memory=$(docker info --format '{{.MemTotal}}' 2>/dev/null || echo 0)
  if [ "$memory" -ge 3800000000 ]; then
    ok "$((memory / 1000000000)) GB of memory for containers"
  else
    fail "Docker has only $((memory / 1000000)) MB of memory" "Give Docker at least 4 GB in its settings."
  fi
fi
free=$(df -Pk . | awk 'NR == 2 { print int($4 / 1024 / 1024) }')
if [ "$free" -ge 8 ]; then ok "$free GB of free disk space"; else fail "Only $free GB of disk space is free" "The images need about 8 GB. Free some space, for example with: docker system prune"; fi

echo "Configuration"
if [ ! -f .env ]; then
  fail ".env does not exist" "Run: make setup"
else
  missing=$(sed -n 's/^\([A-Z0-9_]*\)=.*/\1/p' .env.example | while read -r name; do [ -n "$(setting "$name")" ] || printf '%s ' "$name"; done)
  if [ -n "$missing" ]; then fail "These settings are empty: $missing" "Run: make setup"; else ok ".env is complete"; fi
  if git check-ignore -q .env 2>/dev/null || [ ! -d .git ]; then ok ".env is ignored by Git"; else fail ".env is not ignored by Git" "Add .env to .gitignore before you commit."; fi
  for pair in "dashboard:$(setting OVXA_DASHBOARD_PORT)" "api:$(setting OVXA_API_PORT)" "travel:$(setting TRAVEL_PORT)"; do
    service=${pair%%:*} port=${pair##*:}
    [ -n "$port" ] || continue
    if docker compose ps --status running --format '{{.Service}}' 2>/dev/null | grep -qx "$service"; then
      ok "Port $port is used by the $service service"
    elif (exec 3<>"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then
      fail "Port $port, for $service, is taken by another program" "Stop that program, or change the port in .env."
    else
      ok "Port $port is free for $service"
    fi
  done
fi

echo "Services"
running=$(docker compose ps --status running --format '{{.Service}}' 2>/dev/null)
if [ -z "$running" ]; then
  note "Nothing is running. Start with: make dev"
else
  if docker compose exec -T postgres psql -U postgres -d ovxa -qtAc 'SELECT count(*) FROM _sqlx_migrations WHERE success' >/dev/null 2>&1; then
    ok "The database answers and is migrated"
  else
    fail "The database does not answer or is not migrated" "Run: make migrate. If that fails, read: make logs SERVICE=postgres"
  fi
  # /ready checks the database and writes to object storage.
  ready=$(curl -sS -m 10 "http://127.0.0.1:$(setting OVXA_API_PORT)/ready" 2>&1)
  if [ "$ready" = ready ]; then ok "The API reaches the database and object storage"; else fail "The API is not ready: $ready" "Read: make logs SERVICE=api"; fi
  if curl -sf -m 10 -o /dev/null "http://127.0.0.1:$(setting OVXA_DASHBOARD_PORT)/login"; then ok "The dashboard answers"; else fail "The dashboard does not answer" "Read: make logs SERVICE=dashboard"; fi
  if grep -qx worker <<<"$running"; then ok "The browser worker is running"; else fail "The browser worker is not running" "Read: make logs SERVICE=worker"; fi
fi

echo "For development (not needed for make dev)"
tool() { # name, minimum, version
  if [ -z "$3" ]; then note "$1 is not installed. Tests and linting need $1 $2 or newer."
  elif at_least "$3" "$2"; then ok "$1 $3"
  else note "$1 $3 is older than $2."; fi
}
tool Node.js 22.12 "$(node --version 2>/dev/null | sed 's/^v//')"
tool pnpm 10 "$(pnpm --version 2>/dev/null)"
tool Rust 1.97 "$(cargo --version 2>/dev/null | cut -d' ' -f2)"

if [ "$failures" -gt 0 ]; then
  printf '\n%s problem(s) found.\n' "$failures"
  exit 1
fi
printf '\nEverything needed is in place.\n'
