import assert from "node:assert/strict";
import { request } from "node:http";
import { listen } from "../../src/server.ts";
import { test } from "node:test";
import { database } from "../support/database.ts";
import {
    account,
    rejected,
    samplePassword,
    startApi,
    threePeople,
} from "../support/identity.ts";

test("local setup is atomic, cookies require the exact origin, and revocation ends the session", async (t) => {
    const db = await database(t);
    const logs: string[] = [];
    const api = await startApi(db, (row) => logs.push(JSON.stringify(row)));
    t.after(api.stop);
    const first = api.client(),
        second = api.client();
    const anonymous = await first.who();
    assert.equal(anonymous.initialized, false);
    assert.equal(anonymous.epoch, null);
    assert.equal(anonymous.localSetup, true);
    const payload = JSON.stringify(account("本机所有者"));
    const unsafe = (path: string, extra: Record<string, string>) =>
        first.send(path, {
            method: "POST",
            headers: { "Content-Type": "application/json", ...extra },
            body: payload,
        });
    for (const headers of [
        {},
        { Origin: "null" },
        { Origin: "https://siddhi.invalid", Referer: api.origin + "/same" },
    ] as Record<string, string>[]) {
        await rejected(await unsafe("/setup", headers), 403, "ORIGIN_DENIED");
    }
    await rejected(
        await first.post("/setup", {
            ...account("甲"),
            actorId: crypto.randomUUID(),
        }),
        400,
        "INVALID_INPUT",
    );
    await rejected(
        await first.post("/setup", { handle: "x", password: "123" }),
        400,
        "INVALID_INPUT",
    );
    await rejected(
        await first.post("/setup", account("x".repeat(2000000))),
        413,
        "TOO_LARGE",
    );
    const requests = await Promise.all([
        unsafe("/setup", { Referer: api.origin + "/" }),
        second.post("/setup", account("本机所有者")),
    ]);
    const winners = requests.filter((r) => r.ok);
    assert.equal(winners.length, 1);
    await rejected(
        requests.find((r) => !r.ok)!,
        409,
        "ALREADY_INITIALIZED",
    );
    const cookie = winners[0].headers.get("set-cookie")!;
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.doesNotMatch(cookie, /; Secure/i);
    const owner = requests[0].ok ? first : second;
    const info = await owner.who();
    assert.equal(info.user?.handle, "本机所有者");
    assert.equal(info.localOwner, true);
    await rejected(
        await owner.post("/teams", { name: "a\u0000b" }),
        400,
        "INVALID_INPUT",
    );
    await rejected(
        await owner.post("/workspaces/" + info.workspaces[0].id + "/projects", {
            name: "a\u0000b",
            private: true,
        }),
        400,
        "INVALID_INPUT",
    );
    assert.deepEqual(
        info.workspaces.map((w) => [w.personal, w.role]),
        [[true, "owner"]],
    );
    await rejected(
        await owner.post(
            "/workspaces/" + info.workspaces[0].id + "/invitations",
            { projectId: null },
        ),
        403,
        "FORBIDDEN",
    );
    await rejected(
        await owner.send("/teams", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Origin: api.origin + ".invalid",
            },
            body: JSON.stringify({ name: "伪造" }),
        }),
        403,
        "ORIGIN_DENIED",
    );
    await owner.write("/logout");
    assert.equal((await owner.who()).user, null);
    await rejected(
        await owner.post("/teams", { name: "越权" }),
        401,
        "SIGN_IN_REQUIRED",
    );
    await rejected(
        await owner.post("/login", account("未知")),
        401,
        "INVALID_CREDENTIALS",
    );
    await rejected(
        await owner.post("/login", {
            ...account("本机所有者"),
            password: "wrong password",
        }),
        401,
        "INVALID_CREDENTIALS",
    );
    await owner.write("/login", account("本机所有者"));
    assert.equal((await owner.who()).user?.id, info.user!.id);
    assert.equal((await db.pool.query("select from sessions")).rowCount, 1);
    const stored = (await db.pool.query("select password_hash from accounts"))
        .rows[0].password_hash;
    assert.ok(stored.includes("argon2id") && !stored.includes(samplePassword));
    const audit = JSON.stringify(
        (await db.pool.query("select * from audit")).rows,
    );
    for (const value of [
        samplePassword,
        stored,
        cookie.split(";")[0].split("=")[1],
    ])
        assert.ok(!logs.join("").includes(value) && !audit.includes(value));
});

