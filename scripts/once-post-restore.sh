#!/bin/sh
# Hisaabo ONCE image: /hooks/post-restore
#
# Restores the dumps in /storage/backups. Works in both situations:
#
#   - ONCE's restore: runs after /storage is unpacked and before the app boots, so
#     nothing is running. The unpacked pgdata was copied from a live server and is
#     not trustworthy, so the dumps go into a new cluster that then replaces it.
#   - By hand, in a running container (docker exec): the API and the worker are
#     stopped, each database is restored beside the old one and swapped in, and
#     they are started again (the API migrates on start).
#
# Existing data is only replaced once its replacement has been restored in full.
# Paths are literal on purpose: nothing here deletes through a variable directory.
#
# RESTORE_DB=<dbname> restores a single database and leaves the others alone.
set -eu
umask 077

SOCKETDIR=/storage/run
PG_CTL=/usr/libexec/postgresql16/pg_ctl
TARGET_DB="${RESTORE_DB:-}"
LOADING=""
STOP_PGDATA=""
RESTART_SERVICES=""

log() { echo "[restore] $*"; }
fail() { echo "[restore] ERROR: $*" >&2; exit 1; }

# One restore at a time; the work directory below is shared.
exec 8>/storage/.restore_lock
flock -n 8 || fail "Another restore is running"

