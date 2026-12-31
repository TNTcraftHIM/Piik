#!/bin/bash
set -euo pipefail

repo_root="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"
release_script="$repo_root/deploy/release-server.sh"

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
eval "$(extract_function check_channel_writer)"
eval "$(extract_function recover)"
eval "$(extract_function restart_count)"
eval "$(extract_function check_restarts)"
eval "$(extract_function check_unit_journal)"
eval "$(extract_function validate_version)"
eval "$(extract_function validate_artifact_names)"
eval "$(extract_function validate_manifest_paths)"

# The Demo and readiness probes follow the same local Server port.
for port in '' 18787; do
  (
    export PIIK_PORT="$port"
    set -- --demo-caddy fixture
    source <(sed -n '/^local_port=/,/^if \[ "\$#" -ne 1 \]; then$/p' "$release_script" | sed '$d')
    expected_origin="http://127.0.0.1:${port:-8787}"
    test "$proxy_service" = caddy
    test "$old_asset_origin" = "$expected_origin"
    curl() {
      [ "${!#}" = "$expected_origin/healthz" ] || return 1
      printf 'piik-channel'
    }
    sleep() { :; }
    wait_for_health
    curl() {
      [ "${!#}" = "$expected_origin/channel/identity" ] || return 1
      case "$result" in
        denied) printf '{"error":"forbidden"}403' ;;
        unexpected) printf '{"error":"forbidden"}200' ;;
        wrong_body) printf 'Forbidden403' ;;
        timeout) return 28 ;;
      esac
    }
    result=denied
    check_channel_writer
    for result in unexpected wrong_body timeout; do
      if check_channel_writer; then
        printf 'accepted a failed channel writer check: %s\n' "$result" >&2
        exit 1
      fi
    done
  )
done

# Reject the other architecture before any deployment state is touched.
(
  uname() { printf '%s\n' "$architecture"; }
  for architecture in x86_64 aarch64 arm64; do
    for target in linux-amd64 linux-arm64; do
      artifact_name="piik-server-${target}.tar.gz"
      manifest_name="piik-server-${target}.manifest.tsv"
      if { [ "$architecture" = x86_64 ] && [ "$target" = linux-amd64 ]; } ||
          { [ "$architecture" != x86_64 ] && [ "$target" = linux-arm64 ]; }; then
        validate_artifact_names
      elif validate_artifact_names; then
        printf 'accepted the wrong Server architecture\n' >&2; exit 1
      fi
    done
  done
  architecture='riscv64'
  if validate_artifact_names; then exit 1; fi
)

# Accept development, stable and semver prerelease tags; reject malformed versions.
(
  for version in development v3.0.0 v3.0.0-rc.0 v3.0.0-rc.1 v3.0.0-beta.4 v3.0.0-alpha-1.2; do
    if ! validate_version; then
      printf 'rejected valid version: %s\n' "$version" >&2; exit 1
    fi
  done
  for version in '' 3.0.0 v03.0.0 v3.0.0- v3.0.0-.rc1 v3.0.0-rc.1. v3.0.0-rc..1 v3.0.0-rc.01 v3.0.0-rc.1+build; do
    if validate_version; then
      printf 'accepted invalid version: %s\n' "$version" >&2; exit 1
    fi
  done
)

