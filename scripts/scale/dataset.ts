import assert from "node:assert/strict";
import { argon2Sync, randomBytes } from "node:crypto";
import type { Body } from "../../shared/documents.ts";
import { openDatabase } from "../../src/database/instance.ts";
import { fingerprint, transaction } from "../../src/write.ts";

import { isolated, sameGroup } from "./isolation.ts";
export const seed = "019b76da-a800-7000-8000-";
export function key(n: number) {
    return seed + n.toString(16).padStart(12, "0");
}
export const workspace = key(1),
    project = key(2);
export const actors = Array.from({ length: 10 }, (_, i) => i);
export const member = (i: number) => key(100 + i);
export const words = { single: "桥", double: "清单", mixed: "版本API" };
const phrase = Object.values(words).join(" ") + " ";
export const bytes = 100 * 1024;
const sentence = "团队复核交付约定，逐条核对来源和证据。";
const padding = sentence.repeat(
    Math.floor(
        (bytes - Buffer.byteLength(phrase) - 8) / Buffer.byteLength(sentence),
    ),
);
const prefix =
    phrase +
    padding +
    " ".repeat(bytes - 8 - Buffer.byteLength(phrase + padding));
export function document(i: number, revision: number) {
    const text = prefix + String(revision).padStart(8, "0");
    const body: Body = {
        type: "doc",
        content: [
            {
                type: "paragraph",
                attrs: { blockId: key(300 + i) },
                content: [{ type: "text", text }],
            },
        ],
    };
    return { title: `联验手册 ${i}`, body };
}
export const docs = actors.map((i) => ({
    id: key(200 + i),
    title: document(i, 1).title,
    blockId: key(300 + i),
    ownerId: member(i),
    private: i % 3 === 1,
    projectId: i % 3 === 2 && i % 2 === 0 ? project : null,
}));
const items = Array.from({ length: 10000 }, (_, index) => {
    const n = index + 1;
    const restricted = n % 7 === 0;
    const personal = !restricted && n % 5 === 0;
    const owner = restricted
        ? 2 * (n % 25)
        : personal
          ? Math.floor(n / 5) % 50
          : n % 50;
    const description =
        n % 23 === 0 || n > 9970
            ? phrase + "重复中文对照"
            : n % 13 === 0
              ? "桥 清单 核对"
              : n % 11 === 0
                ? "桥 核对"
                : "日常工作跟进";
    return {
        id: key(1000 + n),
        title: "工作事项 " + String(n).padStart(5, "0"),
        ownerId: member(owner),
        private: personal,
        projectId: restricted ? project : null,
        description,
    };
});
// No other commenter or recipient can produce a matching event on these targets.
export const targets = items.filter(
    (item) => !item.projectId && !item.private && item.ownerId >= member(10),
);
export function expected(i: number) {
    const visible = (row: {
        private: boolean;
        ownerId: string;
        projectId: string | null;
    }) =>
        (!row.private || row.ownerId === member(i)) &&
        (!row.projectId || i % 2 === 0);
    const list = items.filter(visible).reverse();
    const searchable = docs.filter(visible).reverse();
    // Block hits precede descriptions by text position. All title lengths and
    // token boundaries are identical; ties sort by fixed updated_at descending.
    function search(word: string) {
        const matches = list.filter((row) => row.description.includes(word));
        const hits = [...searchable, ...matches.slice(0, 20)].slice(0, 20);
        return { count: searchable.length + matches.length, hits };
    }
    return {
        list: list.slice(0, 50),
        detail: list.filter((row) => !row.private && !row.projectId)[i + 50],
        single: search(words.single),
        double: search(words.double),
        mixed: search(words.mixed),
    };
}

