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
        bwrap "${args[@]}" --setenv TMPDIR /tmp --setenv PATH /usr/bin:/bin \
            /usr/bin/node tests/lab/native.ts "$archive" "$base"
        # Same-device bind mounts cannot be renamed, even when st_dev is identical.
        data="$base/offline data"
        for mounted in "$data/pgdata" "$data/pgdata/base"; do
            if refusal=$(bwrap "${args[@]}" --bind "$mounted" "$mounted" \
                --setenv TMPDIR /tmp --setenv PATH /usr/bin:/bin --setenv SIDDHI_DATA "$data" \
                "$base/installed copy/siddhi/update" 2>&1); then
                echo 'unexpected switch with a mounted data directory' >&2
                exit 1
            fi
            [[ $refusal == *'"cause":"UNSUPPORTED_STORAGE_LAYOUT"'* || $refusal == *'"code":"UNSUPPORTED_STORAGE_LAYOUT"'* ]]
            [[ ! -e $data/.siddhi-switch.json && -d $data/pgdata && -w $mounted ]]
        done
        # A leftover staging ticket must not authorize deletion through a mount.
        stage=$("$node" --input-type=module -e '
            import { readMarker } from "./src/database/storage.ts";
            import { reserveStage, stageDirectory } from "./src/database/stages.ts";
            const root=process.argv[1];
            console.log(stageDirectory(root,await reserveStage(root,(await readMarker(root)).installationId)));
        ' "$data")
        mkdir -m 700 "$stage/nested" "$base/witness"
        printf 'untouched' > "$base/witness/keep"
        if refusal=$(bwrap "${args[@]}" --bind "$base/witness" "$stage/nested" \
            --setenv TMPDIR /tmp --setenv PATH /usr/bin:/bin --setenv SIDDHI_DATA "$data" \
            "$base/installed copy/siddhi/update" 2>&1); then
            echo 'unexpected cleanup through nested mount' >&2
            exit 1
        fi
        [[ $refusal == *'"code":"UNSUPPORTED_STORAGE_LAYOUT"'* && $(<"$base/witness/keep") == untouched && -f $stage/owner ]]
        printf '%s\n' '{"sameDeviceBind":"refused before switch","nestedBind":"refused before switch","mountedCleanup":"refused without deleting witness"}' > "$base/proof/layout.json";;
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
