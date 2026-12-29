#!/usr/bin/env bash
# Encrypted, verifiable backup of a Ledger data directory. Everything is configured through environment
# variables; nothing about a particular host, domain, user or key is baked in.
#
#   BACKUP_DATA_DIR             (required) directory holding ledger.sqlite and objects/
#   BACKUP_OUTPUT_DIR           (required) where artifacts are written (created with mode 700)
#   Encryption, exactly one of (or BACKUP_ALLOW_PLAINTEXT=1 for an explicit unencrypted run):
#     BACKUP_GPG_RECIPIENT        gpg public-key recipient(s), comma separated
#     BACKUP_GPG_PASSPHRASE_FILE  file holding a symmetric gpg passphrase (mode 600 or stricter)
#     BACKUP_AGE_RECIPIENT        age recipient (age1...)  or  BACKUP_AGE_RECIPIENTS_FILE
#   BACKUP_AGE_IDENTITY_FILE    optional age identity, only used to decrypt-verify the fresh artifact
#   BACKUP_VERIFY_DECRYPT       auto (default) | 1 | 0: decrypt the fresh artifact and check it. "auto" skips it
#                               when only a public key is available, which is the recommended production setup.
#   BACKUP_SQLITE_MODE          auto (default) | sqlite3 | node. Both use the SQLite online backup API.
#   BACKUP_KEEP                 newest artifacts kept locally (default 28)
#   BACKUP_NAME_PREFIX          artifact name prefix (default ledger-backup)
#   BACKUP_BRIDGE_STATUS_FILE / BACKUP_BRIDGE_STATUS_URL
#                               optional bridge status JSON (see bridges/letterroost) stored in the archive
#   BACKUP_RCLONE_DEST          optional rclone destination, for example remote:path
#   BACKUP_REMOTE_KEEP_DAYS     optional: delete remote artifacts with this prefix older than N days
#   BACKUP_DRILL                auto (default) | 0: when node is available also run the full-reference restore
#                               check (scripts/backup-restore-drill.mjs --verify-restored) on the staged copy
#
# Usage: backup-encrypted.sh            run one backup
#        backup-encrypted.sh --self-test   offline end-to-end test in a temporary directory
#
# The SQLite file is never copied while live: the online backup API produces a consistent snapshot, so -wal and
# -shm files are neither read nor archived. The archive holds ledger.sqlite, objects/, manifest.json and, when
# configured, bridge-status.json. Treat it as secret even when encrypted: it contains credentials and originals.
set -Eeuo pipefail
umask 077

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }
die() { log "ERROR: $*"; exit 1; }
need() { command -v "$1" > /dev/null 2>&1 || die "missing dependency: $1"; }

safe_path() { case "$1" in *\'* | *$'\n'*) die "path contains a quote or newline" ;; esac; }
hex64() { [[ $1 =~ ^[a-f0-9]{64}$ ]]; }

sqlite_mode=
pick_sqlite_mode() {
  case "${BACKUP_SQLITE_MODE:-auto}" in
    sqlite3 | node) sqlite_mode=$BACKUP_SQLITE_MODE; need "$sqlite_mode" ;;
    auto)
      if command -v sqlite3 > /dev/null 2>&1; then sqlite_mode=sqlite3
      elif command -v node > /dev/null 2>&1; then sqlite_mode=node
      else die "need sqlite3 or node (24+) for the SQLite online backup API"; fi ;;
    *) die "BACKUP_SQLITE_MODE must be auto, sqlite3 or node" ;;
  esac
}

sqlite_snapshot() { # SRC DST
  safe_path "$1"; safe_path "$2"
  if [ "$sqlite_mode" = sqlite3 ]; then
    sqlite3 -cmd '.timeout 5000' "$1" ".backup '$2'"
  else
    node --input-type=module -e 'import { DatabaseSync, backup } from "node:sqlite";
      const [src, dst] = process.argv.slice(1);
      const db = new DatabaseSync(src, { readOnly: true });
      try { await backup(db, dst); } finally { db.close(); }' "$1" "$2"
  fi
}

