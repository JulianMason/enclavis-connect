#!/bin/sh
# Installs Enclavis Connect on a Mac or on Linux, or updates it when it is already there.
#
#   curl -fsSL https://raw.githubusercontent.com/JulianMason/enclavis-connect/main/scripts/install.sh | sh
#
# It checks with ssh-keygen that the release's SHA256SUMS is signed by the release key below,
# downloads the release file for this computer, checks it against SHA256SUMS and stops when
# anything differs. It never asks for an administrator password and never changes a
# security setting. A file that curl downloads carries no quarantine mark, so macOS opens the app
# without the "could not verify" block that a browser download gets.
#
# ENCLAVIS_CONNECT_RELEASE_BASE  where the release files are (the one address to change)
# ENCLAVIS_CONNECT_INSTALL_DIR   where the app goes (Mac: /Applications, else ~/Applications;
#                                Linux: ~/Applications)
# ENCLAVIS_CONNECT_NO_OPEN=1     install only, do not open the app
# ENCLAVIS_CONNECT_COMPANION=1   Mac: open Connect in the menu bar only, for the Enclavis web
# ENCLAVIS_CONNECT_COMPANION_WEB_ORIGIN  the Enclavis web the menu bar links to; companion needs it
RELEASE_BASE="${ENCLAVIS_CONNECT_RELEASE_BASE:-https://github.com/JulianMason/enclavis-connect/releases/latest/download}"
# The public half of the key that signs SHA256SUMS (docs/release/ci.md).
RELEASE_KEY="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEftDXfSI8mKXrJzOmr/zk64NjjyjlYPRpgsRdjY33TA"
RELEASE_NAMESPACE="connect-release@enclavis.io"

set -eu

say() { printf '%s\n' "$*"; }
fail() { printf 'Enclavis Connect installer stopped. %s\n' "$*" >&2; exit 1; }

work=""
mounted=""
menu_tmp=""
cleanup() {
  if [ -n "$menu_tmp" ]; then rm -f "$menu_tmp"; fi
  if [ -n "$mounted" ]; then hdiutil detach -quiet "$mounted" </dev/null >/dev/null 2>&1 || hdiutil detach -quiet -force "$mounted" </dev/null >/dev/null 2>&1 || return 0; fi
  if [ -n "$work" ] && [ -d "$work" ]; then rm -rf "$work"; fi
}

# Only https leaves this computer. Plain http is allowed for a loopback address, for tests.
fetch() {
  case "$RELEASE_BASE" in
    http://127.0.0.1:*|http://127.0.0.1/*|http://localhost:*|http://localhost/*)
      printf '%s\n' "$RELEASE_BASE" | grep -Eq '^http://(127[.]0[.]0[.]1|localhost)(:[0-9]+)?(/[^[:space:]]*)?$' || fail "Invalid local release address."
      proto="=http,https" ;;
    https://*) proto="=https" ;;
    *) fail "The release address must start with https:// ($RELEASE_BASE)." ;;
  esac
  status=0
  curl -q --fail --silent --show-error --location --proto "$proto" --proto-redir '=https' --noproxy '127.0.0.1,localhost' \
    --connect-timeout 20 --max-time 1800 --retry 2 --output "$2" "$RELEASE_BASE/$1" </dev/null 2>"$work/curl.err" || status=$?
  case "$status" in
    0) ;;
    6|7|28) fail "Could not reach the release server. Check the internet connection, then run this again." ;;
    22) fail "The release server has no $1 right now. Try again later." ;;
    35|51|58|60) fail "The secure connection to the release server failed. Check the date and time on this computer, then run this again." ;;
    *) fail "The download of $1 stopped: $(cat "$work/curl.err"). Run this again." ;;
  esac
}

sha256() {
  if command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d ' ' -f 1
  else sha256sum "$1" | cut -d ' ' -f 1
  fi
}

verify_sums() {
  command -v ssh-keygen >/dev/null 2>&1 || fail "This needs ssh-keygen to check the release signature. Install the OpenSSH client, then run this again."
  fetch SHA256SUMS.sig "$work/SHA256SUMS.sig"
  printf 'enclavis-connect namespaces="%s" %s\n' "$RELEASE_NAMESPACE" "$RELEASE_KEY" >"$work/allowed_signers"
  ssh-keygen -Y verify -f "$work/allowed_signers" -I enclavis-connect -n "$RELEASE_NAMESPACE" \
    -s "$work/SHA256SUMS.sig" <"$work/SHA256SUMS" >/dev/null 2>&1 \
    || fail "The release is not signed with the Enclavis release key. Do not install it, and tell jbm@enclavis.io."
}

# Prints the one file name in SHA256SUMS that matches the pattern, and its hash.
pick() {
  sed 's/ \*/  /' "$work/SHA256SUMS" | awk -v pattern="$1" '$2 ~ pattern { print $2, $1 }' >"$work/picked"
  [ "$(wc -l <"$work/picked")" -eq 1 ] || fail "The release has no single file for this computer ($2). Use the download page instead."
  read -r file expected <"$work/picked"
  case "$file" in *[!a-zA-Z0-9.+_-]*) fail "Invalid release filename." ;; esac
  printf '%s\n' "$expected" | grep -Eq '^[0-9a-f]{64}$' || fail "Invalid release checksum."
}

