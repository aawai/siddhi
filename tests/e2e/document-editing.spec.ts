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

async function applyMarkdown(
    page: Page,
    value: string | ((current: string) => string),
) {
    await page.getByRole("button", { name: "Markdown", exact: true }).click();
    const field = page.getByRole("textbox", { name: "Markdown 源码" });
    await field.fill(
        typeof value === "string" ? value : value(await field.inputValue()),
    );
    await page.getByRole("button", { name: "应用到正文" }).click();
    await expect(field).not.toBeVisible();
}

test("Markdown 交换章节时重复段落的锚点跟随各自章节", async ({ page }) => {
    await start(page, "同文异处");
    const sections = ["## 甲节\n\n相同正文", "## 乙节\n\n相同正文"];
    await applyMarkdown(page, sections.join("\n\n"));
    await save(page).click();
    const first = await saved(page, 1);
    const [a, one, b, two] = blockIds(first);
    await applyMarkdown(page, sections.reverse().join("\n\n"));
    await save(page).click();
    const second = await saved(page, 2);
    expect(blockIds(second)).toEqual([b, two, a, one]);
    await applyMarkdown(page, "### 甲节\n\n相同正文\n\n### 乙节\n\n相同正文");
    await save(page).click();
    expect(blockIds(await saved(page, 3))).toEqual([a, one, b, two]);
    await unchanged(page, first);
});

test("重复正文交换加粗格式不交换锚点，前插编辑仍跟随原节", async ({ page }) => {
    await start(page, "同文改写");
    await applyMarkdown(page, "## 甲节\n\n**相同正文**\n\n## 乙节\n\n相同正文");
    await save(page).click();
    const ids = blockIds(await saved(page, 1));
    await applyMarkdown(page, "## 甲节\n\n相同正文\n\n## 乙节\n\n**相同正文**");
    await save(page).click();
    expect(blockIds(await saved(page, 2))).toEqual(ids);
    await applyMarkdown(page, "## 甲节\n\n相同正文\n\n## 乙节\n\n相同正文");
    await save(page).click();
    expect(blockIds(await saved(page, 3))).toEqual(ids);
    await applyMarkdown(
        page,
        "## 甲节\n\n相同正文\n\n## 乙节\n\n新增前文相同正文",
    );
    await save(page).click();
    expect(blockIds(await saved(page, 4))).toEqual(ids);
});

test("重复正文跨章节且数量改变时不按位置借用旧块身份", async ({ page }) => {
    await start(page, "移动副本");
    await applyMarkdown(page, "## 甲\n\n正文\n\n## 乙\n\n正文\n\n附录");
    await save(page).click();
    const old = blockIds(await saved(page, 1));
    await applyMarkdown(page, "### 甲\n\n说明\n\n### 乙\n\n正文\n\n正文");
    await save(page).click();
    const [a, intro, b, one, two] = blockIds(await saved(page, 2));
    expect([a, b]).toEqual([old[0], old[2]]);
    for (const id of [intro, one, two]) expect(old).not.toContain(id);
});

test("源码追加段落时连续链接的空格、强调和标题标记不拆分", async ({ page }) => {
    await start(page, "组合链接");
    const link = "[甲 **乙** 丙](https://example.org)";
    await applyMarkdown(page, "## " + link + "&#10;续行\n\n" + link);
    await save(page).click();
    const first = await saved(page, 1);
    await applyMarkdown(page, (current) => current + "\n\n附录");
    await save(page).click();
    const second = await saved(page, 2);
    expect(second.body.content.slice(0, 2)).toEqual(first.body.content);
    await expect(body(page).locator("a")).toHaveText(["甲 乙 丙", "甲 乙 丙"]);
    await expect(body(page).locator("a strong")).toHaveText(["乙", "乙"]);
    await page.reload();
    await expect(
        body(page).getByRole("link", { name: "甲 乙 丙", exact: true }),
    ).toHaveCount(2);
});

