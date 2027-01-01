#!/usr/bin/env bash
set -euo pipefail
# Only the lab needs a process sandbox. The installed service does not depend
# on a container, a network, a pre-existing database or system Node.
archive=$1
base=$2
node=$(command -v node)
mkdir -p "$base"
case $OSTYPE in
    linux*)
        # Keep the harness and browser libraries, but not host commands,
        # database tools, service sockets, writable host state or host network.
        args=(--unshare-all --die-with-parent --new-session --ro-bind / /
              --tmpfs /tmp --tmpfs /run --tmpfs /usr/bin --tmpfs /usr/sbin
              --dev /dev --proc /proc --bind "$base" "$base")
        for cmd in sh bash dirname env tar gzip setpriv cat id uname date readlink; do
            args+=(--ro-bind "/usr/bin/$cmd" "/usr/bin/$cmd")
        done
        for dir in /usr/lib/postgresql /usr/local/bin /usr/libexec/docker; do
            if [[ -d $dir ]]; then args+=(--tmpfs "$dir"); fi
        done
        args+=(--ro-bind "$node" /usr/bin/node)
        exec bwrap "${args[@]}" --setenv TMPDIR /tmp --setenv PATH /usr/bin:/bin \
            /usr/bin/node tests/lab/native.ts "$archive" "$base";;
    darwin*)
        # Offline installation test only; never a model-execution boundary.
        export PATH=/usr/bin:/bin:/usr/sbin:/sbin
        exec /usr/bin/sandbox-exec -p '(version 1) (allow default)
            (deny network-outbound (remote ip "*:*"))
            (allow network-outbound (remote ip "localhost:*"))
            (deny file-read* (subpath "/Applications/Docker.app") (subpath "/Applications/Postgres.app") (literal "/var/run/docker.sock"))' \
            "$node" tests/lab/native.ts "$archive" "$base";;
    *) exit 1;;
esac
