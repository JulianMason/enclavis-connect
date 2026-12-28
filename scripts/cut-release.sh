#!/bin/bash
# Turns the newest draft that the Release workflow made into a release the owner signed.
#
#   scripts/cut-release.sh [--dry-run] [draft tag]
#
# Run it on the owner's Mac with Apple silicon, in a clean enclavis-connect folder at the draft's
# commit. It checks everything first, downloads the draft, builds and signs the Mac app and its
# update, puts them and the C5 CLI and SDK tarballs in the draft in place of the draft's own,
# signs SHA256SUMS, proves that scripts/install.sh accepts the result, and uploads. It never
# publishes. --dry-run does all of it except the upload.
#
# It never prints a password. The release key has no passphrase. With the two password variables
# below set, nothing asks for a password; without them, security and tauri ask in their own prompts.
#
# ENCLAVIS_UPDATER_MANIFEST_URL  https address of latest.json (required, see docs/release/ci.md)
# ENCLAVIS_UPDATER_ENDPOINT      https address of the arm64 DMG (default: beside latest.json)
# ENCLAVIS_RELEASE_KEYS          key folder (default: ~/Library/Application Support/Enclavis Release)
# ENCLAVIS_SIGNING_KEYCHAIN      default: release-signing.keychain-db in the key folder
# ENCLAVIS_SIGNING_KEYCHAIN_PASSWORD  unlocks that keychain with no prompt; set it empty for a keychain
#                                with no password. Unset, security asks. The owner's own publish
#                                wrapper reads it from the login Keychain. Only the build step gets it,
#                                and it hands it to the keychain unlock alone.
# TAURI_SIGNING_PRIVATE_KEY_PASSWORD  the update key password; set it empty for a key with none
# ENCLAVIS_SIGNING_IDENTITY      the identity name, when the keychain holds more than one
# ENCLAVIS_UPDATER_PRIVATE_KEY   default: updater.key in the key folder, with updater.key.pub
# ENCLAVIS_INSTALL_SIGNING_KEY   default: install-signing.key in the key folder, with its .pub
# ENCLAVIS_RELEASE_REPO          default: JulianMason/enclavis-connect
# ENCLAVIS_RELEASE_WORK          work folder (default: ~/.cache/enclavis-work/release)
set -euo pipefail

say() { printf '%s\n' "$*"; }
stop() { printf 'Stopped. %s\n' "$*" >&2; exit 1; }

dry_run=0
tag=""
for arg in "$@"; do
  case "$arg" in
    --dry-run) dry_run=1 ;;
    -h|--help) sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) stop "$arg is not an option. Use --dry-run and an optional draft tag." ;;
    *) tag="$arg" ;;
  esac
done

root="$(git rev-parse --show-toplevel 2>/dev/null)" || stop "Run this inside the enclavis-connect folder."
[ -f "$root/scripts/release-preview-macos.mjs" ] || stop "Run this inside the enclavis-connect folder."
cd "$root"

repo="${ENCLAVIS_RELEASE_REPO:-JulianMason/enclavis-connect}"
keys="${ENCLAVIS_RELEASE_KEYS:-$HOME/Library/Application Support/Enclavis Release}"
keychain="${ENCLAVIS_SIGNING_KEYCHAIN:-$keys/release-signing.keychain-db}"
updater_key="${ENCLAVIS_UPDATER_PRIVATE_KEY:-$keys/updater.key}"
install_key="${ENCLAVIS_INSTALL_SIGNING_KEY:-$keys/install-signing.key}"
manifest_url="${ENCLAVIS_UPDATER_MANIFEST_URL:-}"
keychain_password_set="${ENCLAVIS_SIGNING_KEYCHAIN_PASSWORD+set}"
keychain_password="${ENCLAVIS_SIGNING_KEYCHAIN_PASSWORD:-}"
unset ENCLAVIS_SIGNING_KEYCHAIN_PASSWORD
namespace="connect-release@enclavis.io"
host_of() { printf '%s' "$1" | sed -E 's#^https://([^/?#]+).*#\1#'; }

# 1. Checks. Each one stops with one sentence and changes nothing.
for tool in git gh node pnpm ssh-keygen shasum security codesign hdiutil curl cmp; do
  command -v "$tool" >/dev/null 2>&1 || stop "This needs $tool. Install it, then run this again."
