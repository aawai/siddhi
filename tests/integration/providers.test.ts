import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
    chmod,
    mkdir,
    rename,
    stat,
    symlink,
    writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { PoolClient } from "pg";
import {
    modelDirectory,
    providerChange,
    type CatalogRequest,
    type ModelChange,
    type ProviderChange,
} from "../../shared/providers.ts";
import { emptyInfo } from "../../src/models/catalog.ts";
import {
    parseCatalog,
    readDirectory,
    requireModel,
    requireProvider,
    saveCatalog,
    saveModel,
    saveProvider,
} from "../../src/models/settings.ts";
import { transaction } from "../../src/write.ts";
import { database } from "../support/database.ts";

async function fixture(t: TestContext) {
    const env = process.env.SIDDHI_MASTER_KEY_FILE;
    delete process.env.SIDDHI_MASTER_KEY_FILE;
    t.after(() => {
        if (env === undefined) delete process.env.SIDDHI_MASTER_KEY_FILE;
        else process.env.SIDDHI_MASTER_KEY_FILE = env;
    });
    const db = await database(t);
    const owner = randomUUID(),
        member = randomUUID(),
        workspace = randomUUID();
    const run = <T>(fn: (c: PoolClient) => Promise<T>) =>
        transaction(db.pool, fn);
    await run(async (c) => {
        await c.query(
            "insert into accounts(id,handle,password_hash) values($1,'lead','-'),($2,'staff','-')",
            [owner, member],
        );
        await c.query("insert into workspaces(id,name) values($1,'Team')", [
            workspace,
        ]);
        await c.query(
            "insert into members(workspace_id,user_id,role) values($1,$2,'owner'),($1,$3,'member')",
            [workspace, owner, member],
        );
    });
    const input: ProviderChange = {
        operationId: randomUUID(),
        providerId: null,
        revision: 0,
        name: "测试连接",
        protocol: "openai",
        baseUrl: "https://Models.example:443/v1",
        enabled: true,
        key: randomUUID(),
    };
    const provider = (
        change: Partial<ProviderChange> = {},
        actor: string = owner,
    ) =>
        run((c) =>
            saveProvider(c, db, actor, workspace, { ...input, ...change }),
        );
    const model = (change: ModelChange, actor: string = owner) =>
        run((c) => saveModel(c, db, actor, workspace, change));
    const directory = () =>
        transaction(db.pool, (c) => readDirectory(c, db, workspace), true).then(
            (value) => modelDirectory.parse(value),
        );
    return { db, workspace, member, run, provider, model, directory, input };
}