cleanup() {
  status=$?
  trap - EXIT
  if [ -n "$LOADING" ]; then drop_leftovers || true; fi
  if [ -n "$STOP_PGDATA" ]; then
    su-exec postgres "$PG_CTL" -D "$STOP_PGDATA" -w -m fast -s stop || true
  fi
  rm -rf /storage/.restore
  for svc in $RESTART_SERVICES; do /command/s6-svc -u "/run/service/$svc" || true; done
  if [ "$status" -ne 0 ]; then log "Restore failed" >&2; fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' INT TERM

# ── Which dumps? ─────────────────────────────────────────────
db_of() { basename "$1" | sed -E 's/\.dump(\.enc|\.age)?$//'; }

DUMPS=""
for f in /storage/backups/*.dump /storage/backups/*.dump.enc /storage/backups/*.dump.age; do
  [ -f "$f" ] || continue
  db=$(db_of "$f")
  if [ -n "$TARGET_DB" ] && [ "$db" != "$TARGET_DB" ]; then continue; fi
  case "$db" in *[!A-Za-z0-9_-]*) fail "Unexpected database name: $db" ;; esac
  for seen in $DUMPS; do
    [ "$(db_of "$seen")" != "$db" ] || fail "Several dumps of ${db} in /storage/backups: keep only the one to restore"
  done
  case "$f" in
    *.enc | *.age) [ -n "${BACKUP_ENCRYPTION_KEY:-}" ] || fail "$(basename "$f") is encrypted but BACKUP_ENCRYPTION_KEY is not set" ;;
  esac
  DUMPS="$DUMPS $f"
done
if [ -z "$DUMPS" ]; then
  [ -z "$TARGET_DB" ] || fail "No dump found for database '$TARGET_DB'"
  log "No dump files found in /storage/backups, skipping"
  exit 0
fi

/usr/local/bin/once-pg-auth ensure-secret
PGPASSWORD="$(cat /storage/secrets/pg_app_password)"
export PGPASSWORD

# ── Restoring into the server on $HOST ───────────────────────
sql() { psql -h "$HOST" -U postgres -d postgres -v ON_ERROR_STOP=1 -qAtc "$1"; }

# Restores dump $1 into the new, empty database $2.
load() {
  src="$1"
  # The decrypted copy never outlives this run, and the encrypted dump is kept.
  case "$1" in
    *.enc)
      src=/storage/.restore/plain.dump
      export BACKUP_ENCRYPTION_KEY
      openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 \
        -pass env:BACKUP_ENCRYPTION_KEY -in "$1" -out "$src" || fail "Could not decrypt $(basename "$1")"
      ;;
    *.age)
      src=/storage/.restore/plain.dump
      age -d -o "$src" "$1" || fail "Could not decrypt $(basename "$1")" # prompts for the passphrase
      ;;
  esac
  createdb -h "$HOST" -U postgres "$2"
  pg_restore -h "$HOST" -U postgres -d "$2" --no-owner --no-privileges --exit-on-error "$src"
  rm -f /storage/.restore/plain.dump
}

# Half-restored databases, from this run or one that was killed.
drop_leftovers() {
  for f in $DUMPS; do
    sql "DROP DATABASE IF EXISTS \"$(db_of "$f")__restore\" WITH (FORCE)" 2>/dev/null
  done
}

# Restores every dump next to the database it replaces, then swaps them in.
restore_and_swap() {
  LOADING=1
  drop_leftovers
  for f in $DUMPS; do
    db=$(db_of "$f")
    log "Restoring ${db}..."
    load "$f" "${db}__restore"
  done
  LOADING="" # from here on the restored copies are what must be kept
  for f in $DUMPS; do
    db=$(db_of "$f")
    if [ -n "$(sql "SELECT 1 FROM pg_database WHERE datname = '$db'")" ]; then
      # Keeps clients that reconnect at once from getting in between.
      sql "ALTER DATABASE \"$db\" WITH ALLOW_CONNECTIONS false"
      sql "DROP DATABASE \"$db\" WITH (FORCE)"
    fi
    sql "ALTER DATABASE \"${db}__restore\" RENAME TO \"$db\""
    log "${db}: restored"
  done
}

# Starts a private server on data directory $1, reachable only through /storage/.restore.
start_private() {
  STOP_PGDATA="$1"
  HOST=/storage/.restore
  su-exec postgres "$PG_CTL" -D "$1" -w -t 120 -s -l /storage/.restore/postgres.log \
    -o "-c listen_addresses= -c unix_socket_directories=$HOST" start 8>&- 9>&- \
    || { cat /storage/.restore/postgres.log >&2; fail "PostgreSQL did not start"; }
}

stop_private() {
  su-exec postgres "$PG_CTL" -D "$STOP_PGDATA" -w -t 120 -m fast -s stop
  STOP_PGDATA=""
}

rm -rf /storage/.restore
mkdir /storage/.restore
chown postgres /storage/.restore

is_up() { pg_isready -h "$SOCKETDIR" -U postgres -q 2>/dev/null; }

# A supervised PostgreSQL may still be starting.
if [ -d /run/service/postgres ]; then
  i=0
  until is_up; do
    i=$((i + 1))
    [ "$i" -le 60 ] || fail "PostgreSQL not ready after 60s"
    sleep 1
  done
fi

if is_up; then
  # ── Running container ──────────────────────────────────────
  for svc in api worker; do
    [ -d "/run/service/$svc" ] || continue
    RESTART_SERVICES="$RESTART_SERVICES $svc"
    log "Stopping ${svc}..."
    /command/s6-svc -wD -T 60000 -d "/run/service/$svc" || fail "Could not stop $svc"
  done
  HOST="$SOCKETDIR"
  restore_and_swap
else
  # ── Before boot ────────────────────────────────────────────
  exec 9>/storage/.pg_lock
  flock -w 30 9 || fail "Another container is using this database"

  if [ -n "$TARGET_DB" ]; then
    [ -f /storage/pgdata/PG_VERSION ] || fail "RESTORE_DB needs an existing database cluster"
    PGDATA=/storage/pgdata /usr/local/bin/once-pg-auth prepare 8>&- 9>&-
    start_private /storage/pgdata
    restore_and_swap
    stop_private
  elif [ -f /storage/backups/.incomplete ] && [ -f /storage/pgdata/PG_VERSION ]; then
    log "The dumps in this backup are older than its database files; keeping the database files"
  else
    rm -rf /storage/pgdata.restoring
    PGDATA=/storage/pgdata.restoring /usr/local/bin/once-pg-auth prepare 8>&- 9>&-
    start_private /storage/pgdata.restoring
    for f in $DUMPS; do
      log "Restoring $(db_of "$f")..."
      load "$f" "$(db_of "$f")"
    done
    stop_private
    rm -rf /storage/pgdata.replaced
    if [ -d /storage/pgdata ]; then mv /storage/pgdata /storage/pgdata.replaced; fi
    mv /storage/pgdata.restoring /storage/pgdata
    rm -rf /storage/pgdata.replaced
  fi
fi

log "Restore complete"
