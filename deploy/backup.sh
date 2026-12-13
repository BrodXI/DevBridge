#!/usr/bin/env bash
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
mkdir -p .devbridge/backups
name="devbridge-$(date -u +%Y%m%dT%H%M%SZ).dump"
target=".devbridge/backups/$name"
tmp="$(mktemp .devbridge/backups/.backup.XXXXXX)"
trap 'rm -f -- "$tmp"' EXIT
compose=(docker compose --env-file .devbridge/deploy.env -f deploy/compose.yml)
"${compose[@]}" exec -T db pg_dump -U devbridge -d devbridge --format=custom --no-owner --no-acl > "$tmp"
test -s "$tmp"
"${compose[@]}" exec -T db pg_restore --list < "$tmp" > /dev/null
# No overwrite, including two backups started during the same second.
ln -- "$tmp" "$target"
printf '%s\n' "$target"
