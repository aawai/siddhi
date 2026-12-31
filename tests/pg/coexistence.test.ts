import { strict as assert } from "node:assert";
import { join } from "node:path";
import { test } from "node:test";
import { dataRoot } from "../support/database.ts";
import { withWitness } from "../support/witness.ts";
import { openDatabase } from "../../src/database/instance.ts";

test("an unrelated PostgreSQL service keeps its data and connection on the same Unix socket port number", async (t) => {
    const original = await dataRoot(t);
    const data = join(original, "unmanaged");
    const managed = await dataRoot(t);
    await withWitness(original, async (verify) => {
        const db = await openDatabase(managed);
        try {
            assert.notEqual(db.connection.host, original);
            assert.equal(db.connection.port, 5432);
            assert.equal(await db.ready(), true);
            await verify();
            t.diagnostic(
                JSON.stringify({
                    other: { data, socket: original, port: 5432 },
                    managed: {
                        data: join(managed, "pgdata"),
                        socket: db.connection.host,
                        port: db.connection.port,
                    },
                }),
            );
        } finally {
            await db.stop();
        }
    });
});
