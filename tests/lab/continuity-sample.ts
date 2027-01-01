import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { connectNode } from "../../scripts/private-node/client.ts";
import type { AttachmentInfo } from "../../shared/attachments.ts";
import type {
    EventReceipt,
    Lease,
    NodeRegistration,
} from "../../shared/execution.ts";
import type { Manifest } from "../../src/database/archive.ts";
import { itemDetail, type ItemDetail } from "../../shared/items.ts";
import {
    modelDirectory,
    type ModelDirectory,
    type OriginPermission,
    type ProviderChange,
} from "../../shared/providers.ts";
import { createBackup } from "../../src/database/backup.ts";
import type { Database } from "../../src/database/instance.ts";
import {
    beginOrder,
    finishOrder,
    reserveOrder,
} from "../../src/metering/orders.ts";
import { fingerprint, transaction } from "../../src/write.ts";
import { secondDraft, signedDelivery } from "../support/delivery.ts";
import { account, rejected } from "../support/identity.ts";
import { toolFixture } from "../support/metering.ts";

export interface Actor {
    read(path: string): Promise<unknown>;
    write(path: string, data: unknown): Promise<unknown>;
    send(path: string): Promise<Response>;
    post(path: string, data: unknown): Promise<Response>;
}
type Bill = { operationId: string; actualMicros: number };
export async function documentSnapshot(db: Database) {
    const { rows } = await db.pool.query<{
        id: string;
        head: number;
        revision: number;
        title: string;
        body: unknown;
        digest: string;
    }>(`select d.id,d.revision as head,r.revision,r.title,r.body,r.digest
        from documents d join document_revisions r on r.document_id=d.id
        order by d.id,r.revision`);
    assert.equal(new Set(rows.map((r) => r.id)).size, 2);
    return rows.map(({ id, head, revision, title, body, digest }) => {
        assert.equal(fingerprint({ title, body }), digest);
        return { id, head, revision, digest };
    });
}

export interface Sample {
    documents: Awaited<ReturnType<typeof documentSnapshot>>;
    point: Manifest;
    signed: ItemDetail;
    attachment: string;
    saved: AttachmentInfo;
    data: Buffer;
    ai: string;
    provider: Pick<ProviderChange, "name" | "protocol" | "baseUrl" | "enabled">;
    providerId: string;
    originGrant: OriginPermission;
    directory(actor: Actor): Promise<ModelDirectory>;
    initial: ModelDirectory;
    key: string;
    unused: { token: string; expiresAt: string };
    cookie: string;
    node: NodeRegistration;
    lease: Lease;
    heartbeat: EventReceipt;
    ref: { key: string; version: number };
    path: string;
    root: string;
    actorId: string;
    executorId: string;
    outsiderId: string;
    workspaceId: string;
    projectId: string;
    orders: Bill[];
    upstream: {
        origin: string;
        request(
            method: "POST" | "GET",
            operationId: string,
            actualMicros: number,
        ): Promise<Bill>;
        requests: (Bill & { method: string })[];
        check(orders: Bill[]): void;
    };
    epoch: string;
}
export const digest = (bytes: Buffer | string) =>
    createHash("sha256").update(bytes).digest("hex");