# Allow VitePress local-search chunks containing '@', while still rejecting traversal and invalid paths.
(
  manifest_root="$(mktemp -d)"
  trap 'command rm -rf -- "$manifest_root"' EXIT
  manifest="$manifest_root/manifest.tsv"
  digest='0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
  {
    printf '%s\t10\tLICENSE\n' "$digest"
    printf '%s\t41\tREVISION\n' "$digest"
    printf '%s\t100\tTHIRD-PARTY-NOTICES.txt\n' "$digest"
    printf '%s\t2048\tpiik-server\n' "$digest"
    printf '%s\t512\tweb/index.html\n' "$digest"
    printf '%s\t1024\tweb/docs/assets/chunks/@localSearchIndexroot.abc123.js\n' "$digest"
    printf '%s\t512\tweb/docs/assets/chunks/@localSearchIndexzh.abc123.js.br\n' "$digest"
  } > "$manifest"
  validate_manifest_paths
  for bad_path in \
    'web/../escape.js' \
    'web/docs/../../escape.js' \
    'web/./index.html' \
    'web/assets//index.js' \
    'web/assets/' \
    'web/..' \
    'web/.' \
    'web/' \
    'web/bad name.js' \
    'web/bad;cmd.js' \
    'other/file.txt' \
    '/etc/passwd'; do
    printf '%s\t10\t%s\n' "$digest" "$bad_path" > "$manifest"
    set +e
    validate_manifest_paths 2>/dev/null
    code=$?
    set -e
    if [ "$code" -ne 63 ]; then
      printf 'expected exit 63 for invalid manifest path %s, got %s\n' "$bad_path" "$code" >&2
      exit 1
    fi
  done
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
(
  mkdir -p "$old_release/web/assets"
  printf '<script src="/assets/index-old.js"></script>' > "$old_release/web/index.html"
  touch "$old_release/web/assets/index-old.js"
  curl() { return 28; }
  source <(sed -n '/^old_asset=/,/^test -f .*old_asset/p' "$release_script")
  test "$old_asset" = assets/index-old.js
)

# An old automatic restart is harmless. After the explicit start, Piik must
# have zero restarts and the proxy must still have its pre-switch count.
(
  proxy_service=nginx
  piik_count=2 proxy_count=3 state=active
  systemctl() {
    case "$4" in
      ActiveState) echo "$state" ;;
      NRestarts) if [ "$2" = piik3.service ]; then echo "$piik_count"; else echo "$proxy_count"; fi ;;
      *) return 1 ;;
    esac
  }
  source <(sed -n '/^for service in piik3 /,/^done$/p; /^proxy_restarts=/p' "$release_script")
  test "$proxy_restarts" = 3
  set +e
  (set -e; state=inactive; source <(sed -n '/^for service in piik3 /,/^done$/p' "$release_script"))
  code=$?
  set -e
  test "$code" -ne 0
  piik_count=0
  postflight_counts() {
    source <(sed -n '/^check_restarts /p' "$release_script")
  }
  postflight_counts
  for failure in server proxy invalid; do
    piik_count=0 proxy_count=3
    case "$failure" in
      server) piik_count=1 ;;
      proxy) proxy_count=4 ;;
      invalid) proxy_count=private-fixture ;;
    esac
    set +e
    (set -e; postflight_counts) 2>"$test_root/restarts"
    code=$?
    set -e
    test "$code" -ne 0
    case "$failure" in
      server) grep -q 'changed unit=piik3.service' "$test_root/restarts" ;;
      proxy) grep -q 'changed unit=nginx.service' "$test_root/restarts" ;;
      invalid) grep -q 'unavailable unit=nginx.service' "$test_root/restarts" ;;
    esac
    if grep -q private-fixture "$test_root/restarts"; then exit 1; fi
  done
)

