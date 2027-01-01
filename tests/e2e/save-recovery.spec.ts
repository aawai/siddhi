import {
    expect,
    test,
    type Page,
    type Request,
    type Route,
} from "@playwright/test";
import { createDocument, documentDetail } from "../../shared/documents.ts";
import { id } from "../../shared/identity.ts";
import { receipt } from "../../shared/items.ts";
import { createTeam, ownerLogin } from "./session.ts";

const documents = "/api/v1/documents";
const original = { title: "发布说明", text: "送审前的正文" };
const local = { title: "本地补充", text: "提交后继续写的段落" };
const remote = { title: "异地校订", text: "另一标签页的修订" };
const save = (page: Page) =>
    page.getByRole("button", { name: "保存文档", exact: true });
const title = (page: Page) => page.getByLabel("文档标题");
const body = (page: Page) => page.getByLabel("文档正文");

async function edit(page: Page, draft: typeof original) {
    await title(page).fill(draft.title);
    await body(page).click();
    await page.keyboard.press("Control+a");
    await page.keyboard.insertText(draft.text);
    await expect(body(page)).toHaveText(draft.text);
}
function paragraph(text: string) {
    return {
        type: "doc",
        content: [
            {
                type: "paragraph",
                attrs: { blockId: expect.any(String) },
                content: [{ type: "text", text }],
            },
        ],
    };
}
async function saved(
    page: Page,
    documentId: string,
    revision: number,
    draft: typeof original,
) {
    await expect(page).toHaveURL(`/documents/${documentId}`);
    await expect(
        page.getByText(`修订 ${revision} · 已保存`, { exact: true }),
    ).toBeVisible();
    await expect(title(page)).toHaveValue(draft.title);
    await expect(body(page)).toHaveText(draft.text);
    await expect(save(page)).toBeDisabled();
}
async function readRevision(
    page: Page,
    documentId: string,
    revision: number,
    draft: typeof original,
) {
    const response = await page.request.get(`${documents}/${documentId}`);
    expect(response.ok()).toBe(true);
    const detail = documentDetail.parse(await response.json());
    expect(detail).toMatchObject({
        id: documentId,
        revision,
        title: draft.title,
    });
    expect(detail.versions).toHaveLength(revision);
    expect(detail.body).toEqual(paragraph(draft.text));
    return detail;
}

async function holdSave(page: Page, path: string) {
    let hold!: (route: Route) => void;
    const pending = new Promise<Route>((resolve) => {
        hold = resolve;
    });
    await page.route(path, hold, { times: 1 });
    await save(page).click();
    return pending;
}

async function start(page: Page, name: string) {
    await ownerLogin(page);
    const project = new URL(
        await createTeam(page, `${name}小组`, `${name}项目`),
    );
    const projectId = id.parse(project.pathname.split("/").at(-1));
    await page.getByRole("link", { name: "写文档" }).click();
    await edit(page, original);
    const workspaceId = id.parse(new URL(page.url()).pathname.split("/")[2]);
    const writes: Request[] = [];
    const checks: Request[] = [];
    page.on("request", (request) => {
        if (request.method() !== "POST") return;
        const { pathname } = new URL(request.url());
        if (pathname === documents || pathname.startsWith(documents + "/"))
            writes.push(request);
        if (pathname.endsWith("/check")) checks.push(request);
    });
    // Hold only the first create. Later retries and the other tab use the real API.
    const route = await holdSave(page, documents);
    const request = route.request();
    const snapshot = createDocument.parse(request.postDataJSON());
    const { operationId } = snapshot;
    expect(snapshot).toEqual({
        operationId,
        workspaceId,
        projectId,
        private: false,
        title: original.title,
        body: paragraph(original.text),
    });
    const check = `/api/v1/workspaces/${workspaceId}/receipts/document.create/${operationId}/check?target=${projectId}`;
    function expectChecks(payload: typeof snapshot | null, requests = checks) {
        expect(requests.length).toBeGreaterThan(0);
        for (const request of requests) {
            expect(request.url()).toBe(new URL(check, page.url()).href);
            expect(request.postDataJSON()).toEqual(payload);
        }
    }
    async function expectDocuments(ids: string[]) {
        const response = await page.request.get(
            `/api/v1/workspaces/${workspaceId}/documents`,
        );
        expect(response.ok()).toBe(true);
        expect(await response.json()).toEqual(
            ids.map((id) =>
                expect.objectContaining({ id, workspaceId, projectId }),
            ),
        );
    }
    return {
        route,
        snapshot,
        check,
        checks,
        writes,
        expectChecks,
        expectDocuments,
    };
}