done
[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || stop "Run this on a Mac with Apple silicon. The signed build is for arm64."
[ "$(node --version)" = v24.19.0 ] || stop "This needs Node 24.19.0, and node --version says $(node --version)."
version="$(node -p 'require("./packages/connect/package.json").version')"
dmg="Enclavis-Connect-$version-macos-arm64.dmg"
# The same DMG under a name that never changes, so .../releases/latest/download/<this name> always works.
stable_dmg="Enclavis-Connect-macos-arm64.dmg"
tarballs=("enclavis-connect-$version.tgz" "enclavis-connect-sdk-$version.tgz")

case "$manifest_url" in
  "") stop "Set ENCLAVIS_UPDATER_MANIFEST_URL to the https address where latest.json will live. docs/release/ci.md says why it cannot be a GitHub release address." ;;
  https://github.com/*|https://*.githubusercontent.com/*) stop "GitHub answers a release download with a redirect, and Connect never follows one, so ENCLAVIS_UPDATER_MANIFEST_URL must be on a server that answers latest.json directly." ;;
  https://*) ;;
  *) stop "ENCLAVIS_UPDATER_MANIFEST_URL must start with https://." ;;
esac
endpoint="${ENCLAVIS_UPDATER_ENDPOINT:-${manifest_url%/*}/$dmg}"
case "$endpoint" in https://*) ;; *) stop "ENCLAVIS_UPDATER_ENDPOINT must start with https://." ;; esac
[ "$(host_of "$endpoint")" = "$(host_of "$manifest_url")" ] || stop "Connect downloads an update only from the host of latest.json, so ENCLAVIS_UPDATER_ENDPOINT must be on $(host_of "$manifest_url")."

for file in "$keychain" "$updater_key" "$updater_key.pub" "$install_key" "$install_key.pub"; do
  [ -f "$file" ] || stop "The key file $file is missing. Put it there, or point the matching ENCLAVIS_ variable at it."
done
embedded="$(sed -n 's/^RELEASE_KEY="\(.*\)"$/\1/p' scripts/install.sh)"
[ -n "$embedded" ] || stop "scripts/install.sh has no RELEASE_KEY, so this commit cannot check a release signature."
[ "$(cut -d ' ' -f 1,2 "$install_key.pub")" = "$embedded" ] || stop "The release key $install_key.pub is not RELEASE_KEY in scripts/install.sh, so every install would refuse this release."

[ -z "$(git status --porcelain)" ] || stop "This folder has changes. Commit or remove them, then run this again."
gh auth status --hostname github.com >/dev/null 2>&1 || stop "gh is not signed in. Run gh auth login, then run this again."

drafts="$(gh api "repos/$repo/releases?per_page=100" --jq '.[] | select(.draft) | "\(.tag_name) \(.target_commitish)"')"
if [ -z "$tag" ]; then tag="$(printf '%s\n' "$drafts" | sed -n '1s/ .*//p')"; fi
[ -n "$tag" ] || stop "$repo has no draft release. Make one with: gh workflow run release.yml --repo $repo --ref main"
commit="$(printf '%s\n' "$drafts" | awk -v tag="$tag" '$1 == tag { print $2; exit }')"
[ -n "$commit" ] || stop "$tag is not a draft release in $repo. Run this with no tag to use the newest draft."
printf '%s' "$commit" | grep -Eq '^[0-9a-f]{40}$' || stop "The draft $tag names $commit, not a commit."
short="${commit:0:9}"

for workflow in ci.yml linux.yml windows.yml; do
  passed="$(gh run list --repo "$repo" --workflow "$workflow" --commit "$commit" --json conclusion --jq '[.[] | select(.conclusion == "success")] | length')"
  [ "$passed" -gt 0 ] || stop "$workflow has not passed for $short. Cut a release only from a commit where ci.yml, linux.yml and windows.yml all passed."
done
[ "$(git rev-parse HEAD)" = "$commit" ] || stop "This folder is at $(git rev-parse --short=9 HEAD), and the draft is from $short. Run git checkout $commit, then run this again."
git fetch --quiet origin main || stop "Could not fetch main from origin. Check the internet connection, then run this again."
git merge-base --is-ancestor "$commit" origin/main || stop "$short is not on main. Cut the draft from main."
say "Checks passed: $tag, from $short on main."

