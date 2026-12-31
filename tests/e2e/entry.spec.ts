import { expect, test } from "@playwright/test";

test("development proxy and production deep links survive a page reload", async ({
    page,
    request,
    baseURL,
}) => {
    const ready = await request.get("/api/ready");
    expect(ready.status()).toBe(200);
    expect(await ready.json()).toEqual({ status: "ready" });
    await page.goto("/items/abc");
    await page.reload();
    await expect(page.getByRole("heading", { name: "事项详情" })).toBeVisible();
    await page.getByRole("link", { name: "返回工作台" }).click();
    await expect(page).toHaveURL(baseURL + "/");
    await expect(page.getByRole("status")).toContainText("服务已就绪");
});
