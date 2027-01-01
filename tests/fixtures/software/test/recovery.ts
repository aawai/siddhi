import assert from "node:assert/strict";
import { test } from "node:test";
import { recover, type Api, type Session } from "../src/save.ts";

function fixture() {
    const calls: string[] = [];
    const documents = new Map<
        string,
        { id: string; version: number; body: string }
    >();
    const receipts = new Map<string, string>();
    let accessible = true;
    const api: Api = {
        async find(op) {
            calls.push("find");
            return receipts.get(op) ?? null;
        },
        async read(id) {
            calls.push("read");
            return accessible ? (documents.get(id) ?? null) : null;
        },
        async create(op, body) {
            calls.push("create");
            const id = "d" + (documents.size + 1);
            documents.set(id, { id, version: 1, body });
            receipts.set(op, id);
            return id;
        },
    };
    const session: Session = {
        operation: "op-1",
        submitted: "original",
        draft: "original",
    };
    return {
        api,
        session,
        documents,
        calls,
        revoke: () => {
            accessible = false;
        },
    };
}

test("AC1: committed create response was lost", async () => {
    const { api, session, documents, calls } = fixture();
    await api.create(session.operation, session.submitted);
    const result = await recover(api, session);
    assert.deepEqual(calls, ["create", "find", "read"]);
    assert.equal(documents.size, 1);
    assert.deepEqual(result, { state: "saved", document: documents.get("d1") });
});
test("AC1: a confirmed miss can create once with the same operation", async () => {
    const { api, session, documents } = fixture();
    const result = await recover(api, session);
    assert.deepEqual(result, { state: "saved", document: documents.get("d1") });
    assert.equal(await api.find(session.operation), "d1");
});
for (const edited of [false, true])
    test(
        "AC2: remote revision after original create, local edits: " + edited,
        async () => {
            const { api, session, documents } = fixture();
            const id = await api.create(session.operation, session.submitted);
            const latest = { id, version: 2, body: "updated elsewhere" };
            documents.set(id, latest);
            if (edited) session.draft = "new local text";
            const result = await recover(api, session);
            assert.deepEqual(
                result,
                edited
                    ? {
                          state: "conflict",
                          document: latest,
                          draft: session.draft,
                      }
                    : { state: "saved", document: latest },
            );
            assert.equal(documents.size, 1);
        },
    );
test("AC3: access revoked in another session", async () => {
    const { api, session, revoke, documents } = fixture();
    await api.create(session.operation, session.submitted);
    session.draft = "protected change";
    revoke();
    const result = await recover(api, session);
    assert.deepEqual(result, { state: "denied" });
    assert.equal(documents.size, 1);
});
