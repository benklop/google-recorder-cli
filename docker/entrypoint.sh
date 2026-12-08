#!/bin/sh
# Tiny wrapper so the container can be used exactly like the CLI:
#   docker run --rm -v grc-config:/config ghcr.io/<you>/google-recorder-cli list
set -eu

config_dir="${GOOGLE_RECORDER_CONFIG_DIR:-/config}"
mkdir -p "$config_dir" 2>/dev/null || true

if [ ! -w "$config_dir" ]; then
  echo "google-recorder: $config_dir is not writable by uid $(id -u)." >&2
  echo "Fix the ownership of the mounted volume (chown 1000:1000) or run with --user." >&2
  echo "Rootless Podman: use --userns=keep-id, or 'podman unshare chown -R 1000:1000' it." >&2
  exit 1
fi

exec node /app/dist/cli.js "$@"
