import { expect, test, type Request } from "@playwright/test";
import { receipt } from "../../shared/items.ts";
import { ownerLogin } from "./session.ts";
import { editor, save } from "../support/pending-create.ts";

test("S06: an invalid offline snapshot is fenced before saving corrected text", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    await page.getByRole("link", { name: "写文档" }).click();
    await page.getByLabel("文档标题").fill("修正嵌套层级");
    await page.getByRole("button", { name: "Markdown", exact: true }).click();
    // Each quote adds a node and a children array. This is valid Markdown,
    // but exceeds the server's JSON depth limit without reaching 1 MiB.
    await page
        .getByRole("textbox", { name: "Markdown 源码" })
        .fill("> ".repeat(34) + "原文");
    await page.getByRole("button", { name: "应用到正文" }).click();
    await expect(editor(page)).toContainText("原文");
    const writes: Request[] = [];
    page.on("request", (request) => {
        if (
            request.method() === "POST" &&
            new URL(request.url()).pathname === "/api/v1/documents"
        )
            writes.push(request);
    });
    await context.setOffline(true);
    await save(page).click();
    const check = page.getByRole("button", { name: "继续核对" });
    await expect(check).toBeEnabled();
    expect(writes).toHaveLength(1);
    const snapshot = writes[0].postDataJSON();
    await page.getByRole("button", { name: "Markdown", exact: true }).click();
    await page
        .getByRole("textbox", { name: "Markdown 源码" })
        .fill("层级已修正");
    await page.getByRole("button", { name: "应用到正文" }).click();
    await context.setOffline(false);
    const checks = [] as Request[];
    page.on("response", (response) => {
        if (new URL(response.url()).pathname.endsWith("/check"))
            checks.push(response.request());
    });
    await check.click();
    await expect(page.getByText(/上次未保存，无法重发原请求/)).toBeVisible();
    await expect(editor(page)).toHaveText("层级已修正");
    expect(checks).toHaveLength(2);
    expect(checks[0].url()).toContain(snapshot.operationId + "/check");
    expect(checks[1].url()).toEqual(checks[0].url());
    expect(checks[0].postDataJSON()).toEqual(snapshot);
    expect(checks[1].postDataJSON()).toBeNull();
    expect((await checks[0].response())?.status()).toBe(400);
    expect(await (await checks[1].response())?.json()).toEqual({
        state: "absent",
        retryToken: null,
    });
    expect(writes).toHaveLength(1);
    const created = page.waitForResponse("/api/v1/documents");
    await save(page).click();
    const result = receipt.parse(await (await created).json());
    expect(result.operationId).not.toBe(snapshot.operationId);
    expect(result.revision).toBe(1);
    await expect(page).toHaveURL("/documents/" + result.id);
    await expect(editor(page)).toHaveText("层级已修正");
    expect(writes).toHaveLength(2);
});
