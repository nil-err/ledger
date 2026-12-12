#!/bin/sh
set -eu
umask 077
tmp="$HOME/.tmp/ledger-release-$(date +%Y%m%d)"
mkdir -p "$tmp"
exec unshare -Ucn --keep-caps sh -ec '
  ip link set lo up
  exec env -i PATH="$PATH" HOME="$1" TMPDIR="$1" PLAYWRIGHT_CORE="$2" \
    CLOUDFLARE_CF_FETCH_ENABLED=false WRANGLER_SEND_METRICS=false COREPACK_ENABLE_NETWORK=0 \
    node tests/first-release.browser.mjs
' sh "$tmp" "${PLAYWRIGHT_CORE:-}"
