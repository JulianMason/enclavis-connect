#!/bin/sh
# connect: Enclavis Connect's command line, for the person and for harnesses that prefer a shell.
# It lives in the app at Contents/Resources/resources/bin and runs the app's own connectd.
self=$(realpath "$0" 2>/dev/null || printf '%s' "$0")
exec "$(dirname "$self")/../../../MacOS/connectd" cli "$@"
