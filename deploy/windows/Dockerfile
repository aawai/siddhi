FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates libstdc++6 libatomic1 libssl3 zlib1g util-linux \
    && rm -rf /var/lib/apt/lists/* \
    && useradd --create-home --uid 10001 siddhi \
    && install -d -m 0700 -o siddhi -g siddhi /storage/siddhi
ADD siddhi-linux-x64.tar.gz /opt/
WORKDIR /opt/siddhi
RUN install -d -m 0700 -o siddhi -g siddhi reylo/.cache
USER siddhi
RUN ./verify
# Container network namespaces do not share Linux abstract socket locks.
# Hold a volume lock through exec for all commands, including initialization.
ENTRYPOINT ["flock", "--no-fork", "--exclusive", "--nonblock", "--conflict-exit-code", "73", "/storage/siddhi"]
CMD ["./start"]