for (const apply of [false, true]) {
    test(`S06: first save waits for Markdown ${apply ? "application" : "cancellation"}`, async ({
        page,
    }) => {
        const { route, writes, expectDocuments } = await start(
            page,
            apply ? "源码应用" : "源码取消",
        );
        await page
            .getByRole("button", { name: "Markdown", exact: true })
            .click();
        const field = page.getByRole("textbox", { name: "Markdown 源码" });
        await field.fill(local.text);
        const response = await route.fetch();
        const first = receipt.parse(await response.json());
        await route.fulfill({ response });
        await expect(
            page
                .getByText("请应用或取消 Markdown 编辑", { exact: true })
                .first(),
        ).toBeVisible();
        await expect(field).toHaveValue(local.text);
        await expect(field).toBeFocused();
        if (apply) {
            await page.getByRole("button", { name: "应用到正文" }).click();
            await expect(body(page)).toHaveText(local.text);
            await expect(save(page)).toBeEnabled();
            await readRevision(page, first.id, 1, original);
            await save(page).click();
            await saved(page, first.id, 2, { ...original, text: local.text });
        } else {
            await page
                .getByRole("button", { name: "取消", exact: true })
                .click();
            await saved(page, first.id, 1, original);
        }
        expect(writes).toHaveLength(apply ? 2 : 1);
        await expectDocuments([first.id]);
    });
}

test("S06: lost create response waits for Markdown before comparing a newer revision", async ({
    page,
    context,
}) => {
    const { route, snapshot, expectChecks } = await start(page, "源码核对");
    const first = receipt.parse(await (await route.fetch()).json());
    await page.getByRole("button", { name: "Markdown", exact: true }).click();
    const field = page.getByRole("textbox", { name: "Markdown 源码" });
    await field.fill(local.text);
    await route.abort();
    await expect(
        page.getByText("请应用或取消 Markdown 编辑", { exact: true }).first(),
    ).toBeVisible();
    expectChecks(snapshot);
    const other = await context.newPage();
    await other.goto("/documents/" + first.id);
    await edit(other, remote);
    await save(other).click();
    await saved(other, first.id, 2, remote);
    await other.close();
    await expect(field).toHaveValue(local.text);
    await page.getByRole("button", { name: "应用到正文" }).click();
    const conflict = page
        .getByRole("alert")
        .filter({ hasText: "文档已被修改" });
    await expect(conflict).toContainText(local.text);
    await expect(conflict).toContainText(remote.text);
    await conflict
        .getByRole("button", { name: "保留草稿，基于新版继续编辑" })
        .click();
    await save(page).click();
    await saved(page, first.id, 3, { ...original, text: local.text });
});

test("S06: discarding later edits after recovering a create opens the exact document across reload", async ({
    page,
    context,
}) => {
    const { route, writes, expectDocuments } = await start(
        page,
        "放弃后续编辑",
    );
    const first = receipt.parse(await (await route.fetch()).json());
    await edit(page, local);
    const other = await context.newPage();
    await other.goto(`/documents/${first.id}`);
    await edit(other, remote);
    await save(other).click();
    await saved(other, first.id, 2, remote);
    await other.close();
    await route.abort();
    await page.getByRole("button", { name: "放弃草稿，读取新版" }).click();
    await saved(page, first.id, 2, remote);
    await page.reload();
    await saved(page, first.id, 2, remote);
    await edit(page, local);
    await save(page).click();
    await saved(page, first.id, 3, local);
    expect(writes.map((r) => new URL(r.url()).pathname)).toEqual([
        documents,
        `${documents}/${first.id}`,
    ]);
    await expectDocuments([first.id]);
});