# 2. Download the draft into a fresh folder and check it against its own SHA256SUMS.
work="${ENCLAVIS_RELEASE_WORK:-$HOME/.cache/enclavis-work/release}/$tag/$(date +%Y%m%d-%H%M%S)"
files="$work/files"
mkdir -p "$files"
say "Downloading $tag into $files"
gh release download "$tag" --repo "$repo" --dir "$files"
(cd "$files" && shasum -a 256 -c --quiet SHA256SUMS) || stop "The draft's files do not match its SHA256SUMS. Run this again, and if it fails again, cut a new draft."
[ -f "$files/$dmg" ] || stop "The draft has no $dmg."
old_sha="$(shasum -a 256 "$files/$dmg" | cut -d ' ' -f 1)"
require_checksum() {
  local name="$1" sum
  [ -f "$files/$name" ] && [ ! -L "$files/$name" ] || stop "The draft needs a regular $name."
  sum="$(cd "$files" && shasum -a 256 "$name")"
  [ "$(grep -Fxc "$sum" "$files/SHA256SUMS")" = 1 ] || stop "SHA256SUMS must cover $name exactly once."
}
for name in "${tarballs[@]}"; do require_checksum "$name"; done
for file in "$files"/*.tgz; do
  case "${file##*/}" in
    "${tarballs[0]}"|"${tarballs[1]}"|enclavis-connect-headless-*.tgz) ;;
    *) stop "Unexpected npm tarball in the draft: ${file##*/}" ;;
  esac
done

# 3. Build and sign the Mac app and its update through the production path.
say "Building the signed Mac app. This takes about 15 minutes."
say "With ENCLAVIS_SIGNING_KEYCHAIN_PASSWORD and TAURI_SIGNING_PRIVATE_KEY_PASSWORD set, it asks for no password. Without them, near the end security asks for the signing keychain password and tauri for the update key password, each prompt naming its key first."
pnpm install --frozen-lockfile
pnpm run sources:fetch
public_key="$(cat "$updater_key.pub")"
(
  if [ "$keychain_password_set" = set ]; then export ENCLAVIS_SIGNING_KEYCHAIN_PASSWORD="$keychain_password"; fi
  ENCLAVIS_SIGNING_KEYCHAIN="$keychain" ENCLAVIS_UPDATER_PRIVATE_KEY="$updater_key" \
    ENCLAVIS_UPDATER_PUBLIC_KEY="$public_key" ENCLAVIS_UPDATER_ENDPOINT="$endpoint" \
    ENCLAVIS_UPDATER_MANIFEST_URL="$manifest_url" pnpm run release:c5
)
ENCLAVIS_UPDATER_PUBLIC_KEY="$public_key" ENCLAVIS_UPDATER_ENDPOINT="$endpoint" ENCLAVIS_UPDATER_MANIFEST_URL="$manifest_url" pnpm run validate:c5

# 4. Put the signed DMG, its update signature, latest.json and the C5 CLI and SDK tarballs in the
# release. The C5 CLI tarball carries the release-signed connectd that validate:c5 bound into
# release-provenance.json, so it replaces the draft's preview tarball.
cp "artifacts/$dmg" "artifacts/$dmg.sig" artifacts/latest.json "${tarballs[@]/#/artifacts/}" "$files/"
cp "artifacts/$dmg" "$files/$stable_dmg"
new_sha="$(shasum -a 256 "$files/$dmg" | cut -d ' ' -f 1)"
cask=homebrew-cask-enclavis-connect.rb
[ "$(grep -c "$old_sha" "$files/$cask")" = 1 ] || stop "$cask does not name the draft's arm64 DMG once."
sed -i '' "s/$old_sha/$new_sha/" "$files/$cask"

# 5. Recompute SHA256SUMS over the final files, sign it and check the signature with the key in scripts/install.sh.
{ sed 's/^[0-9a-f]* [ *]//' "$files/SHA256SUMS"; printf '%s\n' "$dmg.sig" latest.json "$stable_dmg"; } | sort -u >"$work/names"
(cd "$files" && while read -r name; do shasum -a 256 "$name"; done <"$work/names" >"$work/SHA256SUMS")
mv "$work/SHA256SUMS" "$files/SHA256SUMS"
(cd "$files" && shasum -a 256 -c --quiet SHA256SUMS) || stop "The new SHA256SUMS does not match the files."
# Sign only the validated C5 build, never a preview file in its place.
for name in "${tarballs[@]}" "$dmg" "$dmg.sig" latest.json; do
  require_checksum "$name"
  cmp -s "artifacts/$name" "$files/$name" || stop "$name differs from the validated C5 release."
