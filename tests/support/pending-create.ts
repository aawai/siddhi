import { expect, type Page } from "@playwright/test";
import { createDocument, documentSummary } from "../../shared/documents.ts";
const createPath = "/api/v1/documents";
const checkPath = /\/receipts\/document\.create\/[^/]+\/check\?/;
export const editor = (page: Page) =>
    page.getByLabel("文档正文", { exact: true });
export const save = (page: Page) =>
    page.getByRole("button", { name: "保存文档" });

export async function documents(page: Page, workspaceId: string) {
    const response = await page.request.get(
        new URL(`/api/v1/workspaces/${workspaceId}/documents`, page.url()).href,
    );
    await expect(response).toBeOK();
    return documentSummary.array().parse(await response.json());
}

export async function uncertainCreate(page: Page, title: string, body: string) {
    await page.getByLabel("文档标题").fill(title);
    await editor(page).fill(body);
    const writes: string[] = [];
    const checks: string[] = [];
    page.on("request", (request) => {
        if (request.method() !== "POST") return;
        const { pathname } = new URL(request.url());
        if (pathname === createPath || pathname.startsWith(createPath + "/"))
            writes.push(pathname);
        if (checkPath.test(request.url())) checks.push(request.url());
    });
    // Commit the real create, lose its response and interrupt the first check.
    const createUrl = new URL(createPath, page.url()).href;
    await page.route(
        createUrl,
        async (route) => {
            const result = await route.fetch();
            await route.abort();
            await expect(result).toBeOK();
        },
        { times: 1 },
    );
    await page.route(checkPath, (route) => route.abort(), { times: 1 });
    const sent = page.waitForRequest(createUrl);
    await save(page).click();
    const original = createDocument.parse((await sent).postDataJSON());
    await expect(page.getByRole("button", { name: "继续核对" })).toBeEnabled();
    expect(checks).toHaveLength(1);
    expect(checks[0]).toContain(
        `/workspaces/${original.workspaceId}/receipts/document.create/${original.operationId}/check?target=${original.projectId ?? "workspace"}`,
    );
    const list = await documents(page, original.workspaceId);
    expect(list).toMatchObject([{ title, revision: 1 }]);
    const stored = await page.evaluate<string>(
        "JSON.stringify([sessionStorage,localStorage])",
    );
    expect(stored).not.toContain(title);
    expect(stored).not.toContain(body);
    expect(
        await page.evaluate<string[]>("Object.values(sessionStorage)"),
    ).toContain(original.operationId);
    expect(
        await page.evaluate<string>("JSON.stringify(localStorage)"),
    ).not.toContain(original.operationId);
    return { original, writes, checks, path: `${createPath}/${list[0]!.id}` };
}

export async function blankWriter(page: Page) {
    await expect(page.getByLabel("文档标题")).toHaveValue("");
    await expect(editor(page)).toHaveText("");
    await expect(save(page)).toBeDisabled();
}
