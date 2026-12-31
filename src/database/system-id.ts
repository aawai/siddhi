import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { pgBinary } from "./runtime.ts";

export async function systemIdentifier(pgdata: string, signal?: AbortSignal) {
    const { stdout } = await promisify(execFile)(
        pgBinary("pg_controldata"),
        ["-D", pgdata],
        { env: { LC_ALL: "C", PATH: "/usr/bin:/bin" }, signal, timeout: 5000 },
    );
    const value = /^Database system identifier:\s+(\d+)$/m.exec(stdout)?.[1];
    if (!value) throw new Error("PG_INVALID_DATA");
    return value;
}