for mode in clean timeout alive tracked failed stop_error warning journal_error; do
  if [ "$mode" = alive ] && [ ! -d "/proc/$$" ]; then continue; fi
  set +e
  (
    set -e
    old_pid=999999999
    state=failed
    cutover_since=before
    case "$mode" in
      clean) state=inactive ;;
      alive) old_pid=$$ ;;
    esac
    systemctl() {
      case "$1" in
        stop) test "$mode" != stop_error ;;
        reset-failed) state=inactive ;;
        show)
          case "$4" in
            ActiveState) echo "$state" ;;
            Result) if [ "$mode" = failed ]; then echo signal; else echo timeout; fi ;;
            MainPID) if [ "$mode" = tracked ]; then echo 42; else echo 0; fi ;;
          esac ;;
      esac
    }
    journalctl() {
      case " $* " in *" --quiet "*) ;; *) echo "-- No entries --" ;; esac
      if [ "$mode" = warning ]; then echo 'new unit warning private-fixture'; fi
      if [ "$mode" = journal_error ]; then echo private-fixture >&2; fi
      test "$mode" != journal_error
    }
    source <(sed -n '/^systemctl stop piik3.service$/,/^test .*stop_state.*inactive$/p' "$release_script")
    source <(sed -n '/^check_unit_journal$/p' "$release_script")
  ) 2>"$test_root/stop-log"
  code=$?
  set -e
  case "$mode" in
    clean)
      test "$code" -eq 0
      test ! -s "$test_root/stop-log" ;;
    timeout)
      test "$code" -eq 0
      grep -q 'prior_stop=timeout' "$test_root/stop-log" ;;
    warning|journal_error)
      test "$code" -ne 0
      if grep -q private-fixture "$test_root/stop-log"; then exit 1; fi
      if [ "$mode" = warning ]; then
        grep -q 'unit_journal=warning unit=piik3.service since=' "$test_root/stop-log"
      else
        grep -q 'unit_journal=unavailable unit=piik3.service' "$test_root/stop-log"
      fi ;;
    *) test "$code" -ne 0 ;;
  esac
done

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
  cutover_phase=staging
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
cutover_phase=switching
set_current "$release"
run_recover 37
test "$(readlink -f -- "$current")" = "$old_release"
test ! -e "$release"

reset_release
release_owned=1
cutover_phase=switching
systemctl_start_fails=1
set_current "$release"
run_recover 90
test -d "$release"

# A start attempt may write durable data even when systemctl reports failure.
for failure in start writer digest; do
  reset_release
  set_current "$release"
  cutover_phase=switching
  release_owned=1
  : > "$test_root/starts"
  set +e
  (
    set -e
    trap 'code=$?; if [ "$code" -ne 0 ]; then recover "$code"; fi' EXIT
    systemctl() {
      if [ "$1" = start ]; then
        readlink -f -- "$current" >> "$test_root/starts"
        printf '%s\n' "$(readlink -f -- "$current")" > "$test_root/room-data"
        test "$failure" != start
      fi
    }
    source <(sed -n '/^test "$(readlink -f -- "$current")" = "$release"$/,/^wait_for_health$/p' "$release_script" | sed '/^wait_for_health$/q')
    local_origin=http://127.0.0.1:8787
    curl() {
      if [ "$failure" = writer ]; then return 28; fi
      printf '{"error":"forbidden"}403'
    }
    source <(sed -n '/^if ! check_channel_writer; then$/,/^fi$/p' "$release_script")
    main_asset='assets/index-test.js'
    public_origin=http://fixture.invalid
    manifest="$test_root/manifest"
    printf '%064d\t5\tweb/%s\n' 0 "$main_asset" > "$manifest"
    curl() { printf 'wrong'; }
    if ! command -v sha256sum >/dev/null; then sha256sum() { shasum -a 256; }; fi
    source <(sed -n '/^asset_sha="$(curl /,/^fi$/p' "$release_script")
  ) > "$test_root/result" 2>&1
  code=$?
  set -e
  test "$code" -eq 1
  test "$(cat "$test_root/starts")" = "$release"
  test "$(cat "$test_root/room-data")" = "$release"
  test "$(readlink -f -- "$current")" = "$release"
  test -d "$release"
  if [ "$failure" = writer ]; then
    grep -Fq "channel_writer_check=failed" "$test_root/result"
  elif [ "$failure" = digest ]; then
    grep -Fq "asset_mismatch=assets/index-test.js" "$test_root/result"
  fi
done

reset_release
release_owned=0
stage="$old_release"
run_recover 90
test -d "$stage"
