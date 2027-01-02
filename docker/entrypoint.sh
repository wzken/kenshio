#!/bin/sh
# Kenshio container entrypoint.
#
# Runs as the unprivileged container user (UID 1000 by default). The image root
# filesystem is read-only; only data/ and plugins/ are writable mounts.
set -eu

APP_DIR="${KENSHIO_APP_DIR:-/app}"

log() { echo "[entrypoint] $*"; }
fail() { echo "[entrypoint] ERROR: $*" >&2; exit 1; }

if [ ! -f "$APP_DIR/boot.mjs" ]; then
  fail "boot.mjs missing at $APP_DIR (is KENSHIO_APP_DIR correct?)"
fi
[ -f "$APP_DIR/build-info.json" ] && [ -d "$APP_DIR/bundled-plugins" ] || fail "incomplete distribution"

for dir in "$APP_DIR/data" "$APP_DIR/plugins"; do
  [ -d "$dir" ] || fail "$dir is missing; create it on the host and chown it to the container user"
  if ! probe=$(mktemp "$dir/.kenshio-write-test.XXXXXXXX" 2>/dev/null); then
    fail "$dir is not writable by uid $(id -u); run: chown -R 1000:1000 <host-dir>"
  fi
  rm -f "$probe"
done

if [ -f "$APP_DIR/node_modules/.kenshio-lock-hash" ]; then
  log "lockHash $(cat "$APP_DIR/node_modules/.kenshio-lock-hash")"
fi
log "starting Kenshio (uid=$(id -u), version=$(node -p 'require(process.argv[1]).version' "$APP_DIR/package.json"))"

exec node "$APP_DIR/boot.mjs"