for (const resume of [false, true]) {
    test(
        "S06 保存时改回已提交版本不产生新修订或同内容草稿 · " +
            (resume ? "丢响应后重开" : "收到响应"),
        async ({ page, context }) => {
            const { route, writes } = await start(
                page,
                resume ? "同稿查单" : "同稿回执",
            );
            const created = await route.fetch();
            const first = receipt.parse(await created.json());
            await route.fulfill({ response: created });
            await saved(page, first.id, 1, original);
            const path = documents + "/" + first.id;
            const submitted = { ...original, title: "第二次校订" };
            await title(page).fill(submitted.title);
            const pending = await holdSave(page, path);
            const response = await pending.fetch();
            await expect(response).toBeOK();
            await title(page).fill("暂时改写");
            await title(page).fill(submitted.title);
            await expect(page.getByText(/已加密保留本机草稿/)).toBeVisible();
            let active = page;
            if (resume) {
                await page.route(
                    /\/receipts\/document\.save\/[^/]+\/check\?/,
                    (r) => r.abort(),
                    { times: 1 },
                );
                await pending.abort();
                await expect(
                    page.getByRole("button", { name: "继续核对" }),
                ).toBeEnabled();
                const url = page.url();
                await page.close();
                active = await context.newPage();
                const checked = active.waitForResponse(
                    /\/receipts\/document\.save\/[^/]+\/check\?/,
                );
                await active.goto(url);
                expect((await checked).request().postData()).toBe("null");
            } else await pending.fulfill({ response });
            await saved(active, first.id, 2, submitted);
            await expect(
                active.getByRole("region", { name: "本机草稿" }),
            ).toHaveCount(0);
            await readRevision(active, first.id, 2, submitted);
            expect(writes).toHaveLength(2);
        },
    );
}

test("S06: reloading with later unsaved edits recovers the confirmed create", async ({
    page,
}) => {
    const { route, writes, check, expectDocuments } = await start(
        page,
        "后续编辑刷新",
    );
    const response = await route.fetch();
    const first = receipt.parse(await response.json());
    await edit(page, local);
    await route.fulfill({ response });
    await expect(save(page)).toBeEnabled();
    await expect(body(page)).toHaveText(local.text);
    const checked = page.waitForResponse(check);
    page.once("dialog", (dialog) => dialog.accept());
    await page.reload();
    expect((await checked).request().postData()).toBe("null");
    await saved(page, first.id, 1, original);
    expect(writes).toHaveLength(1);
    await expectDocuments([first.id]);
});

test("S06: stale writes wait for Markdown and failed conflict reads retry only the latest revision", async ({
    page,
    context,
}) => {
    const { route, writes, checks } = await start(page, "过期读取");
    // Miss invalidations so the save actually reaches a stale head. Only
    // the subscription is down; the 409 and reads come from the API.
    await page.route("**/documents/*/live?*", (route) => route.abort());
    const created = await route.fetch();
    const first = receipt.parse(await created.json());
    await route.fulfill({ response: created });
    await saved(page, first.id, 1, original);
    const path = `${documents}/${first.id}`;
    const other = await context.newPage();
    await other.goto(`/documents/${first.id}`);
    await edit(other, remote);
    await save(other).click();
    await saved(other, first.id, 2, remote);
    await edit(page, local);
    const stale = await holdSave(page, path);
    const rejected = await stale.fetch();
    expect(rejected.status()).toBe(409);
    expect(await rejected.json()).toMatchObject({
        error: { code: "DOCUMENT_STALE" },
    });
    await page.getByRole("button", { name: "Markdown", exact: true }).click();
    const markdown = "在源码中继续撰写";
    await page.getByRole("textbox", { name: "Markdown 源码" }).fill(markdown);
    const reads: string[] = [];
    await page.route(path, (r) => {
        reads.push(r.request().method());
        return reads.length <= 2 ? r.abort() : r.continue();
    });
    await stale.fulfill({ response: rejected });
    await expect(
        page.getByText("请应用或取消 Markdown 编辑", { exact: true }).first(),
    ).toBeVisible();
    expect(reads).toEqual([]);
    const next = { ...remote, text: "源码窗口打开期间的新修订" };
    await edit(other, next);
    await save(other).click();
    await saved(other, first.id, 3, next);
    await other.close();
    await page.getByRole("button", { name: "应用到正文" }).click();
    const retry = page.getByRole("button", { name: "重新读取最新修订" });
    await retry.click();
    await expect(retry).toBeEnabled();
    await expect(body(page)).toHaveText(markdown);
    await retry.click();
    const conflict = page
        .getByRole("alert")
        .filter({ hasText: "文档已被修改" });
    await expect(conflict).toContainText("最新修订 3");
    await expect(conflict).toContainText(next.text);
    await expect(conflict).toContainText(markdown);
    expect(reads).toEqual(["GET", "GET", "GET"]);
    expect(checks).toHaveLength(0);
    expect(writes).toHaveLength(2);
    await conflict
        .getByRole("button", { name: "保留草稿，基于新版继续编辑" })
        .click();
    await save(page).click();
    await saved(page, first.id, 4, { ...local, text: markdown });
    expect(writes[2].postDataJSON().base.revision).toBe(3);
});

