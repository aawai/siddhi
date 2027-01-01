import { expect, test } from "@playwright/test";
import { editor, save } from "../support/pending-create.ts";
import { capture, createTeam, inviteMember, ownerLogin } from "./session.ts";

test("S05/S19: live notification opens its question; read state, pending work and private visits remain distinct", async ({
    page,
    browser,
}, info) => {
    const member = await browser.newPage();
    const team = "通知联验组",
        name = "收件乙",
        title = "核对发布时机";
    const button = member.getByRole("button", { name: "收件箱", exact: true });
    const dialog = member.getByRole("dialog", { name: "收件箱" });
    const view = dialog.getByLabel("收件箱视图");
    const notification = dialog.getByRole("link", { name: new RegExp(title) });
    try {
        await ownerLogin(page);
        const project = await createTeam(page, team, "发布检查");
        await inviteMember(page, member, name);
        await member.goto(project);
        await button.press("Enter");
        await expect(dialog.getByRole("status")).toHaveText("0 条未读");
        await page.reload();
        await page.getByRole("link", { name: "写文档" }).click();
        await page.getByLabel("文档标题").fill("发布流程");
        await editor(page).fill("核对完成后再发布。");
        await save(page).click();
        await expect(
            page.getByText("修订 1 · 已保存", { exact: true }),
        ).toBeVisible();
        await editor(page).click();
        await page.keyboard.press("Control+Home");
        await page.keyboard.press("Shift+End");
        await page.getByRole("button", { name: "选区提问" }).click();
        const ask = page.getByRole("dialog");
        await ask.getByLabel("指定答复人").selectOption({ label: name });
        await ask.getByLabel("事项标题").fill(title);
        await ask
            .getByRole("textbox", { name: "问题", exact: true })
            .fill("发布前先核对哪一项？");
        await ask.getByRole("button", { name: "创建并提问" }).click();
        await expect(page.getByRole("heading", { name: title })).toBeVisible();
        await expect(notification).toHaveCount(1);
        await expect(notification).toContainText("向我提问");
        await expect(dialog.getByRole("status")).toHaveText("1 条未读");
        await dialog.getByRole("button", { name: "标为已读" }).press("Enter");
        await expect(dialog.getByRole("status")).toHaveText("0 条未读");
        await member.reload();
        await button.click();
        await expect(notification).toHaveCount(1);
        await expect(dialog.getByRole("status")).toHaveText("0 条未读");
        await view.selectOption({ label: "待我答复" });
        await expect(notification).toContainText("待答复");
        await notification.press("Enter");
        await expect(member).toHaveURL(
            /\/items\/[\da-f-]+.*#question-[\da-f-]+$/,
        );
        await expect(member.locator(new URL(member.url()).hash)).toContainText(
            "发布前先核对哪一项？",
        );
        await member.getByLabel("答复内容").fill("先检查发布版本。");
        await member.getByRole("button", { name: "提交答复" }).click();
        await expect(
            member.getByText("先检查发布版本。", { exact: true }),
        ).toBeVisible();
        await member.setViewportSize({ width: 390, height: 844 });
        await member.emulateMedia({
            colorScheme: "dark",
            reducedMotion: "reduce",
        });
        await member.getByRole("button", { name: "工作空间导航" }).click();
        await button.click();
        await view.selectOption({ label: "待我答复" });
        await expect(dialog.getByText("暂无待我答复。")).toBeVisible();
        await view.selectOption({ label: "最近访问" });
        await expect(notification).toHaveCount(1);
        await capture(member, info, "recent-mobile");
        await member.keyboard.press("Escape");
        await expect(button).toBeFocused();
    } finally {
        await member.close();
    }
});
