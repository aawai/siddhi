import type { Entry, Row } from "./drafts.ts";
import { sealDraft } from "./draft-crypto.ts";
const store = "branches";
function open() {
    return new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("siddhi.document-drafts", 1);
        request.onupgradeneeded = () =>
            request.result
                .createObjectStore(store, { keyPath: "writer" })
                .createIndex("scope", "scope");
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
    });
}
async function transaction<T>(
    mode: IDBTransactionMode,
    run: (table: IDBObjectStore, done: (value: T) => void) => void,
) {
    const db = await open();
    try {
        return await new Promise<T>((resolve, reject) => {
            const tx = db.transaction(store, mode);
            let value: T;
            tx.oncomplete = () => resolve(value);
            tx.onabort = () =>
                reject(
                    tx.error ?? new Error("草稿已在其他窗口处理，请重新打开。"),
                );
            run(tx.objectStore(store), (v) => {
                value = v;
            });
        });
    } finally {
        db.close();
    }
}
export async function records(scope: string) {
    return transaction<Row[]>("readonly", (table, done) => {
        const request = table.index("scope").getAll(scope);
        request.onsuccess = () => done(request.result);
    });
}

// Each live tab owns a branch. Claiming, migrating or discarding a branch must
// compare its exact stamp in the transaction, after asynchronous encryption.
export async function replace(
    previous: Pick<Entry, "scope" | "writer" | "stamp"> | undefined,
    next?: Entry,
    key?: string,
) {
    const row = next && {
        scope: next.scope,
        writer: next.writer,
        stamp: next.stamp,
        cipher: await sealDraft(key!, JSON.stringify(next)),
    };
    return transaction<void>("readwrite", (table) => {
        if (!previous) {
            if (row) table.add(row);
            return;
        }
        const read = table.get(previous.writer);
        read.onsuccess = () => {
            if (
                !read.result ||
                read.result.stamp !== previous.stamp ||
                read.result.scope !== previous.scope
            ) {
                table.transaction.abort();
                return;
            }
            if (!row || row.writer !== previous.writer)
                table.delete(previous.writer);
            if (row) {
                if (row.writer === previous.writer) table.put(row);
                else table.add(row);
            }
        };
    });
}
