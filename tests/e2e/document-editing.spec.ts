import { expect, test, type Page } from "@playwright/test";
import { documentDetail, type DocumentDetail } from "../../shared/documents.ts";
import { id } from "../../shared/identity.ts";
import { plainText } from "../../shared/plain.ts";
import { createTeam, ownerLogin } from "./session.ts";

const body = (page: Page) => page.getByLabel("文档正文");
const save = (page: Page) =>
    page.getByRole("button", { name: "保存文档", exact: true });

async function start(page: Page, name: string) {
    await ownerLogin(page);
    await createTeam(page, `${name}小组`, `${name}项目`);
    await page.getByRole("link", { name: "写文档" }).click();
    await page.getByLabel("文档标题").fill(name);
    await body(page).click();
}

async function revision(page: Page, number: number) {
    const documentId = id.parse(new URL(page.url()).pathname.split("/").at(-1));
    const response = await page.request.get(
        `/api/v1/documents/${documentId}?revision=${number}`,
    );
    expect(response.ok()).toBe(true);
    const detail = documentDetail.parse(await response.json());
    expect(detail).toMatchObject({ id: documentId, revision: number });
    return detail;
}

async function saved(page: Page, number: number) {
    await expect(page).toHaveURL(/\/documents\/[\da-f-]+$/);
    await expect(
        page.getByText(`修订 ${number} · 已保存`, { exact: true }),
    ).toBeVisible();
    await expect(save(page)).toBeDisabled();
    const detail = await revision(page, number);
    expect(detail.versions).toHaveLength(number);
    return detail;
}

async function saveParagraphs(page: Page, number: number, ...text: string[]) {
    await expect(body(page).locator("p")).toHaveText(text);
    await expect(save(page)).toBeEnabled();
    await page.keyboard.press("Control+s");
    const detail = await saved(page, number);
    expect(detail.body.content.map(plainText)).toEqual(text);
    return detail;
}

async function unchanged(page: Page, previous: DocumentDetail) {
    const current = await revision(page, previous.revision);
    expect(current.body).toEqual(previous.body);
    expect(current.digest).toBe(previous.digest);
    expect(current.title).toBe(previous.title);
}

test("组合输入期间阻止快捷保存，提交后可保存、撤销和重开", async ({ page }) => {
    await start(page, "输入法校订");
    await page.keyboard.insertText("校订");
    const first = await saveParagraphs(page, 1, "校订");
    await body(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.insertText("：");
    await expect(save(page)).toBeEnabled();

    const writes: string[] = [];
    page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (
            request.method() === "POST" &&
            path.startsWith("/api/v1/documents/")
        )
            writes.push(path);
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.imeSetComposition", {
        text: "zhong",
        selectionStart: 5,
        selectionEnd: 5,
    });
    await expect(body(page)).toHaveText("校订：zhong");
    await expect(save(page)).toBeDisabled();
    await page.keyboard.press("Control+s");
    await expect(save(page)).toBeDisabled();
    await cdp.send("Input.insertText", { text: "终稿" });
    await cdp.detach();
    await saveParagraphs(page, 2, "校订：终稿");
    expect(writes).toHaveLength(1);

    // Start with a fresh undo stack, independent of history grouping time.
    await page.reload();
    await expect(body(page)).toHaveText("校订：终稿");
    await body(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.insertText("误植");
    await expect(body(page)).toHaveText("校订：终稿误植");
    await page.keyboard.press("Control+z");
    await expect(body(page)).toHaveText("校订：终稿");
    await page.keyboard.insertText("已核对");
    const final = await saveParagraphs(page, 3, "校订：终稿已核对");
    await page.reload();
    await expect(page.getByLabel("文档标题")).toHaveValue("输入法校订");
    await expect(body(page)).toHaveText("校订：终稿已核对");
    await unchanged(page, first);
    await unchanged(page, final);
});

function blockIds(detail: DocumentDetail) {
    return detail.body.content.map((block) => block.attrs.blockId);
}

