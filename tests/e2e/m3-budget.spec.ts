import { expect, test } from "@playwright/test";
import { createTeam, ownerLogin, capture } from "./session.ts";

test("S10 空间上限和项目上限独立保存，查询原单不会创建订单", async ({
    page,
}, info) => {
    await ownerLogin(page);
    await createTeam(page, "账目核对", "独立预算");
    await page
        .getByRole("navigation", { name: "工作空间" })
        .getByRole("link", { name: "空间设置" })
        .click();
    const open = page.getByText("预算与订单", { exact: true });
    await open.click();
    const scope = page.getByRole("combobox", { name: "预算范围" });
    const limit = page.getByRole("spinbutton", {
        name: "累计支出上限（微美元）",
    });
    const configure = async (value: string, shown: string) => {
        await expect(limit).toHaveValue("0");
        await limit.fill(value);
        await page.getByRole("button", { name: "保存支出上限" }).click();
        await expect(
            page.getByText("剩余 " + shown + " 微美元", { exact: true }),
        ).toBeVisible();
    };
    await configure("1234", "1,234");
    await scope.selectOption({ label: "独立预算" });
    await configure("456", "456");
    await page.reload();
    await open.click();
    await expect(limit).toHaveValue("1234");
    await scope.selectOption({ label: "独立预算" });
    await expect(limit).toHaveValue("456");
    await page.getByLabel("原操作编号").fill(crypto.randomUUID());
    await page.getByRole("button", { name: "核对原单" }).click();
    await expect(
        page.getByText("未找到可查看的原单，请核对范围，勿重复提交。"),
    ).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await open.scrollIntoViewIfNeeded();
    await capture(page, info, "budget-scope-narrow");
});
