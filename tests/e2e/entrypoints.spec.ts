import { expect, test } from "@playwright/test";
import { itemDetail } from "../../shared/items.ts";
import { capture, createTeam, inviteMember, ownerLogin } from "./session.ts";

const heading = "保存超时后如何处理";
const article = [
    "## " + heading,
    "如果保存时网络中断，先保留当前页面。超时只表示没有及时收到响应，并不意味着修改已经丢失。",
    "请先查看窗口底部的**保存状态**，再决定是否重试。",
    "### 检查与重试",
    "1. 确认网络连接已经恢复。\n2. 复制未保存的内容，保留一份本地副本。\n3. 重新保存，等待状态变为已保存。",
    "### 核对版本",
    "如果另一台设备也编辑过这份文档，请先打开历史版本，核对修改时间和正文内容。",
    "> 合并前保留两个版本，不要直接覆盖其他人的修改。",
    "### 仍然无法保存时",
    "记录出现问题的时间和提示信息，联系管理员。请勿发送原文、密码或其他敏感信息。",
    "等待回复期间，可以在本地副本上继续整理内容。恢复连接后，再将新增段落合并到最新版本。",
    "最后请确认修改已经保存，并重新打开文档，确认内容准确无误。",
    "### 操作记录",
    "核对 A+B，保留 `A+B` 字面值，再检查 A+B。",
].join("\n\n");

