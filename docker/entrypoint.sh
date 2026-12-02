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

for dir in "$APP_DIR/data" "$APP_DIR/plugins"; do
  [ -d "$dir" ] || fail "$dir is missing; create it on the host and chown it to the container user"
  if ! touch "$dir/.kenshio-write-test" 2>/dev/null; then
    fail "$dir is not writable by uid $(id -u); run: chown -R 1000:1000 <host-dir>"
  fi
  rm -f "$dir/.kenshio-write-test"
done

# First run with an empty bind-mounted plugins/ volume: seed the plugins that
# shipped with the image so the bot is usable without a repository checkout.
if [ -d "$APP_DIR/plugins-seed" ] && [ -z "$(ls -A "$APP_DIR/plugins" 2>/dev/null || true)" ]; then
  log "empty plugins volume detected; seeding bundled plugins"
  cp -a "$APP_DIR/plugins-seed/." "$APP_DIR/plugins/"
fi

if [ -f "$APP_DIR/node_modules/.kenshio-lock-hash" ]; then
  log "lockHash $(cat "$APP_DIR/node_modules/.kenshio-lock-hash")"
fi
log "starting Kenshio (uid=$(id -u), version=$(node -p "require('$APP_DIR/package.json').version" 2>/dev/null || echo unknown))"

exec node "$APP_DIR/boot.mjs"