test("S10 凭据不进入目录、回执或审计；丢失、损坏、错绑时禁止出站，不自动替换主密钥", async (t) => {
    const { db, workspace, member, run, provider, directory, input } =
        await fixture(t);
    const file = join(db.root, "master.key");
    assert.deepEqual(await directory(), {
        providers: [],
        models: [],
        enabled: false,
        generation: 1,
    });
    await assert.rejects(provider({}, member), { code: "FORBIDDEN" });
    await assert.rejects(stat(file), { code: "ENOENT" });
    const first = await provider();
    assert.deepEqual(await provider(), first);
    await assert.rejects(provider({ key: randomUUID() }), {
        code: "IDEMPOTENCY_CONFLICT",
    });
    const read = (revision = 1) =>
        run((c) => requireProvider(c, db, workspace, first.id, revision));
    assert.ok((await read()).apiKey === input.key);
    const publicData = await directory();
    assert.equal(publicData.providers[0].credential, "configured");
    assert.equal(publicData.providers[0].baseUrl, "https://models.example/v1");
    const records = await db.pool.query(
        `select to_json(p) as provider,to_json(a) as audit,to_json(r) as receipt from model_providers p cross join audit a cross join receipts r`,
    );
    assert.ok(records.rowCount);
    assert.ok(!JSON.stringify([records.rows, publicData]).includes(input.key!));
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    await assert.rejects(
        run((c) =>
            requireProvider(
                c,
                { ...db, id: randomUUID() },
                workspace,
                first.id,
                1,
            ),
        ),
        { code: "PROVIDER_CREDENTIAL" },
    );
    const other = randomUUID();
    await db.pool.query("insert into workspaces(id,name) values($1,'Other')", [
        other,
    ]);
    await assert.rejects(
        run((c) => requireProvider(c, db, other, first.id, 1)),
        { status: 404 },
    );
    await db.pool.query("update model_providers set workspace_id=$1", [other]);
    await assert.rejects(
        run((c) => requireProvider(c, db, other, first.id, 1)),
        { code: "PROVIDER_CREDENTIAL" },
    );
    await db.pool.query(
        "update model_providers set workspace_id=$1,base_url=base_url||'/other'",
        [workspace],
    );
    await assert.rejects(read(), { code: "PROVIDER_CREDENTIAL" });
    await db.pool.query(
        "update model_providers set base_url=$1,protocol='anthropic'",
        [publicData.providers[0].baseUrl],
    );
    await assert.rejects(read(), { code: "PROVIDER_CREDENTIAL" });
    await db.pool.query("update model_providers set protocol='openai'");
    await chmod(file, 0o644);
    assert.equal((await directory()).providers[0].credential, "reauthorize");
    await chmod(file, 0o600);
    await rename(file, file + ".saved");
    assert.equal((await directory()).providers[0].credential, "reauthorize");
    await assert.rejects(read(), { code: "PROVIDER_CREDENTIAL" });
    assert.deepEqual(await provider(), first);
    await assert.rejects(stat(file), { code: "ENOENT" });
    await writeFile(file, "bad", { mode: 0o600 });
    const edit = {
        operationId: randomUUID(),
        providerId: first.id,
        revision: 1,
        key: randomUUID(),
    };
    await assert.rejects(provider(edit), { code: "MASTER_KEY_UNAVAILABLE" });
    assert.equal((await stat(file)).size, 3);
    await rename(file, file + ".invalid");
    await provider(edit);
    assert.ok((await read(2)).apiKey === edit.key);
    await assert.rejects(read(), { code: "PROVIDER_STALE" });
    await db.pool.query(
        "update model_providers set secret=jsonb_set(secret,'{payload}',to_jsonb('damaged'::text))",
    );
    assert.equal((await directory()).providers[0].credential, "reauthorize");
    await db.pool.query("update members set role='member'");
    await assert.rejects(provider(edit), { code: "FORBIDDEN" });
});

test("S10 主密钥路径不能指向备份、PG、符号链接或相对路径，显式匿名才允许无密钥连接", async (t) => {
    const { db, workspace, provider, directory, run, input } = await fixture(t);
    const file = join(db.root, "owner.key");
    await mkdir(join(db.root, "backups"), { recursive: true });
    process.env.SIDDHI_MASTER_KEY_FILE = file;
    const configured = await provider();
    await symlink(file, file + ".link");
    for (const path of [
        file + ".link",
        "relative.key",
        join(db.root, "backups", "bad.key"),
        join(db.root, "pgdata", "bad.key"),
    ]) {
        process.env.SIDDHI_MASTER_KEY_FILE = path;
        assert.equal(
            (await directory()).providers[0].credential,
            "reauthorize",
        );
        await assert.rejects(provider({ operationId: randomUUID() }), {
            code: "MASTER_KEY_UNAVAILABLE",
        });
    }
    process.env.SIDDHI_MASTER_KEY_FILE = file;
    await provider({
        operationId: randomUUID(),
        providerId: configured.id,
        revision: 1,
        key: undefined,
    });
    assert.ok(
        (await run((c) => requireProvider(c, db, workspace, configured.id, 2)))
            .apiKey === input.key,
    );
    await provider({
        operationId: randomUUID(),
        providerId: configured.id,
        revision: 2,
        anonymous: false,
        key: null,
    });
    assert.equal((await directory()).providers[0].credential, "missing");
    const missing = await provider({ operationId: randomUUID(), key: null });
    await assert.rejects(
        run((c) => requireProvider(c, db, workspace, missing.id, 1)),
        { code: "PROVIDER_CREDENTIAL" },
    );
    await provider({
        operationId: randomUUID(),
        providerId: missing.id,
        revision: 1,
        anonymous: true,
        key: null,
    });
    assert.equal(
        (await run((c) => requireProvider(c, db, workspace, missing.id, 2)))
            .apiKey,
        null,
    );
    await provider({
        operationId: randomUUID(),
        providerId: missing.id,
        revision: 2,
        anonymous: false,
        key: null,
    });
    await assert.rejects(
        run((c) => requireProvider(c, db, workspace, missing.id, 3)),
        { code: "PROVIDER_CREDENTIAL" },
    );
    for (const key of ["", " ", "a\nb"])
        assert.equal(
            providerChange.safeParse({ ...input, key }).success,
            false,
        );
});