test("S02: an authorized selection opens the original revision, returns to its queue and disappears after revocation", async ({
    page,
    browser,
}, info) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await ownerLogin(page);
    await createTeam(page, "入口合流组", "保存核对");
    const member = await browser.newPage();
    try {
        await inviteMember(page, member, "合流乙");
        await page.reload();
        await page.getByRole("link", { name: "写文档" }).click();
        const body = page.getByLabel("文档正文");
        await page.getByLabel("文档标题").fill("保存处理规范");
        await page
            .getByRole("button", { name: "Markdown", exact: true })
            .click();
        await page
            .getByRole("textbox", { name: "Markdown 源码" })
            .fill(article);
        await page.getByRole("button", { name: "应用到正文" }).click();
        await expect(body).toContainText(heading);
        await page.getByRole("button", { name: "保存文档" }).click();
        await expect(
            page.getByText("修订 1 · 已保存", { exact: true }),
        ).toBeVisible();
        await expect(body).toContainText(heading);
        await capture(page, info, "standard-editor");
        await page.getByRole("button", { name: "文档大纲" }).click();
        await page.getByRole("button", { name: "操作记录" }).click();
        await expect(body).toBeFocused();
        await page.keyboard.press("Control+f");
        const find = page.getByRole("dialog", { name: "查找和替换" });
        await find.getByLabel("查找内容").fill("A+B");
        await expect(find.getByRole("status")).toHaveText(
            "1 / 3 · 1 处代码或链接受保护",
        );
        await find.getByLabel("替换为").fill("新版 $&");
        await find.getByLabel("替换范围").selectOption("all");
        await find.getByRole("button", { name: "预览替换" }).click();
        await expect(find.getByText(/共 2 处/)).toBeVisible();
        await expect(body).not.toContainText("新版 $&");
        await find.getByRole("button", { name: "确认替换" }).click();
        await expect(body).toContainText(
            "核对 新版 $&，保留 A+B 字面值，再检查 新版 $&。",
        );
        await expect(body.locator("code")).toHaveText("A+B");
        await page.getByRole("button", { name: "撤销", exact: true }).click();
        await expect(body).toContainText(
            "核对 A+B，保留 A+B 字面值，再检查 A+B。",
        );
        await expect(
            page.getByText("修订 1 · 已保存", { exact: true }),
        ).toBeVisible();
        await page.reload();
        await expect(body).toContainText(heading);
        await expect(page.getByText(/发现本机草稿/)).toHaveCount(0);
        await page
            .getByRole("navigation")
            .getByRole("link", { name: "工作台", exact: true })
            .click();
        await page.getByLabel("筛选事项").selectOption("pending");
        const documentRow = page.getByRole("link", { name: /保存处理规范/ });
        await documentRow.press("Enter");
        await body.click();
        await page.keyboard.press("Control+Home");
        await page.keyboard.press("Shift+End");
        await expect
            .poll(() => page.evaluate<string>("getSelection().toString()"))
            .toBe(heading);
        const ask = page.getByRole("button", { name: "选区提问" });
        await expect(ask).toBeEnabled();
        await ask.click();
        const question = page.getByRole("dialog", { name: "从选区创建事项" });
        await question
            .getByLabel("指定答复人")
            .selectOption({ label: "合流乙" });
        await question.getByLabel("事项标题").fill("核对超时规则");
        await question.getByRole("button", { name: "创建并提问" }).click();
        await expect(
            page.getByRole("heading", { name: "核对超时规则" }),
        ).toBeVisible();
        const itemUrl = page.url();
        const read = await page.request.get(
            "/api/v1" + new URL(itemUrl).pathname,
        );
        const item = itemDetail.parse(await read.json());
        expect(item.source).toMatchObject({
            revision: 1,
            start: 0,
            end: heading.length,
            quote: heading,
        });
        expect(item.questions[0].body).toBe(heading);
        await page
            .getByRole("main")
            .getByRole("link", { name: "返回工作台" })
            .press("Enter");
        await expect(documentRow).toBeFocused();
        const refreshed = page.waitForResponse("/api/v1/session");
        await page.evaluate('window.dispatchEvent(new Event("focus"))');
        await (await refreshed).finished();
        await page.evaluate(
            "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
        );
        await expect(documentRow).toBeFocused();
        await expect(page.getByLabel("筛选事项")).toHaveValue("pending");
        const row = page.getByRole("link", { name: /核对超时规则/ });
        await row.press("Enter");
        const original = page.getByRole("link", { name: /查看原文 · 修订 1/ });
        await original.press("Enter");
        await expect(body).toHaveAttribute("contenteditable", "false");
        await expect
            .poll(() => page.evaluate<string>("getSelection().toString()"))
            .toBe(heading);
        const revision = page.url();
        await capture(page, info, "source-selection");
        await page.getByRole("link", { name: "返回事项" }).press("Enter");
        await expect(original).toBeFocused();
        await page
            .getByRole("main")
            .getByRole("link", { name: "返回工作台" })
            .press("Enter");
        await expect(row).toBeFocused();
        await expect(page.getByLabel("筛选事项")).toHaveValue("pending");
        await row.press("Enter");
        await original.press("Enter");
        await page.getByRole("link", { name: "打开最新正文" }).click();
        await expect(body).toHaveAttribute("contenteditable", "true");
        await body.click();
        await page.keyboard.press("Control+Home");
        await page.keyboard.press("Shift+End");
        const revised = "如何核对超时的保存请求";
        await page.keyboard.insertText(revised);
        await page.getByRole("button", { name: "保存文档" }).click();
        await expect(
            page.getByText("修订 2 · 已保存", { exact: true }),
        ).toBeVisible();
        await page.getByRole("link", { name: "返回事项" }).click();
        await page.getByRole("link", { name: "在最新正文重选" }).click();
        await page.getByText("修订记录 · 2", { exact: true }).click();
        await page.getByRole("link", { name: "修订 1 · 保存处理规范" }).click();
        await expect(body).toHaveAttribute("contenteditable", "false");
        await expect(body).toContainText(heading);
        await page.getByRole("link", { name: "打开最新正文" }).click();
        await expect(body).toHaveAttribute("contenteditable", "true");
        await body.click();
        await page.keyboard.press("Control+Home");
        await page.keyboard.press("Shift+End");
        await page.getByRole("button", { name: "更新事项原文" }).click();
        await expect(
            page.getByRole("dialog").locator("blockquote"),
        ).toContainText(revised);
        await page.getByRole("button", { name: "确认新选区" }).click();
        await expect(
            page.getByRole("link", { name: /查看原文 · 修订 2/ }),
        ).toBeFocused();
        await expect(
            page.getByRole("main").getByRole("link", { name: "返回工作台" }),
        ).toBeVisible();
        await page.getByText("查看之前的选区", { exact: true }).click();
        await expect(
            page.getByRole("link", { name: "修订 1 · " + heading }),
        ).toBeVisible();
        await member.goto(revision);
        await expect(member.getByLabel("文档正文")).toContainText(heading);
        await page
            .getByRole("navigation")
            .getByRole("link", { name: "空间设置" })
            .click();
        const grant = page.getByRole("checkbox", { name: "合流乙" });
        await expect(grant).toBeChecked();
        await grant.click();
        await expect(grant).not.toBeChecked();
        for (const path of [revision, itemUrl]) {
            await member.goto(path);
            await expect(
                member.getByText("内容不存在，或当前账号无权查看。"),
            ).toBeVisible();
            await expect(member.getByText(heading)).toHaveCount(0);
            await expect(member.getByText(revised)).toHaveCount(0);
            await expect(member.getByLabel("文档正文")).toHaveCount(0);
        }
    } finally {
        await member.close();
    }
});
