import { expect, test, type Page } from "@playwright/test";
import { createDocument, documentSummary } from "../../shared/documents.ts";
import { session } from "../../shared/identity.ts";
import { createTeam, inviteMember, ownerLogin, password } from "./session.ts";

const createPath = "/api/v1/documents";
const checkPath = /\/receipts\/document\.create\/[^/]+\/check\?/;
const editor = (page: Page) => page.getByLabel("文档正文", { exact: true });
const save = (page: Page) => page.getByRole("button", { name: "保存文档" });

async function replaceLogin(page: Page, handle: string) {
    // The context shares the browser's cookie jar but sends no tab notification.
    const response = await page.request.post("/api/v1/login", {
        headers: { Origin: new URL(page.url()).origin },
        data: { handle, password },
    });
    await expect(response).toBeOK();
}

async function documents(page: Page, workspaceId: string) {
    const response = await page.request.get(
        `/api/v1/workspaces/${workspaceId}/documents`,
    );
    await expect(response).toBeOK();
    return documentSummary.array().parse(await response.json());
}

async function uncertainCreate(page: Page, title: string, body: string) {
    await page.getByLabel("文档标题").fill(title);
    await editor(page).fill(body);
    const writes: string[] = [];
    const checks: string[] = [];
    page.on("request", (request) => {
        if (request.method() !== "POST") return;
        const { pathname } = new URL(request.url());
        if (pathname === createPath || pathname.startsWith(createPath + "/"))
            writes.push(pathname);
        if (checkPath.test(request.url())) checks.push(request.url());
    });
    // Commit the real create, lose its response and interrupt the first check.
    await page.route(
        createPath,
        async (route) => {
            const result = await route.fetch();
            await route.abort();
            await expect(result).toBeOK();
        },
        { times: 1 },
    );
    await page.route(checkPath, (route) => route.abort(), { times: 1 });
    const sent = page.waitForRequest(createPath);
    await save(page).click();
    const original = createDocument.parse((await sent).postDataJSON());
    await expect(page.getByRole("button", { name: "继续核对" })).toBeEnabled();
    expect(checks).toHaveLength(1);
    expect(checks[0]).toContain(
        `/workspaces/${original.workspaceId}/receipts/document.create/${original.operationId}/check?target=${original.projectId ?? "workspace"}`,
    );
    const list = await documents(page, original.workspaceId);
    expect(list).toMatchObject([{ title, revision: 1 }]);
    const stored = await page.evaluate<string>(
        "JSON.stringify([sessionStorage,localStorage])",
    );
    expect(stored).not.toContain(title);
    expect(stored).not.toContain(body);
    expect(
        await page.evaluate<string[]>("Object.values(sessionStorage)"),
    ).toContain(original.operationId);
    expect(
        await page.evaluate<string>("JSON.stringify(localStorage)"),
    ).not.toContain(original.operationId);
    return { original, writes, checks, path: `${createPath}/${list[0]!.id}` };
}

async function blankWriter(page: Page) {
    await expect(page.getByLabel("文档标题")).toHaveValue("");
    await expect(editor(page)).toHaveText("");
    await expect(save(page)).toBeDisabled();
}

async function recover(page: Page, check: string, body: string) {
    const checked = page.waitForResponse(check);
    await page.reload();
    const response = await checked;
    expect(response.status()).toBe(200);
    expect(response.request().postData()).toBe("null");
    expect(await response.json()).toMatchObject({ state: "committed" });
    await expect(editor(page)).toHaveText(body);
    await expect(save(page)).toBeDisabled();
}

