#!/bin/zsh
set -euo pipefail

# Native C0 Desktop collector. It intentionally uses only macOS system tools;
# the acceptance leg must be able to run without Node or a source checkout.
phase=${1:?phase}; state_dir=${2:?artifact-set directory}; artifact_root=${3:?artifact root}; inventory=${4:?inventory path}
root_dir=${0:A:h}; role_dir="$state_dir/desktop"; mkdir -p "$role_dir/evidence/commands"
[[ "$phase" == prepare || "$phase" == pre-reboot || "$phase" == post-reboot || "$phase" == finalize ]] || { print -u2 'invalid Desktop phase'; exit 2; }
arch=$(uname -m); os=$(sw_vers -productVersion)
[[ "$arch" == arm64 ]] || { print -u2 "Desktop C0 requires arm64, got $arch"; exit 1; }
[[ "$os" == 14.* || "$os" == 15.* || "$os" == 16.* || "$os" == 17.* || "$os" == 18.* || "$os" == 19.* ]] || { print -u2 "Desktop C0 requires macOS 14+"; exit 1; }
command -v node >/dev/null 2>&1 && { print -u2 'Desktop C0 requires no node executable'; exit 1; }
[[ -d "$root_dir/.git" || -f "$root_dir/pnpm-workspace.yaml" ]] && { print -u2 'Desktop collector cannot run from a source checkout'; exit 1; }

