#!/bin/sh
# Installs a downloaded EveryBox package. The updater starts this through pkexec, so it runs as root.
# Usage: install-update.sh <package.deb> <sha256>
# The package is copied to a folder only root can write before it is checked, so the file that was
# checked is the file that gets installed.
set -eu
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cp -- "$1" "$work/everybox.deb"
if ! echo "$2  $work/everybox.deb" | sha256sum --check --status; then
  echo "The package does not match its published checksum." >&2
  exit 3
fi
export DEBIAN_FRONTEND=noninteractive
apt-get install -y --no-remove -o DPkg::Lock::Timeout=120 "$work/everybox.deb" </dev/null
