#!/bin/bash
set -euo pipefail

# Only the fixed network setup runs privileged, outside the checkout. Pass the
# runner's Node binary as data: setup-node need not install it in /usr/bin.
[[ $OSTYPE == linux* && $UID != 0 && $UID == "$EUID" ]]
if (( $# == 0 )); then
    root=$(pwd -P)
    node=$(type -P node)
    [[ $node == /* ]]
    gid=$(/usr/bin/id -g)
    [[ $gid != 0 ]]
    parent=$(/usr/bin/readlink /proc/self/ns/net)
    cd /
    exec /usr/bin/sudo -n /usr/bin/unshare --net -- /bin/sh -eu -c '
        PATH=/usr/sbin:/usr/bin
        export PATH
        current=$(readlink /proc/self/ns/net)
        test "$current" != "$3"
        ip link set lo up
        ip addr add 11.245.192.11/32 dev lo
        ip addr add 10.84.7.2/32 dev lo
        exec /usr/bin/setpriv --reuid "$1" --regid "$2" --clear-groups \
            --bounding-set=-all --inh-caps=-all --ambient-caps=-all --no-new-privs \
            /usr/bin/env -i PATH="$PATH" /bin/bash --noprofile --norc \
            "$4/scripts/model-lab.sh" inside "$1" "$2" "$3" "$5"
    ' model-lab "$UID" "$gid" "$parent" "$root" "$node"
fi

[[ $# == 5 && $1 == inside && $UID == "$2" && $(id -g) == "$3" ]]
[[ $(readlink /proc/self/ns/net) != "$4" ]]
cd "$(dirname "$0")/.."
umask 077
tmp=$(mktemp -d /tmp/model-lab.XXXXXXXXXX)
trap 'rm -rf -- "$tmp"' EXIT

# Both leaves chain to the same temporary authority. Only their SANs differ.
issue() {
    openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc \
        -subj /CN=model-lab -addext "subjectAltName=$2" \
        -keyout "$tmp/$1.key" -out "$tmp/$1.csr"
    openssl x509 -req -in "$tmp/$1.csr" -CA "$tmp/ca.crt" -CAkey "$tmp/ca.key" \
        -copy_extensions copy -days 1 -out "$tmp/$1.crt"
}
{
    openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -noenc \
        -subj /CN=model-lab-ca -addext basicConstraints=critical,CA:TRUE \
        -days 1 -keyout "$tmp/ca.key" -out "$tmp/ca.crt"
    issue valid IP:11.245.192.11,IP:10.84.7.2,IP:127.0.0.1
    issue invalid IP:127.0.0.2
} >/dev/null 2>&1
NODE_EXTRA_CA_CERTS="$tmp/ca.crt" "$5" tests/lab/model-origins.ts "$tmp" "$4" "$2" "$3"
