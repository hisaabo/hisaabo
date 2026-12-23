#!/bin/sh
# Hisaabo ONCE image: /hooks/pre-backup
#
# ONCE runs this in the live container and, if it succeeds, copies /storage while
# PostgreSQL keeps writing. The copied pgdata may therefore be inconsistent: the
# dumps made here are what /hooks/post-restore restores.
#
# If this fails, ONCE pauses the container for the copy instead, so that pgdata IS
# consistent and newer than any dump left from an earlier backup. The marker tells
# post-restore which of the two it is looking at.
#
# Paths are literal on purpose: nothing here deletes through a variable directory.
set -eu
umask 077

SOCKETDIR=/storage/run
PGPASSWORD="$(cat /storage/secrets/pg_app_password)"
export PGPASSWORD

mkdir -p /storage/backups/.new
touch /storage/backups/.incomplete
# Previous dumps stay in place until their replacement is complete.
trap 'rm -rf /storage/backups/.new' EXIT

echo "[backup] Discovering databases..."
DATABASES=$(psql -h "$SOCKETDIR" -U postgres -d postgres -Atc \
  "SELECT datname FROM pg_database WHERE datistemplate = false AND datname != 'postgres'
   AND datname NOT LIKE '%\_\_restore'") # half-restored by /hooks/post-restore

for db in $DATABASES; do
  echo "[backup] Dumping ${db}..."
  pg_dump -h "$SOCKETDIR" -U postgres "$db" --format=custom --compress=6 \
    --file="/storage/backups/.new/${db}.dump"

  if [ -n "${BACKUP_ENCRYPTION_KEY:-}" ]; then
    # `age -p` cannot take a passphrase non-interactively; use openssl with the
    # key passed via the environment (never argv).
    export BACKUP_ENCRYPTION_KEY
    if ! openssl enc -aes-256-cbc -pbkdf2 -iter 600000 -salt -pass env:BACKUP_ENCRYPTION_KEY \
        -in "/storage/backups/.new/${db}.dump" -out "/storage/backups/.new/${db}.dump.enc"; then
      echo "[backup] ERROR: encryption of ${db} failed" >&2
      exit 1
    fi
    mv "/storage/backups/.new/${db}.dump.enc" "/storage/backups/${db}.dump.enc"
    # A leftover in another format would be a second, older dump of this database.
    rm -f "/storage/backups/${db}.dump" "/storage/backups/${db}.dump.age"
    echo "[backup] ${db}: dumped and encrypted ($(du -h "/storage/backups/${db}.dump.enc" | cut -f1))"
  else
    mv "/storage/backups/.new/${db}.dump" "/storage/backups/${db}.dump"
    rm -f "/storage/backups/${db}.dump.enc" "/storage/backups/${db}.dump.age"
    echo "[backup] ${db}: dumped ($(du -h "/storage/backups/${db}.dump" | cut -f1))"
  fi
done

rm -f /storage/backups/.incomplete
echo "[backup] All database dumps complete"
