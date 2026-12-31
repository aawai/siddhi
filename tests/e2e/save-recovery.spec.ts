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
    let hold!: (route: Route) => void;
    const pending = new Promise<Route>((resolve) => {
        hold = resolve;
    });
    await page.route(documents, hold, { times: 1 });
    await save(page).click();
    const route = await pending;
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
        const other = await context.newPage();
        await other.goto(`/documents/${first.id}`);
        await saved(other, first.id, 1, original);
        await edit(other, remote);
        await save(other).click();
        await saved(other, first.id, 2, remote);
        await other.close();
        const latest = await readRevision(page, first.id, 2, remote);
        const checked = page.waitForResponse(check);
        await route.abort();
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