test("S06: reopening Markdown during the post-save read requires another authorized read after cancel", async ({
    page,
    context,
}) => {
    const { route, writes } = await start(page, "源码重开");
    const created = await route.fetch();
    const first = receipt.parse(await created.json());
    await route.fulfill({ response: created });
    await saved(page, first.id, 1, original);
    const path = documents + "/" + first.id;
    await edit(page, local);
    const saving = await holdSave(page, path);
    const response = await saving.fetch();
    const markdown = page.getByRole("button", {
        name: "Markdown",
        exact: true,
    });
    const cancel = page.getByRole("button", { name: "取消", exact: true });
    const waiting = page
        .getByText("请应用或取消 Markdown 编辑", { exact: true })
        .first();
    await markdown.click();
    await saving.fulfill({ response });
    await expect(waiting).toBeVisible();
    let hold!: (route: Route) => void;
    const reading = new Promise<Route>((resolve) => {
        hold = resolve;
    });
    await page.route(path, hold, { times: 1 });
    await cancel.click();
    const request = await reading;
    const old = await request.fetch();
    await markdown.click();
    const field = page.getByRole("textbox", { name: "Markdown 源码" });
    await field.fill("取消前保留");
    await request.fulfill({ response: old });
    await expect(waiting).toBeVisible();
    const other = await context.newPage();
    await other.goto("/documents/" + first.id);
    await edit(other, remote);
    await save(other).click();
    await saved(other, first.id, 3, remote);
    await other.close();
    await expect(field).toHaveValue("取消前保留");
    const refreshed = page.waitForResponse(path);
    await cancel.click();
    expect((await refreshed).status()).toBe(200);
    await saved(page, first.id, 3, remote);
    expect(writes).toHaveLength(2);
});

test("S06: a failed read after Markdown application keeps the edit and checks without writing again", async ({
    page,
}) => {
    const { route, writes, snapshot, expectChecks } = await start(
        page,
        "源码读取中断",
    );
    const response = await route.fetch();
    const first = receipt.parse(await response.json());
    await page.getByRole("button", { name: "Markdown", exact: true }).click();
    await page.getByRole("textbox", { name: "Markdown 源码" }).fill(local.text);
    await route.fulfill({ response });
    await expect(
        page.getByText("请应用或取消 Markdown 编辑", { exact: true }).first(),
    ).toBeVisible();
    await page.route(documents + "/" + first.id, (r) => r.abort(), {
        times: 1,
    });
    await page.getByRole("button", { name: "应用到正文" }).click();
    await page.getByRole("button", { name: "继续核对" }).click();
    await expect(save(page)).toBeEnabled();
    await expect(body(page)).toHaveText(local.text);
    expectChecks(snapshot);
    expect(writes).toHaveLength(1);
    await readRevision(page, first.id, 1, original);
});