test("全部替换保护跨加粗的裸网址，普通链接标签仍可编辑", async ({ page }) => {
    await start(page, "网址保护");
    await applyMarkdown(
        page,
        "[https://**example**.org](https://example.org) 与 [站点 **example**](https://example.org)",
    );
    await page.keyboard.press("Control+f");
    const find = page.getByRole("dialog", { name: "查找和替换" });
    await find.getByLabel("查找内容").fill("example");
    await find.getByLabel("替换为").fill("新版");
    await find.getByLabel("替换范围").selectOption("all");
    await expect(find.getByRole("status")).toContainText(
        "1 处代码或链接受保护",
    );
    await find.getByRole("button", { name: "预览替换" }).click();
    await find.getByRole("button", { name: "确认替换" }).click();
    await saveParagraphs(page, 1, "https://example.org 与 站点 新版");
    await page.reload();
    await expect(body(page).locator("strong")).toHaveText(["example", "新版"]);
    await expect(body(page).locator("a").first()).toHaveAttribute(
        "href",
        "https://example.org",
    );
});

test("剪切重贴保留链接与加粗，选区内重叠替换不影响前文", async ({ page }) => {
    await start(page, "剪切和替换");
    await applyMarkdown(
        page,
        "**格式**与[原文](https://example.org/)\n\n人人人",
    );
    const keys = page.keyboard;
    await keys.press("Control+Home");
    await keys.press("Shift+End");
    await keys.press("Control+x");
    await expect(body(page).locator("strong, a")).toHaveCount(0);
    await keys.press("Control+v");
    await expect(body(page).locator("strong")).toHaveText("格式");
    await expect(body(page).locator("a")).toHaveAttribute(
        "href",
        "https://example.org/",
    );
    await keys.press("Control+End");
    await keys.press("Shift+ArrowLeft");
    await keys.press("Shift+ArrowLeft");
    await keys.press("Control+f");
    const find = page.getByRole("dialog", { name: "查找和替换" });
    await find.getByLabel("查找内容").fill("人人");
    await find.getByLabel("替换为").fill("乙");
    await find.getByLabel("替换范围").selectOption("selection");
    await find.getByRole("button", { name: "预览替换" }).click();
    await find.getByRole("button", { name: "确认替换" }).click();
    await saveParagraphs(page, 1, "格式与原文", "人乙");
    await page.reload();
    await expect(body(page).locator("strong")).toHaveText("格式");
    await expect(body(page).locator("a")).toHaveAttribute(
        "href",
        "https://example.org/",
    );
});

test("标题和段尾硬换行在编辑无关 Markdown 后保持，普通折行仍是软换行", async ({
    page,
}) => {
    await start(page, "保留换行");
    await applyMarkdown(page, "## 标题\n\n普通\n折行");
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("End");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.insertText("副标题");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.press("Control+End");
    await page.keyboard.press("Shift+Enter");
    await save(page).click();
    const first = await saved(page, 1);
    const breaks = first.body.content.map((b) =>
        b.content
            ?.filter((n) => n.type === "hardbreak")
            .map((n) => n.attrs?.isInline),
    );
    expect(breaks).toEqual([
        [false, false],
        [true, false],
    ]);
    await applyMarkdown(page, (current) => current + "\n\n附录");
    await save(page).click();
    const second = await saved(page, 2);
    expect(second.body.content.slice(0, 2)).toEqual(first.body.content);
    expect(plainText(second.body.content[2])).toBe("附录");
});

