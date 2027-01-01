import {
    expect,
    test,
    type Page,
    type Route,
    type Request,
} from "@playwright/test";
import { editor, save } from "../support/pending-create.ts";
import { ownerLogin, createTeam, inviteMember, capture } from "./session.ts";
import { documentDetail } from "../../shared/documents.ts";
import { fullText } from "../../shared/plain.ts";
async function write(page: Page) {
    await page.getByRole("link", { name: "写文档" }).click();
    await page.getByLabel("文档标题").fill("交接记录");
    await editor(page).fill("甲方确认乙方");
    await page.keyboard.press("Control+End");
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("修改条件");
    await save(page).click();
    await expect(page).toHaveURL(/\/documents\/[a-f0-9-]+$/);
    await expect(
        page.getByText("修订 1 · 已保存", { exact: true }),
    ).toBeVisible();
    return page.url();
}
async function append(page: Page, s: string) {
    await editor(page).click();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("End");
    await page.keyboard.insertText(s);
}
test("S06 组字期间延后同步，提交后同段与异块合流；撤销只移除本地文字", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    const url = await write(page);
    const other = await context.newPage();
    await other.goto(url);
    await expect(editor(other)).toHaveText("甲方确认乙方修改条件");
    await editor(page).click();
    await editor(page).dispatchEvent("compositionstart");
    await append(page, "同意");
    const changed = page.waitForResponse(
        (r) => r.url().includes("/live?revision=1") && r.ok(),
    );
    await editor(other).click();
    await other.keyboard.press("Control+Home");
    await other.keyboard.insertText("双方：");
    await other.keyboard.press("Control+End");
    await other.keyboard.insertText("已核对");
    await save(other).click();
    await expect(
        other.getByText("修订 2 · 已保存", { exact: true }),
    ).toBeVisible();
    await changed;
    await expect(editor(page)).toHaveText("甲方确认乙方同意修改条件");
    await editor(page).dispatchEvent("compositionend");
    await expect(editor(page)).toHaveText(
        "双方：甲方确认乙方同意修改条件已核对",
    );
    await expect(editor(page)).toBeFocused();
    await page.keyboard.press("Control+z");
    await expect(editor(page)).toHaveText("双方：甲方确认乙方修改条件已核对");
    await page.keyboard.press("Control+Shift+z");
    await expect(editor(other)).toHaveText(
        "双方：甲方确认乙方同意修改条件已核对",
    );
    await expect(
        other.getByText("修订 3 · 已保存", { exact: true }),
    ).toBeVisible();
});
test("S06 丢响应后以已查实修订为祖先，不重送已提交文字或覆盖在途编辑", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    const url = await write(page);
    const other = await context.newPage();
    const path = "/api/v1" + new URL(url).pathname;
    const operations: string[] = [];
    page.on("request", (request) => {
        if (
            request.method() === "POST" &&
            new URL(request.url()).pathname === path
        )
            operations.push(request.postDataJSON().operationId);
    });
    let hold!: (route: Route) => void;
    const held = new Promise<Route>((resolve) => {
        hold = resolve;
    });
    await page.route(path, hold, { times: 1 });
    await append(page, "申请");
    await save(page).click();
    const route = await held;
    await expect(await route.fetch()).toBeOK();
    await append(page, "并记录");
    await other.goto(url);
    await expect(editor(other)).toHaveText("甲方确认乙方申请修改条件");
    await editor(other).click();
    await other.keyboard.press("Control+Home");
    await other.keyboard.insertText("远端：");
    await save(other).click();
    await expect(
        other.getByText("修订 3 · 已保存", { exact: true }),
    ).toBeVisible();
    const check = page.waitForResponse(
        /\/receipts\/document\.save\/[^/]+\/check\?/,
    );
    await route.abort();
    expect(await (await check).json()).toMatchObject({
        state: "committed",
        receipt: { revision: 2, operationId: operations[0] },
    });
    await expect(editor(page)).toHaveText(
        "远端：甲方确认乙方申请并记录修改条件",
    );
    await expect(
        other.getByText("修订 4 · 已保存", { exact: true }),
    ).toBeVisible();
    await expect(editor(other)).toHaveText(
        "远端：甲方确认乙方申请并记录修改条件",
    );
    expect(operations).toHaveLength(2);
    expect(operations[0]).not.toBe(operations[1]);
});
test("S06 重开的分支依据原修订合并而非用本机草稿覆盖远端", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    const url = await write(page);
    const other = await context.newPage();
    await other.goto(url);
    await expect(editor(other)).toHaveText("甲方确认乙方修改条件");
    await append(page, "的要求");
    await expect(page.getByText(/已加密保留本机草稿/)).toBeVisible();
    await page.close();
    await editor(other).click();
    await other.keyboard.press("Control+End");
    await other.keyboard.insertText("已更新");
    await save(other).click();
    await expect(
        other.getByText("修订 2 · 已保存", { exact: true }),
    ).toBeVisible();
    const recovered = await context.newPage();
    await recovered.goto(url);
    await recovered.getByRole("button", { name: "恢复到编辑器" }).click();
    await expect(editor(recovered)).toHaveText(
        "甲方确认乙方的要求修改条件已更新",
    );
    await save(recovered).click();
    await expect(editor(other)).toHaveText("甲方确认乙方的要求修改条件已更新");
});
test("S05/S06 离线编辑与远端同点插入保留两稿；项目撤权后移除两稿", async ({
    page,
    browser,
    context,
}) => {
    const owner = await browser.newPage();
    try {
        await ownerLogin(owner);
        await createTeam(owner, "协同交接", "交接规范");
        await inviteMember(owner, page, "交接乙");
        await owner.reload();
        const url = await write(owner);
        await page.goto(url);
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(editor(page)).toHaveText("甲方确认乙方修改条件");
        await context.setOffline(true);
        await append(page, "尚待回复");
        await append(owner, "已确认");
        await save(owner).click();
        await expect(
            owner.getByText("修订 2 · 已保存", { exact: true }),
        ).toBeVisible();
        await context.setOffline(false);
        const conflict = page
            .getByRole("alert")
            .filter({ hasText: "文档已被修改" });
        await expect(conflict).toBeVisible();
        await expect(conflict).toContainText("尚待回复");
        await expect(conflict).toContainText("已确认");
        const doc = documentDetail.parse(
            await (
                await owner.request.get("/api/v1" + new URL(url).pathname)
            ).json(),
        );
        expect(doc.revision).toBe(2);
        await owner
            .getByRole("link", { name: "空间设置", exact: true })
            .first()
            .click();
        const grant = owner.getByRole("checkbox", { name: "交接乙" });
        await expect(grant).toBeChecked();
        await grant.click();
        await expect(grant).not.toBeChecked();
        await expect(editor(page)).toHaveCount(0);
        await expect(page.locator("body")).not.toContainText("尚待回复");
        await expect(page.locator("body")).not.toContainText("已确认");
    } finally {
        await owner.close();
    }
});
async function applyMarkdown(page: Page, text: string) {
    await page.getByRole("button", { name: "Markdown", exact: true }).click();
    await page.getByRole("textbox", { name: "Markdown 源码" }).fill(text);
    await page.getByRole("button", { name: "应用到正文" }).click();
}
test("S06 Markdown 局部修改的撤销保留另一端的异块提交", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    const url = await write(page);
    await applyMarkdown(page, "本人：甲方确认乙方\n\n修改条件");
    await save(page).click();
    await expect(
        page.getByText("修订 2 · 已保存", { exact: true }),
    ).toBeVisible();
    const other = await context.newPage();
    await other.goto(url);
    await editor(other).click();
    await other.keyboard.press("Control+End");
    await other.keyboard.insertText("已核对");
    await save(other).click();
    await expect(editor(page)).toHaveText("本人：甲方确认乙方修改条件已核对");
    await editor(page).click();
    await page.keyboard.press("Control+z");
    await expect(editor(page)).toHaveText("甲方确认乙方修改条件已核对");
});
test("S06 远端改为标题后仍能单独撤销段中插字", async ({ page, context }) => {
    await ownerLogin(page);
    const url = await write(page);
    await editor(page).click();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.insertText("乙");
    await save(page).click();
    await expect(
        page.getByText("修订 2 · 已保存", { exact: true }),
    ).toBeVisible();
    const other = await context.newPage();
    await other.goto(url);
    await editor(other).click();
    await other.keyboard.press("Control+Home");
    await other.getByRole("button", { name: "二级标题", exact: true }).click();
    await save(other).click();
    await expect(editor(page).locator("h2")).toHaveText("甲乙方确认乙方");
    await editor(page).click();
    await page.keyboard.press("Control+z");
    await expect(editor(page).locator("h2")).toHaveText("甲方确认乙方");
});
test("S06 代码设置对话框保留输入和焦点，远端删除与本地应用产生分歧", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    const url = await write(page);
    await applyMarkdown(page, "普通段落\n\n~~~js\nlet x = 2;\n~~~");
    await save(page).click();
    await expect(
        page.getByText("修订 2 · 已保存", { exact: true }),
    ).toBeVisible();
    const other = await context.newPage();
    await other.goto(url);
    await expect(editor(other).locator("pre")).toContainText("let x = 2;");
    await editor(page).locator("pre").click();
    await page.getByRole("button", { name: "编辑代码块" }).click();
    const field = page.getByLabel("附加信息");
    await field.fill("title=example.ts");
    const signal = page.waitForResponse(
        async (r) =>
            r.url().includes("/live?revision=2") &&
            r.ok() &&
            (await r.json()).revision === 3,
    );
    await applyMarkdown(other, "普通段落");
    await save(other).click();
    await signal;
    await expect(field).toHaveValue("title=example.ts");
    await expect(field).toBeFocused();
    await page.getByRole("button", { name: "应用代码设置" }).click();
    await expect(
        page.getByRole("alert").filter({ hasText: "文档已被修改" }),
    ).toContainText("title=example.ts");
});
for (const dialog of [false, true])
    test(
        "S06 冲突读取断网后恢复时只读，不重复发送原写入" +
            (dialog ? "，等待 Markdown 关闭" : ""),
        async ({ page, context }) => {
            await ownerLogin(page);
            await page.route("**/documents/*/live?*", (r) => r.abort());
            const url = await write(page);
            const other = await context.newPage();
            await other.goto(url);
            await append(other, "远端");
            await save(other).click();
            await expect(
                other.getByText("修订 2 · 已保存", { exact: true }),
            ).toBeVisible();
            const path = "/api/v1" + new URL(url).pathname;
            const calls: string[] = [];
            await page.route(path, (r) => {
                const method = r.request().method();
                calls.push(method);
                return calls.length === 2 && method === "GET"
                    ? r.abort()
                    : r.continue();
            });
            await append(page, "本地");
            await save(page).click();
            await expect(
                page.getByRole("button", { name: "重新读取最新修订" }),
            ).toBeEnabled();
            if (dialog)
                await page
                    .getByRole("button", { name: "Markdown", exact: true })
                    .click();
            await context.setOffline(true);
            await context.setOffline(false);
            if (dialog) {
                await page.waitForFunction("navigator.onLine");
                await expect(
                    page.getByRole("textbox", { name: "Markdown 源码" }),
                ).toHaveValue(/本地/);
                expect(calls).toEqual(["POST", "GET"]);
                await page
                    .getByRole("button", { name: "取消", exact: true })
                    .click();
            }
            await expect(
                page.getByRole("alert").filter({ hasText: "文档已被修改" }),
            ).toContainText("远端");
            expect(calls).toEqual(["POST", "GET", "GET"]);
        },
    );