sqlite_query() { # DB SQL -> first column, one value per line
  if [ "$sqlite_mode" = sqlite3 ]; then
    sqlite3 -readonly "$1" "$2"
  else
    node --input-type=module -e 'import { DatabaseSync } from "node:sqlite";
      const [file, sql] = process.argv.slice(1);
      const db = new DatabaseSync(file, { readOnly: true });
      try { for (const row of db.prepare(sql).all()) console.log(String(Object.values(row)[0])); } finally { db.close(); }' "$1" "$2"
  fi
}

check_secret_file() {
  [ -f "$1" ] || die "$2 is not a file"
  [ $((8#$(stat -c %a "$1") & 8#077)) -eq 0 ] || die "$2 must not be readable by group or others"
}

# ---------------------------------------------------------------- encryption
enc_kind=none
enc_ext=tar
configure_encryption() {
  local n=0
  [ -z "${BACKUP_GPG_RECIPIENT:-}" ] || n=$((n + 1))
  [ -z "${BACKUP_GPG_PASSPHRASE_FILE:-}" ] || n=$((n + 1))
  [ -z "${BACKUP_AGE_RECIPIENT:-}${BACKUP_AGE_RECIPIENTS_FILE:-}" ] || n=$((n + 1))
  if [ "$n" -gt 1 ]; then die "configure exactly one encryption method"; fi
  if [ "$n" -eq 0 ]; then
    [ "${BACKUP_ALLOW_PLAINTEXT:-0}" = 1 ] || die "no encryption configured; set a recipient/passphrase file or BACKUP_ALLOW_PLAINTEXT=1"
    log "WARNING: writing an UNENCRYPTED archive"
    return
  fi
  if [ -n "${BACKUP_GPG_RECIPIENT:-}" ]; then
    need gpg; enc_kind=gpg-recipient; enc_ext=tar.gpg
  elif [ -n "${BACKUP_GPG_PASSPHRASE_FILE:-}" ]; then
    need gpg; check_secret_file "$BACKUP_GPG_PASSPHRASE_FILE" BACKUP_GPG_PASSPHRASE_FILE
    enc_kind=gpg-symmetric; enc_ext=tar.gpg
  else
    need age; enc_kind=age; enc_ext=tar.age
    [ -z "${BACKUP_AGE_RECIPIENTS_FILE:-}" ] || [ -f "$BACKUP_AGE_RECIPIENTS_FILE" ] || die "BACKUP_AGE_RECIPIENTS_FILE is not a file"
  fi
}

encrypt() { # stdin -> stdout
  case "$enc_kind" in
    none) cat ;;
    gpg-recipient)
      local args=() r
      IFS=, read -ra recipients <<< "$BACKUP_GPG_RECIPIENT"
      for r in "${recipients[@]}"; do args+=(-r "$r"); done
      gpg --batch --yes --quiet --trust-model always --encrypt "${args[@]}" ;;
    gpg-symmetric)
      gpg --batch --yes --quiet --pinentry-mode loopback --passphrase-file "$BACKUP_GPG_PASSPHRASE_FILE" \
        --symmetric --cipher-algo AES256 ;;
    age)
      if [ -n "${BACKUP_AGE_RECIPIENTS_FILE:-}" ]; then age -R "$BACKUP_AGE_RECIPIENTS_FILE"; else age -r "$BACKUP_AGE_RECIPIENT"; fi ;;
  esac
}

can_decrypt() {
  case "$enc_kind" in
    none | gpg-symmetric) return 0 ;;
    gpg-recipient) local r; IFS=, read -ra recipients <<< "$BACKUP_GPG_RECIPIENT"
      for r in "${recipients[@]}"; do gpg --batch --list-secret-keys "$r" > /dev/null 2>&1 && return 0; done; return 1 ;;
    age) [ -n "${BACKUP_AGE_IDENTITY_FILE:-}" ] ;;
  esac
}

