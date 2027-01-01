import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { privateDirectory, readPrivate } from "./storage.ts";
import { pgBinary } from "./runtime.ts";
import type { PgMajor } from "./distributions.ts";

export async function systemIdentifier(
    pgdata: string,
    signal?: AbortSignal,
    pgMajor: PgMajor = 19,
) {
    await privateDirectory(pgdata);
    const version = await readPrivate(join(pgdata, "PG_VERSION"));
    if (version.trim() !== String(pgMajor)) throw new Error("PG_INVALID_DATA");
    const { stdout } = await promisify(execFile)(
        pgBinary("pg_controldata", pgMajor),
        ["-D", pgdata],
        { env: { LC_ALL: "C", PATH: "/usr/bin:/bin" }, signal, timeout: 5000 },
    );
    const value = /^Database system identifier:\s+(\d+)$/m.exec(stdout)?.[1];
    if (!value) throw new Error("PG_INVALID_DATA");
    return value;
}