done
require_checksum "$stable_dmg"
cmp -s "artifacts/$dmg" "$files/$stable_dmg" || stop "$stable_dmg differs from the validated C5 release."
rm -f "$files/SHA256SUMS.sig"
say "Signing SHA256SUMS with the release key $install_key. It has no passphrase, so nothing asks."
ssh-keygen -Y sign -q -f "$install_key" -n "$namespace" "$files/SHA256SUMS"
printf 'enclavis-connect namespaces="%s" %s\n' "$namespace" "$embedded" >"$work/allowed_signers"
ssh-keygen -Y verify -f "$work/allowed_signers" -I enclavis-connect -n "$namespace" \
  -s "$files/SHA256SUMS.sig" <"$files/SHA256SUMS" || stop "SHA256SUMS.sig does not verify with the key in scripts/install.sh."

# 6. Run the real installer against the final files on 127.0.0.1, with a scratch home and app folder.
check="$(mktemp -d "$work/install-check.XXXXXX")"
server=""
cleanup() { if [ -n "$server" ]; then { kill "$server"; wait "$server"; } 2>/dev/null || true; fi; rm -rf "$check"; }
trap cleanup EXIT
node -e '
  const http = require("node:http"), fs = require("node:fs"), path = require("node:path");
  const dir = process.argv[1];
  const server = http.createServer((request, response) => {
    const name = decodeURIComponent(new URL(request.url, "http://127.0.0.1").pathname.slice(1));
    const file = path.join(dir, name);
    if (name.includes("/") || !fs.existsSync(file)) { response.writeHead(404); response.end(); return; }
    response.writeHead(200, { "content-length": fs.statSync(file).size });
    fs.createReadStream(file).pipe(response);
  });
  server.listen(0, "127.0.0.1", () => console.log(server.address().port));
' "$files" >"$check/port" &
server=$!
for _ in $(seq 50); do [ -s "$check/port" ] && break; sleep 0.2; done
[ -s "$check/port" ] || stop "The local file server for the install check did not start."
mkdir "$check/home" "$check/tmp"
HOME="$check/home" TMPDIR="$check/tmp" ENCLAVIS_CONNECT_RELEASE_BASE="http://127.0.0.1:$(cat "$check/port")" \
  ENCLAVIS_CONNECT_INSTALL_DIR="$check/Applications" ENCLAVIS_CONNECT_NO_OPEN=1 sh scripts/install.sh \
  || stop "scripts/install.sh refused the final files. Nothing was uploaded."
requirement="$(node -p 'require("./artifacts/c5-release-inventory.json").designated_requirement')"
codesign --verify --deep --strict --test-requirement="=$requirement" "$check/Applications/Enclavis Connect.app" \
  || stop "The installed app is not signed by the release identity."
say "The installer accepted the release, and the installed app carries the release signature."

# 7. Upload, then read the uploaded files back.
uploads=("$dmg" "$stable_dmg" "$dmg.sig" latest.json "${tarballs[@]}" "$cask" SHA256SUMS SHA256SUMS.sig)
if [ "$dry_run" = 1 ]; then
  say "Dry run: nothing was uploaded."
else
  (cd "$files" && gh release upload "$tag" --repo "$repo" --clobber "${uploads[@]}")
  gh release edit "$tag" --repo "$repo" --title "Enclavis Connect $version" \
    --notes "Enclavis Connect $version from $commit. The Mac app for Apple silicon is signed by the release identity and updates itself. The Intel Mac app is the CI build: it installs the same way and cannot update itself. SHA256SUMS is signed with the release key in scripts/install.sh."
  mkdir "$work/uploaded"
  for name in "${uploads[@]}"; do
    gh release download "$tag" --repo "$repo" --dir "$work/uploaded" --pattern "$name"
    cmp -s "$files/$name" "$work/uploaded/$name" || stop "The uploaded $name differs from the local one. Run this again."
  done
  say "Uploaded, and read back the same bytes."
fi

say ""
say "The release files in $files:"
(cd "$files" && while read -r name; do printf '%12s  %s\n' "$(stat -f %z "$name")" "$name"; done < <(ls))
say ""
say "To publish, run:"
say "  gh release edit $tag --repo $repo --draft=false --latest"
say ""
say "Still to do after that:"
say "  Put latest.json and $dmg at ${endpoint%/*}/. Connect reads them there, and it follows no redirect."
say "  Publish the npm packages with npm publish for each .tgz in $files."
say "  Copy $cask and homebrew-formula-enclavis-connect-headless.rb into the Homebrew tap."
say "  Intel Macs get the CI build. It installs the same way, but it cannot update itself."
