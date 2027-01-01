import { boundHeaders } from "../support/bound.ts";
import { expect, test, type Page } from "@playwright/test";
import { session } from "../../shared/identity.ts";
import { itemDetail } from "../../shared/items.ts";
import { editor, save } from "../support/pending-create.ts";
import { createTeam, inviteMember, ownerLogin } from "./session.ts";

async function select(page: Page, action: string) {
    const button = page.getByRole("button", { name: action });
    await expect(button).toBeDisabled();
    await editor(page).click();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Shift+End");
    await button.click();
}

async function revise(page: Page, text: string, revision: number) {
    await editor(page).fill(text);
    await save(page).click();
    await expect(
        page.getByText(`修订 ${revision} · 已保存`, { exact: true }),
    ).toBeVisible();
}

async function stale(page: Page, submit: string, code: string) {
    const rejected = page.waitForResponse(
        (r) => r.status() === 409 && r.request().method() === "POST",
    );
    await page.getByRole("button", { name: submit }).click();
    expect(await (await rejected).json()).toMatchObject({ error: { code } });
}

async function review(page: Page, submit: string) {
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("button", { name: submit })).toHaveCount(0);
    const reselect = dialog.getByRole("button", { name: "返回正文重选" });
    await reselect.click();
    await expect(dialog).toBeVisible();
    await dialog.getByLabel("我已复核最新内容").check();
    await reselect.click();
    await expect(dialog).toHaveCount(0);
}

test("stale selection keeps the complete question draft and requires review of new document and item bases", async ({
    page,
    browser,
    context,
}) => {
    const member = await browser.newPage();
    const other = await context.newPage();
    const name = "选区复核乙";
    const original = "提交前确认";
    const revised = "提交后确认";
    const title = "确认时机";
    const question = "在哪个步骤确认？";
    const answer = "确认时需检查服务端回执。";
    const newest = "收到回执后确认";
    try {
        await ownerLogin(page);
        await createTeam(page, "复核协作组", "确认时机规范");
        await inviteMember(page, member, name);
        await page.reload();
        await page.getByRole("link", { name: "写文档" }).click();
        await page.getByLabel("文档标题").fill("确认规范");
        await revise(page, original, 1);
        await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/);
        const url = page.url();
        await select(page, "选区提问");
        const dialog = page.getByRole("dialog");
        const respondent = dialog.getByLabel("指定答复人");
        const blocking = dialog.getByRole("checkbox", {
            name: "需负责人明确决定后才能送验",
        });
        await respondent.selectOption({ label: name });
        const respondentId = await respondent.inputValue();
        await blocking.uncheck();
        await dialog.getByLabel("事项标题").fill(title);
        const questionField = dialog.getByRole("textbox", {
            name: "问题",
            exact: true,
        });
        await questionField.fill(question);
        await other.goto(url);
        await revise(other, revised, 2);
        const creates: string[] = [];
        page.on("request", (r) => {
            if (
                r.method() === "POST" &&
                new URL(r.url()).pathname === "/api/v1/items"
            )
                creates.push(r.postDataJSON().operationId);
        });
        await page.route("/api/v1" + new URL(url).pathname, (r) => r.abort(), {
            times: 1,
        });
        await stale(page, "创建并提问", "DOCUMENT_STALE");
        await expect(dialog.getByRole("alert")).toBeVisible();
        await dialog.getByRole("button", { name: "重新读取最新内容" }).click();
        await expect(dialog.locator("del")).toContainText(original);
        await expect(dialog.locator("ins")).toContainText(revised);
        await review(page, "创建并提问");
        await expect(editor(page)).toHaveText(revised);
        await select(page, "选区提问");
        await expect(dialog.locator("blockquote")).toHaveText(revised);
        await expect(dialog.getByLabel("事项标题")).toHaveValue(title);
        await expect(questionField).toHaveValue(question);
        await expect(respondent.locator("option:checked")).toHaveText(name);
        await expect(blocking).not.toBeChecked();
        expect(creates).toHaveLength(1);
        await dialog.getByRole("button", { name: "创建并提问" }).click();
        await expect(page.getByRole("heading", { name: title })).toBeVisible();
        expect(creates).toHaveLength(2);
        expect(creates[1]).not.toBe(creates[0]);
        const itemUrl = page.url();
        await revise(other, "提交后核对回执", 3);
        await page.reload();
        await page.getByRole("link", { name: "在最新正文重选" }).click();
        await select(page, "更新事项原文");
        await member.goto(itemUrl);
        await member.getByLabel("答复内容").fill(answer);
        await member.getByRole("button", { name: "提交答复" }).click();
        await expect(member.getByText(answer, { exact: true })).toBeVisible();
        await stale(page, "确认新选区", "ITEM_STALE");
        await expect(dialog).toContainText(answer);
        await review(page, "确认新选区");
        await select(page, "更新事项原文");
        await revise(other, newest, 4);
        await stale(page, "确认新选区", "DOCUMENT_STALE");
        await expect(dialog.locator("ins")).toContainText(newest);
        await review(page, "确认新选区");
        await expect(editor(page)).toHaveText(newest);
        await select(page, "更新事项原文");
        await dialog.getByRole("button", { name: "确认新选区" }).click();
        await expect(
            page.getByRole("link", { name: /查看原文 · 修订 4/ }),
        ).toBeFocused();
        const read = await page.request.get(
            "/api/v1" + new URL(itemUrl).pathname,
        );
        const item = itemDetail.parse(await read.json());
        expect(item.source).toMatchObject({ quote: newest, revision: 4 });
        expect(item.sourceHistory).toMatchObject([
            { quote: revised, revision: 2 },
        ]);
        expect(item.questions).toMatchObject([
            {
                body: question,
                respondentId,
                blocking: false,
                answers: [{ body: answer }],
            },
        ]);
    } finally {
        await other.close();
        await member.close();
    }
});

