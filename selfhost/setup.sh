#!/bin/bash
# Creates .env and the content folders, then starts Postiz. Safe to run again.
set -euo pipefail
cd "$(dirname "$0")/.."

for tool in docker node ffmpeg ffprobe; do
  command -v "$tool" >/dev/null || { echo "$tool is not installed" >&2; exit 1; }
done

if [ ! -f .env ]; then
  (umask 077; sed "s/^JWT_SECRET=$/JWT_SECRET=$(openssl rand -hex 32)/" selfhost/env.example > .env)
  echo "Created .env"
fi

node selfhost/queue.mjs init
docker compose up -d

echo -n "Waiting for Postiz"
for _ in $(seq 1 100); do
  if curl -fsS -m 5 http://localhost:4007/api/auth/can-register >/dev/null 2>&1; then
    echo; echo "Postiz is running on http://localhost:4007"
    exit 0
  fi
  echo -n .; sleep 3
done
echo; echo "Postiz did not answer in 5 minutes, see: docker compose logs postiz" >&2
exit 1
