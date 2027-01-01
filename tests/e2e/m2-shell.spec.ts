import { test, expect } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { capture, createTeam, ownerLogin } from "./session.ts";
import { editor, save } from "../support/pending-create.ts";
import { chunkBytes } from "../../shared/attachments.ts";

test("S19 · 本机外观离线切换，保留中文组合输入、选区、焦点和撤销历史", async ({
    page,
    context,
}, info) => {
    const font = page.waitForResponse(
        (r) => /siddhi-pixel-sc.*\.woff2/.test(r.url()) && r.ok(),
    );
    await ownerLogin(page);
    const html = page.locator("html");
    await expect(html).toHaveAttribute("data-theme", "standard");
    await page
        .getByRole("navigation", { name: "工作空间" })
        .getByRole("link", { name: "空间设置" })
        .click();
    const styles = page.getByLabel("视觉风格");
    await styles.selectOption({ label: "Searcher 像素" });
    const asset = await font;
    expect(new URL(asset.url()).origin).toBe(new URL(page.url()).origin);
    expect((await asset.body()).length).toBeLessThan(64 * 1024);
    await expect(html).toHaveAttribute("data-theme", "pixel");
    await expect(page.locator(".appearance h2")).toHaveCSS(
        "font-family",
        /Siddhi Pixel SC/,
    );
    await expect(page.locator(".rail-link.selected .lucide")).not.toHaveCSS(
        "mask-image",
        "none",
    );
    await capture(page, info, "appearance-pixel-light");
    await styles.selectOption({ label: "spec-clarify 工作台" });
    await page.getByLabel("明暗模式").selectOption({ label: "深色" });
    await page.reload();
    await expect(page.getByLabel("视觉风格")).toHaveValue("clarify");
    await expect(html).toHaveAttribute("data-color-scheme", "dark");
    await expect(
        page.getByText("仅本机备份不防整盘损坏。", { exact: false }),
    ).toBeVisible();
    await capture(page, info, "appearance-dark");
    await page.getByRole("link", { name: "工作台", exact: true }).click();
    await page.getByRole("link", { name: "写文档" }).click();
    const body = editor(page);
    await page.getByLabel("文档标题").fill("即时预览");
    await body.click();
    await page.keyboard.insertText("同一份文稿");
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Shift+End");
    const selection = () => page.evaluate("getSelection().toString()");
    expect(await selection()).toBe("同一份文稿");
    const posts: string[] = [];
    page.on("request", (r) => {
        if (r.method() === "POST") posts.push(new URL(r.url()).pathname);
    });
    const pixelLoaded = () =>
        page.evaluate<boolean>(
            `document.fonts.check('16px "Siddhi Pixel SC"',"工作台")`,
        );
    await expect.poll(pixelLoaded).toBe(true);
    await context.setOffline(true);
    await body.dispatchEvent("compositionstart");
    await page.keyboard.press("Alt+Shift+t");
    await expect(html).toHaveAttribute("data-theme", "clarify");
    await body.dispatchEvent("compositionend");
    await expect(html).toHaveAttribute("data-theme", "pixel");
    expect(await pixelLoaded()).toBe(true);
    await expect(body).not.toHaveCSS("font-family", /Siddhi Pixel SC/);
    expect(await selection()).toBe("同一份文稿");
    await expect(body).toBeFocused();
    await capture(page, info, "compose-pixel-dark");
    await page.keyboard.press("Alt+Shift+t");
    await expect(html).toHaveAttribute("data-theme", "standard");
    expect(await selection()).toBe("同一份文稿");
    await expect(body).toBeFocused();
    await page.getByRole("button", { name: /切换风格/ }).click();
    await expect(html).toHaveAttribute("data-theme", "clarify");
    await expect(body).toBeFocused();
    expect(await selection()).toBe("同一份文稿");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    await capture(page, info, "compose-mobile");
    await page.keyboard.press("Control+z");
    await expect(body).toHaveText("");
    await page.keyboard.press("Control+Shift+z");
    await expect(body).toHaveText("同一份文稿");
    expect(posts).toEqual([]);
    await context.setOffline(false);
    await save(page).click();
    await expect(
        page.getByText("修订 1 · 已保存", { exact: true }),
    ).toBeVisible();
});

test("S06/S19 · 空间配额、断流后续传和同摘要下载", async ({ page }, info) => {
    await ownerLogin(page);
    const project = await createTeam(page, "附件工作组", "原始材料");
    const openSettings = () =>
        page
            .getByRole("navigation", { name: "工作空间" })
            .getByRole("link", { name: "空间设置" })
            .click();
    async function quota(value: string) {
        await openSettings();
        await page.getByLabel("空间限额（MiB）").fill(value);
        await page.getByRole("button", { name: "保存限额" }).click();
        await expect(page.getByText("已更新空间限额。")).toBeVisible();
    }
    await quota("1");
    await page.goto(project);
    await page.getByRole("link", { name: "写文档" }).click();
    await page.getByLabel("文档标题").fill("摄影记录");
    await editor(page).fill("核对附件");
    await save(page).click();
    await expect(page).toHaveURL(/\/documents\/[a-f0-9-]+$/);
    const url = page.url();
    const section = page.locator(".attachment-panel");
    const expand = () => section.getByText("附件", { exact: true }).click();
    await expand();
    const bytes = Buffer.alloc(chunkBytes + 205, 75);
    const file = {
        name: "登记材料.bin",
        mimeType: "application/octet-stream",
        buffer: bytes,
    };
    const input = section.getByLabel("上传附件");
    await input.setInputFiles(file);
    await expect(section.getByRole("alert")).toContainText("空间存储额度不足");
    await quota("2");
    await page.goto(url);
    await expand();
    await page.route(
        "**/chunks?offset=" + chunkBytes,
        (route) => route.abort(),
        { times: 1 },
    );
    await input.setInputFiles(file);
    await expect(section.getByText(/待续传/)).toBeVisible();
    await page.reload();
    await expand();
    const resume = section.getByLabel("续传 " + file.name);
    await resume.setInputFiles({
        ...file,
        buffer: Buffer.alloc(bytes.length, 71),
    });
    await expect(section.getByRole("alert")).toContainText(
        "分片位置或内容不符",
    );
    await resume.setInputFiles(file);
    const hash = createHash("sha256").update(bytes).digest("hex");
    await expect(section.getByText(hash)).toBeVisible();
    const download = page.waitForEvent("download");
    await section.getByRole("link", { name: "下载" }).click();
    expect(await readFile(await (await download).path())).toEqual(bytes);
    await page.setViewportSize({ width: 390, height: 844 });
    await section.scrollIntoViewIfNeeded();
    await capture(page, info, "attachment-mobile");
});