test("a pending private create belongs to one user and workspace; an old editor cannot save under a replacement login", async ({
    page,
    browser,
}) => {
    const owner = await browser.newPage();
    const handle = "隔离撰稿人";
    const team = "会话隔离组";
    const title = "私人核对记录";
    const body = "未公开的原始内容";
    const edit = "旧标签页中的后续编辑";
    try {
        await ownerLogin(owner);
        await createTeam(owner, team, "隔离资料库");
        await inviteMember(owner, page, handle);
        await page.getByLabel("切换空间").selectOption({ label: team });
        await expect(
            page.getByLabel("切换空间").locator("option:checked"),
        ).toHaveText(team);
        await page.getByRole("link", { name: "写文档" }).click();
        await page.getByRole("checkbox", { name: "仅自己可见" }).check();
        const start = page.url();
        const { original, writes, checks, path } = await uncertainCreate(
            page,
            title,
            body,
        );
        const member = session.parse(
            await (await page.request.get("/api/v1/session")).json(),
        );
        expect(member.user?.handle).toBe(handle);
        page.once("dialog", (dialog) => dialog.accept());
        await page.goto("/");
        await page.getByRole("link", { name: "写文档" }).click();
        await expect(
            page.getByLabel("切换空间").locator("option:checked"),
        ).toHaveText("个人空间");
        await blankWriter(page);
        await replaceLogin(page, "甲");
        await page.goto(start);
        await blankWriter(page);
        expect(await documents(page, original.workspaceId)).toEqual([]);
        expect((await page.request.get(path)).status()).toBe(404);
        expect(checks).toHaveLength(1);

        await replaceLogin(page, handle);
        await recover(page, checks[0]!, body);
        const staleEpoch = await page.request.get(path, {
            headers: {
                "X-Expected-User-Id": member.user!.id,
                "X-Expected-Epoch": `${member.epoch}:previous`,
            },
        });
        expect(staleEpoch.status()).toBe(401);
        expect(await staleEpoch.json()).toMatchObject({
            error: { code: "EPOCH_CHANGED" },
        });
        await editor(page).fill(edit);
        await expect(save(page)).toBeEnabled();
        await replaceLogin(page, "甲");
        const rejected = page.waitForResponse(
            (r) =>
                new URL(r.url()).pathname === path &&
                r.request().method() === "POST",
        );
        const refreshed = page.waitForResponse("/api/v1/session");
        await save(page).click();
        const response = await rejected;
        expect(response.request().headers()["x-expected-user-id"]).toBe(
            member.user!.id,
        );
        expect(response.request().headers()["x-expected-epoch"]).toBe(
            member.epoch,
        );
        expect(response.status()).toBe(401);
        expect(await response.json()).toMatchObject({
            error: { code: "ACCOUNT_CHANGED" },
        });
        expect(session.parse(await (await refreshed).json()).user?.handle).toBe(
            "甲",
        );
        await expect(
            page.getByRole("heading", { name: "文档不可用" }),
        ).toBeVisible();
        await expect(editor(page)).toHaveCount(0);
        for (const text of [title, body, edit])
            await expect(page.getByText(text)).toHaveCount(0);
        expect(writes).toEqual([createPath, path]);
        expect(checks).toEqual([checks[0], checks[0]]);
        await replaceLogin(page, handle);
        await page.reload();
        await expect(editor(page)).toHaveText(body);
        expect(await documents(page, original.workspaceId)).toMatchObject([
            { title, revision: 1 },
        ]);
    } finally {
        await owner.close();
    }
});

test("a revoked project check conceals the draft and grant restoration only reconciles the original create", async ({
    page,
    browser,
}) => {
    const owner = await browser.newPage();
    const handle = "撤权核对员";
    const title = "项目授权记录";
    const body = "项目内的原始资料";
    try {
        await ownerLogin(owner);
        const project = await createTeam(owner, "查单授权组", "核对私有项目");
        await inviteMember(owner, page, handle);
        await owner.reload();
        await owner
            .getByRole("link", { name: "空间设置", exact: true })
            .first()
            .click();
        const grant = owner.getByRole("checkbox", { name: handle });
        await expect(grant).toBeChecked();
        await page.goto(project);
        await page.getByRole("link", { name: "写文档" }).click();
        const { original, writes, checks, path } = await uncertainCreate(
            page,
            title,
            body,
        );
        await grant.click();
        await expect(grant).not.toBeChecked();
        const denied = page.waitForResponse(checks[0]!);
        await page.getByRole("button", { name: "继续核对" }).click();
        const response = await denied;
        expect(response.status()).toBe(404);
        const error = await response.text();
        expect(error).not.toContain(title);
        expect(error).not.toContain(body);
        await expect(
            page.getByRole("heading", { name: "文档不可用" }),
        ).toBeVisible();
        await expect(editor(page)).toHaveCount(0);
        await expect(page.getByText(body)).toHaveCount(0);
        await expect(save(page)).toHaveCount(0);
        expect((await page.request.get(path)).status()).toBe(404);
        expect(await documents(page, original.workspaceId)).toEqual([]);
        await page.reload();
        await expect(
            page.getByRole("heading", { name: "内容不可用" }),
        ).toBeVisible();
        await expect(page.getByText(body)).toHaveCount(0);
        expect(checks).toHaveLength(2);
        await grant.click();
        await expect(grant).toBeChecked();
        await recover(page, checks[0]!, body);
        expect(checks).toEqual([checks[0], checks[0], checks[0]]);
        expect(writes).toEqual([createPath]);
        expect(await documents(page, original.workspaceId)).toMatchObject([
            { title, revision: 1 },
        ]);
    } finally {
        await owner.close();
    }
});
