import { expect, test } from "@playwright/test";
import { editor, save } from "../support/pending-create.ts";
import { ownerLogin } from "./session.ts";

test("M6-02b | 窄窗键盘发起、采纳和回看修订建议", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await ownerLogin(page);
    await page.getByRole("link", { name: "写文档" }).click();
    await page.getByLabel("文档标题").fill("逐项核对");
    await editor(page).fill("保留未保存的草稿");
    await save(page).click();
    await expect(
        page.getByText("修订 1 · 已保存", { exact: true }),
    ).toBeVisible();
    const summary = page.getByText("修订建议", { exact: true });
    await summary.press("Enter");
    const propose = page.getByRole("button", { name: "为选区提建议" });
    await editor(page).click();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Shift+End");
    await expect(propose).toBeEnabled();
    await propose.press("Enter");
    const input = page.getByLabel("替换为（留空删除选区）");
    await expect(input).toHaveValue("保留未保存的草稿");
    await input.fill("保留本地修改并标明冲突");
    await page
        .getByRole("button", { name: "提交建议", exact: true })
        .press("Enter");
    await expect(page.locator(".suggestion-panel del")).toHaveText(
        "保留未保存的草稿",
    );
    await expect(page.locator(".suggestion-panel ins")).toHaveText(
        "保留本地修改并标明冲突",
    );
    await expect(editor(page)).toHaveText("保留未保存的草稿");
    await page.getByRole("button", { name: "采纳建议" }).press("Enter");
    await expect(editor(page)).toHaveText("保留本地修改并标明冲突");
    await page.reload();
    await summary.press("Enter");
    await page.getByLabel("建议列表").selectOption("closed");
    await expect(page.locator(".suggestion-panel")).toContainText(
        "已采纳 · 修订 2",
    );
    expect(
        await page.evaluate<boolean>(
            "document.documentElement.scrollWidth<=innerWidth",
        ),
    ).toBe(true);
});
