#!/bin/sh
set -eu
umask 077
root=$(CDPATH= cd -P -- "$(/usr/bin/dirname "$0")" && pwd -P)
exec /usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C "$root/bin/node" "$root/scripts/connect.mjs" "$@"