export async function initialize(directory: string, password: string) {
    const db = await openDatabase(directory);
    try {
        assert.equal(db.generation, 1);
        assert.equal(db.safeMode, false);
        await transaction(db.pool, async (client) => {
            const empty = await client.query(
                `select 1 from accounts union all select 1 from workspaces union all select 1 from items union all select 1 from documents limit 1`,
            );
            assert.equal(
                empty.rowCount,
                0,
                "S19 requires an unused installation",
            );
            // One ephemeral password, never written to the output. Production
            // /login still verifies Argon2 and issues separate session cookies.
            const nonce = randomBytes(16);
            const tag = argon2Sync("argon2id", {
                nonce,
                message: password,
                memory: 65536,
                passes: 3,
                parallelism: 1,
                tagLength: 32,
            });
            const encoded = `$argon2id$v=19$m=65536,t=3,p=1$${nonce.toString("base64").replace(/=+$/, "")}$${tag.toString("base64").replace(/=+$/, "")}`;
            await client.query(
                `insert into accounts(id,handle,password_hash,local_owner) select id,'s19-'||(n-1),$2,n=50 from unnest($1::uuid[]) with ordinality a(id,n)`,
                [Array.from({ length: 50 }, (_, i) => member(i)), encoded],
            );
            await client.query(
                `insert into workspaces(id,name) values($1,'联验空间')`,
                [workspace],
            );
            await client.query(
                `insert into members select $1,id,case when local_owner then 'owner' else 'member' end,true from accounts`,
                [workspace],
            );
            await client.query(
                `insert into projects(id,workspace_id,name,private,owner_id) values($1,$2,'限权项目',true,$3)`,
                [project, workspace, member(0)],
            );
            await client.query(
                `insert into project_members select $1,$2,id from accounts where split_part(handle,'-',2)::int%2=0`,
                [workspace, project],
            );
            await client.query(
                `insert into items(id,workspace_id,owner_id,project_id,private,title,description,kind,updated_at)
                select id,$1,owner,project,personal,title,description,'standard',timestamptz '2026-01-01 UTC'+n*interval '1 second'
                from unnest($2::uuid[],$3::uuid[],$4::uuid[],$5::boolean[],$6::text[],$7::text[]) with ordinality a(id,owner,project,personal,title,description,n)`,
                [
                    workspace,
                    items.map((x) => x.id),
                    items.map((x) => x.ownerId),
                    items.map((x) => x.projectId),
                    items.map((x) => x.private),
                    items.map((x) => x.title),
                    items.map((x) => x.description),
                ],
            );
            for (const i of actors) {
                const {
                    id,
                    projectId,
                    ownerId,
                    private: personal,
                    blockId,
                } = docs[i];
                const data = document(i, 1);
                const text = data.body.content[0].content![0].text!;
                assert.equal(Buffer.byteLength(text), bytes);
                await client.query(
                    `insert into documents(id,workspace_id,project_id,author_id,private,updated_at) values($1,$2,$3,$4,$5,timestamptz '2026-01-02 UTC'+$6::int*interval '1 second')`,
                    [id, workspace, projectId, ownerId, personal, i],
                );
                await client.query(
                    `insert into document_revisions(workspace_id,document_id,revision,title,body,digest,author_id) values($1,$2,1,$3,$4,$5,$6)`,
                    [
                        workspace,
                        id,
                        data.title,
                        data.body,
                        fingerprint(data),
                        ownerId,
                    ],
                );
                await client.query(
                    `insert into document_blocks values($1,1,$2,0,$3)`,
                    [id, blockId, text],
                );
            }
        });
        const counts = (
            await db.pool.query(
                "select (select count(*)::int from members) members,(select count(*)::int from items) items,(select count(*)::int from documents) documents",
            )
        ).rows[0];
        assert.deepEqual(counts, { members: 50, items: 10000, documents: 10 });
        if (isolated)
            await sameGroup(
                (await db.pool.query("select pg_backend_pid() as pid")).rows[0]
                    .pid,
            );
        const settings = await db.pool.query(
            `select name,setting,unit from pg_settings where name in ('server_version','max_connections','work_mem','shared_buffers','effective_cache_size','wal_level','synchronous_commit','fsync','jit','checkpoint_timeout','autovacuum','max_wal_size','statement_timeout','lock_timeout','max_parallel_workers','random_page_cost','maintenance_work_mem','max_worker_processes','full_page_writes','wal_buffers','block_size','max_parallel_workers_per_gather','effective_io_concurrency','checkpoint_completion_target','server_encoding','lc_collate','max_locks_per_transaction') order by name`,
        );
        return {
            seed,
            counts,
            bytes,
            words,
            settings: settings.rows,
            epoch: `${db.id}:${db.generation}`,
        };
    } finally {
        await db.stop();
    }
}