test("S06: automatic reload invalidates the previous editor selection", async ({
    page,
    context,
}) => {
    const { route } = await start(page, "新版选区");
    const response = await route.fetch();
    const first = receipt.parse(await response.json());
    await route.fulfill({ response });
    await saved(page, first.id, 1, original);
    const path = documents + "/" + first.id;
    await title(page).fill(local.title);
    const saveRoute = await holdSave(page, path);
    await body(page).click();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Shift+End");
    await expect
        .poll(() => page.evaluate<string>("getSelection().toString()"))
        .toBe(original.text);
    const result = await saveRoute.fetch();
    const other = await context.newPage();
    await other.goto("/documents/" + first.id);
    await saved(other, first.id, 2, { ...original, title: local.title });
    await edit(other, remote);
    await save(other).click();
    await saved(other, first.id, 3, remote);
    await other.close();
    await saveRoute.fulfill({ response: result });
    await saved(page, first.id, 3, remote);
    const ask = page.getByRole("button", { name: "选区提问" });
    await expect(ask).toBeDisabled();
    await body(page).click();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Shift+End");
    await expect(ask).toBeEnabled();
});

test("S06: oversized offline create is never sent and a shorter draft saves normally", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    await page.getByRole("link", { name: "写文档" }).click();
    await title(page).fill(original.title);
    // Below one million characters but above 1 MiB in UTF-8 once wrapped in JSON.
    await body(page).fill("稿".repeat(349510));
    await expect(save(page)).toBeEnabled();
    const requests: Request[] = [];
    page.on("request", (request) => {
        if (request.method() === "POST") requests.push(request);
    });
    await context.setOffline(true);
    await save(page).click();
    await expect(
        page.getByText("内容不能超过 1 MiB", { exact: true }),
    ).toBeVisible();
    await expect(save(page)).toBeEnabled();
    expect(requests).toHaveLength(0);
    expect(await page.evaluate("Object.keys(sessionStorage)")).toEqual([]);
    await context.setOffline(false);
    await body(page).fill(original.text);
    await expect(body(page)).toHaveText(original.text);
    const created = page.waitForResponse(documents);
    await save(page).click();
    const first = receipt.parse(await (await created).json());
    await saved(page, first.id, 1, original);
    await readRevision(page, first.id, 1, original);
    const writes = requests.filter(
        (request) =>
            !/^\/api\/v1\/workspaces\/[a-f0-9-]+\/inbox\/visits$/.test(
                new URL(request.url()).pathname,
            ),
    );
    expect(writes.map((request) => new URL(request.url()).pathname)).toEqual([
        documents,
    ]);
});

test("S06: a negative check allows only the frozen create; later edits save as a new revision", async ({
    page,
}) => {
    const { route, snapshot, check, writes, expectChecks, expectDocuments } =
        await start(page, "原稿重试");
    await edit(page, local);
    const checked = page.waitForResponse(check);
    await route.abort();
    const result = await (await checked).json();
    expect(result).toEqual({ state: "absent", retryToken: expect.any(String) });
    await expect(page.getByText("确认未提交", { exact: true })).toBeVisible();
    expectChecks(snapshot);
    await expectDocuments([]);
    expect(writes).toHaveLength(1);
    const created = page.waitForResponse(documents);
    await page.getByRole("button", { name: "重试原保存" }).click();
    const response = await created;
    expect(response.request().postDataJSON()).toEqual(snapshot);
    expect(await response.request().headerValue("X-Document-Retry")).toBe(
        result.retryToken,
    );
    const first = receipt.parse(await response.json());
    expect(first).toMatchObject({
        operationId: snapshot.operationId,
        revision: 1,
    });
    await expect(
        page.getByText("有未保存的编辑", { exact: true }),
    ).toBeVisible();
    await expect(title(page)).toHaveValue(local.title);
    await expect(body(page)).toHaveText(local.text);
    const detail = await readRevision(page, first.id, 1, original);
    expect(detail.body).toEqual(snapshot.body);
    await save(page).click();
    await saved(page, first.id, 2, local);
    expect(writes).toHaveLength(3);
    expect(writes[2].postDataJSON().base).toEqual({
        revision: 1,
        digest: detail.digest,
    });
    await readRevision(page, first.id, 2, local);
    await expectDocuments([first.id]);
});