test("普通软折行改为标题或删至段尾后，源码往返保留软折行", async ({ page }) => {
    await start(page, "软折行");
    await applyMarkdown(page, "甲\n乙\n\n段尾\n删");
    await page.keyboard.press("Control+Home");
    await page.getByRole("button", { name: "二级标题" }).click();
    await expect(body(page).locator("h2")).toHaveText("甲 乙");
    await body(page).locator("p").click();
    await page.keyboard.press("Control+End");
    await page.keyboard.press("Backspace");
    await save(page).click();
    const first = await saved(page, 1);
    expect(first.body.content.map(plainText)).toEqual(["甲\n乙", "段尾\n"]);
    for (const block of first.body.content)
        expect(block.content?.[1]).toMatchObject({
            type: "hardbreak",
            attrs: { isInline: true },
        });
    await applyMarkdown(page, (current) => current + "\n\n附录");
    await save(page).click();
    expect((await saved(page, 2)).body.content.slice(0, 2)).toEqual(
        first.body.content,
    );
});

test("各级标题允许键入硬换行，改级与源码再导入不折叠，代码块不插入硬换行", async ({
    page,
}) => {
    await start(page, "标题折行");
    const levels = [1, 2, 3, 4, 5, 6];
    await applyMarkdown(
        page,
        levels.map((n) => "#".repeat(n) + " 标题" + n).join("\n\n") +
            "\n\n~~~\n代码\n~~~",
    );
    for (const level of levels) {
        await body(page).getByRole("heading", { level }).click();
        await page.keyboard.press("End");
        await page.keyboard.press("Shift+Enter");
        await page.keyboard.insertText("续行");
    }
    await body(page).locator("pre").click();
    await page.keyboard.press("End");
    await page.keyboard.press("Shift+Enter");
    await save(page).click();
    const first = await saved(page, 1);
    expect(first.body.content.map(plainText)).toEqual([
        ...levels.map((n) => "标题" + n + "\n续行"),
        "代码",
    ]);
    await applyMarkdown(page, (current) =>
        current.replace("## 标题2", "### 标题2"),
    );
    await save(page).click();
    const second = await saved(page, 2);
    expect(second.body.content[1].attrs.level).toBe(3);
    expect(second.body.content.map((b) => b.content)).toEqual(
        first.body.content.map((b) => b.content),
    );
    await page.reload();
    await expect(body(page).locator('br[data-type="hardbreak"]')).toHaveCount(
        6,
    );
});

test("段尾换行后追加文字与软折行，转义实体与代码保留字面值", async ({
    page,
}) => {
    await start(page, "混合换行");
    await page.keyboard.insertText("甲");
    await page.keyboard.press("Shift+Enter");
    await applyMarkdown(
        page,
        (current) =>
            current.trimEnd() +
            "乙\n丙\\&#10;丁&#10;戊\n己&#10;庚\n\n" +
            "`&#10;`\n\n~~~\n&#10;\n~~~",
    );
    await save(page).click();
    const first = await saved(page, 1);
    expect(first.body.content.map(plainText)).toEqual([
        "甲\n乙\n丙&#10;丁\n戊\n己\n庚",
        "&#10;",
        "&#10;",
    ]);
    expect(
        first.body.content[0].content
            ?.filter((n) => n.type === "hardbreak")
            .map((n) => n.attrs?.isInline),
    ).toEqual([false, true, false, true, false]);
    await applyMarkdown(page, (current) => current + "\n\n附录");
    await save(page).click();
    expect((await saved(page, 2)).body.content.slice(0, 3)).toEqual(
        first.body.content,
    );
});

test("键入超出 Markdown 范围的标题和序号保留原文，合法前缀继续转换", async ({
    page,
}) => {
    await start(page, "输入范围");
    const keys = page.keyboard;
    await keys.type("####### ");
    await keys.press("Enter");
    await keys.type("1000000000. ");
    await keys.press("Enter");
    await keys.type("###### ");
    await keys.insertText("六级");
    await keys.press("Enter");
    await keys.type("3. ");
    await keys.insertText("第三项");
    await expect(body(page).locator("h6")).toHaveText("六级");
    await expect(body(page).locator("ol")).toHaveAttribute("start", "3");
    await save(page).click();
    const first = await saved(page, 1);
    expect(first.body.content.map(plainText)).toEqual([
        "####### ",
        "1000000000. ",
        "六级",
        "第三项",
    ]);
});
