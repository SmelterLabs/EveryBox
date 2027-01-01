#!/bin/sh
# Installs a downloaded EveryBox package. The updater starts this through pkexec, so it runs as root.
# Usage: install-update.sh <package.deb> <signature.sig> <sha256>
# Both the package and its detached signature are copied to a folder only root can write before
# any check runs, so the verified files are the exact files that get installed.
set -eu

if [ "$#" -ne 3 ]; then
  echo "Usage: install-update.sh <package.deb> <signature.sig> <sha256>" >&2
  exit 2
fi

umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

cp -- "$1" "$work/everybox.deb"
cp -- "$2" "$work/everybox.deb.sig"

if ! openssl dgst -sha256 -verify /opt/EveryBox/resources/update-signing-pub.pem -signature "$work/everybox.deb.sig" "$work/everybox.deb" >/dev/null 2>&1; then
  echo "The package signature could not be verified." >&2
  exit 4
fi

pkg_name=$(dpkg-deb -f "$work/everybox.deb" Package)
if [ "$pkg_name" != "everybox" ]; then
  echo "The package is not EveryBox." >&2
  exit 5
fi

case "$3" in
  *[!0-9a-fA-F]*|"")
    echo "The package checksum format is invalid." >&2
    exit 3
    ;;
esac
if [ "${#3}" -ne 64 ] || ! printf '%s  %s\n' "$3" "$work/everybox.deb" | sha256sum --check --status; then
  echo "The package does not match its published checksum." >&2
  exit 3
fi

export DEBIAN_FRONTEND=noninteractive
apt-get install -y --no-remove -o DPkg::Lock::Timeout=120 "$work/everybox.deb" </dev/null
