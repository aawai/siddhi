// Opt-in: real in-flight create, lost browser response and same-operation reconciliation.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium, expect, type Route, type Response } from "@playwright/test";
import { openDatabase } from "../../src/database/instance.ts";
import { listen } from "../../src/server.ts";
import {
    createDocument,
    saveDocument,
    documentDetail,
} from "../../shared/documents.ts";
import { receipt } from "../../shared/items.ts";
import { reconciliation } from "../../shared/reconciliation.ts";
import { createTeam, ownerLogin } from "../e2e/session.ts";

assert.ok(process.argv[2], "需要证据目录");
const dir = resolve(process.argv[2]);
await mkdir(dir, { recursive: true, mode: 0o700 });
const now = () => new Date().toISOString();
const events: object[] = [];
const log = (event: string, data: object = {}) =>
    events.push({ at: now(), event, ...data });
const result = {
    started: now(),
    node: process.version,
    command:
        "node --import ./scripts/offline.ts --import reylo/register tests/lab/in-flight-evidence.ts <evidence-directory>",
    scope: "Isolated Chromium + loopback service + temporary PostgreSQL. Only first document POST forwarded unchanged via route.fetch and aborted in Chromium. No receipt interception. Synthetic test content. Not a physical outage, user sample or missing-target test.",
    events,
    passed: false,
};
const documents = "/api/v1/documents";
const original = { title: "发布说明", text: "送审前的正文" };
const local = { title: "本地补充", text: "提交后继续写的段落" };

