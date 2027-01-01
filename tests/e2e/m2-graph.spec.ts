import { expect, test } from "@playwright/test";
import { capture, createTeam, inviteMember, ownerLogin } from "./session.ts";
import { localTraffic } from "../support/traffic.ts";

test("S03: compare, delegate, block an incomplete delivery and discuss an exact candidate selection", async ({
    page,
    browser,
    baseURL,
}, info) => {
    test.setTimeout(90000);
    const member = await browser.newPage();
    const report = await localTraffic(new URL(baseURL!).origin, page, member);
    try {
        await ownerLogin(page);
        await createTeam(page, "交付分工组", "移动端校对");
        const name = "校对乙";
        await inviteMember(page, member, name);
        await page.reload();
        await page
            .getByRole("button", { name: "记一件事", exact: true })
            .click();
        const dialog = page.getByRole("dialog");
        await dialog.getByLabel("事项标题").fill("交付设置页");
        await dialog.getByRole("button", { name: "创建事项" }).click();
        const graph = page.getByRole("region", { name: "方案与分工" });
        const comments = page.getByRole("region", { name: "讨论与批注" });
        await expect(graph).toBeVisible();
        for (const [title, body] of [
            ["抽屉布局", "保持正文可见"],
            ["单独页面", "适合小屏"],
        ]) {
            await graph
                .getByRole("button", { name: "提出方案", exact: true })
                .click();
            await dialog.getByLabel("方案名称").fill(title);
            await dialog.getByLabel("方案内容与取舍").fill(body);
            await dialog.getByRole("button", { name: "确认提出方案" }).click();
            await expect(graph.getByText(body)).toBeVisible();
        }
        await graph
            .getByRole("button", { name: "选定此方案" })
            .last()
            .press("Enter");
        await expect(dialog).toContainText("单独页面");
        await dialog.getByLabel("选定理由").fill("窄窗需要完整的操作空间");
        await dialog.getByRole("button", { name: "确认选定方案" }).click();
        await expect(
            graph.getByText("窄窗需要完整的操作空间", { exact: true }).first(),
        ).toBeVisible();
        await graph.getByRole("button", { name: "分解并指派" }).click();
        await dialog.getByLabel("子项标题").fill("核验窄窗交互");
        await dialog.getByLabel("子项执行人").selectOption({ label: name });
        await dialog.getByRole("button", { name: "确认分解并指派" }).click();
        await expect(graph.getByText("阻塞本项送验")).toBeVisible();
        const child = graph.getByRole("link", { name: "核验窄窗交互" });
        await member.goto(
            new URL((await child.getAttribute("href"))!, page.url()).href,
        );
        await expect(
            member.getByRole("link", { name: "交付设置页" }),
        ).toBeVisible();
        await expect(
            member.getByRole("button", { name: "开始处理" }),
        ).toBeVisible();
        await graph.scrollIntoViewIfNeeded();
        await capture(page, info, "graph-options-and-assignee");
        const result = page.getByLabel("处理结果", { exact: true });
        const submit = page.getByRole("button", { name: "提交处理结果" });
        await result.fill("窄窗改用单独页面");
        await submit.click();
        await expect(
            page.getByRole("alert").filter({ hasText: "必要子项" }),
        ).toBeVisible();
        await result.clear();
        await graph.getByRole("button", { name: "解除关联" }).click();
        await dialog.getByRole("button", { name: "确认解除关联" }).click();
        await expect(
            graph.getByRole("button", { name: "关联已有事项" }),
        ).toBeVisible();
        await graph.getByRole("button", { name: "关联已有事项" }).click();
        await dialog.getByLabel("查找事项").fill("核验窄窗");
        const option = dialog
            .locator("option")
            .filter({ hasText: "核验窄窗交互" });
        await expect(option).toHaveCount(1);
        await dialog
            .getByRole("combobox", { name: "已有事项", exact: true })
            .selectOption((await option.getAttribute("value"))!);
        await dialog.getByLabel("关联方式").selectOption("requires");
        await dialog.getByLabel(/必要交付/).uncheck();
        await dialog.getByRole("button", { name: "确认关联已有事项" }).click();
        await expect(graph.getByText("前置依赖 · 可选")).toBeVisible();
        await result.fill("窄窗改用单独页面");
        await submit.click();
        await expect(
            page.getByRole("button", { name: "确认结果 V1" }),
        ).toBeVisible();
        await comments.getByRole("button", { name: "写评论" }).click();
        await dialog.getByLabel("评论内容").fill("请核对最小宽度");
        await dialog.getByLabel("批注位置").selectOption({ label: "候选 V1" });
        const original = dialog.getByLabel("选中要批注的文字");
        await original.click();
        await page.keyboard.press("Home");
        await page.keyboard.press("Shift+ArrowRight");
        await page.keyboard.press("Shift+ArrowRight");
        await expect(original).toHaveJSProperty("selectionEnd", 2);
        await expect(
            dialog.getByText("已选中：窄窗", { exact: true }),
        ).toBeVisible();
        await dialog.getByText("提及成员").click();
        await dialog.getByLabel("@" + name).check();
        await dialog.getByRole("button", { name: "发表评论" }).click();
        await expect(comments.getByText("@" + name)).toBeVisible();
        const id = await comments.locator("article").getAttribute("id");
        await member.goto(page.url() + "#" + id);
        const discussion = member.getByRole("region", { name: "讨论与批注" });
        await expect(discussion.locator("article")).toBeFocused();
        await discussion.getByText("候选 V1 · 「窄窗」").click();
        await expect(discussion.locator("mark")).toHaveText("窄窗");
        await discussion.getByRole("button", { name: "回复" }).click();
        await member.getByLabel("评论内容").fill("390 像素下可用");
        await member.getByRole("button", { name: "发表回复" }).click();
        await expect(discussion.getByText("390 像素下可用")).toBeVisible();
        await page.setViewportSize({ width: 390, height: 844 });
        await page.emulateMedia({
            colorScheme: "dark",
            reducedMotion: "reduce",
        });
        await page.reload();
        await expect(comments.getByText("390 像素下可用")).toBeVisible();
        await comments.scrollIntoViewIfNeeded();
        await capture(page, info, "graph-thread-mobile");
    } finally {
        await member.close();
        await report(info);
    }
});