decrypt() { # stdin -> stdout
  case "$enc_kind" in
    none) cat ;;
    gpg-symmetric) gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$BACKUP_GPG_PASSPHRASE_FILE" --decrypt ;;
    gpg-recipient) gpg --batch --quiet --decrypt ;;
    age) age -d -i "$BACKUP_AGE_IDENTITY_FILE" ;;
  esac
}

# ---------------------------------------------------------------- backup
run_backup() {
  : "${BACKUP_DATA_DIR:?set BACKUP_DATA_DIR}"
  : "${BACKUP_OUTPUT_DIR:?set BACKUP_OUTPUT_DIR}"
  local data=$BACKUP_DATA_DIR out=$BACKUP_OUTPUT_DIR prefix=${BACKUP_NAME_PREFIX:-ledger-backup} keep=${BACKUP_KEEP:-28}
  [[ $prefix =~ ^[A-Za-z0-9._-]+$ ]] || die "BACKUP_NAME_PREFIX may only contain letters, digits, dot, dash and underscore"
  [[ $keep =~ ^[1-9][0-9]*$ ]] || die "BACKUP_KEEP must be a positive integer"
  if [ ! -f "$data/ledger.sqlite" ] || [ ! -d "$data/objects" ]; then die "BACKUP_DATA_DIR must contain ledger.sqlite and objects/"; fi
  safe_path "$data"; safe_path "$out"
  need tar; need sha256sum; need stat; need find
  pick_sqlite_mode
  configure_encryption

  mkdir -p "$out"
  chmod 700 "$out"
  if command -v flock > /dev/null 2>&1; then
    exec 9> "$out/.lock"
    flock -n 9 || die "another backup is still running"
  fi

  local started stamp name stage
  started=$(date +%s)
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  name="$prefix-$stamp"
  work=$(mktemp -d "$out/.work.XXXXXX") # global: the EXIT trap runs after this function returns
  trap 'rm -rf "$work"' EXIT
  stage="$work/stage"
  mkdir -m 700 "$stage" "$stage/objects"

  # 1. Consistent database snapshot through the SQLite backup API (never cp of a live WAL database).
  sqlite_snapshot "$data/ledger.sqlite" "$stage/ledger.sqlite"
  [ "$(sqlite_query "$stage/ledger.sqlite" 'PRAGMA integrity_check')" = ok ] || die "snapshot failed integrity_check"
  [ -z "$(sqlite_query "$stage/ledger.sqlite" 'PRAGMA foreign_key_check')" ] || die "snapshot failed foreign_key_check"
  local schema_latest schema_count
  schema_latest=$(sqlite_query "$stage/ledger.sqlite" 'SELECT name FROM schema_migrations ORDER BY id DESC LIMIT 1')
  schema_count=$(sqlite_query "$stage/ledger.sqlite" 'SELECT count(*) FROM schema_migrations')
  [[ $schema_latest =~ ^[A-Za-z0-9_.-]+$ ]] || die "unexpected schema version"

  # 2. Content-addressed objects: copy after the snapshot, then recompute every digest from the copy.
  local entry f digest size count=0 bytes=0
  while IFS= read -r -d '' entry; do
    f=${entry##*/}
    [ "$f" != .tmp ] || continue
    if ! hex64 "$f" || [ ! -f "$entry" ]; then die "unexpected entry in objects/"; fi
    cp -- "$entry" "$stage/objects/$f" || die "object disappeared or is unreadable during copy"
  done < <(find "$data/objects" -mindepth 1 -maxdepth 1 -print0)
  : > "$work/objects.lst"
  for f in "$stage"/objects/*; do
    [ -e "$f" ] || continue
    digest=$(sha256sum < "$f"); digest=${digest%% *}
    [ "$digest" = "${f##*/}" ] || die "object digest mismatch in the source data"
    size=$(stat -c %s "$f")
    printf '%s %s\n' "$digest" "$size" >> "$work/objects.lst"
    count=$((count + 1)); bytes=$((bytes + size))
  done
  sort -o "$work/objects.lst" "$work/objects.lst"

  # 3. Optional bridge status snapshot, so a restore can reason about which side of the bridge is ahead.
  local bridge=false
  if [ -n "${BACKUP_BRIDGE_STATUS_FILE:-}" ] && [ -f "$BACKUP_BRIDGE_STATUS_FILE" ]; then
    cp -- "$BACKUP_BRIDGE_STATUS_FILE" "$stage/bridge-status.json" && bridge=true
  elif [ -n "${BACKUP_BRIDGE_STATUS_URL:-}" ]; then
    need curl
    if curl -fsS --max-time 10 --max-filesize 1048576 -o "$stage/bridge-status.json" "$BACKUP_BRIDGE_STATUS_URL"; then bridge=true
    else log "WARNING: bridge status unavailable; continuing without it"; rm -f "$stage/bridge-status.json"; fi
  elif [ -n "${BACKUP_BRIDGE_STATUS_FILE:-}" ]; then
    log "WARNING: BACKUP_BRIDGE_STATUS_FILE does not exist; continuing without it"
  fi

  # 4. Optional full-reference verification of the staged copy when node is present.
  local verification=shell
  if [ "${BACKUP_DRILL:-auto}" != 0 ] && command -v node > /dev/null 2>&1 && [ -f "$here/backup-restore-drill.mjs" ]; then
    node "$here/backup-restore-drill.mjs" --verify-restored "$stage" > "$work/drill.json" || die "staged copy failed the restore drill"
    verification=node-drill
  fi

  # 5. Manifest (plain tokens only, so it can be written without a JSON library).
  local db_sha db_bytes created
  db_sha=$(sha256sum < "$stage/ledger.sqlite"); db_sha=${db_sha%% *}
  db_bytes=$(stat -c %s "$stage/ledger.sqlite")
  created=$(date -u +%FT%TZ)
  {
    printf '{\n  "format": "ledger-backup/v1",\n  "created_at": "%s",\n' "$created"
    printf '  "sqlite_mode": "%s",\n  "verification": "%s",\n  "encryption": "%s",\n' "$sqlite_mode" "$verification" "$enc_kind"
    printf '  "database": { "file": "ledger.sqlite", "bytes": %s, "sha256": "%s", "integrity_check": "ok", "schema_latest": "%s", "schema_migrations": %s },\n' \
      "$db_bytes" "$db_sha" "$schema_latest" "$schema_count"
    printf '  "bridge_status": { "included": %s, "file": "bridge-status.json" },\n' "$bridge"
    printf '  "objects": { "count": %s, "bytes": %s, "entries": [' "$count" "$bytes"
    awk 'NR > 1 { printf "," } { printf "\n    { \"sha256\": \"%s\", \"bytes\": %s }", $1, $2 } END { if (NR) printf "\n  " }' "$work/objects.lst"
    printf ']}\n}\n'
  } > "$stage/manifest.json"

  # 6. Archive, encrypt, checksum; publish only when complete.
  local members=(ledger.sqlite objects manifest.json) artifact="$out/$name.$enc_ext"
  [ "$bridge" = false ] || members+=(bridge-status.json)
  tar -C "$stage" --numeric-owner -cf - "${members[@]}" | encrypt > "$work/artifact.part"
  [ -s "$work/artifact.part" ] || die "empty artifact"
  local art_sha art_bytes
  art_sha=$(sha256sum < "$work/artifact.part"); art_sha=${art_sha%% *}
  art_bytes=$(stat -c %s "$work/artifact.part")

  local decrypted=false
  if [ "${BACKUP_VERIFY_DECRYPT:-auto}" = 1 ] || { [ "${BACKUP_VERIFY_DECRYPT:-auto}" = auto ] && can_decrypt; }; then
    can_decrypt || die "BACKUP_VERIFY_DECRYPT=1 but this host cannot decrypt the artifact"
    mkdir -m 700 "$work/verify"
    decrypt < "$work/artifact.part" | tar -C "$work/verify" -xf - || die "artifact does not decrypt and unpack"
    cmp -s "$work/verify/ledger.sqlite" "$stage/ledger.sqlite" || die "decrypted database differs from the snapshot"
    cmp -s "$work/verify/manifest.json" "$stage/manifest.json" || die "decrypted manifest differs"
    [ "$(find "$work/verify/objects" -type f | wc -l)" -eq "$count" ] || die "decrypted object count differs"
    ! find "$work/verify" -name '*-wal' -o -name '*-shm' | grep -q . || die "archive contains WAL sidecar files"
    decrypted=true
  else
    log "decrypt check skipped (no private key or identity on this host); integrity is covered by the checksum"
  fi

  printf '%s  %s\n' "$art_sha" "$name.$enc_ext" > "$work/artifact.sha256"
  printf '{ "format": "ledger-backup-meta/v1", "created_at": "%s", "artifact": "%s", "bytes": %s, "sha256": "%s", "encryption": "%s", "schema_latest": "%s", "objects": %s, "database_bytes": %s, "bridge_status_included": %s, "verification": "%s", "decrypt_verified": %s, "duration_seconds": %s }\n' \
    "$created" "$name.$enc_ext" "$art_bytes" "$art_sha" "$enc_kind" "$schema_latest" "$count" "$db_bytes" "$bridge" "$verification" "$decrypted" \
    "$(($(date +%s) - started))" > "$work/artifact.meta.json"
  mv "$work/artifact.part" "$artifact"
  mv "$work/artifact.sha256" "$artifact.sha256"
  mv "$work/artifact.meta.json" "$out/$name.meta.json"
  log "backup complete: $name.$enc_ext ($art_bytes bytes, $count objects, verification=$verification, decrypt_verified=$decrypted)"

  # 7. Optional off-host copy, verified by size.
  if [ -n "${BACKUP_RCLONE_DEST:-}" ]; then
    need rclone
    local file remote_size
    for file in "$name.$enc_ext" "$name.$enc_ext.sha256" "$name.meta.json"; do
      rclone copyto "$out/$file" "${BACKUP_RCLONE_DEST%/}/$file"
    done
    remote_size=$(rclone lsf --format s "${BACKUP_RCLONE_DEST%/}/$name.$enc_ext")
    [ "$remote_size" = "$art_bytes" ] || die "remote size $remote_size differs from local $art_bytes"
    log "uploaded and size-verified: $name.$enc_ext"
    if [ -n "${BACKUP_REMOTE_KEEP_DAYS:-}" ]; then
      [[ $BACKUP_REMOTE_KEEP_DAYS =~ ^[1-9][0-9]*$ ]] || die "BACKUP_REMOTE_KEEP_DAYS must be a positive integer"
      rclone delete "${BACKUP_RCLONE_DEST%/}" --min-age "${BACKUP_REMOTE_KEEP_DAYS}d" --include "$prefix-*"
    fi
  fi

  # 8. Local retention: only this prefix, newest first by the UTC timestamp in the name.
  local old
  while IFS= read -r old; do
    [ -n "$old" ] || continue
    rm -f -- "$out/$old" "$out/$old.sha256" "$out/${old%.tar*}.meta.json"
    log "retention: removed $old"
  done < <(find "$out" -maxdepth 1 -type f -name "$prefix-*.tar*" ! -name '*.sha256' -printf '%f\n' | sort -r | tail -n +"$((keep + 1))")
  printf '%s\n' "$out/$name.$enc_ext"
}