test("page identity and epoch constrain reads and writes without replacing session authority", async (t) => {
    const db = await database(t);
    const { api, a, actorId, executorId, owner, projectId } = await threePeople(
        t,
        db,
    );
    assert.equal(owner.epoch, `${db.id}:${db.generation}`);
    const path = "/projects/" + projectId;
    const expected = {
        "X-Expected-User-Id": actorId,
        "X-Expected-Epoch": owner.epoch!,
    };
    await rejected(
        await api.client().send(path, { headers: expected }),
        401,
        "SIGN_IN_REQUIRED",
    );
    assert.equal((await a.send(path, { headers: expected })).status, 200);
    assert.equal(
        (await a.post("/teams", { name: "新团队" }, expected)).status,
        201,
    );
    const before = await a.who();
    for (const headers of [
        {},
        { "X-Expected-User-Id": actorId },
        { "X-Expected-Epoch": owner.epoch! },
    ] as Record<string, string>[]) {
        await rejected(
            await a.post("/teams", { name: "缺少身份或代次" }, headers, false),
            400,
            "EXPECTED_SESSION_REQUIRED",
        );
    }
    for (const [headers, code] of [
        [{ "X-Expected-User-Id": executorId }, "ACCOUNT_CHANGED"],
        [{ "X-Expected-Epoch": "other:1" }, "EPOCH_CHANGED"],
    ] as const) {
        for (const url of [path, "/session"]) {
            const error = await rejected(
                await a.send(url, { headers }),
                401,
                code,
            );
            assert.deepEqual(error.details, {});
            for (const value of [actorId, owner.epoch!, "私有规范"])
                assert.ok(!error.message.includes(value));
        }
        await rejected(
            await a.post("/teams", { name: "迟到的请求" }, headers),
            401,
            code,
        );
        await rejected(await a.post("/logout", {}, headers), 401, code);
    }
    assert.deepEqual(await a.who(), before);
    await a.write("/login", account("乙"));
    await rejected(
        await a.send(path, { headers: expected }),
        401,
        "ACCOUNT_CHANGED",
    );
    assert.equal((await a.who()).user?.id, executorId);
    assert.equal((await a.send(path)).status, 200);
});

test("parallel claim, expired invitations and reused codes never create a second membership or orphan account", async (t) => {
    const db = await database(t);
    const api = await startApi(db);
    t.after(api.stop);
    const owner = api.client();
    await owner.write("/setup", account("甲"));
    const { id } = await owner.write("/teams", { name: "离线团队" });
    const { token } = await owner.invite(id);
    const attempts = await Promise.all(
        ["新成员乙", "新成员丙"].map((handle) =>
            api.client().post("/redeem", { ...account(handle), token }),
        ),
    );
    assert.equal(attempts.filter((r) => r.ok).length, 1);
    await rejected(
        attempts.find((r) => !r.ok)!,
        422,
        "INVALID_INVITATION",
    );
    await rejected(
        await api.client().post("/redeem", { ...account("再次使用"), token }),
        422,
        "INVALID_INVITATION",
    );
    const expired = await owner.invite(id);
    await db.pool.query(
        "update invitations set expires_at=now()-interval '1 second' where used_by is null",
    );
    await rejected(
        await api
            .client()
            .post("/redeem", { ...account("过期"), token: expired.token }),
        422,
        "INVALID_INVITATION",
    );
    assert.equal((await db.pool.query("select from accounts")).rowCount, 2);
    assert.equal(
        (await db.pool.query("select from members where workspace_id=$1", [id]))
            .rowCount,
        2,
    );
    assert.equal(
        (
            await db.pool.query(
                "select from workspaces where personal_owner is not null",
            )
        ).rowCount,
        2,
    );
    assert.ok(
        !JSON.stringify(
            (await db.pool.query("select * from invitations")).rows,
        ).includes(token),
    );
});