// The upstream owns its prices and stores receipts outside every installation.
// Count even duplicate submissions; idempotency must not disguise a second POST.
async function orderService(t: TestContext) {
    const receipts = new Map<string, number>();
    const requests: Sample["upstream"]["requests"] = [];
    let unexpected = 0;
    const server = createServer((req, res) => {
        const id = /^\/orders\/([a-f0-9-]{36})$/.exec(req.url ?? "")?.[1];
        if (
            !id ||
            !["POST", "GET"].includes(req.method!) ||
            req.headers.authorization ||
            req.headers.cookie
        ) {
            unexpected++;
            res.writeHead(400).end();
            return;
        }
        if (req.method === "POST" && !receipts.has(id))
            receipts.set(id, receipts.size === 0 ? 3 : 5);
        const actualMicros = receipts.get(id);
        if (!actualMicros) {
            unexpected++;
            res.writeHead(404).end();
            return;
        }
        requests.push({ method: req.method!, operationId: id, actualMicros });
        res.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({ operationId: id, actualMicros }),
        );
    }).listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => {
        server.close();
        server.closeAllConnections();
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const origin = `http://127.0.0.1:${address.port}`;
    async function request(
        method: "POST" | "GET",
        operationId: string,
        actualMicros: number,
    ) {
        const response = await fetch(`${origin}/orders/${operationId}`, {
            method,
            redirect: "error",
            signal: AbortSignal.timeout(5000),
        });
        assert.equal(response.status, 200);
        const receipt = (await response.json()) as Bill;
        assert.deepEqual(receipt, { operationId, actualMicros });
        return receipt;
    }
    function check(orders: Bill[]) {
        assert.equal(unexpected, 0);
        assert.deepEqual(
            requests.filter((r) => r.method === "POST"),
            orders.map((order) => ({ method: "POST", ...order })),
        );
        assert.equal(
            [...receipts.values()].reduce((a, b) => a + b, 0),
            8,
        );
    }
    return { origin, request, requests, check };
}

export async function nodeAt(dir: string, origin: string, token: string) {
    const path = join(dir, randomUUID() + ".json");
    await writeFile(path, JSON.stringify({ origin, token }), {
        mode: 0o600,
        flag: "wx",
    });
    return connectNode(path);
}