# ---------------------------------------------------------------- self-test
self_test() {
  need gpg; need sqlite3; need tar; need sha256sum
  local pass
  t=$(mktemp -d) # global for the EXIT trap
  trap 'rm -rf "$t"' EXIT
  mkdir -m 700 "$t/data" "$t/data/objects" "$t/out"
  printf 'synthetic original one' > "$t/data/objects/tmp1"
  printf 'synthetic original two' > "$t/data/objects/tmp2"
  for f in tmp1 tmp2; do d=$(sha256sum < "$t/data/objects/$f"); mv "$t/data/objects/$f" "$t/data/objects/${d%% *}"; done
  sqlite3 "$t/data/ledger.sqlite" "PRAGMA journal_mode=WAL; CREATE TABLE schema_migrations(id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO schema_migrations(name) VALUES ('0001_synthetic.sql'); CREATE TABLE t(v TEXT); INSERT INTO t VALUES ('x');" > /dev/null
  pass="$t/pass"; head -c 24 /dev/urandom | base64 > "$pass"; chmod 600 "$pass"

  local artifact
  artifact=$(BACKUP_DATA_DIR="$t/data" BACKUP_OUTPUT_DIR="$t/out" BACKUP_GPG_PASSPHRASE_FILE="$pass" BACKUP_DRILL=0 \
    BACKUP_VERIFY_DECRYPT=1 "$0")
  [ -s "$artifact" ] || die "self-test: no artifact"
  (cd "$t/out" && sha256sum -c --quiet "${artifact##*/}.sha256") || die "self-test: checksum sidecar failed"
  mkdir -m 700 "$t/restore"
  gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$pass" --decrypt < "$artifact" | tar -C "$t/restore" -xf -
  [ "$(sqlite3 "$t/restore/ledger.sqlite" 'PRAGMA integrity_check')" = ok ] || die "self-test: restored database is damaged"
  [ "$(sqlite3 "$t/restore/ledger.sqlite" 'SELECT v FROM t')" = x ] || die "self-test: restored data differs"
  [ "$(find "$t/restore/objects" -type f | wc -l)" -eq 2 ] || die "self-test: restored objects differ"
  grep -q '"count": 2' "$t/restore/manifest.json" || die "self-test: manifest object count wrong"
  # Negative checks: a wrong passphrase must not decrypt, and a flipped byte must break the checksum.
  head -c 24 /dev/urandom | base64 > "$t/wrong"; chmod 600 "$t/wrong"
  if gpg --batch --quiet --pinentry-mode loopback --passphrase-file "$t/wrong" --decrypt < "$artifact" > /dev/null 2>&1; then
    die "self-test: wrong passphrase decrypted the artifact"
  fi
  printf '\0' | dd of="$artifact" bs=1 seek=40 conv=notrunc status=none
  if (cd "$t/out" && sha256sum -c --quiet "${artifact##*/}.sha256" > /dev/null 2>&1); then die "self-test: corruption not detected"; fi
  # Refuses to run without encryption unless explicitly allowed; retention keeps only the newest.
  if BACKUP_DATA_DIR="$t/data" BACKUP_OUTPUT_DIR="$t/out" "$0" > /dev/null 2>&1; then die "self-test: ran without encryption"; fi
  sleep 1; BACKUP_DATA_DIR="$t/data" BACKUP_OUTPUT_DIR="$t/out" BACKUP_GPG_PASSPHRASE_FILE="$pass" BACKUP_DRILL=0 BACKUP_KEEP=1 "$0" > /dev/null
  [ "$(find "$t/out" -name 'ledger-backup-*.tar.gpg' | wc -l)" -eq 1 ] || die "self-test: retention failed"
  log "self-test passed"
}

case "${1:-}" in
  --self-test) self_test ;;
  "") run_backup ;;
  *) die "usage: backup-encrypted.sh [--self-test]" ;;
esac
