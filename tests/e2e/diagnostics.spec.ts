import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { diagnosticBundle } from "../../shared/diagnostics.ts";
import { ownerLogin, password } from "./session.ts";

test("S13 · 本机所有者从空间设置下载选定时段的脱敏诊断包", async ({ page }) => {
    await ownerLogin(page);
    await page
        .getByRole("navigation", { name: "工作空间" })
        .getByRole("link", { name: "空间设置" })
        .click();
    await page.getByLabel("诊断时段").selectOption({ label: "最近 15 分钟" });
    const failed = await page.request.get(
        "/api/v1/private-diagnostic-probe?secret=browser-only-secret",
    );
    expect(failed.status()).toBe(404);
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "下载诊断包" }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe("siddhi-diagnostics.json");
    const text = await readFile(await file.path(), "utf8");
    const bundle = diagnosticBundle.parse(JSON.parse(text));
    expect(Date.parse(bundle.until) - Date.parse(bundle.from)).toBe(
        15 * 60_000,
    );
    expect(bundle.errors).toContainEqual(
        expect.objectContaining({
            requestId: failed.headers()["x-request-id"],
            status: 404,
            code: "NOT_FOUND",
        }),
    );
    expect(text).not.toContain("private-diagnostic-probe");
    expect(text).not.toContain("browser-only-secret");
    expect(text).not.toContain(password);
});