test("S06: processing expires to unknown; rechecking a missing target never resubmits", async ({
    page,
}) => {
    const {
        route,
        snapshot,
        check,
        checks,
        writes,
        expectChecks,
        expectDocuments,
    } = await start(page, "在途核对");
    // Model an operation that holds its lock for the entire polling window.
    await page.route(check, (route) =>
        route.fulfill({ json: { state: "processing" } }),
    );
    const polled = page.waitForRequest(
        (request) =>
            request.url() === new URL(check, page.url()).href &&
            checks.length >= 2,
    );
    await route.abort();
    await polled;
    await expect(
        page.getByRole("button", { name: "正在核对…" }),
    ).toBeDisabled();
    await title(page).press("Control+s");
    await expect(page.getByText("保存结果未知", { exact: true })).toBeVisible();
    await title(page).press("Control+s");
    await expect(save(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "重试原保存" })).toHaveCount(
        0,
    );
    expect(writes).toHaveLength(1);
    await page.unroute(check);
    await page.route(check, (route) => route.abort("timedout"), { times: 1 });
    await page.getByRole("button", { name: "继续核对" }).click();
    await expect(
        page.getByText("连接中断，请检查网络或服务状态后重试。", {
            exact: true,
        }),
    ).toBeVisible();
    await expect(page.getByText("保存结果未知", { exact: true })).toBeVisible();
    await expect(body(page)).toHaveText(original.text);
    await expect(save(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "重试原保存" })).toHaveCount(
        0,
    );
    expect(writes).toHaveLength(1);
    // A check against an inaccessible target returns the real API's opaque 404.
    await page.route(check, async (route) => {
        const url = new URL(route.request().url());
        url.searchParams.set("target", crypto.randomUUID());
        const response = await route.fetch({ url: url.href, postData: "null" });
        await route.fulfill({ response });
    });
    const denied = page.waitForResponse(check);
    await page.getByRole("button", { name: "继续核对" }).click();
    expect((await denied).status()).toBe(404);
    await expect(
        page.getByRole("heading", { name: "文档不可用" }),
    ).toBeVisible();
    await expect(body(page)).toHaveCount(0);
    await expect(title(page)).toHaveCount(0);
    await expect(save(page)).toHaveCount(0);
    await expect(page.getByRole("button", { name: "重试原保存" })).toHaveCount(
        0,
    );
    expectChecks(snapshot);
    expect(writes).toHaveLength(1);
    await expectDocuments([]);
});

test("S06: refresh checks only the stored operation ID; retyping requires a fresh create", async ({
    page,
}) => {
    const {
        route,
        snapshot,
        check,
        checks,
        writes,
        expectChecks,
        expectDocuments,
    } = await start(page, "刷新核对");
    await route.abort();
    await expect(
        page.getByRole("button", { name: "重试原保存" }),
    ).toBeVisible();
    expectChecks(snapshot);
    const previous = checks.length;
    const storage = "Object.fromEntries(Object.entries(sessionStorage))";
    const headers = route.request().headers();
    const marker = [
        "siddhi.create",
        headers["x-expected-epoch"],
        headers["x-expected-user-id"],
        snapshot.workspaceId,
        snapshot.projectId,
    ].join(":");
    expect(await page.evaluate(storage)).toEqual({
        [marker]: snapshot.operationId,
    });
    const checked = page.waitForResponse(check);
    page.once("dialog", (dialog) => dialog.accept());
    await page.reload();
    expect(await (await checked).json()).toEqual({
        state: "absent",
        retryToken: null,
    });
    await expect(page.getByText(/上次未保存，无法重发原请求/)).toBeVisible();
    expectChecks(null, checks.slice(previous));
    expect(await page.evaluate(storage)).toEqual({});
    await expect(title(page)).toHaveValue("");
    await expect(body(page)).toHaveText("");
    await expect(save(page)).toBeDisabled();
    await expectDocuments([]);
    await edit(page, local);
    expect(writes).toHaveLength(1);
    const created = page.waitForResponse(documents);
    await save(page).click();
    const first = receipt.parse(await (await created).json());
    expect(first.operationId).not.toBe(snapshot.operationId);
    expect(first.operationId).toBe(writes[1].postDataJSON().operationId);
    await saved(page, first.id, 1, local);
    expect(writes).toHaveLength(2);
    await readRevision(page, first.id, 1, local);
    await expectDocuments([first.id]);
});

