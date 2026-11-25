#!/bin/sh
# enclavis-connect: the owner's command line (link, status, doctor, restart, service, log, token, docs).
# It lives in the app at Contents/Resources/bin/enclavis-connect and runs the app's own connectd.
self=$(realpath "$0" 2>/dev/null || printf '%s' "$0")
exec "$(dirname "$self")/../../MacOS/connectd" owner "$@"