test("S06 恢复时相同的远端结果清理原分支，不生成相同修订", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    const url = await write(page);
    const other = await context.newPage();
    await other.goto(url);
    await expect(editor(other)).toHaveText("甲方确认乙方修改条件");
    await append(page, "一致");
    await expect(page.getByText(/已加密保留本机草稿/)).toBeVisible();
    await page.close();
    await append(other, "一致");
    await save(other).click();
    await expect(
        other.getByText("修订 2 · 已保存", { exact: true }),
    ).toBeVisible();
    const recovered = await context.newPage();
    await recovered.goto(url);
    const recover = recovered.getByRole("button", { name: "恢复到编辑器" });
    await recover.click();
    await expect(recover).toHaveCount(0);
    await expect(save(recovered)).toBeDisabled();
    await expect(
        recovered.getByText("修订 2 · 已保存", { exact: true }),
    ).toBeVisible();
    await recovered.reload();
    await expect(editor(recovered)).toHaveText("甲方确认乙方一致修改条件");
    await expect(recover).toHaveCount(0);
});
for (const mode of ["标记", "文字", "拆分"])
    test(
        "S06 撤销本地" + mode + "不撤销已提交的远端改动",
        async ({ page, context }) => {
            await ownerLogin(page);
            const url = await write(page);
            if (mode === "文字") {
                await editor(page).click();
                await page.keyboard.press("Control+Home");
                await page.keyboard.press("ArrowRight");
                await page.keyboard.insertText("新");
            } else
                await applyMarkdown(
                    page,
                    (mode === "标记"
                        ? "**甲方确认乙方**"
                        : "甲方\n\n确认乙方") + "\n\n修改条件",
                );
            await save(page).click();
            await expect(
                page.getByText("修订 2 · 已保存", { exact: true }),
            ).toBeVisible();
            const other = await context.newPage();
            await other.goto(url);
            await expect(
                other.getByText("修订 2 · 已保存", { exact: true }),
            ).toBeVisible();
            if (mode === "文字")
                await applyMarkdown(other, "**甲新方确认乙方**\n\n修改条件");
            else {
                await editor(other)
                    .locator("p")
                    .nth(mode === "拆分" ? 1 : 0)
                    .click();
                if (mode === "拆分") await other.keyboard.press("End");
                else {
                    await other.keyboard.press("Control+Home");
                    await other.keyboard.press("ArrowRight");
                    await expect
                        .poll(() =>
                            other.evaluate<string>(
                                "getSelection().anchorNode.textContent.slice(0,getSelection().anchorOffset)",
                            ),
                        )
                        .toBe("甲");
                }
                await other.keyboard.insertText("远");
                await expect(editor(other).locator("p")).toHaveText(
                    mode === "拆分"
                        ? ["甲方", "确认乙方远", "修改条件"]
                        : ["甲远方确认乙方", "修改条件"],
                );
            }
            await save(other).click();
            await expect(
                page.getByText("修订 3 · 已保存", { exact: true }),
            ).toBeVisible();
            await editor(page).click();
            await page.keyboard.press("Control+z");
            await expect(editor(page).locator("p")).toHaveText([
                mode === "拆分"
                    ? "甲方确认乙方远"
                    : mode === "标记"
                      ? "甲远方确认乙方"
                      : "甲方确认乙方",
                "修改条件",
            ]);
            if (mode === "文字")
                await expect(editor(page).locator("strong")).toHaveText(
                    "甲方确认乙方",
                );
            if (mode === "标记")
                await expect(editor(page).locator("strong")).toHaveCount(0);
            const persisted = await savedHead(page, url, 4);
            expect(fullText(persisted.body)).toContain(
                mode === "拆分"
                    ? "甲方确认乙方远"
                    : mode === "标记"
                      ? "甲远方确认乙方"
                      : "甲方确认乙方",
            );
        },
    );
