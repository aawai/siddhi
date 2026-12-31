import { expect, test } from "@playwright/test";
import {
    capture,
    createTeam,
    fillCredentials,
    inviteMember,
} from "./session.ts";

test("development proxy and production deep links, offline invitation and private project revocation", async ({
    page,
    request,
    baseURL,
    browser,
}, info) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    const ready = await request.get("/api/ready");
    expect(ready.status()).toBe(200);
    expect(await ready.json()).toEqual({ status: "ready" });
    await page.goto("/items/abc");
    await page.reload();
    await expect(
        page.getByRole("heading", { name: /创建本机所有者|登录悉地/ }),
    ).toBeVisible();
    await capture(page, info, "account");
    await fillCredentials(page, "甲");
    await page
        .getByRole("button", { name: /^创建并进入工作台$|^登录$/ })
        .click();
    await expect(page.getByRole("heading", { name: "事项详情" })).toBeVisible();
    await page.reload();
    await page.getByRole("link", { name: "返回工作台" }).click();
    await expect(page).toHaveURL(baseURL + "/");
    await expect(page.getByRole("heading", { name: "工作台" })).toBeVisible();
    await expect(
        page.getByLabel("切换空间").locator("option:checked"),
    ).toHaveText("个人空间");
    const path = await createTeam(page, "审阅小组", "私有工作区");
    const b = await browser.newPage({
        viewport: { width: 390, height: 844 },
        colorScheme: "dark",
        reducedMotion: "reduce",
    });
    const c = await browser.newPage();
    try {
        await inviteMember(page, b, "成员乙");
        await inviteMember(page, c, "成员丙", true);
        await c.goto(path);
        await expect(
            c.getByRole("heading", { name: "项目不可用" }),
        ).toBeVisible();
        await expect(c.getByText("私有工作区")).toHaveCount(0);
        await b.goto(path);
        await b.reload();
        await expect(
            b.getByRole("heading", { name: "私有工作区" }),
        ).toBeVisible();
        await capture(b, info, "mobile-team");
        const navigation = b.getByRole("button", { name: "工作空间导航" });
        await navigation.focus();
        await navigation.press("Enter");
        await expect(
            b.getByRole("navigation", { name: "工作空间" }),
        ).toBeVisible();
        await b.getByLabel("切换空间").focus();
        await capture(b, info, "mobile-navigation");
        await b.keyboard.press("Escape");
        await expect(navigation).toBeFocused();
        await expect(
            b.getByRole("navigation", { name: "工作空间" }),
        ).toBeHidden();
        await page.reload();
        await page
            .getByRole("link", { name: "空间设置", exact: true })
            .first()
            .click();
        const grant = page.getByRole("checkbox", { name: "成员乙" });
        await expect(grant).toBeChecked();
        await capture(page, info, "settings");
        await grant.click();
        await expect(grant).not.toBeChecked();
        await b.reload();
        await expect(
            b.getByRole("heading", { name: "项目不可用" }),
        ).toBeVisible();
        await page.getByRole("button", { name: "停用账号" }).first().click();
        await page.getByRole("button", { name: "确认停用" }).click();
        await expect(page.getByText("成员乙", { exact: true })).toHaveCount(0);
        await b.reload();
        await expect(
            b.getByRole("heading", { name: "登录悉地" }),
        ).toBeVisible();
        await capture(b, info, "mobile-login");
        await page.getByRole("button", { name: "退出登录" }).click();
        await expect(
            page.getByRole("heading", { name: "登录悉地" }),
        ).toBeVisible();
    } finally {
        await Promise.all([b.close(), c.close()]);
    }
});
