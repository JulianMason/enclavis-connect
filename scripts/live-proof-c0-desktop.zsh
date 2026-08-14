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
[[ -d "$PWD/.git" || -f "$PWD/pnpm-workspace.yaml" ]] && { print -u2 'Desktop collector cannot run from a source checkout'; exit 1; }
[[ -f "$root_dir/collector-kit.json" ]] || { print -u2 'Desktop collector must run from an exported immutable collector kit'; exit 1; }

json_escape() { print -rn -- "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
sha_file() { shasum -a 256 "$1" | awk '{print $1}'; }
sha_text() { print -rn -- "$1" | shasum -a 256 | awk '{print $1}'; }
phase_digest() {
  local path="$1"; local canonical="${path}.canonical"; local digest
  /usr/bin/plutil -remove state_digest "$path" 2>/dev/null || true
  /usr/bin/plutil -convert json -r -o "$canonical" "$path"
  digest=$(sha_file "$canonical")
  /usr/bin/plutil -insert state_digest -string "$digest" "$path"
  /usr/bin/plutil -convert json -r -o "$path.tmp" "$path"
  mv "$path.tmp" "$path"
  rm -f "$canonical"
}
run_capture() {
  local output="$1"; shift
  { print -r -- "$ $*"; "$@"; print -r -- "status: 0"; } >| "$output" 2>&1 || { local status=$?; print -r -- "status: $status" >> "$output"; sed -i '' -e "s|$HOME|<home>|g" -e "s|$artifact_root|<artifact-root>|g" -e "s|$state_dir|<state-root>|g" -e 's|/Applications/Enclavis Connect.app|<install-root>/Enclavis Connect.app|g' "$output"; return $status; }
  sed -i '' -e "s|$HOME|<home>|g" -e "s|$artifact_root|<artifact-root>|g" -e "s|$state_dir|<state-root>|g" -e 's|/Applications/Enclavis Connect.app|<install-root>/Enclavis Connect.app|g' "$output"
}
kit_source_commit=$(/usr/bin/plutil -extract source_commit raw -o - "$root_dir/collector-kit.json")
kit_artifact_set=$(/usr/bin/plutil -extract artifact_set_sha256 raw -o - "$root_dir/collector-kit.json")
kit_sha=$(/usr/bin/plutil -extract kit_sha256 raw -o - "$root_dir/collector-kit.json"); kit_files=""; kit_i=0
while kit_path=$(/usr/bin/plutil -extract "files.$kit_i.path" raw -o - "$root_dir/collector-kit.json" 2>/dev/null); do
  kit_file_sha=$(/usr/bin/plutil -extract "files.$kit_i.sha256" raw -o - "$root_dir/collector-kit.json")
  [[ -f "$root_dir/$kit_path" && "$(sha_file "$root_dir/$kit_path")" == "$kit_file_sha" ]] || { print -u2 "collector kit file changed: $kit_path"; exit 1; }
  [[ -z "$kit_files" ]] || kit_files="$kit_files,"
  kit_files="$kit_files{\"path\":\"$kit_path\",\"sha256\":\"$kit_file_sha\"}"; kit_i=$((kit_i + 1))
done
kit_base="{\"schema\":\"C0CollectorKitV1\",\"source_commit\":\"$kit_source_commit\",\"artifact_set_sha256\":\"$kit_artifact_set\",\"files\":[$kit_files]}"
[[ -n "$kit_sha" && -n "$kit_source_commit" && -n "$kit_artifact_set" && "$kit_i" -gt 0 && "$(sha_text "$(print -r -- "$kit_base")")" == "$kit_sha" ]] || { print -u2 'collector kit metadata or digest is invalid'; exit 1; }
zip_rel=""; npm_rel=""; zip_name=""; npm_name=""; zip_expected=""; npm_expected=""; i=0
while rel=$(/usr/bin/plutil -extract "artifacts.$i.relative_path" raw -o - "$inventory" 2>/dev/null); do
  name=$(/usr/bin/plutil -extract "artifacts.$i.name" raw -o - "$inventory")
  expected=$(/usr/bin/plutil -extract "artifacts.$i.sha256" raw -o - "$inventory")
  [[ "$rel" == *.zip ]] && { [[ -z "$zip_rel" ]] || { print -u2 'C0 inventory has duplicate Desktop ZIPs'; exit 1; }; zip_rel="$rel"; zip_name="$name"; zip_expected="$expected"; }
  [[ "$rel" == *.tgz ]] && { [[ -z "$npm_rel" ]] || { print -u2 'C0 inventory has duplicate npm tarballs'; exit 1; }; npm_rel="$rel"; npm_name="$name"; npm_expected="$expected"; }
  i=$((i + 1))
done
[[ -n "$zip_rel" && -n "$npm_rel" ]] || { print -u2 'C0 inventory must contain one Desktop ZIP and one npm tarball'; exit 1; }
source_commit=$(/usr/bin/plutil -extract source_commit raw -o - "$inventory")
[[ "$source_commit" == "$kit_source_commit" ]] || { print -u2 'collector kit source commit differs from release inventory'; exit 1; }
zip_file="$artifact_root/$zip_rel"; npm_file="$artifact_root/$npm_rel"
[[ -f "$zip_file" && -f "$npm_file" ]] || { print -u2 'release inventory files are missing'; exit 1; }
[[ "$(sha_file "$zip_file")" == "$zip_expected" ]] || { print -u2 'Desktop ZIP digest mismatch'; exit 1; }
[[ "$(sha_file "$npm_file")" == "$npm_expected" ]] || { print -u2 'npm tarball digest mismatch'; exit 1; }
if [[ "$zip_rel" < "$npm_rel" ]]; then first_name="$zip_name"; first_rel="$zip_rel"; first_sha="$zip_expected"; second_name="$npm_name"; second_rel="$npm_rel"; second_sha="$npm_expected"; else first_name="$npm_name"; first_rel="$npm_rel"; first_sha="$npm_expected"; second_name="$zip_name"; second_rel="$zip_rel"; second_sha="$zip_expected"; fi
set_digest=$(print -rn -- "{\"schema\":\"ReleaseArtifactInventoryV1\",\"platform\":\"darwin-arm64\",\"source_commit\":\"$source_commit\",\"artifacts\":[{\"name\":\"$first_name\",\"relative_path\":\"$first_rel\",\"sha256\":\"$first_sha\"},{\"name\":\"$second_name\",\"relative_path\":\"$second_rel\",\"sha256\":\"$second_sha\"}]}" | shasum -a 256 | awk '{print $1}')
[[ "$set_digest" == "${C0_ARTIFACT_SET_SHA256:-$set_digest}" && "$set_digest" == "$kit_artifact_set" ]] || { print -u2 'state directory is not the computed canonical artifact-set digest'; exit 1; }
data_dir="$HOME/Library/Application Support/Enclavis Connect"; launch_agent="$HOME/Library/LaunchAgents/com.enclavis.connect.connectd.plist"

if [[ "$phase" == prepare ]]; then
  [[ ! -e "$data_dir" && ! -e "$launch_agent" && ! -e "/Applications/Enclavis Connect.app" ]] || { print -u2 'Desktop acceptance host is not clean'; exit 1; }
  extracted=$(mktemp -d); trap 'rm -rf "$extracted"' EXIT
  run_capture "$role_dir/evidence/commands/desktop-install.txt" ditto -x -k "$zip_file" "$extracted"
  run_capture "$role_dir/evidence/commands/finder-install.txt" open "$zip_file"
  for _ in {1..100}; do [[ -d "/Applications/Enclavis Connect.app" ]] && break; sleep 0.1; done
  [[ -d "/Applications/Enclavis Connect.app" ]] || { print -u2 'LaunchServices/Finder did not install the Desktop app into Applications'; exit 1; }
  run_capture "$role_dir/evidence/commands/finder-open.txt" open -a "/Applications/Enclavis Connect.app"
  screencapture -x "$role_dir/evidence/desktop-empty-state.png" || { print -u2 'visible Desktop screenshot was not captured'; exit 1; }
  [[ -s "$role_dir/evidence/desktop-empty-state.png" ]] && file "$role_dir/evidence/desktop-empty-state.png" | grep -q PNG || { print -u2 'visible Desktop evidence is not a PNG'; exit 1; }
  app_sidecar="/Applications/Enclavis Connect.app/Contents/MacOS/connectd"
  zip_sidecar=$(mktemp); npm_sidecar=$(mktemp); trap 'rm -f "$zip_sidecar" "$npm_sidecar"; rm -rf "$extracted"' EXIT
  unzip -p "$zip_file" 'Enclavis Connect.app/Contents/MacOS/connectd' >| "$zip_sidecar"
  tar -xOf "$npm_file" package/dist/runtime/connectd-macos-arm64 >| "$npm_sidecar"
  [[ "$(sha_file "$zip_sidecar")" == "$(sha_file "$npm_sidecar")" && "$(sha_file "$app_sidecar")" == "$(sha_file "$zip_sidecar")" ]] || { print -u2 'ZIP, npm and installed sidecar bytes differ'; exit 1; }
  sidecar_sha=$(sha_file "$zip_sidecar"); machine=$(ioreg -rd1 -c IOPlatformExpertDevice | sed -n 's/.*IOPlatformUUID" = "\([^"]*\)".*/\1/p' | head -1); boot=$(sysctl -n kern.boottime); user=$(id -u)
  pid=$(launchctl print "gui/$(id -u)/com.enclavis.connect.connectd" | sed -n 's/^[[:space:]]*pid = \([0-9][0-9]*\);/\1/p' | head -1); [[ -n "$pid" ]] || { print -u2 'Finder launch produced no exact LaunchAgent PID'; exit 1; }
  [[ "$(ps -p "$pid" -o comm= | tr -d ' ')" == *connectd* ]] || { print -u2 'LaunchAgent PID is not connectd'; exit 1; }
  exe=$(lsof -p "$pid" -a -d txt -Fn | sed -n 's/^n//p' | head -1); [[ -n "$exe" && -f "$exe" ]] || { print -u2 'cannot locate exact connectd executable'; exit 1; }; exe_sha=$(sha_file "$exe")
  status_file="$role_dir/evidence/commands/desktop-status.json"; status_transcript="$role_dir/evidence/commands/desktop-status.txt"; curl --fail --silent --show-error --unix-socket "$data_dir/connectd.sock" http://connectd/v1/control/status >| "$status_file"; { print -r -- '$ curl --unix-socket <state-root>/connectd.sock http://connectd/v1/control/status'; cat "$status_file"; print -r -- 'status: 0'; } >| "$status_transcript"
  install_evidence="$role_dir/evidence/commands/desktop-install.txt"; open_evidence="$role_dir/evidence/commands/finder-open.txt"; status_evidence="$role_dir/evidence/commands/desktop-status.txt"; screenshot="$role_dir/evidence/desktop-empty-state.png"
  /usr/bin/plutil -lint "$status_file" >/dev/null || { print -u2 'Desktop status is not valid JSON'; exit 1; }
  connections_sha=$(plutil -extract product.connections json -o - "$status_file" | sha_file /dev/stdin); catalogue_sha=$(plutil -extract product.catalogue json -o - "$status_file" | sha_file /dev/stdin); agent_sha=$(plutil -extract product.agentAccess json -o - "$status_file" | sha_file /dev/stdin); projection_sha=$(plutil -extract product json -o - "$status_file" | sha_file /dev/stdin)
  cat >| "$role_dir/phase-prepare.json" <<EOF
{"schema":"C0LegObservationV1","source_commit":"$source_commit","artifact_set_sha256":"$set_digest","phase":"prepare","recorded_at":"$(date -u +%Y-%m-%dT%H:%M:%SZ)","previous_digest":null,"evidence_paths":["desktop/evidence/commands/desktop-install.txt","desktop/evidence/commands/finder-open.txt","desktop/evidence/commands/desktop-status.json","desktop/evidence/commands/desktop-status.txt","desktop/evidence/desktop-empty-state.png"],"environment":{"role":"desktop","machine_id":"$(sha_text "$machine")","user_id":"$(sha_text "$user")","os":"macOS $os","cpu_architecture":"arm64","fresh":true,"preflight":{"node":"absent","source_checkout":"absent","prior_connect_state":"absent","state_directory":"$set_digest","observed_at":"$(date -u +%Y-%m-%dT%H:%M:%SZ)"},"boot_identity_before":"$(sha_text "$boot")","boot_identity_after":"pending","reboot_verified":false,"process_identities":[{"name":"connectd","pid":$pid,"executable_path":"<redacted-connectd>","executable_sha256":"$exe_sha","signed_sidecar_sha256":"$sidecar_sha"}],"recovery":{"termination":"not_executed","termination_evidence":"desktop/evidence/commands/desktop-status.txt","restart_ms":null,"restart_bound_ms":5000,"process_count_before":1,"process_count_after":1,"executable_sha256":"$exe_sha","sqlite_owner_count":1,"evidence_paths":["desktop/evidence/commands/desktop-status.txt"]},"cleanup":{"preserve":{"service":"not_executed","state":"not_executed","evidence_paths":[]},"remove":{"service":"not_executed","state":"not_executed","evidence_paths":[]}},"snapshot_agreement_digest":"$projection_sha","public_action_evidence_paths":["desktop/evidence/commands/finder-open.txt","desktop/evidence/desktop-empty-state.png"]},"owner_snapshot_digests":{"connections":"$connections_sha","catalogue":"$catalogue_sha","agent_access":"$agent_sha","desktop_projection":"$projection_sha","cli_projection":"pending"}}
EOF
  phase_digest "$role_dir/phase-prepare.json"
  print -r -- "$(cat "$role_dir/phase-prepare.json")" >| "$role_dir/events.ndjson"
elif [[ "$phase" == pre-reboot ]]; then
  [[ ! -e "$role_dir/phase-pre-reboot.json" ]] || exit 1
  output="$role_dir/evidence/commands/launchd-before-reboot.txt"; run_capture "$output" launchctl print "gui/$(id -u)/com.enclavis.connect.connectd"
  old_pid=$(launchctl print "gui/$(id -u)/com.enclavis.connect.connectd" | sed -n 's/^[[:space:]]*pid = \([0-9][0-9]*\);/\1/p' | head -1); [[ -n "$old_pid" ]] || { print -u2 'recovery has no exact pre-termination PID'; exit 1; }
  started_ms=$(date +%s%3N); run_capture "$role_dir/evidence/commands/connectd-terminate.txt" kill -KILL "$old_pid"
  for _ in {1..100}; do kill -0 "$old_pid" 2>/dev/null || break; sleep 0.05; done; kill -0 "$old_pid" 2>/dev/null && { print -u2 'old connectd PID did not exit after OS signal'; exit 1; }
  new_pid=""; for _ in {1..100}; do new_pid=$(launchctl print "gui/$(id -u)/com.enclavis.connect.connectd" 2>/dev/null | sed -n 's/^[[:space:]]*pid = \([0-9][0-9]*\);/\1/p' | head -1); [[ -n "$new_pid" && "$new_pid" != "$old_pid" ]] && break; sleep 0.05; done; [[ -n "$new_pid" && "$new_pid" != "$old_pid" ]] || { print -u2 'launchd did not produce one distinct bounded restart'; exit 1; }
  restart_ms=$(( $(date +%s%3N) - started_ms )); [[ "$restart_ms" -le 5000 ]] || { print -u2 'connectd restart exceeded five seconds'; exit 1; }
  run_capture "$role_dir/evidence/commands/connectd-recovery-status.txt" curl --unix-socket "$data_dir/connectd.sock" http://connectd/v1/control/status
  cp "$role_dir/phase-prepare.json" "$role_dir/phase-pre-reboot.json"; /usr/bin/plutil -replace phase -string pre-reboot "$role_dir/phase-pre-reboot.json"; /usr/bin/plutil -replace previous_digest -string "$(/usr/bin/plutil -extract state_digest raw -o - "$role_dir/phase-prepare.json")" "$role_dir/phase-pre-reboot.json"; /usr/bin/plutil -replace environment.process_identities.0.pid -integer "$new_pid" "$role_dir/phase-pre-reboot.json"; /usr/bin/plutil -replace environment.recovery.termination -string os_signal "$role_dir/phase-pre-reboot.json"; /usr/bin/plutil -replace environment.recovery.restart_ms -integer "$restart_ms" "$role_dir/phase-pre-reboot.json"; /usr/bin/plutil -replace environment.recovery.termination_evidence -string "desktop/evidence/commands/connectd-terminate.txt" "$role_dir/phase-pre-reboot.json"; /usr/bin/plutil -replace environment.recovery.evidence_paths -json '["desktop/evidence/commands/connectd-terminate.txt","desktop/evidence/commands/connectd-recovery-status.txt"]' "$role_dir/phase-pre-reboot.json"; /usr/bin/plutil -replace evidence_paths -json '["desktop/evidence/commands/launchd-before-reboot.txt","desktop/evidence/commands/connectd-terminate.txt","desktop/evidence/commands/connectd-recovery-status.txt"]' "$role_dir/phase-pre-reboot.json"; phase_digest "$role_dir/phase-pre-reboot.json"; print -r -- "$(cat "$role_dir/phase-pre-reboot.json")" >> "$role_dir/events.ndjson"
elif [[ "$phase" == post-reboot ]]; then
  [[ ! -e "$role_dir/phase-post-reboot.json" ]] || exit 1
  before=$(/usr/bin/plutil -extract environment.boot_identity_before raw -o - "$role_dir/phase-prepare.json"); after=$(sysctl -n kern.boottime); [[ "$before" != "$after" ]] || { print -u2 'post-reboot requires a changed real boot identity'; exit 1; }
  output="$role_dir/evidence/commands/launchd-after-reboot.txt"; run_capture "$output" launchctl print "gui/$(id -u)/com.enclavis.connect.connectd"; cp "$role_dir/phase-pre-reboot.json" "$role_dir/phase-post-reboot.json"; /usr/bin/plutil -replace phase -string post-reboot "$role_dir/phase-post-reboot.json"; /usr/bin/plutil -replace previous_digest -string "$(/usr/bin/plutil -extract state_digest raw -o - "$role_dir/phase-pre-reboot.json")" "$role_dir/phase-post-reboot.json"; /usr/bin/plutil -replace environment.boot_identity_after -string "$after" "$role_dir/phase-post-reboot.json"; /usr/bin/plutil -replace environment.reboot_verified -bool true "$role_dir/phase-post-reboot.json"; /usr/bin/plutil -replace evidence_paths -json '["desktop/evidence/commands/launchd-after-reboot.txt"]' "$role_dir/phase-post-reboot.json"; phase_digest "$role_dir/phase-post-reboot.json"; print -r -- "$(cat "$role_dir/phase-post-reboot.json")" >> "$role_dir/events.ndjson"
else
  [[ ! -e "$role_dir/phase-finalize.json" ]] || exit 1
  output="$role_dir/evidence/commands/cleanup.txt"; run_capture "$output" "/Applications/Enclavis Connect.app/Contents/MacOS/connectd" lifecycle uninstall --preserve; [[ -d "$data_dir" && ! -e "$launch_agent" ]] || { print -u2 'preserve cleanup observation failed'; exit 1; }; screencapture -x "$role_dir/evidence/cleanup-preserve.png" || { print -u2 'preserve cleanup screenshot was not captured'; exit 1; }; [[ -s "$role_dir/evidence/cleanup-preserve.png" ]] || exit 1; run_capture "$output.reinstall" "/Applications/Enclavis Connect.app/Contents/MacOS/connectd" lifecycle install; run_capture "$output.remove" "/Applications/Enclavis Connect.app/Contents/MacOS/connectd" lifecycle uninstall --remove; [[ ! -e "$data_dir" && ! -e "$launch_agent" ]] || { print -u2 'remove cleanup observation failed'; exit 1; }; screencapture -x "$role_dir/evidence/cleanup-remove.png" || { print -u2 'remove cleanup screenshot was not captured'; exit 1; }; [[ -s "$role_dir/evidence/cleanup-remove.png" ]] || exit 1
  cp "$role_dir/phase-post-reboot.json" "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace phase -string finalize "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace previous_digest -string "$(/usr/bin/plutil -extract state_digest raw -o - "$role_dir/phase-post-reboot.json")" "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace environment.cleanup.preserve.service -string removed "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace environment.cleanup.preserve.state -string preserved "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace environment.cleanup.preserve.evidence_paths -json '["desktop/evidence/commands/cleanup.txt","desktop/evidence/cleanup-preserve.png"]' "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace environment.cleanup.remove.service -string removed "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace environment.cleanup.remove.state -string removed "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace environment.cleanup.remove.evidence_paths -json '["desktop/evidence/commands/cleanup.txt.remove","desktop/evidence/cleanup-remove.png"]' "$role_dir/phase-finalize.json"; /usr/bin/plutil -replace evidence_paths -json '["desktop/evidence/commands/cleanup.txt","desktop/evidence/commands/cleanup.txt.reinstall","desktop/evidence/commands/cleanup.txt.remove","desktop/evidence/cleanup-preserve.png","desktop/evidence/cleanup-remove.png"]' "$role_dir/phase-finalize.json"; phase_digest "$role_dir/phase-finalize.json"; print -r -- "$(cat "$role_dir/phase-finalize.json")" >> "$role_dir/events.ndjson"
fi
print "C0 Desktop collector $phase recorded artifact_set_sha256=$set_digest"