test("S06 组字期间重连只在结束后查原保存一次", async ({ page, context }) => {
    await ownerLogin(page);
    const url = await write(page);
    const path = "/api/v1" + new URL(url).pathname;
    const operations: string[] = [];
    const checks: string[] = [];
    await page.route(path, async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        operations.push(route.request().postDataJSON().operationId);
        await expect(await route.fetch()).toBeOK();
        await route.abort();
    });
    await page.route(/\/receipts\/document\.save\/[^/]+\/check\?/, (r) => {
        checks.push(r.request().url());
        return checks.length === 1 ? r.abort() : r.continue();
    });
    await append(page, "查单");
    await save(page).click();
    await expect(page.getByRole("button", { name: "继续核对" })).toBeEnabled();
    await editor(page).dispatchEvent("compositionstart");
    await context.setOffline(true);
    await context.setOffline(false);
    await page.waitForFunction("navigator.onLine");
    expect(checks).toHaveLength(1);
    await editor(page).dispatchEvent("compositionend");
    await expect(
        page.getByText("修订 2 · 已保存", { exact: true }),
    ).toBeVisible();
    expect(operations).toHaveLength(1);
    expect(checks).toEqual([checks[0], checks[0]]);
    expect(checks[0]).toContain(operations[0]);
});
async function savedHead(page: Page, url: string, revision: number) {
    await expect(
        page.getByText("修订 " + revision + " · 已保存", { exact: true }),
    ).toBeVisible();
    const result = documentDetail.parse(
        await (
            await page.request.get("/api/v1" + new URL(url).pathname)
        ).json(),
    );
    expect(result.revision).toBe(revision);
    return result;
}
for (const change of [
    "连续输入",
    "连续撤销",
    "跨修订重做",
    "重做遇远端加粗",
    "重做遇远端链接",
    "列表追加",
    "长粘贴",
    "跨块插入",
])
    test(
        "S06 撤销" + change + "不抹去已提交的远端插字",
        async ({ page, context }) => {
            await ownerLogin(page);
            const url = await write(page);
            const list = change === "列表追加";
            const middle =
                change === "连续输入" ||
                change === "连续撤销" ||
                change === "跨修订重做" ||
                change.startsWith("重做遇远端");
            const base = list ? "- 甲乙\n- 第二项" : "甲乙";
            await applyMarkdown(page, base);
            await save(page).click();
            await savedHead(page, url, 2);
            if (middle) {
                await editor(page).click();
                await page.keyboard.press("Control+Home");
                await page.keyboard.press("ArrowRight");
                await page.keyboard.insertText("中间");
            } else
                await applyMarkdown(
                    page,
                    base +
                        (list
                            ? "\n- 第三项"
                            : change === "长粘贴"
                              ? "新".repeat(2049)
                              : "\n\n# 追加标题"),
                );
            await save(page).click();
            await savedHead(page, url, 3);
            const other = await context.newPage();
            await other.goto(url);
            await savedHead(other, url, 3);
            await editor(other).click();
            if (change === "跨块插入") {
                await other.keyboard.press("Control+End");
            } else {
                await other.keyboard.press("Control+Home");
                await other.keyboard.press("ArrowRight");
                if (middle) await other.keyboard.press("ArrowRight");
            }
            await other.keyboard.insertText("远");
            await expect(editor(other)).toContainText(
                middle
                    ? "甲中远间乙"
                    : change === "跨块插入"
                      ? "追加标题远"
                      : "甲远乙",
            );
            await save(other).click();
            await savedHead(page, url, 4);
            await editor(page).click();
            if (change === "连续撤销") {
                await page.keyboard.press("Control+Home");
                await page.keyboard.press("ArrowRight");
                await page.keyboard.press("ArrowRight");
                await page.keyboard.press("Delete");
                await expect(editor(page)).toHaveText("甲中间乙");
                await page.keyboard.press("Control+z");
                await expect(editor(page)).toHaveText("甲中远间乙");
            }
            await page.keyboard.press("Control+z");
            if (change === "跨块插入") {
                await expect(
                    page.getByRole("alert").filter({ hasText: "会覆盖协作者" }),
                ).toBeVisible();
                await expect(editor(page)).toContainText("追加标题远");
                expect(
                    fullText((await savedHead(page, url, 4)).body),
                ).toContain("追加标题远");
                return;
            }
            await expect(editor(page).locator("p").first()).toHaveText(
                "甲远乙",
            );
            if (list) await expect(editor(page).locator("li")).toHaveCount(2);
            const persisted = await savedHead(page, url, 5);
            if (change.startsWith("重做遇远端")) {
                await savedHead(other, url, 5);
                const link = change === "重做遇远端链接";
                await applyMarkdown(
                    other,
                    link ? "甲[远](https://example.org/spec)乙" : "甲**远**乙",
                );
                await save(other).click();
                const remote = await savedHead(page, url, 6);
                const mark = remote.body.content[0].content?.find(
                    (n) => n.text === "远",
                )?.marks?.[0];
                expect(mark?.type).toBe(link ? "link" : "strong");
                if (link)
                    expect(mark?.attrs?.href).toBe("https://example.org/spec");
                await editor(page).click();
                await page.keyboard.press("Control+Shift+z");
                await expect(
                    page.getByRole("alert").filter({ hasText: "会覆盖协作者" }),
                ).toBeVisible();
                await expect(
                    editor(page).locator(link ? "a" : "strong"),
                ).toHaveText("远");
                expect((await savedHead(page, url, 6)).body).toEqual(
                    remote.body,
                );
            }
            if (change === "跨修订重做") {
                await savedHead(other, url, 5);
                await editor(other).click();
                await other.keyboard.press("Control+Home");
                await other.keyboard.press("ArrowRight");
                await other.keyboard.press("Delete");
                await expect(editor(other)).toHaveText("甲乙");
                await save(other).click();
                await savedHead(page, url, 6);
                await editor(page).click();
                await page.keyboard.press("Control+Shift+z");
                await expect(
                    page.getByRole("alert").filter({ hasText: "会覆盖协作者" }),
                ).toBeVisible();
                await expect(editor(page)).toHaveText("甲乙");
                expect(fullText((await savedHead(page, url, 6)).body)).toBe(
                    "甲乙",
                );
                // A blocked old redo must not disable later unrelated history.
                await append(page, "新增");
                await page.keyboard.press("Control+z");
                await expect(editor(page)).toHaveText("甲乙");
                await page.keyboard.press("Control+Shift+z");
                await expect(editor(page)).toHaveText("甲乙新增");
                expect(fullText((await savedHead(page, url, 7)).body)).toBe(
                    "甲乙新增",
                );
            }
            expect(fullText(persisted.body)).toBe(
                list ? "甲远乙\n第二项" : "甲远乙",
            );
            if (change === "连续输入") {
                await page.keyboard.press("Control+Shift+z");
                await expect(editor(page)).toHaveText("甲中远间乙");
                expect(fullText((await savedHead(page, url, 6)).body)).toBe(
                    "甲中远间乙",
                );
            }
        },
    );
