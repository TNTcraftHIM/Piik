#!/bin/sh
# Install an already extracted official Piik 2.x Linux Server release.
set -eu

fail() { printf '%s\n' "$*" >&2; exit 1; }

[ "$#" -eq 2 ] || fail "Usage: $0 EXTRACTED_SERVER_DIR PIIK_ENV_FILE"
[ "$(id -u)" -eq 0 ] || fail "Run this installer as root."
[ -d /run/systemd/system ] || fail "A running systemd system manager is required."
release=$(realpath -e -- "$1")
config=$(realpath -e -- "$2")
unit=$(dirname -- "$(realpath -e -- "$0")")/piik.service.example
[ -f "$config" ] && [ -f "$unit" ] || fail "Missing configuration or adjacent piik.service.example."
for file in piik-server REVISION LICENSE THIRD-PARTY-NOTICES.txt; do
    [ -f "$release/$file" ] || fail "Missing $release/$file"
done
[ -x "$release/piik-server" ] || fail "Extract the Linux Server archive with its executable permission."
revision=$(cat "$release/REVISION")
printf '%s\n' "$revision" | grep -Eq '^[0-9a-f]{40}$' || fail "Invalid release REVISION."
version_dir=/opt/piik/releases/$(printf '%.7s' "$revision")
if [ -e /opt/piik/current ] || [ -L /opt/piik/current ] || systemctl cat piik.service >/dev/null 2>&1; then
    fail "Piik is already installed. Use the service management guide to update it."
fi
if [ -e /etc/piik/piik.env ] && ! cmp -s "$config" /etc/piik/piik.env; then
    fail "Existing configuration differs. Pass /etc/piik/piik.env to retain it."
fi

if ! id piik >/dev/null 2>&1; then
    useradd --system --user-group --home-dir /var/lib/piik --no-create-home --shell /usr/sbin/nologin piik
fi
[ "$(id -gn piik)" = piik ] || fail "The piik service account needs primary group piik."
install -d -m 0755 /opt/piik/releases
install -d -m 0700 /etc/piik
if [ ! -e /etc/piik/piik.env ]; then
    install -m 0600 "$config" /etc/piik/piik.env
fi

# Stage the release before publishing the directory expected by the existing unit.
[ ! -e "$version_dir" ] || fail "Release directory already exists: $version_dir"
stage=$(mktemp -d /opt/piik/releases/.install-XXXXXXXX)
trap 'rm -f -- "$stage/piik-server" "$stage/REVISION" "$stage/LICENSE" "$stage/THIRD-PARTY-NOTICES.txt"; rmdir -- "$stage" 2>/dev/null || :' EXIT
install -m 0755 "$release/piik-server" "$stage/piik-server"
install -m 0644 "$release/REVISION" "$release/LICENSE" "$release/THIRD-PARTY-NOTICES.txt" "$stage/"
chmod 0755 "$stage"
mv -T -- "$stage" "$version_dir"
trap - EXIT
ln -s -- "$version_dir" /opt/piik/current
install -m 0644 "$unit" /etc/systemd/system/piik.service
systemctl daemon-reload
systemctl enable --now piik.service
systemctl --no-pager status piik.service