for (const changed of [false, true]) {
    test(`S06: lost create response and remote edit ${changed ? "preserve a conflicting draft" : "load the latest revision"}`, async ({
        page,
        context,
    }) => {
        const {
            route,
            snapshot,
            check,
            writes,
            expectChecks,
            expectDocuments,
        } = await start(page, changed ? "并列冲突" : "远端新版");
        const committed = await route.fetch();
        const first = receipt.parse(await committed.json());
        expect(first).toMatchObject({
            operationId: snapshot.operationId,
            revision: 1,
        });
        const detail = await readRevision(page, first.id, 1, original);
        expect(detail.body).toEqual(snapshot.body);
        if (changed) await edit(page, local);
        // Synchronize on the real verification request. Do not leave the
        // create pending across another tab's startup and race its timeout.
        let hold!: (route: Route) => void;
        const verification = new Promise<Route>((resolve) => {
            hold = resolve;
        });
        await page.route(check, hold, { times: 1 });
        await route.abort();
        const lookup = await verification;
        const other = await context.newPage();
        await other.goto(`/documents/${first.id}`);
        await saved(other, first.id, 1, original);
        await edit(other, remote);
        await save(other).click();
        await saved(other, first.id, 2, remote);
        await other.close();
        const latest = await readRevision(page, first.id, 2, remote);
        const checked = page.waitForResponse(check);
        await lookup.continue();
        expect(await (await checked).json()).toEqual({
            state: "committed",
            receipt: first,
        });
        expectChecks(snapshot);
        if (changed) {
            const conflict = page
                .getByRole("alert")
                .filter({ hasText: "文档已被修改，本地草稿已保留" });
            await expect(conflict).toBeVisible();
            for (const [name, draft] of [
                ["本地草稿", local],
                ["最新修订 2", remote],
            ] as const) {
                const pane = conflict
                    .getByRole("heading", { name, exact: true })
                    .locator("..");
                await expect(pane).toContainText(draft.title);
                await expect(pane).toContainText(draft.text);
            }
            await expect(save(page)).toBeDisabled();
            await expect(body(page)).toHaveText(local.text);
            await expect(title(page)).toHaveValue(local.title);
            expect(writes).toHaveLength(1);
            await page
                .getByRole("button", { name: "保留草稿，基于新版继续编辑" })
                .click();
            await expect(conflict).toHaveCount(0);
            await expect(body(page)).toHaveText(local.text);
            await save(page).click();
            await saved(page, first.id, 3, local);
            expect(writes).toHaveLength(2);
            expect(writes[1].postDataJSON().base).toEqual({
                revision: 2,
                digest: latest.digest,
            });
            await readRevision(page, first.id, 3, local);
        } else {
            await saved(page, first.id, 2, remote);
            await expect(
                page.getByText("文档已被修改，本地草稿已保留"),
            ).toHaveCount(0);
            expect(writes).toHaveLength(1);
        }
        await expectDocuments([first.id]);
    });
}
test("S06: opening source while a new document's draft key is in flight blocks the same-head redirect", async ({
    page,
}) => {
    const { route, writes } = await start(page, "首建密钥");
    const response = await route.fetch();
    const first = receipt.parse(await response.json());
    await title(page).fill(local.title);
    await title(page).fill(original.title);
    let hold!: (route: Route) => void;
    const pending = new Promise<Route>((resolve) => {
        hold = resolve;
    });
    await page.route("**/draft-key?*document=" + first.id, hold, { times: 1 });
    await route.fulfill({ response });
    const key = await pending;
    await page.getByRole("button", { name: "Markdown", exact: true }).click();
    const field = page.getByRole("textbox", { name: "Markdown 源码" });
    await field.fill(local.text);
    await key.continue();
    await expect(
        page.getByText("请应用或取消 Markdown 编辑", { exact: true }).first(),
    ).toBeVisible();
    await expect(field).toHaveValue(local.text);
    await page.getByRole("button", { name: "应用到正文" }).click();
    await expect(body(page)).toHaveText(local.text);
    await readRevision(page, first.id, 1, original);
    await save(page).click();
    await saved(page, first.id, 2, { ...original, text: local.text });
    expect(writes).toHaveLength(2);
});
