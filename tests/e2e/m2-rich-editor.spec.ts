import { readFile } from "node:fs/promises";
import { test, expect, type Page } from "@playwright/test";
import { documentDetail } from "../../shared/documents.ts";
import { imagePath } from "../../shared/attachments.ts";
import { plainText } from "../../shared/plain.ts";
import { createTeam, inviteMember, ownerLogin } from "./session.ts";

const button = (page: Page, name: string) =>
    page.getByRole("button", { name, exact: true });
const editor = (page: Page) => page.getByLabel("文档正文");
async function begin(page: Page, title: string) {
    await ownerLogin(page);
    await createTeam(page, title + "小组", title + "项目");
    await page.getByRole("link", { name: "写文档" }).click();
    await page.getByLabel("文档标题").fill(title);
    await editor(page).click();
}
async function save(page: Page) {
    await page.keyboard.press("Control+s");
    await expect(page).toHaveURL(/\/documents\/[\da-f-]+$/);
    await expect(page.getByText(/修订 \d+ · 已保存/)).toBeVisible();
    const response = await page.request.get(
        "/api/v1" + new URL(page.url()).pathname,
    );
    expect(response.ok()).toBe(true);
    return documentDetail.parse(await response.json());
}
async function importFile(page: Page, buffer: Buffer) {
    await button(page, "Markdown").click();
    await page
        .getByLabel(/导入 Markdown 文件/)
        .setInputFiles({ name: "记录.md", mimeType: "text/markdown", buffer });
    await expect(
        page.getByRole("textbox", { name: "Markdown 源码" }),
    ).toHaveValue(buffer.toString());
    await button(page, "应用到正文").click();
}

test("断网回到文档时保留未应用源码，核权恢复后可重新下载", async ({
    page,
    context,
}) => {
    await begin(page, "断网导出");
    await page.keyboard.insertText("原文");
    await save(page);
    await button(page, "Markdown").click();
    const source = page.getByRole("textbox", { name: "Markdown 源码" });
    const local = "# 仅在源码窗口编辑，未应用";
    await source.fill(local);
    const downloads: string[] = [];
    page.on("download", (file) => downloads.push(file.suggestedFilename()));
    await context.setOffline(true);
    try {
        const failed = page.waitForEvent(
            "requestfailed",
            (request) => new URL(request.url()).pathname === "/api/v1/session",
        );
        await page.evaluate("window.dispatchEvent(new Event('focus'))");
        await failed;
        await button(page, "下载 .md").click();
        await expect(page.getByText(/暂时无法核对文档权限/)).toBeVisible();
        await expect(source).toHaveValue(local);
        expect(downloads).toEqual([]);
    } finally {
        await context.setOffline(false);
    }
    const refreshed = page.waitForResponse("/api/v1/session");
    await page.evaluate("window.dispatchEvent(new Event('focus'))");
    expect((await refreshed).ok()).toBe(true);
    await expect(source).toHaveValue(local);
    const download = page.waitForEvent("download");
    await button(page, "下载 .md").click();
    expect(await readFile(await (await download).path(), "utf8")).toBe(local);
    await button(page, "取消").click();
    await expect(editor(page)).toHaveText("原文");
});

