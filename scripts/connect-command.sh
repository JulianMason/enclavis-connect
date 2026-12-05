#!/bin/sh
# connect: Enclavis Connect's command line, for the person and for harnesses that prefer a shell.
# It lives in the app at Contents/Resources/bin/connect and runs the app's own connectd.
# The Linux deb and AppImage keep it at usr/lib/Enclavis Connect/bin/connect, and connectd at usr/bin/connectd.
self=$(realpath "$0" 2>/dev/null || printf '%s' "$0")
here=$(dirname "$self")
for connectd in "$here/../../MacOS/connectd" "$here/../../../bin/connectd"; do
  if [ -x "$connectd" ]; then exec "$connectd" cli "$@"; fi
done
echo "connect: the app's connectd was not found." >&2
exit 1
