#!/bin/sh
# enclavis-connect: the owner's command line (link, status, doctor, restart, service, log, token, docs).
# It lives in the app at Contents/Resources/bin/enclavis-connect and runs the app's own connectd.
# The Linux deb and AppImage keep it at usr/lib/Enclavis Connect/bin/enclavis-connect, and connectd at usr/bin/connectd.
# The deb also puts a copy at /usr/bin/enclavis-connect, beside connectd, so it is on the path.
self=$(realpath "$0" 2>/dev/null || printf '%s' "$0")
here=$(dirname "$self")
for connectd in "$here/../../MacOS/connectd" "$here/../../../bin/connectd" "$here/connectd"; do
  if [ -x "$connectd" ]; then exec "$connectd" owner "$@"; fi
done
echo "enclavis-connect: the app's connectd was not found." >&2
exit 1
