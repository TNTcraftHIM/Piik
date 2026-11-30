#!/bin/bash
set -euo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
release_script="$repo_root/deploy/release-server.sh"

# Run the updater's argument parsing before it accesses the deployment filesystem.
for mode in nginx caddy; do
  (
    export PIIK_PUBLIC_ORIGIN=https://release.example
    if [ "$mode" = caddy ]; then
      set -- --demo-caddy /descriptor
      expected_origin=http://127.0.0.1:8787
    else
      set -- /descriptor
      expected_origin=$PIIK_PUBLIC_ORIGIN
    fi
    source <(sed '/^upload_root=/,$d' "$release_script")
    test "$1" = /descriptor
    test "$proxy_service" = "$mode"
    test "$old_asset_origin" = "$expected_origin"
  )
done

extract_function() {
  awk -v name="$1" '
    $0 == name "() {" { capture = 1 }
    capture { print }
    capture && $0 == "}" { exit }
  ' "$release_script"
}

eval "$(extract_function cleanup_stage)"
if grep -q '^cleanup_release() {' "$release_script"; then
  eval "$(extract_function cleanup_release)"
fi
eval "$(extract_function wait_for_health)"
eval "$(extract_function recover)"
eval "$(extract_function validate_artifact_names)"

# Reject the other architecture before any deployment state is touched.
(
  release_id='abcdef0'
  uname() { printf '%s\n' "$architecture"; }
  for architecture in x86_64 aarch64 arm64; do
    for suffix in '' '-linux-arm64'; do
      artifact_name="piik-${release_id}${suffix}-runtime.tar.gz"
      manifest_name="piik-${release_id}${suffix}.manifest.tsv"
      if { [ "$architecture" = x86_64 ] && [ -z "$suffix" ]; } ||
          { [ "$architecture" != x86_64 ] && [ -n "$suffix" ]; }; then
        validate_artifact_names
      elif validate_artifact_names; then
        printf 'accepted the wrong Server architecture\n' >&2; exit 1
      fi
    done
  done
  architecture='riscv64'
  if validate_artifact_names; then exit 1; fi
)

test_root="$(mktemp -d)"
trap 'command rm -rf -- "$test_root"' EXIT
# macOS temporary paths may contain symlinks; compare physical paths below.
test_root="$(cd -- "$test_root" && pwd -P)"
release_root="$test_root/releases"
current="$test_root/current"
release_id='abcdef0'
old_release="$release_root/old"
release="$release_root/$release_id"
stage=''
mkdir -p "$old_release"

systemctl_start_fails=0
rm_release_fails=0
systemctl() {
  if [ "${1:-}" = 'start' ] && [ "$systemctl_start_fails" -eq 1 ]; then
    return 1
  fi
  if [ "${1:-}" = 'show' ]; then
    printf 'active\n'
  fi
  return 0
}
wait_for_health() { return 0; }

rm() {
  local path="${!#}"
  if [ "$rm_release_fails" -eq 1 ] && [ "$path" = "$release" ]; then
    return 1
  fi
  # The fixture owns only temporary files, with no nested mounts. Keep the
  # production GNU safety flag in release-server.sh, not in the host's rm.
  local arg
  local args=()
  for arg in "$@"; do
    if [ "$arg" != '--one-file-system' ]; then args+=("$arg"); fi
  done
  command rm "${args[@]}"
}

realpath() {
  # Recovery resolves existing directories here; BSD realpath has no -m.
  (cd -- "${!#}" && pwd -P)
}

readlink() {
  local path="${!#}"
  if [ "$path" = "$current" ] && [ -f "$current" ]; then
    cat "$current"
    return "$?"
  fi
  command readlink "$@"
}

ln() {
  if [ "${1:-}" = '-s' ]; then
    printf '%s\n' "$2" > "$3"
    return "$?"
  fi
  command ln "$@"
}

mv() {
  if [ "${1:-}" = '-Tf' ]; then
    command mv -f -- "$2" "$3"
    return "$?"
  fi
  command mv "$@"
}

set_current() {
  printf '%s\n' "$1" > "$current"
}

reset_release() {
  rm -rf -- "$release"
  rm -rf -- "$current"
  mkdir -p "$release"
  set_current "$old_release"
  stage=''
  cutover_started=0
  systemctl_start_fails=0
}

run_recover() {
  local expected="$1" code
  set +e
  (trap 'recover $?' EXIT; exit 37) >/dev/null 2>&1
  code=$?
  set -e
  test "$code" -eq "$expected"
}

reset_release
release_owned=1
ln -s "$release" "${current}.${release_id}-$$"
run_recover 37
test ! -e "$release"
test ! -e "${current}.${release_id}-$$"

reset_release
release_owned=0
run_recover 37
test -d "$release"

reset_release
release_owned=1
rm_release_fails=1
run_recover 90
test -d "$release"
rm_release_fails=0

reset_release
release_owned=1
cutover_started=1
set_current "$release"
run_recover 37
test "$(readlink -f -- "$current")" = "$old_release"
test ! -e "$release"

reset_release
release_owned=1
cutover_started=1
systemctl_start_fails=1
set_current "$release"
run_recover 90
test -d "$release"

reset_release
release_owned=0
stage="$old_release"
run_recover 90
test -d "$stage"


# The runtime manifest inventories the archive. The verified binary owns the
# embedded Web bytes, so a same-named response from the proxy must match it.
manifest="$test_root/runtime.manifest.tsv"
main_asset='assets/index-test.js'
public_origin='https://release.example'
revision='abcdef0123456789abcdef0123456789abcdef01'
artifact_sha='test-archive'
manifest_sha='test-manifest'
health_ready=200
cutover_start=100
firewall_before='test-firewall'
cutover_since='test-time'
printf 'only package files are inventoried\n' > "$manifest"

curl() {
  case "$*" in
    *"http://127.0.0.1:8787/$main_asset") printf 'verified embedded script\n' ;;
    *"$public_origin/$main_asset") printf '%s\n' "$public_asset" ;;
    *) return 22 ;;
  esac
}

journalctl() { return 0; }

run_asset_postflight() {
  local code=0 log="$test_root/postflight.log"
  set +e
  (
    set -Eeuo pipefail
    source <(sed -n '/^trap .*recover/,/^$/p' "$release_script")
    source <(sed -n '/^test -z.*journalctl/,$p' "$release_script")
  ) > "$log" 2>&1
  code=$?
  set -e
  cat "$log"
  return "$code"
}

reset_release
release_owned=1
cutover_started=1
set_current "$release"
public_asset='verified embedded script'
run_asset_postflight
test "$(readlink -f -- "$current")" = "$release"
test -d "$release"

reset_release
release_owned=1
cutover_started=1
set_current "$release"
public_asset='stale public script with the same name'
set +e
(run_asset_postflight)
postflight_status=$?
set -e
test "$postflight_status" -eq 1
test "$(readlink -f -- "$current")" = "$old_release"
test ! -e "$release"
printf 'Embedded Web postflight success and rollback verified\n'