async function run() {
    const root = await mkdtemp(join(dir, "db-"));
    const cleanup: (() => Promise<void>)[] = [
        () => rm(root, { recursive: true, force: true }),
    ];
    const errors: unknown[] = [];
    try {
        const db = await openDatabase(root);
        cleanup.push(db.stop);
        const server = await listen({
            database: () => db,
            ready: db.ready,
            port: 0,
            log: () => {},
        });
        cleanup.push(server.stop);
        const baseURL = `http://127.0.0.1:${server.port}`;
        const browser = await chromium.launch();
        cleanup.push(() => browser.close());
        log("start", {
            baseURL,
            chromium: browser.version(),
            postgres: (await db.pool.query("show server_version")).rows[0],
            timeout: (await db.pool.query("show lock_timeout")).rows[0],
        });
        const page = await browser.newPage({
            baseURL,
            viewport: { width: 1440, height: 900 },
        });
        page.setDefaultTimeout(8000);
        const title = page.getByLabel("文档标题");
        const body = page.getByLabel("文档正文");
        const button = (name: string) =>
            page.getByRole("button", { name, exact: true });
        const save = button("保存文档");
        async function edit(draft: typeof original) {
            await title.fill(draft.title);
            await body.click();
            await page.keyboard.press("Control+a");
            await page.keyboard.insertText(draft.text);
            await expect(body).toHaveText(draft.text);
        }
        async function screen(file: string) {
            await page.screenshot({ path: join(dir, file) });
            log("screen", {
                file,
                path: new URL(page.url()).pathname,
                title: await title.inputValue(),
                text: await body.innerText(),
                writes: writes.length,
                checks: checks.length,
            });
        }
        await ownerLogin(page);
        const projectId = new URL(
            await createTeam(page, "在途核对小组", "在途核对项目"),
        ).pathname
            .split("/")
            .at(-1);
        await page.getByRole("link", { name: "写文档" }).click();
        await edit(original);
        const workspaceId = new URL(page.url()).pathname.split("/")[2];
        const writes: string[] = [];
        const checks: Response[] = [];
        const failures: string[] = [];
        page.on("request", (req) => {
            const path = new URL(req.url()).pathname;
            if (
                req.method() === "POST" &&
                (path === documents || path.startsWith(documents + "/"))
            ) {
                writes.push(path);
                log("browser write", { path, payload: req.postDataJSON() });
            }
        });
        page.on("requestfailed", (req) => {
            const path = new URL(req.url()).pathname;
            if (path === documents || path.endsWith("/check")) {
                failures.push(path);
                log("browser failure", {
                    path,
                    error: req.failure()?.errorText,
                });
            }
        });
        page.on("response", (res) => {
            if (new URL(res.url()).pathname.endsWith("/check"))
                checks.push(res);
        });
        // Each independent SHARE lock delays one INSERT in the same service
        // transaction. Handoff keeps each wait below the normal 1500 ms limit.
        const beforeGates = cleanup.length;
        const gates = [];
        for (const table of [
            "documents",
            "document_revisions",
            "document_blocks",
        ]) {
            const client = await db.pool.connect();
            let held = true;
            const release = async () => {
                if (!held) return;
                try {
                    await client.query("rollback");
                } finally {
                    held = false;
                    client.release();
                }
                log("gate released", { table });
            };
            cleanup.push(release);
            await client.query("begin");
            await client.query(`lock table ${table} in share mode`);
            const pid = (await client.query("select pg_backend_pid() pid"))
                .rows[0].pid;
            gates.push({ table, pid, release });
            log("gate held", { table, pid });
        }
        let receive!: (route: Route) => void;
        const held = new Promise<Route>((resolve) => {
            receive = resolve;
        });
        await page.route(documents, (route) => receive(route), { times: 1 });
        const sent = page.waitForRequest(documents);
        await save.click();
        await sent;
        const route = await held;
        const snapshot = createDocument.parse(route.request().postDataJSON());
        const { operationId } = snapshot;
        assert.equal(snapshot.workspaceId, workspaceId);
        assert.equal(snapshot.projectId, projectId);
        assert.equal(snapshot.title, original.title);
        const check = `${baseURL}/api/v1/workspaces/${workspaceId}/receipts/document.create/${operationId}/check?target=${projectId}`;
        let writer: number | undefined;
        async function blocked(gate: { table: string; pid: number }) {
            const { table, pid } = gate;
            const inspect = async () =>
                (
                    await db.pool.query(
                        `
                with op as (select hashtextextended(concat_ws(':',$1::text,user_id::text,'document.create',$2::text),0) k from sessions)
                select w.pid writer, w.mode waiting, a.granted operation_lock, pg_blocking_pids(w.pid) blockers
                from pg_locks w join pg_locks a on a.pid=w.pid cross join op
                where w.relation=$3::regclass and not w.granted and w.mode='RowExclusiveLock'
                and $4=any(pg_blocking_pids(w.pid)) and a.locktype='advisory' and a.granted and a.objsubid=1
                and a.classid::bigint=((k>>32)&4294967295) and a.objid::bigint=(k&4294967295)`,
                        [workspaceId, operationId, table, pid],
                    )
                ).rows;
            await expect
                .poll(async () => (await inspect()).length, {
                    intervals: [10, 20],
                    timeout: 900,
                })
                .toBe(1);
            const [row] = await inspect();
            writer ??= row.writer;
            assert.equal(row.writer, writer);
            log("service holds matching operation lock", {
                table,
                operationId,
                ...row,
            });
        }
        async function verifyCheck(index: number) {
            await expect
                .poll(() => checks.length, {
                    intervals: [10, 20],
                    timeout: 1800,
                })
                .toBeGreaterThan(index);
            const response = checks[index];
            assert.equal(response.url(), check);
            assert.equal(response.request().method(), "POST");
            assert.deepEqual(response.request().postDataJSON(), snapshot);
            assert.equal(response.status(), 200);
            const value = reconciliation.parse(await response.json());
            log("browser check", {
                index: index + 1,
                path: check.slice(baseURL.length),
                status: response.status(),
                frozenSnapshot: true,
                value,
            });
            return value;
        }
        async function attempt(phase: string) {
            await title.press("Control+s");
            await expect(save).toHaveCount(0);
            await expect(button("重试原保存")).toHaveCount(0);
            assert.deepEqual(writes, [documents]);
            log("Ctrl+S", {
                phase,
                writes: writes.length,
                saveButtons: await save.count(),
                retryButtons: await button("重试原保存").count(),
            });
        }
        const forwarded = route.fetch({ maxRedirects: 0, maxRetries: 0 });
        cleanup.splice(beforeGates, 0, async () => {
            await Promise.allSettled([forwarded]);
        });
        await blocked(gates[0]);
        await edit(local);
        await route.abort("failed");
        for (let i = 0; i < 6; i++) {
            assert.deepEqual(await verifyCheck(i), { state: "processing" });
            if (i === 1 || i === 3) {
                const next = i === 1 ? 1 : 2;
                await gates[next - 1].release();
                await blocked(gates[next]);
            }
            if (i === 1) {
                await expect(button("正在核对…")).toBeDisabled();
                await attempt("checking");
                await screen("01-processing.png");
            }
        }
        const unknown = page.getByText("保存结果未知", { exact: true });
        await expect(unknown).toBeVisible();
        await attempt("unknown");
        await expect(unknown).toBeVisible();
        await expect(button("继续核对")).toBeEnabled();
        await screen("02-unknown.png");
        await blocked(gates[2]);
        await gates[2].release();
        const lost = await forwarded;
        assert(lost.ok());
        const first = receipt.parse(await lost.json());
        log("forwarded response discarded", {
            status: lost.status(),
            receipt: first,
        });
        assert.equal(first.operationId, operationId);
        assert.equal(first.revision, 1);
        assert.deepEqual(failures, [documents]);
        assert.equal(checks.length, 6);
        await button("继续核对").click();
        assert.deepEqual(await verifyCheck(6), {
            state: "committed",
            receipt: first,
        });
        await expect(
            page.getByText("有未保存的编辑", { exact: true }),
        ).toBeVisible();
        await expect(title).toHaveValue(local.title);
        await expect(body).toHaveText(local.text);
        await expect(save).toBeEnabled();
        await screen("03-reconciled.png");
        const path = `${documents}/${first.id}`;
        async function readRevision(revision: number, draft: typeof original) {
            const response = await page.request.get(path);
            await expect(response).toBeOK();
            const detail = documentDetail.parse(await response.json());
            const counts = (
                await db.pool.query(
                    `select (select count(*)::int from documents) documents,
                (select count(*)::int from document_revisions) revisions,
                (select count(*)::int from receipts where operation_id=$1) original_receipts,
                (select count(*)::int from audit where operation_id=$1) original_audits`,
                    [operationId],
                )
            ).rows[0];
            log("persisted", {
                counts,
                id: detail.id,
                revision: detail.revision,
                versions: detail.versions.length,
                title: detail.title,
                body: detail.body,
                digest: detail.digest,
            });
            assert.deepEqual(counts, {
                documents: 1,
                revisions: revision,
                original_receipts: 1,
                original_audits: 1,
            });
            assert.equal(detail.id, first.id);
            assert.equal(detail.revision, revision);
            assert.equal(detail.versions.length, revision);
            assert.equal(detail.title, draft.title);
            expect(detail.body).toEqual({
                type: "doc",
                content: [
                    {
                        type: "paragraph",
                        attrs: { blockId: expect.any(String) },
                        content: [{ type: "text", text: draft.text }],
                    },
                ],
            });
            return detail;
        }
        const detail = await readRevision(1, original);
        assert.deepEqual(detail.body, snapshot.body);
        assert.deepEqual(writes, [documents]);
        log("explicit next revision");
        const updated = page.waitForResponse(
            (res) =>
                res.url() === baseURL + path &&
                res.request().method() === "POST",
        );
        await save.click();
        const response = await updated;
        assert(response.ok());
        const second = receipt.parse(await response.json());
        const update = saveDocument.parse(response.request().postDataJSON());
        assert.deepEqual(update.base, { revision: 1, digest: detail.digest });
        assert.notEqual(update.operationId, operationId);
        assert.deepEqual(second, {
            operationId: update.operationId,
            id: first.id,
            revision: 2,
        });
        log("new save response", {
            status: response.status(),
            receipt: second,
        });
        await expect(
            page.getByText("修订 2 · 已保存", { exact: true }),
        ).toBeVisible();
        await expect(save).toBeDisabled();
        await screen("04-saved.png");
        assert.deepEqual((await readRevision(2, local)).body, update.body);
        assert.deepEqual(writes, [documents, path]);
        assert.equal(checks.length, 7);
        assert.deepEqual(failures, [documents]);
    } catch (error) {
        errors.push(error);
    }
    for (const close of cleanup.reverse()) {
        try {
            await close();
        } catch (error) {
            errors.push(error);
        }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length) throw new AggregateError(errors);
    log("cleaned up");
}
try {
    await run();
    result.passed = true;
} finally {
    await writeFile(
        join(dir, "evidence.json"),
        JSON.stringify({ ...result, finished: now() }, null, 2) + "\n",
    );
}
