import { test, expect, type Page } from "@playwright/test";
import { session } from "../../shared/identity.ts";
import { receipt } from "../../shared/items.ts";
import { boundHeaders } from "../support/bound.ts";
import { localTraffic } from "../support/traffic.ts";
import { capture, createTeam, inviteMember, ownerLogin } from "./session.ts";

// A one-time node credential is visible briefly. Never attach that step to a trace.
test.use({ trace: "off", screenshot: "off", video: "off" });
const button = (page: Page, name: string) =>
    page.getByRole("button", { name, exact: true });
test("S08 · 只交出明确材料，接回后新建尝试，撤销节点不覆盖旧记录", async ({
    page,
    browser,
    baseURL,
}, info) => {
    test.setTimeout(120000);
    const origin = new URL(baseURL!).origin;
    const executor = await browser.newPage();
    const report = await localTraffic(origin, page, executor);
    try {
        await ownerLogin(page);
        await createTeam(page, "运行交接组", "执行项目");
        await inviteMember(page, executor, "运行乙");
        const { workspaces } = session.parse(
            await (await page.request.get("/api/v1/session")).json(),
        );
        const workspace = workspaces.find((w) => w.name === "运行交接组")!;
        const scope = {
            workspaceId: workspace.id,
            projectId: workspace.projects.find((p) => p.name === "执行项目")!
                .id,
        };
        async function write(path: string, input: object) {
            const response = await page.request.post("/api/v1" + path, {
                headers: await boundHeaders(page, origin),
                data: { operationId: crypto.randomUUID(), ...input },
            });
            expect(response.ok()).toBe(true);
            return receipt.parse(await response.json());
        }
        const document = await write("/documents", {
            ...scope,
            title: "交接校对规则",
            body: {
                type: "doc",
                content: [
                    {
                        type: "paragraph",
                        attrs: { blockId: crypto.randomUUID() },
                        content: [
                            { type: "text", text: "只交付标题校对结果。" },
                        ],
                    },
                ],
            },
        });
        const created = await write("/items", {
            ...scope,
            title: "验收说明校对",
        });
        const path = "/items/" + created.id;
        await write(path + "/commands", {
            revision: created.revision,
            type: "expand",
        });
        const settings = origin + "/spaces/" + workspace.id + "/settings";
        const directory = async () => {
            await page.goto(settings);
            await page.getByText("执行能力与节点", { exact: true }).click();
        };
        await directory();
        await button(page, "新增能力").click();
        await page.getByLabel("能力名称").fill("交接校对");
        await page.getByLabel("稳定标识").fill("team.proofread");
        await page.getByLabel("核验办法").fill("对照所选修订逐字检查。");
        await page.getByLabel("最多重试次数").fill("2");
        await button(page, "登记能力").click();
        await button(page, "登记执行身份").click();
        await page.getByLabel("执行身份名称").fill("校对节点");
        await page
            .getByRole("combobox", { name: "可见范围", exact: true })
            .selectOption(scope.projectId);
        await button(page, "签发凭据").click();
        const field = page.getByLabel("一次性显示的凭据");
        expect((await field.inputValue()).length).toBeGreaterThan(32);
        await button(page, "已安全保存").click();
        await expect(field).toHaveCount(0);
        await page.goto(origin + path);
        await button(page, "起草约定").click();
        await page
            .getByRole("combobox", { name: "执行人", exact: true })
            .selectOption({ label: "运行乙" });
        await page.getByLabel("AC1", { exact: true }).fill("标题无错字");
        for (const name of [
            "保存草案",
            "提交确认 A1",
            "固定约定 A1",
            "指派给 运行乙",
        ])
            await button(page, name).click();
        await expect(page.getByText(/等待 运行乙 提交候选/)).toBeVisible();
        const open = () =>
            page.getByText("行动与运行", { exact: true }).click();
        await open();
        await button(page, "新建行动").click();
        await page.getByLabel("行动名称").fill("按规则校对标题");
        await page.getByLabel("任务说明").fill("只校对标题，列出错字。");
        const dialog = page.getByRole("dialog");
        const docPath = "/documents/" + document.id;
        const doc = await (await page.request.get("/api/v1" + docPath)).json();
        await expect(
            dialog.getByRole("combobox", { name: "来源文档" }),
        ).toContainText("交接校对规则 · 修订 1");
        await write(docPath, {
            base: { revision: doc.revision, digest: doc.digest },
            title: doc.title,
            body: {
                type: "doc",
                content: [
                    {
                        type: "paragraph",
                        attrs: { blockId: crypto.randomUUID() },
                        content: [
                            { type: "text", text: "只需核对标题并列出错字。" },
                        ],
                    },
                ],
            },
        });
        await dialog
            .getByRole("combobox", { name: "来源文档" })
            .selectOption({ label: "交接校对规则 · 修订 1" });
        await expect(
            dialog.getByText("文档已更新，请重新选择资料。"),
        ).toBeVisible();
        await dialog
            .getByRole("combobox", { name: "来源文档" })
            .selectOption({ label: "交接校对规则 · 修订 2" });
        await expect(dialog.getByText("正在核对版本…")).toHaveCount(0);
        await button(page, "核对授权范围").click();
        await expect(dialog.getByText(/不调用模型 · 不允许付费/)).toBeVisible();
        await expect(
            dialog
                .getByText("交接校对规则 · 修订 2", { exact: true })
                .filter({ visible: true }),
        ).toBeVisible();
        await capture(page, info, "execution-scope");
        await button(page, "确认交出").click();
        const history = page.locator(".exec-history");
        await expect(
            history.getByText("等待领取", { exact: true }).first(),
        ).toBeVisible();
        for (const [command, reason] of [
            ["接回行动", "补完标题后再校对"],
            ["新建尝试", "标题补充完成，重新交出"],
        ]) {
            await button(page, command).click();
            await page.getByLabel("操作理由").fill(reason);
            await button(page, "确认" + command).click();
            if (command === "接回行动")
                await expect(
                    history.getByText("已停止", { exact: true }).first(),
                ).toBeVisible();
        }
        await expect(
            page.getByText(/校对节点 · 私有节点 · [a-f0-9]+ · 第 2 次尝试/),
        ).toBeVisible();
        await directory();
        await expect(field).toHaveCount(0);
        await button(page, "撤销凭据").click();
        await button(page, "确认停用").click();
        await expect(page.getByText("已撤销", { exact: true })).toBeVisible();
        await page.setViewportSize({ width: 390, height: 844 });
        await page.goto(origin + path);
        await open();
        await expect(
            history.first().getByText("已停止", { exact: true }).first(),
        ).toBeVisible();
        await expect(button(page, "新建尝试")).toHaveCount(0);
        await page.getByText("此前 1 次尝试").click();
        await expect(
            page.getByText(/校对节点 · 私有节点 · [a-f0-9]+ · 第 1 次尝试/),
        ).toBeVisible();
        await page
            .getByText(/校对节点 · 私有节点 · [a-f0-9]+ · 第 2 次尝试/)
            .scrollIntoViewIfNeeded();
        await capture(page, info, "execution-stopped-narrow");
    } finally {
        await executor.close();
        await report(info);
    }
});