test("S06 全部替换重做只作用于原命中，不能复活协作者删除的间隔文字", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    const url = await write(page);
    await applyMarkdown(page, "甲乙甲");
    await save(page).click();
    await savedHead(page, url, 2);
    await editor(page).click();
    await page.keyboard.press("Control+f");
    const find = page.getByRole("dialog", { name: "查找和替换" });
    await find.getByLabel("查找内容").fill("甲");
    await find.getByLabel("替换为").fill("丙");
    await find.getByLabel("替换范围").selectOption("all");
    await find.getByRole("button", { name: "预览替换" }).click();
    await find.getByRole("button", { name: "确认替换" }).click();
    await expect(editor(page)).toHaveText("丙乙丙");
    await save(page).click();
    await savedHead(page, url, 3);
    await editor(page).click();
    await page.keyboard.press("Control+z");
    await expect(editor(page)).toHaveText("甲乙甲");
    await save(page).click();
    await savedHead(page, url, 4);
    const other = await context.newPage();
    await other.goto(url);
    await savedHead(other, url, 4);
    await editor(other).click();
    await other.keyboard.press("Control+Home");
    await other.keyboard.press("ArrowRight");
    await other.keyboard.press("Delete");
    await expect(editor(other)).toHaveText("甲甲");
    await save(other).click();
    await savedHead(page, url, 5);
    await editor(page).click();
    await page.keyboard.press("Control+Shift+z");
    await expect(editor(page)).toHaveText("丙丙");
    expect(fullText((await savedHead(page, url, 6)).body)).toBe("丙丙");
});
for (const restore of [false, true])
    test(
        "S06 协作者改为代码块后整批拒绝" +
            (restore ? "撤销带标记的删除" : "重做替换") +
            "，其他合法命中也不写入",
        async ({ page, context }) => {
            await ownerLogin(page);
            const url = await write(page);
            await applyMarkdown(
                page,
                "甲可用\n\n" + (restore ? "**甲**乙" : "甲乙甲"),
            );
            await save(page).click();
            await savedHead(page, url, 2);
            await editor(page).click();
            await page.keyboard.press("Control+f");
            const dialog = page.getByRole("dialog", { name: "查找和替换" });
            await dialog.getByLabel("查找内容").fill("甲");
            await dialog.getByLabel("替换为").fill(restore ? "" : "丙");
            await dialog.getByLabel("替换范围").selectOption("all");
            await dialog.getByRole("button", { name: "预览替换" }).click();
            await dialog.getByRole("button", { name: "确认替换" }).click();
            await expect(editor(page).locator("p")).toHaveText(
                restore ? ["可用", "乙"] : ["丙可用", "丙乙丙"],
            );
            await save(page).click();
            await savedHead(page, url, 3);
            if (!restore) {
                await editor(page).click();
                await page.keyboard.press("Control+z");
                await expect(editor(page).locator("p")).toHaveText([
                    "甲可用",
                    "甲乙甲",
                ]);
                await save(page).click();
                await savedHead(page, url, 4);
            }
            const revision = restore ? 4 : 5;
            const other = await context.newPage();
            await other.goto(url);
            await savedHead(other, url, revision - 1);
            const plain = restore ? "可用" : "甲可用",
                code = restore ? "乙" : "甲乙甲";
            await applyMarkdown(other, plain + "\n\n~~~txt\n" + code + "\n~~~");
            await save(other).click();
            const before = await savedHead(page, url, revision);
            await expect(editor(page).locator("pre")).toHaveText(code);
            await editor(page).click();
            await page.keyboard.press(
                restore ? "Control+z" : "Control+Shift+z",
            );
            await expect(
                page.getByRole("alert").filter({ hasText: "会覆盖协作者" }),
            ).toBeVisible();
            await expect(editor(page).locator("p")).toHaveText(plain);
            await expect(editor(page).locator("pre")).toHaveText(code);
            await expect(editor(page).locator("strong")).toHaveCount(0);
            await expect(save(page)).toBeDisabled();
            expect((await savedHead(page, url, revision)).body).toEqual(
                before.body,
            );
        },
    );

