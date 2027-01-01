#!/bin/bash
set -euo pipefail
umask 077
if [[ ${1:-} == inside ]]; then
    # Already the unprivileged runner, in the server namespace and cgroup.
    [[ $UID != 0 && $UID == "$EUID" ]]
    node=(node --import ./scripts/offline.ts --import reylo/register)
    "${node[@]}" scripts/scale/preflight.ts
    api=0 files=0
    "${node[@]}" scripts/scale/run.ts "$S19_OUTPUT/api" || api=$?
    "${node[@]}" scripts/private-node/sample.ts "$S19_OUTPUT/transfers.jsonl" || files=$?
    printf '{"mode":"%s","apiExit":%d,"transferExit":%d}\n' "$S19_MODE" "$api" "$files" > "$S19_OUTPUT/status.json"
    (( api == 0 && files == 0 ))
    exit
fi
[[ $# == 0 && $UID != 0 && $UID == "$EUID" && $GITHUB_ACTIONS == true && $S19_HOSTED == github-hosted ]]
[[ $S19_MODE == formal || $S19_MODE == smoke ]]
[[ $S19_SHA =~ ^[0-9a-f]{40}$ && $RUNNER_OS == Linux && $RUNNER_ARCH == X64 ]]
root=$(pwd -P)
node=$(type -P node)
gid=$(id -g)
[[ $node == /* && $gid != 0 ]]
out=$RUNNER_TEMP/s19-results
mkdir -m 700 "$out"
printf '{"mode":"%s","sha":"%s","runner":"ubuntu-26.04"}\n' "$S19_MODE" "$S19_SHA" > "$out/request.json"
scratch=$(mktemp -d /var/tmp/s19.XXXXXXXX)
name=${scratch##*/}
server=$name-server
client=$name-client
cd /
cleanup() {
    sudo -n /usr/bin/systemctl stop "$client.service" "$server.service" 2>/dev/null || :
    sudo -n /usr/sbin/ip netns del "$client" || :
    sudo -n /usr/sbin/ip netns del "$server" || :
    rm -rf -- "$scratch"
}
trap cleanup EXIT
ip=(sudo -n /usr/sbin/ip)
"${ip[@]}" netns add "$server"
"${ip[@]}" netns add "$client"
"${ip[@]}" -n "$server" link add s19s type veth peer name s19c netns "$client"
"${ip[@]}" -n "$server" link set lo up
"${ip[@]}" -n "$client" link set lo up
"${ip[@]}" -n "$server" addr add 10.19.0.1/30 dev s19s
"${ip[@]}" -n "$client" addr add 10.19.0.2/30 dev s19c
"${ip[@]}" -n "$server" link set s19s up
"${ip[@]}" -n "$client" link set s19c up
"${ip[@]}" netns exec "$client" /usr/bin/env LC_ALL=C /usr/bin/ping -3 -n -i 0.1 -W 1 -c 20 10.19.0.1 > "$out/rtt.txt" || :
# systemd joins the namespace before dropping to the runner. No sudo, host
# environment, writable cgroup delegation or network capabilities in either job.
launch=(sudo -n /usr/bin/systemd-run --quiet --collect --wait --pipe --service-type=exec
    --uid="$UID" --gid="$gid" --working-directory="$root" -p UMask=0077
    -p NoNewPrivileges=yes -p CapabilityBoundingSet= -p RuntimeMaxSec=4500)
env=(/usr/bin/env -i "PATH=${node%/*}:/usr/bin:/bin" "TMPDIR=$scratch" "S19_OUTPUT=$out"
    "S19_MODE=$S19_MODE" "S19_SHA=$S19_SHA" "S19_HOSTED=$S19_HOSTED" "S19_VISIBILITY=$S19_VISIBILITY"
    "S19_IMAGE=${ImageOS:-}" "S19_IMAGE_VERSION=${ImageVersion:-}")
"${launch[@]}" --unit="$client" -p "NetworkNamespacePath=/run/netns/$client" \
    "${env[@]}" "$node" --import ./scripts/offline.ts --import reylo/register scripts/scale/remote.ts </dev/null &
for ((i=0;i<300;i++)); do
    [[ ! -S $scratch/client.sock ]] || break
    sleep 0.1
done
[[ -S $scratch/client.sock ]]
"${launch[@]}" --unit="$server" -p "NetworkNamespacePath=/run/netns/$server" \
    -p MemoryMax=8589934592 -p MemorySwapMax=0 -p CPUQuota=400% \
    "${env[@]}" /bin/bash scripts/scale/ci.sh inside