for (const action of [
    "校验图片",
    "上传图片",
    "下载源码",
    "重新打开附件",
    "预览附件",
] as const) {
    test(
        action + "时项目权限失效，隐藏文档与源码且不导出",
        async ({ page, browser }) => {
            const owner = await browser.newPage();
            try {
                await ownerLogin(owner);
                const project = await createTeam(
                    owner,
                    action + "复核团队",
                    action + "保密项目",
                );
                const member = action + "复核人";
                await inviteMember(owner, page, member);
                await owner.reload();
                await owner
                    .getByRole("link", { name: "空间设置", exact: true })
                    .first()
                    .click();
                const grant = owner.getByRole("checkbox", { name: member });
                await page.goto(project);
                await page.getByRole("link", { name: "写文档" }).click();
                await page.getByLabel("文档标题").fill("保密材料");
                await editor(page).fill("不可继续查看的记录");
                const { id } = await save(page);
                const downloads: string[] = [];
                page.on("download", (file) =>
                    downloads.push(file.suggestedFilename()),
                );
                const path =
                    action === "上传图片"
                        ? "/api/v1/attachments"
                        : "/api/v1/documents/" +
                          id +
                          (action === "下载源码" ? "" : "/attachments");
                const attachments = page
                    .locator("summary")
                    .filter({ hasText: "附件" });
                const filename = page.getByText("受限附件.png", {
                    exact: true,
                });
                if (action === "重新打开附件" || action === "预览附件") {
                    await attachments.click();
                    await page.getByLabel("上传附件").setInputFiles({
                        name: "受限附件.png",
                        mimeType: "image/png",
                        buffer: Buffer.from(
                            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=",
                            "base64",
                        ),
                    });
                    await expect(filename).toBeVisible();
                    await expect(page.getByText(/SHA-256 ·/)).toBeVisible();
                    if (action === "重新打开附件") {
                        const preview = page
                            .locator(".attachment-panel summary")
                            .filter({ hasText: "预览" });
                        await preview.click();
                        const picture = page.getByRole("img", {
                            name: "受限附件.png",
                        });
                        await expect(picture).toHaveJSProperty(
                            "naturalWidth",
                            1,
                        );
                        await expect(picture).toBeVisible();
                        await preview.click();
                        await expect(picture).toHaveCount(0);
                        await attachments.click();
                        await expect(filename).toHaveCount(0);
                    }
                }
                let release: (() => void) | undefined;
                if (action === "下载源码") {
                    // A successful first response is already on its way before
                    // cancellation. It must not authorize the second download.
                    const held = new Promise<void>((resolve) => {
                        release = resolve;
                    });
                    let received = false;
                    await page.route(
                        path,
                        async (route) => {
                            const response = await route.fetch();
                            expect(response.ok()).toBe(true);
                            received = true;
                            await held;
                            await route.fulfill({ response });
                        },
                        { times: 1 },
                    );
                    await button(page, "Markdown").click();
                    await button(page, "下载 .md").click();
                    await expect.poll(() => received).toBe(true);
                    await button(page, "取消").click();
                    await grant.click();
                    await expect(grant).not.toBeChecked();
                } else
                    await page.route(
                        action === "预览附件"
                            ? "**/api/v1/attachments/*/content"
                            : path,
                        async (route) => {
                            await grant.click();
                            await expect(grant).not.toBeChecked();
                            await route.continue();
                        },
                        { times: 1 },
                    );
                const denied = page.waitForResponse(path);
                if (action === "校验图片") {
                    await importFile(
                        page,
                        Buffer.from(
                            "![插图](/api/v1/attachments/01930799-74d1-7ba7-8686-cc1c1a1c0090/content)",
                        ),
                    );
                } else if (action === "上传图片") {
                    await editor(page).click();
                    await button(page, "插入图片").click();
                    const dialog = page.getByRole("dialog", {
                        name: "插入图片",
                    });
                    await dialog.getByLabel("图片文件").setInputFiles({
                        name: "测试.png",
                        mimeType: "image/png",
                        buffer: Buffer.from(
                            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=",
                            "base64",
                        ),
                    });
                    await dialog.getByLabel("图片说明").fill("截图");
                    await button(page, "上传并插入").click();
                } else if (action === "重新打开附件") {
                    await attachments.click();
                } else if (action === "预览附件") {
                    await page
                        .locator("summary")
                        .filter({ hasText: "预览" })
                        .click();
                } else {
                    await button(page, "Markdown").click();
                    await button(page, "下载 .md").click();
                    release?.();
                }
                expect((await denied).status()).toBe(404);
                await expect(
                    page.getByRole("heading", { name: "文档不可用" }),
                ).toBeVisible();
                await expect(editor(page)).toHaveCount(0);
                await expect(page.getByLabel("Markdown 源码")).toHaveCount(0);
                await expect(page.locator("body")).not.toContainText(
                    "不可继续查看的记录",
                );
                expect(downloads).toEqual([]);
            } finally {
                await owner.close();
            }
        },
    );
}