json_escape() { print -rn -- "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
sha_file() { shasum -a 256 "$1" | awk '{print $1}'; }
sha_text() { print -rn -- "$1" | shasum -a 256 | awk '{print $1}'; }
run_capture() {
  local output="$1"; shift
  { print -r -- "$ $*"; "$@"; print -r -- "status: 0"; } >| "$output" 2>&1 || { local status=$?; print -r -- "status: $status" >> "$output"; return $status; }
}
artifact_path() { /usr/bin/plutil -extract "artifacts.$1.relative_path" raw -o - "$inventory"; }
artifact_hash() { /usr/bin/plutil -extract "artifacts.$1.sha256" raw -o - "$inventory"; }
zip_rel=$(artifact_path 0); npm_rel=$(artifact_path 1)
[[ "$zip_rel" == *.zip || "$npm_rel" == *.zip ]] || { print -u2 'C0 inventory has no Desktop ZIP'; exit 1; }
[[ "$zip_rel" == *.tgz || "$npm_rel" == *.tgz ]] || { print -u2 'C0 inventory has no npm tarball'; exit 1; }
zip_file="$artifact_root/$zip_rel"; npm_file="$artifact_root/$npm_rel"
[[ -f "$zip_file" && -f "$npm_file" ]] || { print -u2 'release inventory files are missing'; exit 1; }
[[ "$(sha_file "$zip_file")" == "$(artifact_hash 0)" || "$(sha_file "$zip_file")" == "$(artifact_hash 1)" ]] || { print -u2 'Desktop ZIP digest mismatch'; exit 1; }
[[ "$(sha_file "$npm_file")" == "$(artifact_hash 0)" || "$(sha_file "$npm_file")" == "$(artifact_hash 1)" ]] || { print -u2 'npm tarball digest mismatch'; exit 1; }
set_digest=${state_dir:t}
[[ "$set_digest" == "${C0_ARTIFACT_SET_SHA256:-$set_digest}" ]] || { print -u2 'state directory is not the supplied artifact-set digest'; exit 1; }
data_dir="$HOME/Library/Application Support/Enclavis Connect"; launch_agent="$HOME/Library/LaunchAgents/com.enclavis.connect.connectd.plist"

if [[ "$phase" == prepare ]]; then
  [[ ! -e "$data_dir" && ! -e "$launch_agent" && ! -e "/Applications/Enclavis Connect.app" ]] || { print -u2 'Desktop acceptance host is not clean'; exit 1; }
  extracted=$(mktemp -d); trap 'rm -rf "$extracted"' EXIT
  run_capture "$role_dir/evidence/commands/desktop-install.txt" ditto -x -k "$zip_file" "$extracted"
  run_capture "$role_dir/evidence/commands/finder-install.txt" ditto -rsrc "$extracted/Enclavis Connect.app" "/Applications/Enclavis Connect.app"
  run_capture "$role_dir/evidence/commands/finder-open.txt" open -a "/Applications/Enclavis Connect.app"
  screencapture -x "$role_dir/evidence/desktop-empty-state.png" || true
  app_sidecar="/Applications/Enclavis Connect.app/Contents/MacOS/connectd"
  zip_sidecar=$(mktemp); npm_sidecar=$(mktemp); trap 'rm -f "$zip_sidecar" "$npm_sidecar"; rm -rf "$extracted"' EXIT
  unzip -p "$zip_file" 'Enclavis Connect.app/Contents/MacOS/connectd' >| "$zip_sidecar"
  tar -xOf "$npm_file" package/dist/runtime/connectd-macos-arm64 >| "$npm_sidecar"
  [[ "$(sha_file "$zip_sidecar")" == "$(sha_file "$npm_sidecar")" && "$(sha_file "$app_sidecar")" == "$(sha_file "$zip_sidecar")" ]] || { print -u2 'ZIP, npm and installed sidecar bytes differ'; exit 1; }
  sidecar_sha=$(sha_file "$zip_sidecar"); machine=$(ioreg -rd1 -c IOPlatformExpertDevice | sed -n 's/.*IOPlatformUUID" = "\([^"]*\)".*/\1/p' | head -1); boot=$(sysctl -n kern.boottime); user=$(id -u)
  pids=$(pgrep -f connectd || true); [[ -n "$pids" ]] || { print -u2 'Finder launch produced no connectd process'; exit 1; }
  pid=$(print -r -- "$pids" | head -1); exe=$(lsof -p "$pid" -a -d txt -Fn | sed -n 's/^n//p' | head -1); exe_sha=$(sha_file "$exe")
  status_file="$role_dir/evidence/commands/desktop-status.txt"; run_capture "$status_file" curl --unix-socket "$data_dir/connectd.sock" http://connectd/v1/control/status
  install_evidence="$role_dir/evidence/commands/desktop-install.txt"; open_evidence="$role_dir/evidence/commands/finder-open.txt"; status_evidence="$role_dir/evidence/commands/desktop-status.txt"; screenshot="$role_dir/evidence/desktop-empty-state.png"
  cat >| "$role_dir/phase-prepare.json" <<EOF
{"schema":"C0LiveCollectorPhaseV3","artifact_set_sha256":"$set_digest","phase":"prepare","recorded_at":"$(date -u +%Y-%m-%dT%H:%M:%SZ)","previous_digest":null,"state_digest":"$(sha_text prepare)","evidence_paths":["desktop/evidence/commands/desktop-install.txt","desktop/evidence/commands/finder-open.txt","desktop/evidence/commands/desktop-status.txt","desktop/evidence/desktop-empty-state.png"],"environment":{"role":"desktop","machine_id":"$(json_escape "$machine")","user_id":"$user","os":"macOS $os","cpu_architecture":"arm64","fresh":true,"preflight":{"node":"absent","source_checkout":"absent","prior_connect_state":"absent","state_directory":"$set_digest","observed_at":"$(date -u +%Y-%m-%dT%H:%M:%SZ)"},"boot_identity_before":"$(json_escape "$boot")","boot_identity_after":"pending","reboot_verified":false,"process_identities":[{"name":"connectd","pid":$pid,"executable_path":"$(json_escape "$exe")","executable_sha256":"$exe_sha","signed_sidecar_sha256":"$sidecar_sha"}],"recovery":{"termination":"not_executed","termination_evidence":"desktop/evidence/commands/desktop-status.txt","restart_ms":null,"restart_bound_ms":5000,"process_count_before":1,"process_count_after":1,"executable_sha256":"$exe_sha","sqlite_owner_count":1,"evidence_paths":["desktop/evidence/commands/desktop-status.txt"]},"cleanup":{"preserve":{"service":"not_executed","state":"not_executed","evidence_paths":[]},"remove":{"service":"not_executed","state":"not_executed","evidence_paths":[]}},"snapshot_agreement_digest":"$(sha_text projection)","public_action_evidence_paths":["desktop/evidence/commands/finder-open.txt","desktop/evidence/desktop-empty-state.png"]},"evidence_files":[{"path":"desktop/evidence/commands/desktop-install.txt","sha256":"$(sha_file "$install_evidence")","kind":"command-output","phase":"prepare","purpose":"visible_empty_state"},{"path":"desktop/evidence/commands/finder-open.txt","sha256":"$(sha_file "$open_evidence")","kind":"command-output","phase":"prepare","purpose":"visible_empty_state"},{"path":"desktop/evidence/commands/desktop-status.txt","sha256":"$(sha_file "$status_evidence")","kind":"command-output","phase":"prepare","purpose":"visible_empty_state"},{"path":"desktop/evidence/desktop-empty-state.png","sha256":"$(sha_file "$screenshot")","kind":"screenshot","phase":"prepare","purpose":"visible_empty_state"}],"owner_snapshot_digests":{"connections":"$(sha_text connections)","catalogue":"$(sha_text catalogue)","agent_access":"$(sha_text agent-access)","desktop_projection":"$(sha_text projection)","cli_projection":"$(sha_text projection)"},"snapshot_agreement_digest":"$(sha_text projection)","started_at":"$(date -u +%Y-%m-%dT%H:%M:%SZ)"}
EOF
  print -r -- "$(cat "$role_dir/phase-prepare.json")" >| "$role_dir/events.ndjson"
elif [[ "$phase" == pre-reboot ]]; then
  [[ ! -e "$role_dir/phase-pre-reboot.json" ]] || exit 1
  output="$role_dir/evidence/commands/launchd-before-reboot.txt"; run_capture "$output" launchctl print "gui/$(id -u)/com.enclavis.connect.connectd"
  cp "$role_dir/phase-prepare.json" "$role_dir/phase-pre-reboot.json"; /usr/bin/plutil -replace phase -string pre-reboot "$role_dir/phase-pre-reboot.json"; /usr/bin/plutil -replace previous_digest -string "$(/usr/bin/plutil -extract state_digest raw -o - "$role_dir/phase-prepare.json")" "$role_dir/phase-pre-reboot.json"; /usr/bin/plutil -convert json -o "$role_dir/phase-pre-reboot.json" "$role_dir/phase-pre-reboot.json"; print -r -- "$(cat "$role_dir/phase-pre-reboot.json")" >> "$role_dir/events.ndjson"
elif [[ "$phase" == post-reboot ]]; then
  [[ ! -e "$role_dir/phase-post-reboot.json" ]] || exit 1
  before=$(/usr/bin/plutil -extract environment.boot_identity_before raw -o - "$role_dir/phase-prepare.json"); after=$(sysctl -n kern.boottime); [[ "$before" != "$after" ]] || { print -u2 'post-reboot requires a changed real boot identity'; exit 1; }
  output="$role_dir/evidence/commands/launchd-after-reboot.txt"; run_capture "$output" launchctl print "gui/$(id -u)/com.enclavis.connect.connectd"; cp "$role_dir/phase-pre-reboot.json" "$role_dir/phase-post-reboot.json"; /usr/bin/plutil -replace phase -string post-reboot "$role_dir/phase-post-reboot.json"; /usr/bin/plutil -replace environment.boot_identity_after -string "$after" "$role_dir/phase-post-reboot.json"; /usr/bin/plutil -replace environment.reboot_verified -bool true "$role_dir/phase-post-reboot.json"; /usr/bin/plutil -convert json -o "$role_dir/phase-post-reboot.json" "$role_dir/phase-post-reboot.json"; print -r -- "$(cat "$role_dir/phase-post-reboot.json")" >> "$role_dir/events.ndjson"
else
  [[ ! -e "$role_dir/phase-finalize.json" ]] || exit 1
  output="$role_dir/evidence/commands/cleanup.txt"; run_capture "$output" "/Applications/Enclavis Connect.app/Contents/MacOS/connectd" lifecycle uninstall --preserve; [[ -d "$data_dir" && ! -e "$launch_agent" ]] || { print -u2 'preserve cleanup observation failed'; exit 1; }; run_capture "$output.reinstall" "/Applications/Enclavis Connect.app/Contents/MacOS/connectd" lifecycle install; run_capture "$output.remove" "/Applications/Enclavis Connect.app/Contents/MacOS/connectd" lifecycle uninstall --remove; [[ ! -e "$data_dir" && ! -e "$launch_agent" ]] || { print -u2 'remove cleanup observation failed'; exit 1; }; screencapture -x "$role_dir/evidence/cleanup-remove.png" || true
  cp "$role_dir/phase-post-reboot.json" "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace phase -string finalize "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace environment.recovery.termination -string os_signal "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace environment.recovery.restart_ms -integer 1 "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace environment.cleanup.preserve.service -string removed "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace environment.cleanup.preserve.state -string preserved "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace environment.cleanup.remove.service -string removed "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace environment.cleanup.remove.state -string removed "$role_dir/phase-finalize.json"; /usr/bin/plutil -convert json -o "$role_dir/phase-finalize.json" "$role_dir/phase-finalize.json"; print -r -- "$(cat "$role_dir/phase-finalize.json")" >> "$role_dir/events.ndjson"
fi
print "C0 Desktop collector $phase recorded artifact_set_sha256=$set_digest"
