#!/usr/bin/env bash
# Isolated S3 service and an actual second mounted filesystem, CI only.
set -euo pipefail
umask 077
proof=$1
stage=$(mktemp -d "${TMPDIR:-/tmp}/s13-targets.XXXXXXXX")
volume=
cleanup() {
    if [[ -n "$volume" ]]; then hdiutil detach "$volume"; fi
    rm -rf -- "$stage"
}
trap cleanup EXIT
case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) asset=linux_amd64; digest=d1c8c636b15d227ef60415f4814586cd534b841b1685215a3ea4a6dc40573650 ;;
    Linux-aarch64) asset=linux_arm64; digest=16be737dd610601ee8a36060b802186782f8753cb7ab0a6db6b3d2a97b4d9bf4 ;;
    Darwin-arm64) asset=darwin_arm64; digest=2a767e3e2dcfa0ec3e22048e6d6c6490034934ece0069a4fa590eb7cd20b5074 ;;
    *) exit 1 ;;
esac
if [[ -z "${SIDDHI_LAB_WEED:-}" ]]; then
    curl --fail --location --silent --show-error --proto '=https' --max-time 240 \
        "https://github.com/seaweedfs/seaweedfs/releases/download/4.60/$asset.tar.gz" -o "$stage/weed.tar.gz"
    (cd "$stage" && printf '%s  weed.tar.gz\n' "$digest" | shasum -a 256 -c - && tar -xzf weed.tar.gz)
    export SIDDHI_LAB_WEED="$stage/weed"
fi
if [[ "$asset" == darwin_arm64 ]]; then
    hdiutil create -size 256m -fs APFS -volname SiddhiTrial "$stage/archive.dmg"
    hdiutil attach -nobrowse -owners on -mountpoint "$stage/volume" "$stage/archive.dmg"
    volume="$stage/volume"
    export SIDDHI_LAB_VOLUME="$volume"
else
    export SIDDHI_LAB_VOLUME=/dev/shm
fi
node --import ./scripts/offline.ts --import reylo/register tests/lab/backup-targets.ts "$proof"