// Caller owns the database lifetime. Leave it running at T1 so upgrade drills
// can update this same installation without recreating any business facts.
export async function continuitySample(
    t: TestContext,
    db: Database,
    privateDir: string,
): Promise<Sample> {
    assert.equal(process.env.SIDDHI_MASTER_KEY_FILE, undefined);
    assert.equal(process.env.SIDDHI_BACKUP_TARGET_FILE, undefined);
    const upstream = await orderService(t);
    const run = await toolFixture(t, db);
    const {
        a,
        c,
        api,
        actorId,
        executorId,
        outsiderId,
        workspaceId,
        projectId,
        node,
        lease,
        capability,
        path,
    } = run;
    const root = "/workspaces/" + workspaceId + "/execution";
    try {
        const delivery = await signedDelivery(run);
        const data = Buffer.from(secondDraft);
        const file = await a.write<AttachmentInfo>("/attachments", {
            itemId: delivery.id,
            operationId: randomUUID(),
            name: "签署内容.txt",
            mime: "text/plain",
            bytes: data.length,
            expectedDigest: digest(data),
        });
        const attachment = "/attachments/" + file.id;
        await a.json(
            await a.send(attachment + "/chunks?offset=0", {
                method: "POST",
                headers: {
                    Origin: api.origin,
                    "Content-Type": "application/octet-stream",
                },
                body: data,
            }),
        );
        const saved = await a.write<AttachmentInfo>(attachment + "/complete");
        assert.equal(saved.digest, digest(data));
        const signed = itemDetail.parse(await a.read("/items/" + delivery.id));
        assert.deepEqual(
            signed.rounds.flatMap((r) => r.signatures.map((s) => s.verdict)),
            ["returned", "accepted"],
        );
        const ai = `/workspaces/${workspaceId}/ai`;
        const provider: Sample["provider"] = {
            name: "时间差核对",
            protocol: "openai",
            baseUrl: upstream.origin + "/v1",
            enabled: true,
        };
        const key = randomUUID();
        const { id: providerId } = await a.write(ai + "/providers", {
            ...provider,
            operationId: randomUUID(),
            providerId: null,
            revision: 0,
            key,
        });
        const originGrant: OriginPermission = {
            origin: upstream.origin,
            kind: "loopback",
            purpose: "catalog",
            allow: true,
            plaintext: true,
        };
        await a.write(ai + "/origins", {
            ...originGrant,
            operationId: randomUUID(),
        });
        const directory = async (actor: Actor) =>
            modelDirectory.parse(await actor.read(ai));
        await a.write(ai + "/control", {
            operationId: randomUUID(),
            enabled: true,
            generation: (await directory(a)).generation,
        });
        const initial = await directory(a);
        assert.equal(initial.providers[0].credential, "configured");
        const unused = await a.invite(workspaceId, projectId);
        const login = await fetch(api.origin + "/api/v1/login", {
            method: "POST",
            headers: { Origin: api.origin, "Content-Type": "application/json" },
            body: JSON.stringify(account("甲")),
        });
        assert.ok(login.ok);
        const cookie = login.headers.get("set-cookie")?.split(";")[0];
        assert.ok(cookie);
        await login.body?.cancel();
        const privateNode = await nodeAt(privateDir, api.origin, node.token!);
        const heartbeat = await privateNode.renew(lease);
        assert.ok(run.owner.epoch);
        assert.ok(heartbeat.expiresAt);
        const queued = await run.grant(4);
        const reserved = await transaction(db.pool, (c) =>
            reserveOrder(c, db, queued),
        );
        assert.equal(reserved.state, "reserved");
        assert.equal((await run.account()).reservedMicros, 4);
        assert.equal((await a.who()).user?.id, actorId);
        const documents = await documentSnapshot(db);
        const point = await createBackup(db, "manual");
        assert.ok(
            Date.parse(heartbeat.expiresAt) > Date.parse(point.createdAt),
        );
        assert.ok(Date.parse(unused.expiresAt) > Date.parse(point.createdAt));
        assert.deepEqual(point.objects, [
            {
                digest: saved.digest,
                bytes: data.length,
                attachments: [file.id],
            },
        ]);
        assert.equal(upstream.requests.length, 0);
        const later = await run.grant(6);
        const late = await transaction(db.pool, (c) =>
            reserveOrder(c, db, later),
        );
        const orders = [];
        for (const [intent, order, price] of [
            [queued, reserved, 3],
            [later, late, 5],
        ] as const) {
            const sent = await transaction(db.pool, (c) =>
                beginOrder(c, db, intent),
            );
            assert.equal(sent.id, order.id);
            const bill = await upstream.request(
                "POST",
                intent.operationId,
                price,
            );
            await transaction(db.pool, (c) =>
                finishOrder(c, db, order.id, {
                    state: "settled",
                    proof: JSON.stringify(bill),
                    actualMicros: bill.actualMicros,
                }),
            );
            orders.push(bill);
        }
        upstream.check(orders);
        assert.equal((await run.account()).settledMicros, 8);
        await a.write(`/workspaces/${workspaceId}/disable`, {
            userId: outsiderId,
        });
        await rejected(
            await c.send("/items/" + delivery.id),
            401,
            "SIGN_IN_REQUIRED",
        );
        await a.write(`${root}/nodes/${node.id}/disable`, {
            operationId: randomUUID(),
        });
        await assert.rejects(privateNode.renew(lease), /HTTP 401/);
        const ref = { key: capability.key, version: capability.version };
        return {
            documents,
            point,
            signed,
            attachment,
            saved,
            data,
            ai,
            provider,
            providerId,
            originGrant,
            directory,
            initial,
            key,
            unused,
            cookie,
            node,
            lease,
            heartbeat,
            ref,
            path,
            root,
            actorId,
            executorId,
            outsiderId,
            workspaceId,
            projectId,
            orders,
            upstream,
            epoch: run.owner.epoch,
        };
    } finally {
        await api.stop();
    }
}

export async function verifyDelivery(s: Sample, actor: Actor) {
    const signed = itemDetail.parse(await actor.read("/items/" + s.signed.id));
    assert.deepEqual(signed, s.signed);
    const content = await actor.send(s.attachment + "/content");
    assert.equal(content.status, 200);
    const bytes = Buffer.from(await content.arrayBuffer());
    assert.deepEqual(bytes, s.data);
    return {
        itemId: signed.id,
        acceptedId: signed.acceptedId,
        signatures: signed.rounds.flatMap((r) =>
            r.signatures.map(({ verdict, createdAt }) => ({
                verdict,
                createdAt,
            })),
        ),
        attachmentId: s.saved.id,
        digest: digest(bytes),
        bytes: bytes.length,
    };
}
