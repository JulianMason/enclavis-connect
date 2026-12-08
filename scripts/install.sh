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
RELEASE_BASE="${ENCLAVIS_CONNECT_RELEASE_BASE:-https://github.com/JulianMason/enclavis-connect/releases/latest/download}"
# The public half of the key that signs SHA256SUMS (docs/release/ci.md). Until the owner puts the
# real key here, every install stops at the signature check.
RELEASE_KEY="ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEftDXfSI8mKXrJzOmr/zk64NjjyjlYPRpgsRdjY33TA"
RELEASE_NAMESPACE="connect-release@enclavis.io"

set -eu

say() { printf '%s\n' "$*"; }
fail() { printf 'Enclavis Connect was not installed. %s\n' "$*" >&2; exit 1; }

work=""
mounted=""
cleanup() {
  if [ -n "$mounted" ]; then hdiutil detach -quiet "$mounted" </dev/null >/dev/null 2>&1 || hdiutil detach -quiet -force "$mounted" </dev/null >/dev/null 2>&1 || true; fi
  if [ -n "$work" ] && [ -d "$work" ]; then rm -rf "$work"; fi
}

# Only https leaves this computer. Plain http is allowed for a loopback address, for tests.
fetch() {
  case "$RELEASE_BASE" in
    http://127.0.0.1:*|http://127.0.0.1/*|http://localhost:*|http://localhost/*) proto="=http,https" ;;
    https://*) proto="=https" ;;
    *) fail "The release address must start with https:// ($RELEASE_BASE)." ;;
  esac
  status=0
  curl --fail --silent --show-error --location --proto "$proto" --proto-redir "$proto" \
    --connect-timeout 20 --retry 2 --output "$2" "$RELEASE_BASE/$1" </dev/null 2>"$work/curl.err" || status=$?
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
  mkdir -p "$dir" || fail "Could not make the folder $dir."
  [ -w "$dir" ] || fail "This account cannot write to $dir. Run this again with ENCLAVIS_CONNECT_INSTALL_DIR=\"\$HOME/Applications\"."
  app="$dir/Enclavis Connect.app"

  installed="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist" 2>/dev/null || true)"
  if [ "$installed" = "$version" ]; then
    say "Enclavis Connect $version is already in $dir."
  else
    download_checked
    say "Installing Enclavis Connect $version in $dir"
    mkdir "$work/disk"
    hdiutil attach -nobrowse -noautoopen -readonly -quiet -mountpoint "$work/disk" "$work/$file" </dev/null \
      || fail "Could not open the downloaded disk image. Run this again."
    mounted="$work/disk"
    [ -d "$work/disk/Enclavis Connect.app" ] || fail "The disk image has no Enclavis Connect app. Use the download page instead."
    ditto "$work/disk/Enclavis Connect.app" "$work/Enclavis Connect.app" || fail "Could not copy the app. Check the free disk space, then run this again."
    hdiutil detach -quiet "$work/disk" </dev/null && mounted=""
    if [ -e "$app" ]; then mv "$app" "$work/previous.app" || fail "Could not move the old app aside. Quit Enclavis Connect, then run this again."; fi
    if ! mv "$work/Enclavis Connect.app" "$app"; then
      [ -e "$work/previous.app" ] && mv "$work/previous.app" "$app"
      fail "Could not put the app in $dir. The old app is back in place."
    fi
  fi

  if [ "${ENCLAVIS_CONNECT_NO_OPEN:-}" = 1 ]; then say "Done. Open Enclavis Connect from $dir."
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

  if [ -f "$app" ] && [ "$(sha256 "$app")" = "$expected" ]; then
    say "This Enclavis Connect is already in $dir."
  else
    download_checked
    say "Installing Enclavis Connect in $dir"
    mkdir -p "$dir" || fail "Could not make the folder $dir."
    chmod 755 "$work/$file"
    mv -f "$work/$file" "$app" || fail "Could not put the app in $dir. Quit Enclavis Connect, then run this again."
    menu="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
    mkdir -p "$menu"
    printf '[Desktop Entry]\nType=Application\nName=Enclavis Connect\nExec="%s"\nCategories=Utility;\n' "$app" >"$menu/enclavis-connect.desktop"
  fi

  if [ "${ENCLAVIS_CONNECT_NO_OPEN:-}" = 1 ] || { [ -z "${DISPLAY:-}" ] && [ -z "${WAYLAND_DISPLAY:-}" ]; }; then
    say "Done. Start Enclavis Connect from the app menu, or run: \"$app\""
  else
    say "Done. Opening Enclavis Connect."
    nohup "$app" >/dev/null 2>&1 &
  fi
}

main() {
  command -v curl >/dev/null 2>&1 || fail "This needs curl. Install curl, then run this again."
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
