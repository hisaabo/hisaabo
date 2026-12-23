#!/usr/bin/env bash
# Backs up and restores the ONCE image the two ways it happens in production: with
# docker exec in the running container, and from a copied /storage before boot.
#   scripts/test-once-restore.sh <image>
set -euo pipefail

IMAGE="${1:?usage: $0 <image>}"
ID="once-restore-$$"
KEY=test-backup-key

cleanup() {
  docker rm -f "$ID-live" "$ID-new" >/dev/null 2>&1 || true
  docker volume rm "$ID-live" "$ID-copy" >/dev/null 2>&1 || true
}
trap cleanup EXIT

boot() { # container volume [docker args...]
  local name="$1" volume="$2"
  shift 2
  docker run -d --name "$name" -v "$volume:/storage" "$@" \
    -e CORS_ORIGINS=https://app.example.com -e RESEND_API_KEY=ci-placeholder \
    -e ENCRYPTION_KEY="$(printf 'ab%.0s' $(seq 32))" "$IMAGE" >/dev/null
  wait_up "$name"
}
wait_up() {
  for _ in $(seq 1 90); do
    if docker exec "$1" curl -fsS -m 2 -o /dev/null http://localhost/up 2>/dev/null; then return 0; fi
    sleep 1
  done
  docker logs "$1"
  echo "FAIL: $1 did not start" >&2
  exit 1
}
sql() { # container statement
  docker exec "$1" sh -c 'PGPASSWORD=$(cat /storage/secrets/pg_app_password) psql -h /storage/run -U postgres hisaabo -qAtc "$0"' "$2"
}
slugs() { sql "$1" "SELECT coalesce(string_agg(slug, ',' ORDER BY slug), '') FROM tenants"; }
add() { sql "$1" "INSERT INTO tenants (name, slug) VALUES ('$2', '$2')"; }
in_copy() { docker run --rm -v "$ID-copy:/storage" --entrypoint sh "$IMAGE" -c "$1"; }
snapshot() { # what ONCE does: copy /storage while the container runs
  docker volume rm "$ID-copy" >/dev/null 2>&1 || true
  docker volume create "$ID-copy" >/dev/null
  docker run --rm -v "$ID-live:/from:ro" -v "$ID-copy:/to" --entrypoint sh "$IMAGE" -c 'cp -a /from/. /to/ 2>/dev/null || true'
}
hook() { docker run --rm -v "$ID-copy:/storage" "$@" --entrypoint /hooks/post-restore "$IMAGE"; }
expect() { # description actual wanted
  if [ "$2" != "$3" ]; then echo "FAIL: $1: got '$2', expected '$3'" >&2; exit 1; fi
  echo "ok: $1"
}
refused() { # description command...
  local what="$1"
  shift
  if "$@" >/dev/null 2>&1; then echo "FAIL: $what: expected an error" >&2; exit 1; fi
  echo "ok: $what"
}

boot "$ID-live" "$ID-live"

# ── Running container ──
add "$ID-live" one
docker exec "$ID-live" /hooks/pre-backup >/dev/null
add "$ID-live" two
docker exec "$ID-live" /hooks/post-restore
wait_up "$ID-live"
expect "live restore returns to the backup" "$(slugs "$ID-live")" one

docker exec "$ID-live" sh -c 'cp /storage/backups/hisaabo.dump /tmp/good && head -c 20000 /tmp/good > /storage/backups/hisaabo.dump'
add "$ID-live" three
refused "a damaged dump is refused" docker exec "$ID-live" /hooks/post-restore
wait_up "$ID-live"
expect "a failed live restore keeps the data" "$(slugs "$ID-live")" one,three

# ── Before boot, encrypted, with an unusable copy of pgdata ──
docker exec -e BACKUP_ENCRYPTION_KEY="$KEY" "$ID-live" /hooks/pre-backup >/dev/null
expect "only the encrypted dump remains" "$(docker exec "$ID-live" ls /storage/backups)" hisaabo.dump.enc
snapshot
refused "an unknown RESTORE_DB is refused" hook -e RESTORE_DB=nope -e BACKUP_ENCRYPTION_KEY="$KEY"
hook -e RESTORE_DB=hisaabo -e BACKUP_ENCRYPTION_KEY="$KEY"
echo "ok: RESTORE_DB before boot"
refused "a missing key is refused" hook
refused "a wrong key is refused" hook -e BACKUP_ENCRYPTION_KEY=wrong
in_copy 'head -c 8192 /dev/zero > /storage/pgdata/global/pg_control'
hook -e BACKUP_ENCRYPTION_KEY="$KEY"
expect "no decrypted dump or work files stay behind" \
  "$(in_copy 'ls -A /storage/backups /storage | grep -E "dump$|restor|replaced" | grep -v restore_lock || true')" ""
boot "$ID-new" "$ID-copy"
expect "restore before boot" "$(slugs "$ID-new")" one,three
docker rm -f "$ID-new" >/dev/null

# ── A failed pre-backup: ONCE copies a paused container, newer than the old dumps ──
add "$ID-live" four
refused "pre-backup reports a failure" \
  docker exec "$ID-live" sh -c 'mkdir -p /tmp/bin && printf "#!/bin/sh\nexit 1\n" > /tmp/bin/pg_dump && chmod +x /tmp/bin/pg_dump && PATH=/tmp/bin:$PATH /hooks/pre-backup'
docker pause "$ID-live" >/dev/null
snapshot
docker unpause "$ID-live" >/dev/null
hook -e BACKUP_ENCRYPTION_KEY="$KEY"
boot "$ID-new" "$ID-copy"
expect "older dumps do not replace newer database files" "$(slugs "$ID-new")" four,one,three

echo "ONCE backup and restore: all checks passed"
