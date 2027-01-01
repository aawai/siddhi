import { expect, test } from "@playwright/test";
import { capture, createTeam, ownerLogin } from "./session.ts";

test("S11 · 两个设置页不能相互覆盖，放宽上限不自动启用 AI", async ({
    page,
}, info) => {
    await ownerLogin(page);
    await createTeam(page, "委托设置组", "受控修订");
    await page
        .getByRole("navigation", { name: "工作空间" })
        .getByRole("link", { name: "空间设置" })
        .click();
    const stale = await page.context().newPage();
    await stale.goto(page.url());
    for (const tab of [page, stale]) {
        await tab.getByText("空间委托设置", { exact: true }).click();
        await expect(tab.getByLabel("空间委托上限")).toHaveValue("1");
        await expect(
            tab.getByText(/当前上限 L0 人工，默认 L0 人工/),
        ).toBeVisible();
    }
    await page.getByLabel("空间委托上限").selectOption("4");
    await page.getByRole("button", { name: "保存空间委托设置" }).click();
    await expect(page.getByText("空间上限 L4", { exact: true })).toBeVisible();
    await expect(
        page.getByText(/当前上限 L0 人工，默认 L0 人工/),
    ).toBeVisible();
    await stale.getByLabel("空间委托上限").selectOption("0");
    await stale.getByRole("button", { name: "保存空间委托设置" }).click();
    await expect(stale.getByText(/委托设置已变化/)).toBeVisible();
    await stale.getByRole("button", { name: "刷新委托设置" }).click();
    await expect(stale.getByLabel("空间委托上限")).toHaveValue("4");
    await stale.getByLabel("空间委托上限").selectOption("0");
    await stale.getByRole("button", { name: "保存空间委托设置" }).click();
    await expect(stale.getByText("空间上限 L0", { exact: true })).toBeVisible();
    await capture(stale, info, "workspace-delegation");
    await stale.close();
});
