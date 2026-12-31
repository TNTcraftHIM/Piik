#!/bin/bash
set -Eeuo pipefail
umask 022

local_port="${PIIK_PORT:-8787}"
if ! [[ "$local_port" =~ ^[0-9]{1,5}$ ]] || (( 10#$local_port < 1 || 10#$local_port > 65535 )); then
  printf 'PIIK_PORT must be a TCP port between 1 and 65535\n' >&2
  exit 2
fi
local_origin="http://127.0.0.1:$local_port"
proxy_service=nginx
old_asset_origin="${PIIK_WEB_ORIGIN:-}"
if [ "${1:-}" = '--demo-caddy' ]; then
  proxy_service=caddy
  old_asset_origin="$local_origin"
  shift
fi

if [ "$#" -ne 1 ]; then
  printf 'usage: PIIK_WEB_ORIGIN=https://share.example.com %s [--demo-caddy] /opt/piik3/uploads/<release>.release.json\n' "$0" >&2
  exit 2
fi

upload_root='/opt/piik3/uploads'
release_root='/opt/piik3/releases'
current='/opt/piik3/current'
lock='/opt/piik3/deploy.lock'
public_origin="${PIIK_WEB_ORIGIN:-}"
descriptor="$(realpath -e -- "$1")"
stage=''
release_owned=0
cutover_phase=staging
old_release=''

test "$(dirname -- "$descriptor")" = "$upload_root"
[[ "$public_origin" =~ ^https://[A-Za-z0-9.-]+(:[0-9]+)?$ ]]

# The descriptor is JSON.stringify(descriptor, null, 2): one field per line.
descriptor_text() {
  sed -n "s|^  \"$1\": \"\([A-Za-z0-9._/-]*\)\",\{0,1\}\$|\1|p" "$descriptor"
}

grep -qx '  "schema": 2,' "$descriptor"
version="$(descriptor_text version)"
revision="$(descriptor_text revision)"
release_id="$(descriptor_text releaseId)"
artifact_name="$(descriptor_text artifact)"
artifact_sha="$(descriptor_text artifactSha256)"
manifest_name="$(descriptor_text manifest)"
manifest_sha="$(descriptor_text manifestSha256)"
file_count="$(sed -n 's|^  "fileCount": \([0-9]\{1,\}\),\{0,1\}$|\1|p' "$descriptor")"
main_asset="$(descriptor_text mainAsset)"

[[ "$revision" =~ ^[0-9a-f]{40}$ ]]
validate_version() {
  local number='0|[1-9][0-9]*'
  local identifier="($number|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)"
  [[ "$version" = development || "$version" =~ ^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-$identifier(\.$identifier)*)?$ ]]
}
validate_version
[[ "$release_id" =~ ^[0-9a-f]{7}$ ]]
test "$release_id" = "${revision:0:7}"
validate_artifact_names() {
  local stem
  case "$(uname -m)" in
    x86_64) stem='piik-server-linux-amd64' ;;
    aarch64|arm64) stem='piik-server-linux-arm64' ;;
    *) printf 'unsupported Server architecture\n' >&2; return 2 ;;
  esac
  test "$artifact_name" = "${stem}.tar.gz" &&
    test "$manifest_name" = "${stem}.manifest.tsv"
}
validate_artifact_names
[[ "$artifact_sha" =~ ^[0-9a-f]{64}$ ]]
[[ "$manifest_sha" =~ ^[0-9a-f]{64}$ ]]
[[ "$file_count" =~ ^[1-9][0-9]*$ ]]
[[ "$main_asset" =~ ^assets/index-[A-Za-z0-9_-]+\.js$ ]]

artifact="${upload_root}/${artifact_name}"
manifest="${upload_root}/${manifest_name}"
release="${release_root}/${release_id}"

cleanup_stage() {
  if [ -z "$stage" ] || [ ! -e "$stage" ]; then
    return 0
  fi
  local resolved parent base
  resolved="$(realpath -m -- "$stage")"
  parent="$(dirname -- "$resolved")"
  base="$(basename -- "$resolved")"
  if [ "$parent" != "$release_root" ] || [[ "$base" != ".${release_id}."* ]]; then
    printf 'refusing to remove unexpected stage: %s\n' "$resolved" >&2
    return 1
  fi
  rm -rf --one-file-system -- "$resolved"
}

