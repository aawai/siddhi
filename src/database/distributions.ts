export type PgMajor = 18 | 19;

// theseus-rs/postgresql-binaries: SHA-256 of the tarball and its separate SPDX file.
const releases = {
    19: {
        version: "19.0.0",
        "x86_64-unknown-linux-gnu": [
            "ec7044fb9e2f1126383a869e463c8028d403d161c6a4a88501f43ca64112b623",
            "8d7ae17262a8137ee1d9df33ebab98852b96d117aca23dae907cf37be0e4db94",
        ],
        "aarch64-unknown-linux-gnu": [
            "256ae47d0e9e0e6e22586643e10ed554b54d5679b6f401ef63d09a0fbc3368d2",
            "e53e58b181723226d55fb77d863f799b5afad480260ff34c4da4711d08fcdd30",
        ],
        "aarch64-apple-darwin": [
            "3165a453906bb345f54e189f65db828a76d60e7696191afd26fca6dc73ba51a4",
            "a5b78a58f643993119619f7d1d62387aba25cb8803a2f45a6ba71d0b283b89dd",
        ],
    },
    18: {
        version: "18.7.0",
        "x86_64-unknown-linux-gnu": [
            "53ca01952cb581145e4fb16b6b3b675da345a82879f350707b9f65863a0642f4",
            "93de12275a6894ac47dc329750df7abadb391b12b0988638bf52e6a7a2461624",
        ],
        "aarch64-unknown-linux-gnu": [
            "6fcf45163aa044fe58597885b0e27c4b1614c53ad088d4d0ebbbfdf5df510eaf",
            "42f3af22e659216f7a25f6b50480b432d4a462f1c8a5f1e4c22e7d857d1bee8f",
        ],
        "aarch64-apple-darwin": [
            "86456c0ed99d2466524eaa074db6580cf7d748b91042e252c83eaca9a9d216e7",
            "402a7fdf534372faf1e3553c5a3451a166c895b3105f9e3a8b377fbb5bfaaa9d",
        ],
    },
} as const;

export type PgTarget = Exclude<keyof (typeof releases)[19], "version">;

export function pgTarget(
    platform: string,
    arch: string,
    glibc?: string,
): PgTarget {
    if (platform === "darwin" && arch === "arm64")
        return "aarch64-apple-darwin";
    if (platform === "linux" && (arch === "arm64" || arch === "x64")) {
        const parts = /^(\d+)\.(\d+)(?:\.\d+)?$/.exec(glibc ?? "");
        if (!parts || +parts[1] < 2 || (+parts[1] === 2 && +parts[2] < 36))
            throw new Error("PostgreSQL 需要 glibc 2.36 或更高版本。");
        return arch === "arm64"
            ? "aarch64-unknown-linux-gnu"
            : "x86_64-unknown-linux-gnu";
    }
    throw new Error(
        "PostgreSQL 仅支持 Linux x86_64、Linux arm64 和 macOS arm64。",
    );
}

export function pgDistribution(target: PgTarget, pgMajor: PgMajor = 19) {
    if (pgMajor !== 19 && pgMajor !== 18)
        throw new Error("PostgreSQL 主版本不受支持。");
    const release = releases[pgMajor];
    const [archiveHash, manifestHash] = release[target];
    const distribution = `postgresql-${release.version}-${target}`;
    return {
        pgMajor,
        version: release.version,
        distribution,
        manifestName: `${distribution}.tar.gz.spdx.json`,
        archiveHash,
        manifestHash,
    };
}
