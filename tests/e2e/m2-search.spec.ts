import { session } from "../../shared/identity.ts";
import { boundHeaders } from "../support/bound.ts";
import { expect, test } from "@playwright/test";
import { createTeam, inviteMember, ownerLogin } from "./session.ts";

test("S19: search real saved text, jump to selection and open the current decision from a narrow screen", async ({
    page,
    browser,
}) => {
    const context = await browser.newContext();
    const member = await context.newPage();
    try {
        await ownerLogin(page);
        const home = await createTeam(page, "短词检索组", "回跳规范");
        await inviteMember(page, member, "检索乙");
        await page.reload();
        await page.getByRole("link", { name: "写文档" }).click();
        const title = page.getByLabel("文档标题");
        await title.fill("原文");
        await title.press("/");
        await expect(title).toHaveValue("原文/");
        await page.keyboard.insertText("保存细则");
        const editor = page.getByLabel("文档正文");
        await editor.click();
        await page.keyboard.insertText("核对API时限");
        await page
            .getByRole("button", { name: "保存文档", exact: true })
            .click();
        await expect(
            page.getByText("修订 1 · 已保存", { exact: true }),
        ).toBeVisible();
        await editor.click();
        await page.keyboard.press("Control+Home");
        await page.keyboard.press("Shift+End");
        await page.getByRole("button", { name: "选区提问" }).click();
        const question = page.getByRole("dialog");
        await question
            .getByLabel("指定答复人")
            .selectOption({ label: "检索乙" });
        await question.getByLabel("事项标题").fill("接口任务");
        await question.getByRole("button", { name: "创建并提问" }).click();
        await expect(
            page.getByRole("heading", { name: "接口任务" }),
        ).toBeVisible();
        const itemUrl = page.url();
        await member.goto(itemUrl);
        await member.getByLabel("答复内容").fill("建议待定");
        await member.getByRole("button", { name: "提交答复" }).click();
        await expect(
            member.getByText("建议待定", { exact: true }),
        ).toBeVisible();
        await page.reload();
        await page.getByLabel("正式决定", { exact: true }).fill("最长等待三秒");
        await page
            .getByRole("button", { name: "确认决定", exact: true })
            .click();
        await expect(
            page.getByText("最长等待三秒", { exact: true }).first(),
        ).toBeVisible();
        await page.goto(home);
        const trigger = page.getByRole("button", { name: "搜索", exact: true });
        await trigger.focus();
        await page.keyboard.press("/");
        const dialog = page.getByRole("dialog", { name: "搜索" });
        const query = dialog.getByRole("searchbox");
        await expect(query).toBeFocused();
        await query.fill("接口任务");
        await expect(
            dialog.getByRole("link", { name: /事项.*接口任务/ }),
        ).toHaveAttribute("href", new URL(itemUrl).pathname);
        await query.press("Escape");
        await expect(dialog).not.toBeVisible();
        await expect(trigger).toBeFocused();
        await trigger.click();
        await query.fill("对api");
        const doc = dialog.getByRole("link", { name: /原文\/保存细则/ });
        await expect(doc).toBeVisible();
        await query.press("ArrowDown");
        await expect(doc).toBeFocused();
        await doc.press("Enter");
        await expect(page).toHaveURL(/\/documents\/.*blockId=/);
        await expect
            .poll(() =>
                page.evaluate<string>("window.getSelection()?.toString()"),
            )
            .toBe("对API");
        await page.setViewportSize({ width: 390, height: 844 });
        await page.emulateMedia({
            colorScheme: "dark",
            reducedMotion: "reduce",
        });
        await page.getByRole("button", { name: "工作空间导航" }).click();
        await trigger.click();
        await query.fill("秒");
        const decision = dialog.getByRole("link", {
            name: /正式决定.*最长等待三秒/,
        });
        await expect(decision).toBeVisible();
        expect(
            await dialog.evaluate((el) => {
                const box = el as { scrollWidth: number; clientWidth: number };
                return box.scrollWidth <= box.clientWidth;
            }),
        ).toBe(true);
        await decision.click();
        await expect(page).toHaveURL(/\/items\/[^/]+#decision-[\da-f-]+$/);
        await expect(page.locator(new URL(page.url()).hash)).toContainText(
            "最长等待三秒",
        );
        const { origin, pathname } = new URL(home);
        const identity = session.parse(
            await (await member.request.get(origin + "/api/v1/session")).json(),
        );
        const workspace = identity.workspaces.find(
            (w) => w.name === "短词检索组",
        )!;
        const searchTab = await member.context().newPage();
        await searchTab.goto(origin + "/spaces/" + workspace.id);
        await searchTab
            .getByRole("button", { name: "搜索", exact: true })
            .click();
        const modal = searchTab.getByRole("dialog", { name: "搜索" });
        await modal.getByRole("searchbox").fill("接口任务");
        const hit = modal.getByRole("link", { name: /事项.*接口任务/ });
        await expect(hit).toBeVisible();
        await expect(modal.getByText("共 1 条结果")).toBeVisible();
        const removed = await page.request.post(
            origin + "/api/v1" + pathname + "/access",
            {
                headers: await boundHeaders(page, origin),
                data: { userId: identity.user!.id, grant: false },
            },
        );
        expect(removed.ok()).toBe(true);
        await member.locator(".attachment-panel summary").click();
        await expect(
            member.getByText("内容不存在，或当前账号无权查看。"),
        ).toBeVisible();
        await searchTab.evaluate('window.dispatchEvent(new Event("focus"))');
        await expect(modal.getByText("没有找到匹配内容")).toBeVisible();
        await expect(hit).toHaveCount(0);
        await searchTab.close();
    } finally {
        await context.close();
    }
});