cleanup_release() {
  if [ "$release_owned" -ne 1 ] || { [ ! -e "$release" ] && [ ! -L "$release" ]; }; then
    return 0
  fi
  if [ -n "$stage" ] && [ -e "$stage" ]; then
    return 0
  fi
  local resolved parent base active
  resolved="$(realpath -m -- "$release")"
  parent="$(dirname -- "$resolved")"
  base="$(basename -- "$resolved")"
  active="$(readlink -f -- "$current" 2>/dev/null || true)"
  if [ "$parent" != "$release_root" ] || [ "$base" != "$release_id" ] || \
      [ "$active" = "$resolved" ] || [ -L "$release" ] || [ ! -d "$release" ]; then
    printf 'refusing to remove unexpected release: %s\n' "$resolved" >&2
    return 1
  fi
  if ! rm -rf --one-file-system -- "$resolved"; then
    return 1
  fi
  release_owned=0
}

wait_for_health() {
  local body=''
  for _ in $(seq 1 120); do
    body="$(curl -fsS --max-time 2 "$local_origin/healthz" 2>/dev/null || true)"
    if [ "$body" = 'piik-channel' ]; then
      return 0
    fi
    sleep 0.25
  done
  return 1
}

check_channel_writer() {
  # The unauthenticated identity read takes a channel turn before rejecting
  # the request. Go directly to the listener and create no guest or session.
  local reply
  reply="$(curl -q -sS --noproxy '*' --max-time 5 -w '%{http_code}' "$local_origin/channel/identity")" || return 1
  test "$reply" = '{"error":"forbidden"}403'
}

restart_count() {
  local count
  if ! count="$(systemctl show "$1.service" -p NRestarts --value 2>/dev/null)" || ! [[ "$count" =~ ^[0-9]+$ ]]; then
    printf 'restart_count=unavailable unit=%s.service\n' "$1" >&2
    return 1
  fi
  printf '%s' "$count"
}

check_restarts() {
  local count
  count="$(restart_count "$1")" || return 1
  if [ "$count" != "$2" ]; then
    printf 'restart_count=changed unit=%s.service expected=%s actual=%s\n' "$1" "$2" "$count" >&2
    return 1
  fi
}

check_unit_journal() {
  # Journal priority includes manager warnings. Plain Server stderr has no severity marker.
  # Keep arbitrary journal messages out of deployment logs.
  local warning
  if ! warning="$(journalctl -u piik3.service --since "$cutover_since" -p warning --quiet --no-pager \
      -n 1 --output=json --output-fields=PRIORITY 2>/dev/null)"; then
    printf 'unit_journal=unavailable unit=piik3.service\n' >&2
    return 1
  fi
  if [ -n "$warning" ]; then
    printf 'unit_journal=warning unit=piik3.service since=%s\n' "$cutover_since" >&2
    return 1
  fi
}

recover() {
  local code="${1:-$?}" ok=1 link=''
  trap - ERR HUP INT TERM EXIT
  set +e
  if [ "$cutover_phase" = switching ]; then
    systemctl stop piik3.service || ok=0
    if [ "$(readlink -f -- "$current" 2>/dev/null)" != "$old_release" ]; then
      link="${current}.recover-${release_id}-$$"
      if [ -e "$link" ] || [ -L "$link" ]; then
        ok=0
      elif ! ln -s "$old_release" "$link" || ! mv -Tf "$link" "$current"; then
        ok=0
      fi
    fi
    test "$(readlink -f -- "$current" 2>/dev/null)" = "$old_release" || ok=0
    systemctl start piik3.service || ok=0
    wait_for_health || ok=0
  fi
  rm -f -- "${current}.${release_id}-$$" "${current}.recover-${release_id}-$$" || ok=0
  if [ "$ok" -eq 1 ]; then
    cleanup_release || ok=0
  fi
  cleanup_stage || ok=0
  printf 'deployment_failed=%s phase=%s cleanup_ok=%s current=%s active=%s\n' \
    "$code" "$cutover_phase" "$ok" \
    "$(readlink -f -- "$current" 2>/dev/null || true)" \
    "$(systemctl show piik3.service -p ActiveState --value 2>/dev/null || true)" >&2
  if [ "$ok" -ne 1 ]; then
    exit 90
  fi
  exit "$code"
}

trap 'recover $?' ERR
trap 'recover 129' HUP
trap 'recover 130' INT
trap 'recover 143' TERM
trap 'code=$?; if [ "$code" -ne 0 ]; then recover "$code"; fi' EXIT