test("S10 声明不可伪造；刷新合并同名、保留手填、失败和连通检查不覆盖清单；换源撤销模型与价格", async (t) => {
    const { workspace, member, run, provider, model, directory } =
        await fixture(t);
    const { id: providerId } = await provider();
    const request: CatalogRequest = {
        operationId: randomUUID(),
        providerId,
        providerRevision: 1,
        generation: 1,
        purpose: "catalog",
    };
    const refresh = (data: unknown[]) =>
        run((c) =>
            saveCatalog(c, workspace, request, parseCatalog({ data }), null),
        );
    const item = {
        id: "text-tools-vision",
        capabilities: { text: true, tools: false },
        metadata: { context_length: 8192 },
    };
    await refresh([item, item]);
    const initial = (await directory()).models[0];
    assert.equal(initial.enabled, false);
    assert.equal(initial.info.contextTokens, 8192);
    assert.deepEqual(initial.info.vision, {
        source: "unknown",
        supported: null,
    });
    const change: ModelChange = {
        ...initial,
        operationId: randomUUID(),
        modelId: initial.id,
        providerRevision: 1,
        enabled: true,
        isDefault: true,
        inputMicrosPerMillion: 0,
        outputMicrosPerMillion: 7,
    };
    await assert.rejects(model(change, member), { code: "FORBIDDEN" });
    await assert.rejects(
        model({ ...change, info: { ...initial.info, contextTokens: 42 } }),
        { status: 422 },
    );
    await assert.rejects(
        model({
            ...change,
            info: {
                ...initial.info,
                tools: { source: "provider", supported: true },
            },
        }),
        { status: 422 },
    );
    change.info.tools = { source: "manual", supported: true };
    await model(change);
    const ref = {
        providerId,
        modelId: initial.id,
        providerRevision: 1,
        modelRevision: 2,
    };
    assert.equal(
        (await run((c) => requireModel(c, workspace, ref)))
            .inputMicrosPerMillion,
        0,
    );
    await refresh([item]);
    await refresh([]);
    assert.equal((await directory()).models[0].revision, 2);
    await refresh([{ ...item, context_window: 4096 }]);
    await assert.rejects(
        run((c) => requireModel(c, workspace, ref)),
        { code: "MODEL_STALE" },
    );
    const snapshot = await directory();
    const saved = snapshot.models[0];
    assert.deepEqual(saved.info.tools, change.info.tools);
    assert.equal(saved.info.contextTokens, 4096);
    assert.equal(saved.revision, 3);
    assert.equal(saved.isDefault, true);
    for (const error of [
        "MODEL_AUTH",
        "MODEL_TIMEOUT",
        "MODEL_UNSUPPORTED",
        "unsafe upstream data",
        null,
    ]) {
        await run((c) =>
            saveCatalog(
                c,
                workspace,
                { ...request, purpose: error ? "catalog" : "probe" },
                null,
                error,
            ),
        );
        const current = await directory();
        assert.deepEqual(current.models, snapshot.models);
        assert.equal(
            current.providers[0].lastRefresh,
            snapshot.providers[0].lastRefresh,
        );
        assert.equal(current.providers[0].lastError === null, !error);
        assert.ok(!JSON.stringify(current).includes("unsafe upstream data"));
    }
    await provider({
        operationId: randomUUID(),
        providerId,
        revision: 1,
        baseUrl: "https://models.example:8443/v1",
        key: null,
    });
    await assert.rejects(refresh([item]), { code: "PROVIDER_STALE" });
    const next = await directory();
    assert.equal(next.providers[0].credential, "missing");
    assert.equal(next.providers[0].lastRefresh, null);
    assert.deepEqual(next.models[0], {
        ...saved,
        enabled: false,
        isDefault: false,
        info: emptyInfo(),
        revision: 4,
        inputMicrosPerMillion: null,
        outputMicrosPerMillion: null,
    });
    await assert.rejects(
        run((c) =>
            requireModel(c, workspace, {
                ...ref,
                providerRevision: 2,
                modelRevision: 4,
            }),
        ),
        { code: "MODEL_DISABLED" },
    );
});