download_checked() {
  say "Downloading $file"
  fetch "$file" "$work/$file"
  say "Checking the download"
  actual="$(sha256 "$work/$file")"
  if [ "$actual" != "$expected" ]; then
    rm -f "$work/$file"
    fail "The download does not match the release checksum, so it was deleted. Run this again. If it fails again, do not install, and tell jbm@enclavis.io."
  fi
}

# This folder is on the destination disk and never part of download cleanup:
# after an interrupted exchange it can hold the only copy of the old app.
stage_install() {
  case "$dir" in /*) ;; *) fail "Use an absolute installation folder." ;; esac
  mkdir -p "$dir" || fail "Could not make the folder $dir."
  [ ! -L "$app" ] || fail "The installation path is a link. Check $app."
  stage="$(mktemp -d "$dir/.enclavis-install.XXXXXX")" || fail "Could not stage the app in $dir."
}

mac_valid() {
  [ ! -L "$1" ] && [ -x "$1/Contents/MacOS/connectd" ] &&
    [ "$(/usr/bin/plutil -extract CFBundleIdentifier raw -o - "$1/Contents/Info.plist")" = com.enclavis.connect ] &&
    /usr/bin/codesign --verify --deep --strict "$1"
}

# A running app takes no new arguments from open, so the companion start first asks it to quit,
# as its own Quit does, never by force, and waits until it has.
quit_mac() {
  exe="$app/Contents/MacOS/$(/usr/bin/plutil -extract CFBundleExecutable raw -o - "$app/Contents/Info.plist")"
  for pid in $(pgrep -f "$exe" || true); do
    /usr/bin/osascript -l JavaScript -e "ObjC.import('AppKit'); \$.NSRunningApplication.runningApplicationWithProcessIdentifier($pid).terminate" >/dev/null 2>&1 || true
  done
  waited=0
  while pgrep -f "$exe" >/dev/null 2>&1; do
    [ "$waited" -lt 30 ] || fail "Enclavis Connect did not quit. Quit it from its menu bar item, then run this again."
    sleep 1
    waited=$((waited + 1))
  done
}

install_mac() {
  major="$(sw_vers -productVersion | cut -d . -f 1)"
  [ "$major" -ge 14 ] || fail "Connect needs macOS 14 or later. This Mac has macOS $(sw_vers -productVersion). Update macOS in System Settings, then run this again."
  if [ "$(sysctl -n hw.optional.arm64 2>/dev/null || echo 0)" = 1 ]; then chip=arm64; else chip=x64; fi
  pick "^Enclavis-Connect-.*-macos-$chip[.]dmg\$" "macOS $chip"
  version="$(printf '%s' "$file" | sed "s/^Enclavis-Connect-//; s/-macos-$chip\\.dmg\$//")"

  dir="${ENCLAVIS_CONNECT_INSTALL_DIR:-}"
  if [ -z "$dir" ]; then
    if [ -w /Applications ]; then dir=/Applications; else dir="$HOME/Applications"; fi
  fi
  app="$dir/Enclavis Connect.app"
  download_checked
  stage_install
  incoming="$stage/Enclavis Connect.app"
  mkdir "$work/disk"
  mounted="$work/disk"
  hdiutil attach -nobrowse -noautoopen -readonly -quiet -mountpoint "$mounted" "$work/$file" </dev/null \
    || fail "Could not open the downloaded disk image. Run this again."
  ditto "$mounted/Enclavis Connect.app" "$incoming" || fail "Could not copy the app. Check free disk space."
  hdiutil detach -quiet "$mounted" </dev/null || fail "Could not eject the disk image."
  mounted=""
  mac_valid "$incoming" && [ "$(/usr/bin/plutil -extract CFBundleShortVersionString raw -o - "$incoming/Contents/Info.plist")" = "$version" ] &&
    [ "$(env -i HOME="$HOME" PATH=/usr/bin:/bin "$incoming/Contents/MacOS/connectd" lifecycle version)" = "$version" ] || fail "The app or its service could not be verified."
  next_id="$(stat -f '%d:%i' "$incoming")"
  if [ -e "$app" ]; then
    old_id="$(stat -f '%d:%i' "$app")"
    mac_valid "$app" || fail "Check the existing app before replacing it."
    if diff -qr "$incoming" "$app" >/dev/null && [ "$(stat -f '%d:%i' "$app")" = "$old_id" ] && [ "$(stat -f '%d:%i' "$incoming")" = "$next_id" ]; then
      rm -rf "$incoming"
      rmdir "$stage"
      say "Enclavis Connect $version is already in $dir."
    else
      helper=Contents/Resources/resources/connectd-runner
      "$incoming/$helper" swap-apps "$app" "$old_id" "$incoming" "$next_id" || fail "Could not confirm the exchange. Check both $app and $incoming."
      if [ "$(stat -f '%d:%i' "$app")" != "$next_id" ] || [ "$(stat -f '%d:%i' "$incoming")" != "$old_id" ] || ! mac_valid "$app"; then
        fail "The new app could not be verified. Check both $app and $incoming before starting."
      fi
      say "Previous app retained at $incoming."
    fi
  else
    "$incoming/Contents/Resources/resources/connectd-runner" place-app "$incoming" "$next_id" "$app" && [ "$(stat -f '%d:%i' "$app")" = "$next_id" ] && mac_valid "$app" && rmdir "$stage" || fail "Could not confirm the app in $dir. Check $app and $stage."
  fi

  if [ "${ENCLAVIS_CONNECT_NO_OPEN:-}" = 1 ]; then say "Done. Open Enclavis Connect from $dir."
  elif [ "${ENCLAVIS_CONNECT_COMPANION:-}" = 1 ]; then quit_mac; say "Done. Enclavis Connect is in your menu bar."; open "$app" --args --companion "$ENCLAVIS_CONNECT_COMPANION_WEB_ORIGIN"
  elif pgrep -f "$app/Contents/MacOS/" >/dev/null 2>&1; then say "Done. Quit Enclavis Connect from its menu bar item and open it again to use $version."
  else say "Done. Opening Enclavis Connect."; open "$app"
  fi
}

install_linux() {
  case "$(uname -m)" in
    x86_64|amd64) chip=x64 ;;
    aarch64|arm64) chip=arm64 ;;
    *) fail "Connect runs on x64 and arm64 Linux. This computer is $(uname -m)." ;;
  esac
  pick "^Enclavis-Connect-.*-linux-$chip[.]AppImage\$" "Linux $chip"
  dir="${ENCLAVIS_CONNECT_INSTALL_DIR:-$HOME/Applications}"
  app="$dir/Enclavis-Connect.AppImage"
  case "$dir" in *[!a-zA-Z0-9._/\ -]*) fail "Use a simple installation path suitable for the app menu." ;; esac
  stage_install
  [ ! -e "$app" ] || [ -f "$app" ] || fail "The installation path is not a file."
  if [ -f "$app" ] && [ -x "$app" ] && [ "$(sha256 "$app")" = "$expected" ]; then
    say "This Enclavis Connect is already in $dir."
  else
    download_checked
    cp "$work/$file" "$stage/incoming"
    chmod 755 "$stage/incoming"
    [ "$(sha256 "$stage/incoming")" = "$expected" ] || fail "Copy verification failed."
    if [ -f "$app" ]; then
      ln -T "$app" "$stage/previous.AppImage" || fail "Could not retain the previous app."
      say "Previous app retained at $stage/previous.AppImage."
    fi
  fi
  menu="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
  mkdir -p "$menu"
  menu_tmp="$(mktemp "$menu/.enclavis.XXXXXX")"
  printf '[Desktop Entry]\nType=Application\nName=Enclavis Connect\nExec="%s"\nCategories=Utility;\n' "$app" >"$menu_tmp"
  if [ -f "$stage/incoming" ]; then
    if [ -e "$stage/previous.AppImage" ]; then
      [ ! -L "$app" ] && [ "$app" -ef "$stage/previous.AppImage" ] && mv -Tf "$stage/incoming" "$app" || fail "The app changed or could not be replaced. Check $dir and $stage."
    else
      ln -T "$stage/incoming" "$app" && rm "$stage/incoming" || fail "Could not put the app in $dir. Check $stage."
    fi
    [ ! -L "$app" ] && [ -x "$app" ] && [ "$(sha256 "$app")" = "$expected" ] || fail "Check the installed app and $stage before starting."
  fi
  if [ ! -e "$stage/previous.AppImage" ]; then rmdir "$stage"; fi
  mv -Tf "$menu_tmp" "$menu/enclavis-connect.desktop" || { say "App installed. Run the installer again to repair the app menu."; exit 1; }
  menu_tmp=""

  if [ "${ENCLAVIS_CONNECT_NO_OPEN:-}" = 1 ] || { [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ]; }; then
    say "Done. Start Enclavis Connect from the app menu, or run: \"$app\""
  else
    say "Done. Opening Enclavis Connect."
    nohup "$app" >/dev/null 2>&1 &
  fi
}

main() {
  command -v curl >/dev/null 2>&1 || fail "This needs curl. Install curl, then run this again."
  if [ "${ENCLAVIS_CONNECT_COMPANION:-}" = 1 ] && [ -z "${ENCLAVIS_CONNECT_COMPANION_WEB_ORIGIN:-}" ]; then fail "Set ENCLAVIS_CONNECT_COMPANION_WEB_ORIGIN to the Enclavis web address, then run this again."; fi
  work="$(mktemp -d "${TMPDIR:-/tmp}/enclavis-connect-install.XXXXXX")" || fail "Could not make a temporary folder."
  trap cleanup EXIT
  trap 'exit 130' INT TERM
  say "Checking the latest Enclavis Connect release"
  fetch SHA256SUMS "$work/SHA256SUMS"
  verify_sums
  case "$(uname -s)" in
    Darwin) install_mac ;;
    Linux) install_linux ;;
    *) fail "This installer is for a Mac or Linux. On Windows, use the Windows download on the Connect download page." ;;
  esac
}

main "$@"
