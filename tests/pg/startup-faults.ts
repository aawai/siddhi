import { syncBuiltinESMExports } from "node:module";
import fs from "node:fs/promises";
import { Client } from "pg";

// Limit each injected failure to the child process dedicated to the test.
if (process.env.SIDDHI_FAULT === "disk") {
    const open = fs.open;
    fs.open = (path, ...args) =>
        String(path).includes("/.siddhi-pg.json.")
            ? open("/dev/full", "w")
            : open(path, ...args);
    syncBuiltinESMExports();
} else if (process.env.SIDDHI_FAULT === "admin") {
    const query = Client.prototype.query;
    Client.prototype.query = function (this: Client, ...args: unknown[]) {
        if (args[0] === "create database siddhi owner siddhi") {
            return Reflect.apply(query, this, [
                "select pg_terminate_backend(pg_backend_pid())",
            ]);
        }
        return Reflect.apply(query, this, args);
    } as typeof query;
}