test("S10 并发指定默认模型只保留一个，停用后不回退；手填模型不依赖清单", async (t) => {
    const { workspace, run, provider, model, directory } = await fixture(t);
    const providers = await Promise.all([
        provider(),
        provider({ operationId: randomUUID() }),
    ]);
    const create = (providerId: string): ModelChange => ({
        operationId: randomUUID(),
        providerId,
        providerRevision: 1,
        modelId: null,
        revision: 0,
        name: "manual",
        displayName: "手填",
        enabled: true,
        isDefault: true,
        info: emptyInfo(),
        inputMicrosPerMillion: null,
        outputMicrosPerMillion: null,
    });
    await Promise.all(providers.map((p) => model(create(p.id))));
    const { models } = await directory();
    assert.deepEqual(
        models.map((m) => m.isDefault),
        [true, false],
    );
    assert.equal(models[1].revision, 2);
    const current = models[0];
    await assert.rejects(model(create(current.providerId)), {
        code: "MODEL_EXISTS",
    });
    await provider({
        operationId: randomUUID(),
        providerId: current.providerId,
        revision: 1,
        enabled: false,
        key: null,
    });
    assert.equal(
        (await directory()).models.some((m) => m.isDefault),
        false,
    );
    await assert.rejects(
        run((c) =>
            requireModel(c, workspace, {
                providerId: current.providerId,
                providerRevision: 2,
                modelId: current.id,
                modelRevision: 2,
            }),
        ),
        { code: "PROVIDER_DISABLED" },
    );
});

test("S10 清单只采信明确能力和正整数，不按名称推断，拒绝歧义和无效响应", () => {
    for (const field of [
        "context_length",
        "context_window",
        "max_context_tokens",
        "contextWindow",
        "maxInputTokens",
        "contextLength",
    ]) {
        const [entry] = parseCatalog({
            data: [{ id: "tools", [field]: 8192 }],
        });
        assert.deepEqual(entry.info, {
            ...emptyInfo(),
            contextTokens: 8192,
            contextSource: "provider",
        });
    }
    for (const value of [0, -1, 1.2, "123", 2 ** 54]) {
        const [entry] = parseCatalog({
            data: [
                {
                    id: "vision",
                    context_length: value,
                    tools: true,
                    capabilities: { vision: "yes" },
                },
            ],
        });
        assert.deepEqual(entry.info, emptyInfo());
    }
    for (const data of [
        null,
        [null],
        [{ id: "x" }, { id: "x", context_length: 5 }],
        [{ id: "\ud800" }],
        [{ id: "" }],
    ])
        assert.throws(() => parseCatalog({ data }), {
            code: "CATALOG_INVALID",
        });
});