test("拆分、合并、复制和前插段落保留原块身份与历史正文", async ({ page }) => {
    await start(page, "段落沿革");
    const keys = page.keyboard;
    await keys.insertText("原文后半");
    const original = await saveParagraphs(page, 1, "原文后半");
    const [first] = blockIds(original);
    await body(page).click();
    await keys.press("Control+Home");
    await keys.press("ArrowRight");
    await keys.press("ArrowRight");
    await keys.press("Enter");
    const split = await saveParagraphs(page, 2, "原文", "后半");
    const [left, right] = blockIds(split);
    expect(left).toBe(first);
    expect(right).not.toBe(first);

    await keys.press("Control+Home");
    await keys.press("End");
    await keys.press("Delete");
    const merged = await saveParagraphs(page, 3, "原文后半");
    expect(blockIds(merged)).toEqual([first]);

    await keys.press("Control+z");
    const restored = await saveParagraphs(page, 4, "原文", "后半");
    expect(blockIds(restored)[0]).toBe(first);
    expect(blockIds(restored)[1]).not.toBe(right);
    await keys.press("Control+y");
    const rejoined = await saveParagraphs(page, 5, "原文后半");
    expect(blockIds(rejoined)).toEqual([first]);
    await keys.press("Control+Home");
    await keys.press("Shift+End");
    await keys.press("Control+c");
    await keys.press("Control+End");
    await keys.press("Enter");
    await keys.press("Control+v");
    const copied = await saveParagraphs(page, 6, "原文后半", "原文后半");
    const [source, copy] = blockIds(copied);
    expect(source).toBe(first);
    expect([first, right]).not.toContain(copy);

    await keys.press("Control+Home");
    await keys.press("Enter");
    await keys.press("Control+Home");
    await keys.insertText("前言");
    const inserted = await saveParagraphs(
        page,
        7,
        "前言",
        "原文后半",
        "原文后半",
    );
    const [prefix, ...retained] = blockIds(inserted);
    expect(retained).toEqual([first, copy]);
    expect([first, right, copy]).not.toContain(prefix);
    await page.reload();
    await expect(body(page).locator("p")).toHaveText([
        "前言",
        "原文后半",
        "原文后半",
    ]);
    for (const snapshot of [
        original,
        split,
        merged,
        restored,
        rejoined,
        copied,
    ])
        await unchanged(page, snapshot);
});

test("Markdown 重复导入导出稳定，拒绝网页、图片和不安全链接", async ({
    page,
}) => {
    await start(page, "源码往返");
    const open = page.getByRole("button", { name: "Markdown", exact: true });
    const dialog = page.getByRole("dialog", { name: "Markdown 源码" });
    const field = dialog.getByRole("textbox", { name: "Markdown 源码" });
    const apply = dialog.getByRole("button", { name: "应用到正文" });
    await open.click();
    await field.fill(
        "## 复核\n\n保留 **强调** 与 `code`\n\n> 引文\n\n重复\n\n重复",
    );
    await apply.click();
    await expect(body(page).getByRole("heading", { level: 2 })).toHaveText(
        "复核",
    );
    await expect(body(page).locator("strong")).toHaveText("强调");
    await expect(body(page).locator("code")).toHaveText("code");
    await expect(body(page).locator("blockquote")).toHaveText("引文");
    await open.click();
    const canonical = await field.inputValue();
    expect(canonical).toContain("## 复核");
    expect(canonical).toContain("`code`");
    await dialog.getByRole("button", { name: "取消" }).click();
    await save(page).click();
    const first = await saved(page, 1);
    expect(first.body.content.map(plainText)).toEqual([
        "复核",
        "保留 强调 与 code",
        "引文",
        "重复",
        "重复",
    ]);
    await page.reload();
    for (let i = 0; i < 2; i++) {
        await open.click();
        expect(await field.inputValue()).toBe(canonical);
        // Force parsing instead of the dialog's untouched-source fast path.
        await field.fill(canonical + "\n\n");
        await apply.click();
        await expect(dialog).not.toBeVisible();
        await expect(save(page)).toBeDisabled();
    }
    const outbound: string[] = [];
    await page.route("https://media.invalid/**", async (route) => {
        outbound.push(route.request().url());
        await route.abort();
    });
    for (const unsafe of [
        '<img src="https://media.invalid/html.png">',
        "![图片](https://media.invalid/image.png)",
        "[链接](javascript:void(0))",
    ]) {
        await open.click();
        expect(await field.inputValue()).toBe(canonical);
        await field.fill(unsafe);
        await apply.click();
        await expect(dialog.getByRole("alert")).toContainText("不支持");
        await dialog.getByRole("button", { name: "取消" }).click();
        await expect(body(page).locator("img, a, script")).toHaveCount(0);
        await expect(save(page)).toBeDisabled();
    }
    await open.click();
    expect(await field.inputValue()).toBe(canonical);
    await field.fill("前置说明\n\n" + canonical);
    await apply.click();
    await save(page).click();
    const next = await saved(page, 2);
    expect(next.body.content.slice(1)).toEqual(first.body.content);
    expect(plainText(next.body.content[0])).toBe("前置说明");
    await unchanged(page, first);
    await open.click();
    await field.fill(
        (await field.inputValue()).trimEnd().slice(0, -2).trimEnd(),
    );
    await apply.click();
    await save(page).click();
    const single = await saved(page, 3);
    expect(plainText(single.body.content.at(-1)!)).toBe("重复");
    expect(blockIds(next)).not.toContain(blockIds(single).at(-1));
    expect(outbound).toEqual([]);
});
