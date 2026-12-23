#!/usr/bin/env bash
# Creates .env with random secrets. Existing values are never replaced, because
# the database volume was created with them.
set -euo pipefail
cd "$(dirname "$0")/.."

command -v openssl >/dev/null || { echo "openssl is required to generate secrets. Install it and try again."; exit 1; }
[ -f .env ] || { umask 077; cp .env.example .env; chmod 600 .env; echo "Created .env"; }

while IFS= read -r line; do
  name=${line%%=*}
  if [[ $line =~ ^[A-Z0-9_]+= ]] && ! grep -q "^$name=" .env; then
    printf '%s\n' "$line" >>.env
    echo "Added $name"
  fi
done <.env.example

while IFS= read -r name; do
  # Hexadecimal, so the value needs no escaping inside a database URL.
  value=$(openssl rand -hex 24)
  sed -i.bak "s/^$name=\$/$name=$value/" .env && rm -f .env.bak
  echo "Generated $name"
done < <(sed -n 's/^\([A-Z0-9_]*\)=$/\1/p' .env)

if command -v pnpm >/dev/null; then
  pnpm install --frozen-lockfile
else
  echo "pnpm was not found. That is fine for \`make dev\`, but tests and linting need Node.js 22 and pnpm 10."
fi
echo "Setup is complete. Next: make dev"
