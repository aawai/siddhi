import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { attachmentList, attachmentPath } from "../../shared/attachments.ts";
import { provenance } from "../../shared/imports.ts";
import { capture, createTeam, ownerLogin } from "./session.ts";

const fixture = (name: string) =>
    join(import.meta.dirname, "../fixtures/imports", name);
async function submit(page: Page, name: string) {
    await page.getByRole("button", { name: "导入历史材料" }).click();
    const dialog = page.getByRole("dialog", { name: "导入历史材料" });
    await dialog.getByLabel("导出文件").setInputFiles(fixture(name));
    await dialog.getByRole("button", { name: "读取材料" }).click();
    await expect(
        dialog.getByLabel("导入事项答复人").locator("option:checked"),
    ).toHaveText("甲");
    await dialog.getByRole("button", { name: "确认导入" }).click();
    return dialog;
}
test("S06 · 导入审核 JSON，撤下只留历史，已落地仍在事项页等待复核", async ({
    page,
}, info) => {
    await ownerLogin(page);
    await createTeam(page, "回执审核组", "归档核对");
    await page.setViewportSize({ width: 390, height: 844 });
    const dialog = await submit(page, "clarifications.json");
    await expect(dialog.getByRole("status")).toContainText("4 个待复核事项");
    await dialog.getByText("A0 · 已撤下", { exact: true }).click();
    await expect(dialog.getByText(/原记录已撤下/).first()).toBeVisible();
    await expect(dialog.getByRole("link", { name: "复核事项 A0" })).toHaveCount(
        0,
    );
    await dialog.getByText(/A4 · 旧记录已落地/).click();
    await expect(dialog.getByText(/归档批次 12/)).toBeVisible();
    await capture(page, info, "import-receipt");
    await dialog.getByRole("link", { name: "复核事项 A4" }).click();
    await expect(page).toHaveURL(/\/items\/[\da-f-]+$/);
    await page.getByText("导入来源与旧回执", { exact: true }).click();
    await expect(page.getByText(/旧答复与落地回执不代表/)).toBeVisible();
    await expect(page.getByText(/A4 · 旧记录已落地/)).toBeVisible();
    await expect(page.getByText("A0 · 已撤下", { exact: true })).toHaveCount(0);
});

test("S06 · 从个人 ZIP 核对原版本与受管附件，缺失不补造", async ({ page }) => {
    const reference = JSON.parse(
        await readFile(fixture("searcher.expected.json"), "utf8"),
    );
    await ownerLogin(page);
    await createTeam(page, "导入归档组", "旧文档");
    const dialog = await submit(page, "searcher.zip");
    await expect(dialog.getByRole("status")).toContainText(
        "附件已核验 1 份，缺失或不可用 1 份",
    );
    await dialog.getByRole("link", { name: "查看导入文档" }).click();
    await expect(page).toHaveURL(/\/documents\/[\da-f-]+$/);
    await page.getByText("导入来源与旧回执", { exact: true }).click();
    await expect(
        page.getByText("来源修订：" + reference.sourceRevision, {
            exact: false,
        }),
    ).toBeVisible();
    const base = "/api/v1" + new URL(page.url()).pathname;
    const record = provenance.parse(
        await (await page.request.get(base + "/provenance")).json(),
    );
    expect(record?.entries[0].snapshot).toBe(reference.snapshot);
    const { files } = attachmentList.parse(
        await (await page.request.get(base + "/attachments")).json(),
    );
    expect(files).toHaveLength(1);
    expect(files[0].digest).toBe(reference.attachmentDigest);
    expect(
        await (await page.request.get(attachmentPath(files[0].id))).text(),
    ).toBe(reference.attachmentText);
});
