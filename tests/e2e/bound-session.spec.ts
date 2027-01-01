import { boundHeaders } from "../support/bound.ts";
import { expect, test, type Page, type Route } from "@playwright/test";
import {
    blankWriter,
    documents,
    editor,
    save,
    uncertainCreate,
} from "../support/pending-create.ts";
import { session } from "../../shared/identity.ts";
import { createTeam, inviteMember, ownerLogin, password } from "./session.ts";

const createPath = "/api/v1/documents";

async function replaceLogin(page: Page, handle: string) {
    // The context shares the browser's cookie jar but sends no tab notification.
    const response = await page.request.post("/api/v1/login", {
        headers: { Origin: new URL(page.url()).origin },
        data: { handle, password },
    });
    await expect(response).toBeOK();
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

async function selectLine(page: Page) {
    await editor(page).click();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Shift+End");
}

for (const mode of [
    "asking",
    "reselecting",
    "losing the committed question response",
]) {
    const reselect = mode === "reselecting";
    const lost = mode === "losing the committed question response";
    test(`revoking access while ${mode} removes the document and selection dialog`, async ({
        page,
        browser,
    }) => {
        const owner = await browser.newPage();
        const handle = reselect
            ? "重选撰稿人"
            : lost
              ? "查单撰稿人"
              : "选区撰稿人";
        const text = "项目内部选区资料";
        const title = "项目内部文档";
        try {
            await ownerLogin(owner);
            const project = await createTeam(
                owner,
                handle + "团队",
                handle + "项目",
            );
            await inviteMember(owner, page, handle);
            await page.goto(project);
            await page.getByRole("link", { name: "写文档" }).click();
            await page.getByLabel("文档标题").fill(title);
            await editor(page).fill(text);
            await save(page).click();
            await expect(
                page.getByText("修订 1 · 已保存", { exact: true }),
            ).toBeVisible();
            await expect(page).toHaveURL(/\/documents\/[^/]+$/);
            const path = "/api/v1" + new URL(page.url()).pathname;
            await selectLine(page);
            await page.getByRole("button", { name: "选区提问" }).click();
            const dialog = page.getByRole("dialog");
            await dialog.getByLabel("指定答复人").selectOption({ label: "甲" });
            const submit = dialog.getByRole("button", {
                name: reselect ? "确认新选区" : "创建并提问",
            });
            if (reselect) {
                await dialog
                    .getByRole("button", { name: "创建并提问" })
                    .click();
                await page
                    .getByRole("link", { name: /查看原文 · 修订 1/ })
                    .click();
                await page.getByRole("link", { name: "打开最新正文" }).click();
                await editor(page).fill(text + "更新");
                await save(page).click();
                await expect(
                    page.getByText("修订 2 · 已保存", { exact: true }),
                ).toBeVisible();
                await page.getByRole("link", { name: "返回事项" }).click();
                await page
                    .getByRole("link", { name: "在最新正文重选" })
                    .click();
                await selectLine(page);
                await page
                    .getByRole("button", { name: "更新事项原文" })
                    .click();
            } else if (!lost) {
                await owner.goto(page.url());
                await selectLine(owner);
                await owner.getByRole("button", { name: "选区提问" }).click();
                const question = owner.getByRole("dialog");
                await question
                    .getByLabel("指定答复人")
                    .selectOption({ label: handle });
                await question.getByLabel("事项标题").fill("保留问题草稿");
            }
            await expect(dialog.locator("blockquote")).toContainText(text);
            const identity = session.parse(
                await (await page.request.get("/api/v1/session")).json(),
            );
            let pending: Route | undefined;
            if (lost) {
                let hold!: (route: Route) => void;
                const sent = new Promise<Route>((resolve) => {
                    hold = resolve;
                });
                await page.route("/api/v1/items", hold, { times: 1 });
                await submit.click();
                pending = await sent;
                const response = await pending.fetch();
                await expect(response).toBeOK();
            }
            const revoked = await owner.request.post(
                "/api/v1" + new URL(project).pathname + "/access",
                {
                    headers: await boundHeaders(owner, new URL(project).origin),
                    data: { userId: identity.user!.id, grant: false },
                },
            );
            await expect(revoked).toBeOK();
            const checked = page.waitForResponse(path);
            if (pending) {
                const { operationId } = pending.request().postDataJSON();
                const receipt = page.waitForResponse(
                    (r) =>
                        r
                            .url()
                            .endsWith("/receipts/item.create/" + operationId) &&
                        r.request().method() === "GET",
                );
                await pending.abort();
                expect((await receipt).status()).toBe(404);
            } else await submit.click();
            expect((await checked).status()).toBe(404);
            await expect(
                page.getByRole("heading", { name: "文档不可用" }),
            ).toBeVisible();
            await expect(dialog).toHaveCount(0);
            await expect(editor(page)).toHaveCount(0);
            await expect(page.getByLabel("文档标题")).toHaveCount(0);
            await expect(page.getByText(text)).toHaveCount(0);
            if (!reselect && !lost) {
                const question = owner.getByRole("dialog");
                const readable = owner.waitForResponse(path);
                await question
                    .getByRole("button", { name: "创建并提问" })
                    .click();
                expect((await readable).status()).toBe(200);
                await expect(question.getByRole("alert")).toBeVisible();
                await expect(question.getByLabel("事项标题")).toHaveValue(
                    "保留问题草稿",
                );
                await expect(editor(owner)).toHaveText(text);
                await expect(question.getByLabel("指定答复人")).toHaveValue("");
                await question
                    .getByLabel("指定答复人")
                    .selectOption({ label: "甲" });
                await question
                    .getByRole("button", { name: "创建并提问" })
                    .click();
                await expect(
                    owner.getByRole("heading", { name: "保留问题草稿" }),
                ).toBeVisible();
            }
        } finally {
            await owner.close();
        }
    });
}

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
