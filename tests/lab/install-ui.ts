import assert from "node:assert/strict";
import { chromium, expect } from "@playwright/test";
import { fillCredentials } from "../e2e/session.ts";

const title = "核对离线包重启后保留的事项";
export async function visitInstallation(
    origin: string,
    phase: "setup" | "create" | "restart",
    screenshot: string,
) {
    const external: string[] = [];
    const browser = await chromium.launch();
    try {
        const page = await browser.newPage({
            viewport: { width: 1280, height: 900 },
        });
        await page.route("**/*", (route) => {
            const dest = new URL(route.request().url()).origin;
            if (dest === origin) return route.continue();
            external.push(dest);
            return route.abort();
        });
        await page.goto(origin);
        await fillCredentials(page, "甲");
        await page
            .getByRole("button", {
                name: phase === "setup" ? "创建并进入工作台" : "登录",
                exact: true,
            })
            .click();
        if (phase === "restart")
            await page
                .getByRole("region", { name: "事项", exact: true })
                .getByRole("link", { name: title })
                .click();
        else {
            await page
                .getByRole("button", { name: "记一件事", exact: true })
                .click();
            const dialog = page.getByRole("dialog", { name: "记一件事" });
            await dialog.getByLabel("事项标题").fill(title);
            await dialog.getByRole("button", { name: "创建事项" }).click();
        }
        await expect(
            page.getByRole("heading", { name: title, exact: true }),
        ).toBeVisible();
        await page.screenshot({ path: screenshot });
        assert.deepEqual(external, []);
        const item = new URL(page.url()).pathname;
        assert.match(item, /^\/items\/[0-9a-f-]{36}$/);
        return item;
    } finally {
        await browser.close();
    }
}
