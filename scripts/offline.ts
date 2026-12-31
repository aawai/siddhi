import {
    copyFileSync,
    mkdirSync,
    readdirSync,
    readFileSync,
    existsSync,
    renameSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Reylo 0.13 falls back to the query cache only when no development URL is supplied.
delete process.env.DATABASE_URL;
delete process.env.REYLO_CONFIG;
delete process.env.REYLO_ANALYSIS_URL;
// Only this installation supplies connection settings to the bundled service.
for (const key of Object.keys(process.env)) {
    if (/^PG[A-Z_]+$/.test(key)) delete process.env[key];
}
process.env.REYLO_OFFLINE = "1";
const snapshots = fileURLToPath(new URL("../.reylo/queries/", import.meta.url));
const target = fileURLToPath(
    new URL("../reylo/.cache/queries/", import.meta.url),
);
mkdirSync(target, { recursive: true });
for (const name of readdirSync(snapshots)) {
    const input = join(snapshots, name);
    const output = join(target, name);
    if (existsSync(output) && readFileSync(input).equals(readFileSync(output)))
        continue;
    const partial = output + "." + crypto.randomUUID();
    copyFileSync(input, partial);
    renameSync(partial, output);
}
