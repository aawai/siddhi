import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { diagnosticBundle, diagnosticLimit } from "../../shared/diagnostics.ts";
import { database } from "../support/database.ts";
import {
    account,
    peopleAt,
    rejected,
    samplePassword,
    startApi,
    threePeople,
} from "../support/identity.ts";

const path = "/diagnostics";
const window = { minutes: 60 };

test("S13 · 诊断导出必须核对本机所有者、来源、登录身份、代次及有界时段", async (t) => {
    const db = await database(t);
    const { a, b, api, executorId } = await threePeople(t, db);
    await b.write("/teams", { name: "另一个空间的所有者" });
    await rejected(await b.post(path, window), 403, "FORBIDDEN");
    await rejected(
        await api.client().post(path, window),
        401,
        "SIGN_IN_REQUIRED",
    );
    await rejected(
        await a.post(path, window, {}, false),
        400,
        "EXPECTED_SESSION_REQUIRED",
    );
    await rejected(
        await a.post(path, window, {
            "X-Expected-Epoch": `${db.id}:${db.generation + 1}`,
        }),
        401,
        "EPOCH_CHANGED",
    );
    await rejected(
        await a.post(path, window, { "X-Expected-User-Id": executorId }),
        401,
        "ACCOUNT_CHANGED",
    );
    await rejected(
        await a.send(path, {
            method: "POST",
            headers: {
                Origin: "https://foreign.invalid",
                "Content-Type": "application/json",
            },
            body: JSON.stringify(window),
        }),
        403,
        "ORIGIN_DENIED",
    );
    await rejected(await a.send(path), 404, "NOT_FOUND");
    for (const data of [
        {},
        null,
        { minutes: "60" },
        { minutes: 1.5 },
        { minutes: 0 },
        { minutes: -1 },
        { minutes: 1441 },
        { ...window, includeLogs: true },
    ])
        await rejected(await a.post(path, data), 400, "INVALID_INPUT");
    await rejected(
        await a.post(path + "?from=0", window),
        400,
        "INVALID_INPUT",
    );
    assert.equal(
        (
            await db.pool.query(
                "select from audit where command='diagnostics.export'",
            )
        ).rowCount,
        0,
    );
});