test("three identities: private projects disappear, grants take effect, disabling an account revokes every session", async (t) => {
    const db = await database(t);
    const {
        api,
        a,
        b,
        c,
        editor,
        owner,
        outsider,
        workspaceId,
        projectId,
        executorId,
    } = await threePeople(t, db);
    const team = (s: typeof editor) =>
        s.workspaces.find((w) => w.id === workspaceId)!;
    const project = "/projects/" + projectId;
    assert.equal(team(editor).projects[0].id, projectId);
    assert.deepEqual(team(outsider).projects, []);
    assert.equal(
        outsider.workspaces.some((w) => w.id === owner.workspaces[0].id),
        false,
    );
    assert.deepEqual(
        await rejected(await c.send(project), 404, "NOT_FOUND"),
        await rejected(
            await c.send("/projects/" + crypto.randomUUID()),
            404,
            "NOT_FOUND",
        ),
    );
    assert.equal((await b.send(project)).status, 200);
    await rejected(
        await b.post(project + "/access", { userId: executorId, grant: false }),
        403,
        "FORBIDDEN",
    );
    await a.write(project + "/access", { userId: executorId, grant: false });
    await rejected(await b.send(project), 404, "NOT_FOUND");
    assert.deepEqual(team(await b.who()).projects, []);
    await a.write(project + "/access", { userId: executorId, grant: true });
    assert.equal((await b.send(project)).status, 200);
    const other = api.client();
    await other.write("/login", account("乙"));
    const disable = "/workspaces/" + workspaceId + "/disable";
    await rejected(
        await c.post(disable, { userId: executorId }),
        403,
        "FORBIDDEN",
    );
    await a.write(disable, { userId: executorId });
    for (const client of [b, other]) {
        assert.equal((await client.who()).user, null);
        await rejected(await client.send(project), 401, "SIGN_IN_REQUIRED");
        await rejected(
            await client.post("/login", account("乙")),
            401,
            "INVALID_CREDENTIALS",
        );
    }
    assert.equal(
        (
            await db.pool.query("select from sessions where user_id=$1", [
                executorId,
            ])
        ).rowCount,
        0,
    );
    assert.equal(
        team(await a.who()).members.some((m) => m.id === executorId),
        false,
    );
});

// The trusted reverse proxy terminates TLS; only the local hop reaches Node.
test("reverse proxy keeps an exact authority and Secure cookie; forwarded setup and missing origin are refused", async (t) => {
    const db = await database(t);
    const local = await startApi(db);
    try {
        const client = local.client();
        await rejected(
            await client.send("/setup", {
                method: "POST",
                headers: {
                    Origin: local.origin,
                    "Content-Type": "application/json",
                    "X-Forwarded-For": "127.0.0.1",
                },
                body: JSON.stringify(account("甲")),
            }),
            403,
            "FORBIDDEN",
        );
        await client.write("/setup", account("甲"));
    } finally {
        await local.stop();
    }
    const origin = "https://siddhi.example";
    const proxy = await listen({
        port: 0,
        origin,
        ready: db.ready,
        database: () => db,
        log: () => {},
    });
    t.after(proxy.stop);
    function proxied(path: string, host: string, write = false) {
        return new Promise<{
            status: number | undefined;
            cookie: string | undefined;
            body: string;
        }>((accept, reject) => {
            const req = request(
                {
                    hostname: "127.0.0.1",
                    port: proxy.port,
                    path: "/api/v1" + path,
                    method: write ? "POST" : "GET",
                    headers: {
                        host,
                        origin,
                        "content-type": "application/json",
                    },
                },
                (response) => {
                    let body = "";
                    response.setEncoding("utf8");
                    response.on("data", (chunk) => {
                        body += chunk;
                    });
                    response.once("end", () =>
                        accept({
                            body,
                            status: response.statusCode,
                            cookie: response.headers["set-cookie"]?.[0],
                        }),
                    );
                },
            );
            req.on("error", reject);
            req.end(write ? JSON.stringify(account("甲")) : undefined);
        });
    }
    const data = await proxied("/session", "siddhi.example");
    assert.equal(JSON.parse(data.body).localSetup, false);
    assert.equal((await proxied("/login", "other.example", true)).status, 403);
    const login = await proxied("/login", "siddhi.example", true);
    assert.equal(login.status, 200);
    assert.match(login.cookie!, /^__Host-siddhi=.*; Secure/i);
    assert.doesNotMatch(login.cookie!, /Domain=/i);
});