for (const code of [true, false])
    test(
        "S06 单人查找替换形成" +
            (code ? "连续行内代码" : "裸链接") +
            "后可反复撤销重做",
        async ({ page }) => {
            await ownerLogin(page);
            const url = await write(page);
            const href = "https://example.org/spec";
            await applyMarkdown(
                page,
                code ? "`甲`和`乙`" : "[站点](" + href + ")",
            );
            await save(page).click();
            const original = await savedHead(page, url, 2);
            const body = editor(page);
            await body.focus();
            await page.keyboard.press("Control+f");
            const dialog = page.getByRole("dialog", { name: "查找和替换" });
            await dialog.getByLabel("查找内容").fill(code ? "和" : "站点");
            await dialog.getByLabel("替换为").fill(code ? "" : href);
            await dialog.getByLabel("替换范围").selectOption("all");
            await dialog.getByRole("button", { name: "预览替换" }).click();
            await dialog.getByRole("button", { name: "确认替换" }).click();
            const marked = body.locator(code ? "code" : "a");
            await expect(marked).toHaveText([code ? "甲乙" : href]);
            await save(page).click();
            await savedHead(page, url, 3);
            await body.focus();
            for (let i = 0; i < 2; i++) {
                await page.keyboard.press("Control+z");
                await expect(body.locator("p")).toHaveText(
                    code ? "甲和乙" : "站点",
                );
                await expect(marked).toHaveText(code ? ["甲", "乙"] : ["站点"]);
                if (!code) await expect(marked).toHaveAttribute("href", href);
                await page.keyboard.press("Control+Shift+z");
                await expect(marked).toHaveText([code ? "甲乙" : href]);
            }
            await expect(
                page.getByRole("alert").filter({ hasText: "会覆盖协作者" }),
            ).toHaveCount(0);
            await page.keyboard.press("Control+z");
            await save(page).click();
            expect((await savedHead(page, url, 4)).body).toEqual(original.body);
        },
    );