exec 9>"$lock"
flock -n 9
old_release="$(readlink -f -- "$current")"
test "$(dirname -- "$old_release")" = "$release_root"
test -d "$old_release"
test ! -L "$old_release"
test ! -e "$release"
test -f "$artifact"
test -f "$manifest"
test "$(sha256sum "$artifact" | awk '{print $1}')" = "$artifact_sha"
test "$(sha256sum "$manifest" | awk '{print $1}')" = "$manifest_sha"
for service in piik3 "$proxy_service"; do
  test "$(systemctl show "${service}.service" -p ActiveState --value)" = 'active'
done
test -x "$old_release/piik-server"
old_pid="$(systemctl show piik3.service -p MainPID --value)"
test "$old_pid" -gt 1
test "$(readlink -f "/proc/${old_pid}/exe")" = "$old_release/piik-server"

while IFS= read -r raw_entry; do
  entry="$raw_entry"
  while [[ "$entry" = ./* ]]; do entry="${entry#./}"; done
  entry="${entry%/}"
  if [ -z "$entry" ]; then continue; fi
  case "/$entry/" in
    *'/../'*|*'/./'*|*'//'*) printf 'invalid archive entry: %s\n' "$raw_entry" >&2; exit 41 ;;
  esac
  case "$entry" in
    /*|*\\*) printf 'invalid archive entry: %s\n' "$raw_entry" >&2; exit 41 ;;
    LICENSE|REVISION|THIRD-PARTY-NOTICES.txt|piik-server|web|web/*) ;;
    *) printf 'unexpected archive entry: %s\n' "$raw_entry" >&2; exit 42 ;;
  esac
done < <(tar -tzf "$artifact")

stage="$(mktemp -d "${release_root}/.${release_id}.XXXXXX")"
test "$(dirname -- "$(realpath -m -- "$stage")")" = "$release_root"
chmod 0755 "$stage"
tar --no-same-owner --no-same-permissions -xzf "$artifact" -C "$stage"

validate_manifest_paths() {
  local tab=$'\t' path
  if grep -qEv "^[0-9a-f]{64}${tab}[0-9]+${tab}(LICENSE|REVISION|THIRD-PARTY-NOTICES\.txt|piik-server|web/[A-Za-z0-9_.@/-]+)$" "$manifest"; then
    return 63
  fi
  while IFS="$tab" read -r _ _ path; do
    case "/$path/" in
      *'/../'*|*'/./'*|*'//'*) printf 'invalid manifest path: %s\n' "$path" >&2; return 63 ;;
    esac
  done < "$manifest"
}
tab=$'\t'
if [ -n "$(tail -c 1 "$manifest")" ]; then exit 61; fi
if grep -qEv "^[0-9a-f]{64}${tab}[0-9]+${tab}[^${tab}]*$" "$manifest"; then exit 62; fi
if ! validate_manifest_paths; then exit 63; fi
if [ -n "$(cut -f3 "$manifest" | sort | uniq -d)" ]; then exit 64; fi
if [ "$(wc -l < "$manifest")" -ne "$file_count" ]; then exit 65; fi
if [ -n "$(find "$stage" -type l)" ]; then exit 66; fi
if [ -n "$(find "$stage" -type f -printf '%D:%i\n' | sort | uniq -d)" ]; then exit 67; fi
if [ -n "$(find "$stage" ! -type f ! -type d ! -type l)" ]; then exit 68; fi
if [ "$(find "$stage" -type f | wc -l)" -ne "$file_count" ]; then exit 69; fi
while IFS="$tab" read -r _ size path; do
  test "$(stat -c '%s' "$stage/$path")" = "$size" || exit 70
done < "$manifest"
if ! awk -F'\t' '{ printf "%s  %s\n", $1, $3 }' "$manifest" | (cd "$stage" && sha256sum -c --strict --quiet -); then exit 70; fi
if [ "$(cat "$stage/REVISION")" != "$revision" ]; then exit 71; fi
printf 'artifact_manifest=ok files=%s revision=%s\n' "$file_count" "$revision"

# Set the mode before testing it: an archive packaged on a host without an
# executable bit (Windows) records 0644, and the release owns the bit here.
chmod 0755 "$stage/piik-server"
test -x "$stage/piik-server"
chmod 0644 "$stage/LICENSE" "$stage/REVISION" "$stage/THIRD-PARTY-NOTICES.txt"

test -r "$stage/web/index.html"
test -r "$stage/web/$main_asset"

if [ -n "$(comm -12 <(find "$old_release" -type f -printf '%D:%i\n' | sort -u) <(find "$stage" -type f -printf '%D:%i\n' | sort -u))" ]; then
  exit 80
fi
printf 'release_inode_intersection=0 new_regular_files=%s\n' \
  "$(find "$stage" -type f -printf '%D:%i\n' | sort -u | wc -l)"

# The verified running release may no longer answer HTTP during overload.
old_asset="$(grep -oE 'assets/index-[A-Za-z0-9_-]+\.js' "$old_release/web/index.html" | sed -n 1p)"
test -f "$old_release/web/$old_asset"

release_owned=1
mv -- "$stage" "$release"
stage=''
test -d "$release"
test ! -L "$release"
test "$(stat -c '%U:%G %a' "$release")" = 'root:root 755'

# Compare rules without traffic counters; no operator-specific table name.
firewall_before="$(nft --stateless list ruleset | sha256sum | awk '{print $1}')"
proxy_restarts="$(restart_count "$proxy_service")" || exit 1
cutover_since="$(date '+%Y-%m-%d %H:%M:%S.%6N')"
cutover_start="$(date +%s%3N)"
cutover_phase=switching
systemctl stop piik3.service
stop_state="$(systemctl show piik3.service -p ActiveState --value)"
if [ "$stop_state" = failed ]; then
  test "$(systemctl show piik3.service -p Result --value)" = timeout
  test "$(systemctl show piik3.service -p MainPID --value)" = 0
  test ! -d "/proc/$old_pid"
  printf 'prior_stop=timeout prior_pid_gone=true\n' >&2
  systemctl reset-failed piik3.service
  # Keep the old stop warning in the journal. Check every new unit warning,
  # including those emitted by the service manager before the process starts.
  cutover_since="$(date '+%Y-%m-%d %H:%M:%S.%6N')"
  stop_state="$(systemctl show piik3.service -p ActiveState --value)"
fi
test "$stop_state" = inactive
ln -s "$release" "${current}.${release_id}-$$"
mv -Tf "${current}.${release_id}-$$" "$current"
test "$(readlink -f -- "$current")" = "$release"
# From the start attempt onward the new Server may have written durable state.
cutover_phase=starting
release_owned=0
systemctl start piik3.service
cutover_phase=postflight
wait_for_health
health_ready="$(date +%s%3N)"

test "$(systemctl show piik3.service -p ActiveState --value)" = 'active'
check_restarts piik3 0
check_restarts "$proxy_service" "$proxy_restarts"
test "$(nft --stateless list ruleset | sha256sum | awk '{print $1}')" = "$firewall_before"
test "$(readlink -f -- "$current")" = "$release"
pid="$(systemctl show piik3.service -p MainPID --value)"
test "$pid" -gt 1
test "$(readlink -f "/proc/${pid}/cwd")" = "$release"
test "$(curl -fsS --max-time 5 "$local_origin/healthz")" = 'piik-channel'
if ! check_channel_writer; then
  printf 'channel_writer_check=failed\n' >&2
  exit 1
fi
test "$(curl -fsS --max-time 8 "$public_origin/healthz")" = 'piik-channel'
curl -fsS --max-time 5 "$local_origin/" | grep -Fq "$main_asset"
curl -fsS --max-time 8 "$public_origin/" | grep -Fq "$main_asset"
test "$(curl -sS -o /dev/null -w '%{http_code}' --max-time 8 "$public_origin/$main_asset")" = '200'
if [ "$old_asset" != "$main_asset" ]; then
  test "$(curl -sS -o /dev/null -w '%{http_code}' --max-time 8 "$old_asset_origin/$old_asset")" = '404'
fi
check_unit_journal

asset_sha="$(curl --compressed -fsS --max-time 8 "$public_origin/$main_asset" | sha256sum | awk '{print $1}')"
expected_asset_sha="$(awk -F'\t' -v path="web/$main_asset" '$3 == path { print $1 }' "$manifest")"
if [ "$asset_sha" != "$expected_asset_sha" ]; then
  printf 'asset_mismatch=%s expected_sha=%s actual_sha=%s\n' "$main_asset" "$expected_asset_sha" "$asset_sha" >&2
  exit 1
fi
trap - ERR HUP INT TERM EXIT
printf 'deployment=ok revision=%s release=%s previous=%s artifact_sha=%s manifest_sha=%s asset=%s asset_sha=%s health_ms=%s firewall_sha=%s\n' \
  "$revision" "$release_id" "$old_release" "$artifact_sha" "$manifest_sha" "$main_asset" "$asset_sha" "$((health_ready - cutover_start))" "$firewall_before"