test("S13 · 导出只投影时段内的白名单事实，错误轮转和服务重启均不删除审计", async (t) => {
    const db = await database(t);
    const log: string[] = [];
    const api = await startApi(db, (record) =>
        log.push(JSON.stringify(record)),
    );
    t.after(api.stop);
    const { a, workspaceId, scope, actorId } = await peopleAt(api.origin);
    const owner = api.client();
    const login = await owner.post("/login", account("甲"));
    assert.equal(login.status, 200);
    const cookie = login.headers.get("set-cookie")!.split(";")[0].split("=")[1];
    assert.ok(cookie);
    const operationId = randomUUID();
    const description = "内部正文-不随诊断导出";
    const item = await a.write("/items", {
        ...scope,
        title: "诊断样本",
        description,
        operationId,
    });
    const name = "unpublished-attachment.txt";
    const bytes = Buffer.from("private attachment bytes");
    const digest = createHash("sha256").update(bytes).digest("hex");
    const attachment = await a.write("/attachments", {
        itemId: item.id,
        operationId: randomUUID(),
        name,
        mime: "application/octet-stream",
        bytes: bytes.length,
        expectedDigest: digest,
    });
    const upload = `/attachments/${attachment.id}`;
    assert.equal(
        (
            await a.send(upload + "/chunks?offset=0", {
                method: "POST",
                headers: {
                    Origin: api.origin,
                    "Content-Type": "application/octet-stream",
                },
                body: bytes,
            })
        ).status,
        200,
    );
    await a.write(upload + "/complete");
    const key = "private-provider-token-" + randomUUID();
    const baseUrl = "https://private-provider.invalid/v1";
    // Never touch an explicitly configured key file in a test run.
    assert.equal(process.env.SIDDHI_MASTER_KEY_FILE, undefined);
    await a.write(`/workspaces/${workspaceId}/ai/providers`, {
        operationId: randomUUID(),
        providerId: null,
        revision: 0,
        name: "私有连接",
        protocol: "openai",
        baseUrl,
        enabled: false,
        key,
    });
    const master = await readFile(join(db.root, "master.key"));
    const unknown = "PRIVATE_UPSTREAM_SECRET";
    await db.pool.query(
        `insert into backups(installation_id,generation,trigger_kind,state,error_code,finished_at)
         values ($1,$2,'manual','failed',$3,now()), ($1,$2,'scheduled','failed','ENOSPC',now()-interval '2 hours')`,
        [db.id, db.generation, unknown],
    );
    await db.pool.query(
        `insert into audit(command,resource_id,details,created_at)
         values ('recovery.orders',$1,$2,now()), ('recovery.charges',$1,$2,now()-interval '2 hours')`,
        [db.id, { verified: false, proof: key, token: cookie }],
    );
    await db.pool.query(
        "insert into backup_schedule(interval_minutes,next_at,last_at,last_error) values(1440,now()+interval '1 day',now(),$1)",
        [unknown],
    );
    await db.pool.query(
        "insert into audit(command,resource_id,details) values('recovery.publication',$1,$2)",
        [db.id, { outcome: "failed", proof: key }],
    );
    const forgedId = randomUUID();
    const denied = await owner.post(
        path + "?secret=private-query-value",
        { ...window, password: samplePassword },
        {
            "X-Request-Id": forgedId,
            Authorization: "Bearer " + key,
        },
    );
    await rejected(denied, 400, "INVALID_INPUT");
    const requestId = denied.headers.get("x-request-id");
    assert.notEqual(requestId, forgedId);
    const response = await owner.post(path, window);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-disposition")!, /^attachment;/);
    const text = await response.text();
    const bundle = diagnosticBundle.parse(JSON.parse(text));
    assert.equal(bundle.requestId, response.headers.get("x-request-id"));
    assert.equal(Date.parse(bundle.until) - Date.parse(bundle.from), 3600000);
    assert.equal(bundle.build.platform, process.platform);
    assert.equal(bundle.build.arch, process.arch);
    assert.equal(bundle.errors[0].requestId, requestId);
    assert.equal(bundle.errors[0].code, "INVALID_INPUT");
    assert.equal(bundle.errors[0].status, 400);
    assert.equal(
        bundle.backups.find((entry) => entry.kind === "manual")?.code,
        "OTHER",
    );
    assert.deepEqual(
        bundle.recovery.map(({ step, result }) => [step, result]).sort(),
        [
            ["orders", "frozen"],
            ["publication", "failed"],
        ],
    );
    assert.equal(
        bundle.backups.find((entry) => entry.kind === "schedule")?.code,
        "OTHER",
    );
    assert.ok(!text.includes("ENOSPC"));
    assert.ok(!text.includes(operationId));
    const combined = log.join("\n") + text;
    for (const secret of [
        samplePassword,
        description,
        name,
        bytes.toString(),
        bytes.toString("base64"),
        digest,
        cookie,
        key,
        baseUrl,
        master.toString("hex"),
        master.toString("base64"),
        unknown,
        forgedId,
        "private-query-value",
        db.root,
        db.id,
        actorId,
        item.id,
        attachment.id,
    ])
        assert.ok(!combined.includes(secret), "日志或诊断包包含敏感样本");
    const day = diagnosticBundle.parse(
        await owner.write(path, { minutes: 1440 }),
    );
    assert.ok(day.backups.some((entry) => entry.code === "ENOSPC"));
    assert.ok(day.recovery.some((entry) => entry.step === "charges"));
    for (let i = 0; i < diagnosticLimit; i++) {
        const missing = await owner.send("/not-a-route");
        await rejected(missing, 404, "NOT_FOUND");
    }
    const after = diagnosticBundle.parse(await owner.write(path, window));
    assert.equal(after.errors.length, diagnosticLimit);
    assert.ok(
        after.errors.every(
            (entry) =>
                entry.requestId !== requestId && entry.code === "NOT_FOUND",
        ),
    );
    const second = await startApi(db);
    t.after(second.stop);
    const fresh = second.client();
    await fresh.write("/login", account("甲"));
    assert.deepEqual(
        diagnosticBundle.parse(await fresh.write(path, window)).errors,
        [],
    );
    const { rows } = await db.pool.query(
        `select actor_id,resource_id,details from audit where command='diagnostics.export' and details->>'requestId'=$1`,
        [bundle.requestId],
    );
    assert.deepEqual(rows, [
        {
            actor_id: actorId,
            resource_id: db.id,
            details: {
                requestId: bundle.requestId,
                from: bundle.from,
                until: bundle.until,
            },
        },
    ]);
});