test("S06 双身份离线异块重连只保存各自一次，分开记录操作和等待", async ({
    page,
    browser,
    context,
}, info) => {
    const owner = await browser.newPage();
    try {
        await ownerLogin(owner);
        await createTeam(owner, "离线衔接", "交班说明");
        await inviteMember(owner, page, "衔接乙");
        await owner.reload();
        const url = await write(owner);
        await page.goto(url);
        const path = "/api/v1" + new URL(url).pathname;
        const initial = await savedHead(page, url, 1);
        expect(fullText(initial.body)).toBe("甲方确认乙方\n\n修改条件");
        const requests: { actor: string; request: Request }[] = [];
        for (const [actor, client] of [
            ["甲", owner],
            ["乙", page],
        ] as const) {
            client.on("request", (request) => {
                if (
                    request.method() === "POST" &&
                    new URL(request.url()).pathname === path
                )
                    requests.push({ actor, request });
            });
        }
        // Bound input by the actual keyboard/pointer calls, never the time to converge.
        const started = new Date().toISOString();
        const start = performance.now();
        const segments: { phase: string; startMs: number; endMs: number }[] =
            [];
        async function measure<T>(phase: string, run: () => Promise<T>) {
            const startMs = performance.now() - start;
            const value = await run();
            segments.push({ phase, startMs, endMs: performance.now() - start });
            return value;
        }
        await measure("等待：乙断网", async () => {
            await context.setOffline(true);
            await page.waitForFunction("!navigator.onLine");
        });
        await measure("操作：乙离线补充首段", () => append(page, "，待交接"));
        const draft = await measure("等待：乙本机显示", async () => {
            const lines = editor(page).locator("p");
            await expect(lines).toHaveText([
                "甲方确认乙方，待交接",
                "修改条件",
            ]);
            return lines.allTextContents();
        });
        await measure("取证：乙离线草稿", () =>
            capture(page, info, "offline-draft"),
        );
        await measure("操作：甲补充末段并保存", async () => {
            await editor(owner).click();
            await owner.keyboard.press("Control+End");
            await owner.keyboard.insertText("已核对");
            await save(owner).click();
        });
        const remote = await measure("等待：甲保存完成", () =>
            savedHead(owner, url, 2),
        );
        expect(fullText(remote.body)).toBe("甲方确认乙方\n\n修改条件已核对");
        const merged = await measure("等待：乙重连并自动合流", async () => {
            await context.setOffline(false);
            await page.waitForFunction("navigator.onLine");
            return savedHead(page, url, 3);
        });
        expect(fullText(merged.body)).toBe(
            "甲方确认乙方，待交接\n\n修改条件已核对",
        );
        await measure("等待：甲看到合流结果", async () => {
            expect((await savedHead(owner, url, 3)).digest).toBe(merged.digest);
            for (const client of [owner, page])
                await expect(editor(client).locator("p")).toHaveText([
                    "甲方确认乙方，待交接",
                    "修改条件已核对",
                ]);
        });
        await capture(page, info, "online-merged");
        const writes = await Promise.all(
            requests.map(async ({ actor, request }) => {
                const response = await request.response();
                const { operationId, base } = request.postDataJSON();
                return {
                    actor,
                    operationId,
                    base: base.revision,
                    status: response?.status() ?? null,
                };
            }),
        );
        const committed = writes.filter(
            (w) => w.status !== null && w.status >= 200 && w.status < 300,
        );
        expect(committed.map((w) => [w.actor, w.base])).toEqual([
            ["甲", 1],
            ["乙", 2],
        ]);
        expect(committed[0].operationId).not.toBe(committed[1].operationId);
        const versions = [initial, remote, merged].map(
            ({ revision, body, digest }) => ({
                revision,
                text: fullText(body),
                digest,
            }),
        );
        console.info(
            "S06 合流分段",
            JSON.stringify({
                project: info.project.name,
                started,
                id: initial.id,
                segments,
                versions,
                draft,
                writes,
            }),
        );
    } finally {
        await owner.close();
    }
});
