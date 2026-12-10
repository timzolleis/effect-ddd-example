#!/usr/bin/env bash
# Spike: Shem is unpublished. Build the core package at a pinned commit into .shem/shem, which package.json
# installs as "shem": "file:.shem/shem" (.npmrc's install-links copies it, so it uses this repo's effect).
# Run before `npm install`.
set -euo pipefail
SHEM_REPO=https://github.com/jdegoes/shem
SHEM_REF=18c79384363900e687981dc0e60eb93e0b88a1e8
root=$(cd "$(dirname "$0")/.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git -C "$work" init -q
git -C "$work" fetch -q --depth 1 "$SHEM_REPO" "$SHEM_REF"
git -C "$work" checkout -q FETCH_HEAD
(cd "$work/shem" && npm install --silent && npm run --silent build)
rm -rf "$root/.shem" && mkdir -p "$root/.shem"
cp -r "$work/shem" "$root/.shem/shem"
rm -rf "$root/.shem/shem/node_modules"
echo "shem $SHEM_REF built into .shem/shem"
