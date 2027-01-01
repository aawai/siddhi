import { expect, test, type Page } from "@playwright/test";
import { capture, createTeam, ownerLogin } from "./session.ts";

test("S16 远端撤销连接、退订时同步清除成功提示和凭据", async ({ page }) => {
    await ownerLogin(page);
    const url = await createTeam(page, "通知同步组", "跨页签交接");
    const peer = await page.context().newPage();
    async function open(target: Page) {
        const dialog = target.getByRole("dialog", { name: "收件箱" });
        await target
            .getByRole("button", { name: "收件箱", exact: true })
            .click();
        await dialog.getByRole("button", { name: "项目风险与通知" }).click();
        await dialog
            .getByLabel("风险项目")
            .selectOption({ label: "跨页签交接 · 0" });
        await dialog.getByText("我的订阅与消息连接", { exact: true }).click();
        await dialog.getByLabel("通知主题").selectOption("handoff");
        return dialog;
    }
    try {
        const left = await open(page);
        await left.getByRole("button", { name: "订阅此主题" }).click();
        await expect(left.getByText("已订阅此主题的新通知。")).toBeVisible();
        await peer.goto(url);
        const right = await open(peer);
        await right.getByRole("button", { name: "取消订阅" }).click();
        await expect(
            left.getByRole("button", { name: "订阅此主题" }),
        ).toBeVisible();
        await expect(left.getByText("已订阅此主题的新通知。")).toHaveCount(0);
        await left.getByRole("button", { name: "订阅此主题" }).click();
        const grant = left.getByRole("button", { name: "授权并开通只读连接" });
        await grant.click();
        await expect(left.getByText("已开通只读连接。")).toBeVisible();
        await expect(left.getByLabel(/消息凭据（仅显示一次/)).toBeVisible();
        await right.getByRole("button", { name: "撤销消息连接" }).click();
        await expect(grant).toBeVisible();
        await expect(left.getByText("已开通只读连接。")).toHaveCount(0);
        await expect(left.getByLabel(/消息凭据（仅显示一次/)).toHaveCount(0);
    } finally {
        await peer.close();
    }
});

test("S16/S19 收件箱按项目订阅；键盘开通一次性凭据并在窄屏撤销", async ({
    page,
}, info) => {
    await ownerLogin(page);
    await createTeam(page, "风险通知组", "交接计划");
    const inbox = page.getByRole("button", { name: "收件箱", exact: true });
    const dialog = page.getByRole("dialog", { name: "收件箱" });
    await inbox.press("Enter");
    await dialog.getByRole("button", { name: "项目风险与通知" }).press("Enter");
    const project = dialog.getByLabel("风险项目");
    await project.selectOption({ label: "交接计划 · 0" });
    await dialog
        .getByText("我的订阅与消息连接", { exact: true })
        .press("Enter");
    await dialog.getByLabel("通知主题").selectOption("decision");
    await dialog.getByRole("button", { name: "订阅此主题" }).press("Enter");
    const grant = dialog.getByRole("button", { name: "授权并开通只读连接" });
    await expect(grant).toBeVisible();
    await capture(page, info, "signals-subscribe");
    await grant.press("Enter");
    const secret = dialog.getByLabel(/消息凭据（仅显示一次/);
    await expect(secret).toBeVisible();
    await dialog.getByRole("button", { name: "隐藏凭据" }).press("Enter");
    await expect(secret).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(inbox).toBeFocused();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await page.getByRole("button", { name: "工作空间导航" }).click();
    await inbox.click();
    await dialog.getByRole("button", { name: "项目风险与通知" }).press("Enter");
    await project.selectOption({ label: "交接计划 · 0" });
    await dialog
        .getByText("我的订阅与消息连接", { exact: true })
        .press("Enter");
    await dialog.getByLabel("通知主题").selectOption("decision");
    const revoke = dialog.getByRole("button", { name: "撤销消息连接" });
    await expect(revoke).toBeVisible();
    await expect(secret).toHaveCount(0);
    await capture(page, info, "signals-mobile-dark");
    await revoke.press("Enter");
    await expect(grant).toBeVisible();
    await dialog.getByRole("button", { name: "取消订阅" }).press("Enter");
    await expect(
        dialog.getByRole("button", { name: "订阅此主题" }),
    ).toBeVisible();
    await expect(grant).toHaveCount(0);
});