test("上传图片，导入与取回 Markdown，重开后表格、代码和重复块保持身份", async ({
    page,
}) => {
    const title = "材料校订";
    await begin(page, title);
    await page.keyboard.insertText("起稿");
    await save(page);
    const body = editor(page);
    await body.click();
    await page.keyboard.press("Control+End");
    await button(page, "插入图片").click();
    const dialog = page.getByRole("dialog", { name: "插入图片" });
    await dialog.getByLabel("图片文件").setInputFiles({
        name: "现场.png",
        mimeType: "image/png",
        buffer: Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aZkAAAAASUVORK5CYII=",
            "base64",
        ),
    });
    await dialog.getByLabel("图片说明").fill("现场截图");
    await dialog.getByRole("button", { name: "上传并插入" }).click();
    const img = body.getByRole("img", { name: "现场截图" });
    await expect(img).toHaveAttribute("src", imagePath);
    const path = await img.getAttribute("src");
    await expect(img).toHaveJSProperty("naturalWidth", 1);
    await save(page);
    const contents = [
        "## 复核",
        "重复段落",
        "重复段落",
        "| 标题 | 状态 |\n| :--- | ---: |\n| [**提交** 与 `diff`](https://example.org/) | 已核对 |",
        "```ts title=sample.ts\nconst a = 1;\n```",
        `前![现场截图](${path} "勘察")后`,
    ].join("\n\n");
    await importFile(page, Buffer.from(contents));
    await expect(body.locator("td a strong")).toHaveText("提交");
    await expect(body.locator("td a code")).toHaveText("diff");
    await expect(body.locator("pre")).toHaveAttribute(
        "data-meta",
        "title=sample.ts",
    );
    const first = await save(page);
    expect(first.body.content.map(plainText)).toEqual([
        "复核",
        "重复段落",
        "重复段落",
        "标题\n状态\n提交 与 diff\n已核对",
        "const a = 1;",
        "前\uFFFC后",
    ]);
    await page.reload();
    await expect(img).toHaveAttribute("src", path!);
    await expect(img).toHaveAttribute("title", "勘察");
    await button(page, "Markdown").click();
    const downloadPromise = page.waitForEvent("download");
    await button(page, "下载 .md").click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(title + ".md");
    const exported = await readFile(await download.path(), "utf8");
    expect(exported).toContain(path);
    await button(page, "取消").click();
    await importFile(page, Buffer.from("新前言\n\n" + exported));
    await expect(body.locator("p").first()).toHaveText("新前言");
    const next = await save(page);
    expect(next.body.content.slice(1)).toEqual(first.body.content);
    await page.reload();
    await expect(body.locator("td").last()).toHaveCSS("text-align", "right");
    await expect(img).toHaveAttribute("src", path!);
    await importFile(
        page,
        Buffer.from("![远端](https://media.invalid/private.png)"),
    );
    await expect(
        page.getByRole("dialog", { name: "Markdown 源码" }).getByRole("alert"),
    ).toContainText("不支持");
    await button(page, "取消").click();
    await expect(img).toHaveAttribute("src", path!);
    const linked = (version: string) =>
        Buffer.from(
            [
                "```ts title=" + version + ".ts\nconst a = 1;\n```",
                `[![现场截图](${path})](https://example.org/${version})`,
            ].join("\n\n"),
        );
    await importFile(page, linked("before"));
    const linkedImage = body.getByRole("link").filter({
        has: page.getByRole("img", { name: "现场截图" }),
    });
    await expect(linkedImage).toHaveAttribute(
        "href",
        "https://example.org/before",
    );
    await expect(
        linkedImage.getByRole("img", { name: "现场截图" }),
    ).toHaveAttribute("src", path!);
    const before = await save(page);
    await importFile(page, linked("after"));
    await expect(linkedImage).toHaveAttribute(
        "href",
        "https://example.org/after",
    );
    await expect(body.locator("pre")).toHaveAttribute(
        "data-meta",
        "title=after.ts",
    );
    await save(page);
    await page.getByText(/修订记录 ·/).click();
    await button(page, "比较修订 " + before.revision + " 与最新正文").click();
    const panel = page.getByRole("region", { name: "修订比较" });
    for (const [tag, version] of [
        ["del", "before"],
        ["ins", "after"],
    ] as const) {
        await expect(
            panel
                .locator(tag)
                .filter({ hasText: "ts title=" + version + ".ts" }),
        ).toBeVisible();
        await expect(
            panel
                .locator(tag)
                .filter({ hasText: "https://example.org/" + version }),
        ).toBeVisible();
    }
});

test("所见即所得表格与代码块操作支持撤销和重开", async ({ page }) => {
    await begin(page, "制表");
    const body = editor(page);
    await button(page, "插入表格").click();
    await page.keyboard.insertText("名称");
    await expect(body.locator("th").first()).toHaveText("名称");
    await page.keyboard.press("Tab");
    await page.keyboard.insertText("内容");
    await expect(body.locator("th").nth(1)).toHaveText("内容");
    const tools = page.getByLabel("表格操作");
    await tools.selectOption({ label: "在下方插入行" });
    await expect(body.locator("tr")).toHaveCount(4);
    await button(page, "撤销").click();
    await expect(body.locator("tr")).toHaveCount(3);
    await body.locator("td").first().click();
    await page.keyboard.insertText("数值");
    await tools.selectOption({ label: "在右侧插入列" });
    await expect(body.locator("th")).toHaveCount(4);
    await tools.selectOption({ label: "列居中" });
    await expect(body.locator("td").first()).toHaveCSS("text-align", "center");
    await button(page, "插入代码块").click();
    await page.keyboard.insertText("let value = 2");
    await button(page, "编辑代码块").click();
    await page.getByLabel("代码语言").fill("js");
    await button(page, "应用代码设置").click();
    await expect(body.locator("pre")).toHaveAttribute("data-language", "js");
    await button(page, "在代码后继续").click();
    await page.keyboard.insertText("结束");
    await save(page);
    await page.reload();
    await expect(body.locator("pre code")).toHaveText("let value = 2");
    await expect(body.locator("td").first()).toHaveText("数值");
    await expect(body.locator("td").first()).toHaveCSS("text-align", "center");
    await expect(body.locator("p").last()).toHaveText("结束");
});
