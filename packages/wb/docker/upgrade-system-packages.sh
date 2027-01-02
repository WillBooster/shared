#!/bin/sh
# Run this as root at the end of the final stage, before `USER`: `COPY dist/upgrade-system-packages.sh /tmp/` and
# `RUN sh /tmp/upgrade-system-packages.sh`.

set -eu

if command -v apk > /dev/null; then
  apk upgrade --no-cache
  packages="$(apk --print-arch && apk info -v --no-network --repositories-file /dev/null)"
else
  export DEBIAN_FRONTEND=noninteractive
  # Without the option, an index that cannot be fetched is only a warning, and its updates are missing.
  apt-get -qq update --error-on=any
  apt-get -qq upgrade -y --with-new-pkgs -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold
  apt-get -qq clean
  rm -rf /var/lib/apt/lists/*
  records="$(dpkg-query -W -f '${db:Status-Status} ${Package}:${Architecture} ${Version}\n')"
  # A removed package may leave its configuration and a record.
  packages="$(printf '%s\n' "${records}" | sed -n 's/^installed //p')"
fi

hash="$(printf '%s\n' "${packages}" | LC_ALL=C sort | sha256sum | cut -d ' ' -f 1)"
echo "${hash}" > /etc/system-packages.sha256
echo "System packages: ${hash}"
rm -f "$0"
