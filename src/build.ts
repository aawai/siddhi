import { createHash, hash } from "node:crypto";
import { glob, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

// A source checkout has no release inventory. Its entry-point fingerprint is
// useful in diagnostics, but isn't a reason to migrate every edited checkout.
export async function buildIdentity(explicit = false) {
    const pkg = JSON.parse(
        await readFile(new URL("../package.json", import.meta.url), "utf8"),
    );
    const source =
        pkg.siddhiDistribution === true
            ? "SHA256SUMS"
            : explicit
              ? "source"
              : "src/app.ts";
    return {
        source,
        sha256:
            source === "source"
                ? await sourceFingerprint()
                : hash(
                      "sha256",
                      await readFile(new URL("../" + source, import.meta.url)),
                  ),
        platform: process.platform,
        arch: process.arch,
        node: process.versions.node,
    };
}

// A development checkout has no release checksums. Explicit updates still
// need a content identity, independent of Git or a particular build machine.
async function sourceFingerprint() {
    const cwd = fileURLToPath(new URL("../", import.meta.url));
    const paths = [];
    for await (const path of glob(
        [
            "package.json",
            "pnpm-lock.yaml",
            "tsconfig.json",
            ".reylo.yaml",
            ".reylo/queries/*.json",
            "{src,shared,scripts}/**/*.{ts,sql}",
            "reylo/{reylo.lock,schema.sql,migrations/*.sql}",
            "web/index.html",
            "web/vite.config.ts",
            "web/tsconfig.json",
            "web/src/**/*",
            "web/public/**/*",
        ],
        { cwd, withFileTypes: true },
    )) {
        if (path.isFile())
            paths.push(relative(cwd, join(path.parentPath, path.name)));
    }
    const fingerprint = createHash("sha256");
    for (const name of paths.sort())
        fingerprint
            .update(name)
            .update("\0")
            .update(hash("sha256", await readFile(join(cwd, name))));
    return fingerprint.digest("hex");
}