test("a removed respondent must be explicitly replaced on a reopened or open question", async ({
    page,
    browser,
    context,
}) => {
    const member = await browser.newPage();
    const other = await context.newPage();
    const name = "选区撤权乙";
    try {
        await ownerLogin(page);
        const project = new URL(
            await createTeam(page, "选区权限组", "权限复核项目"),
        );
        await inviteMember(page, member, name);
        const identity = session.parse(
            await (await member.request.get("/api/v1/session")).json(),
        );
        async function access(grant: boolean) {
            const response = await other.request.post(
                "/api/v1" + project.pathname + "/access",
                {
                    headers: await boundHeaders(other, project.origin),
                    data: { userId: identity.user!.id, grant },
                },
            );
            await expect(response).toBeOK();
            const refreshed = page.waitForResponse("/api/v1/session");
            await page.evaluate('window.dispatchEvent(new Event("focus"))');
            expect((await refreshed).status()).toBe(200);
        }
        await page.reload();
        await page.getByRole("link", { name: "写文档" }).click();
        await page.getByLabel("文档标题").fill("选区权限");
        await revise(page, "首次选择", 1);
        await expect(page).toHaveURL(/\/documents\/[0-9a-f-]+$/);
        await other.goto(page.url());
        await select(page, "选区提问");
        const dialog = page.getByRole("dialog");
        const respondent = dialog.getByRole("combobox", { name: "指定答复人" });
        const question = dialog.getByRole("textbox", {
            name: "问题",
            exact: true,
        });
        const submit = dialog.getByRole("button", { name: "创建并提问" });
        await question.fill("谁来复核？");
        await respondent.selectOption({ label: name });
        await revise(other, "更新的范围", 2);
        await stale(page, "创建并提问", "DOCUMENT_STALE");
        await review(page, "创建并提问");
        await access(false);
        await select(page, "选区提问");
        const writes: string[] = [];
        page.on("request", (request) => {
            if (
                request.method() === "POST" &&
                new URL(request.url()).pathname === "/api/v1/items"
            )
                writes.push(request.postDataJSON().question.respondentId);
        });
        for (const open of [false, true]) {
            if (open) {
                await access(true);
                await respondent.selectOption({ label: name });
                await access(false);
            }
            await expect(
                respondent.locator("option", { hasText: name }),
            ).toHaveCount(0);
            await expect(respondent).toHaveValue("");
            await expect(question).toHaveValue("谁来复核？");
            await submit.click();
            await expect(respondent).toBeFocused();
            expect(writes).toEqual([]);
        }
        await respondent.selectOption({ label: "甲" });
        const selected = await respondent.inputValue();
        await submit.click();
        await expect(
            page.getByRole("heading", { name: "首次选择", exact: true }),
        ).toBeVisible();
        expect(writes).toEqual([selected]);
    } finally {
        await other.close();
        await member.close();
    }
});
