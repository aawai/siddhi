import { boundHeaders } from "../support/bound.ts";
import { expect, test, type Page } from "@playwright/test";
import { session } from "../../shared/identity.ts";
import { documentDetail } from "../../shared/documents.ts";
import { receipt } from "../../shared/items.ts";
import { capture, createTeam, inviteMember, ownerLogin } from "./session.ts";
import { localTraffic } from "../support/traffic.ts";

test("S04 · 从文档块锁定条款，作者申请，原决策人逐条件复核", async ({
    page,
    browser,
    baseURL,
}, info) => {
    test.setTimeout(120000);
    const origin = new URL(baseURL!).origin;
    const author = await browser.newPage({
        viewport: { width: 390, height: 844 },
    });
    const report = await localTraffic(origin, page, author);
    try {
        await ownerLogin(page);
        const project = await createTeam(page, "条款核对组", "原文修订");
        const handle = "条款编辑乙";
        await inviteMember(page, author, handle);
        const me = session.parse(
            await (await page.request.get("/api/v1/session")).json(),
        );
        const workspace = me.workspaces.find((w) => w.name === "条款核对组")!;
        const projectId = workspace.projects.find(
            (p) => p.name === "原文修订",
        )!.id;
        async function write(actor: Page, path: string, data: object) {
            const response = await actor.request.post(
                new URL("/api/v1" + path, origin).href,
                {
                    headers: await boundHeaders(actor, origin),
                    data: { ...data, operationId: crypto.randomUUID() },
                },
            );
            expect(response.ok()).toBe(true);
            return receipt.parse(await response.json());
        }
        const blockId = crypto.randomUUID();
        const body = (text: string) => ({
            type: "doc",
            content: [
                {
                    type: "paragraph",
                    attrs: { blockId },
                    content: [{ type: "text", text }],
                },
            ],
        });
        const title = "冲突处理规则",
            text = "保留草稿并显示冲突";
        const document = await write(author, "/documents", {
            title,
            projectId,
            workspaceId: workspace.id,
            body: body(text),
        });
        const item = await write(page, "/items", {
            workspaceId: workspace.id,
            projectId: null,
            title: "核对跨项目规则",
        });
        const path = `/items/${item.id}`;
        await write(page, path + "/commands", {
            type: "expand",
            revision: item.revision,
        });
        await page.goto(path);
        await page
            .getByRole("button", { name: "起草约定", exact: true })
            .click();
        await page
            .getByRole("combobox", { name: "执行人", exact: true })
            .selectOption({ label: handle });
        await page.getByLabel("AC1", { exact: true }).fill("检查草稿");
        await page.getByText("关联条款", { exact: true }).click();
        await page
            .getByRole("combobox", { name: "从文档提名" })
            .selectOption(document.id);
        await page
            .getByRole("combobox", { name: /原文块/ })
            .selectOption(blockId);
        await page.getByRole("button", { name: "提名并选中" }).click();
        await expect(
            page.getByRole("checkbox", { name: /冲突处理规则/ }),
        ).toBeChecked();
        for (const name of ["保存草案", "提交确认 A1", "固定约定 A1"])
            await page.getByRole("button", { name, exact: true }).click();
        await expect(
            page.getByRole("button", { name: `指派给 ${handle}` }),
        ).toBeVisible();
        const docPath = "/documents/" + document.id;
        async function revise(value: string) {
            const response = await author.request.get(
                new URL("/api/v1" + docPath, origin).href,
            );
            const { revision, digest } = documentDetail.parse(
                await response.json(),
            );
            await write(author, docPath, {
                base: { revision, digest },
                title,
                body: body(value),
            });
        }
        await revise(text + "。");
        await author.goto(new URL(path, project).href);
        await author.getByText("条款与影响", { exact: true }).click();
        await expect(author.getByText("A1 · AC1 · 需复核")).toBeVisible();
        await expect(author.getByLabel("复核结论")).toHaveCount(0);
        await author.getByLabel("申请理由").fill("只增加了句号");
        await author
            .getByRole("button", { name: "申请无实质影响复核" })
            .click();
        await expect(author.getByText("等待原决策人确认")).toBeVisible();
        await capture(author, info, "mobile-clause-review");
        await page.reload();
        await page.getByText("条款与影响", { exact: true }).click();
        await expect(page.getByText(/只增加了句号/)).toBeVisible();
        await page.getByLabel("复核结论").selectOption("approve");
        await page
            .getByLabel("确认或退回理由")
            .fill("正文要求与验收规则均未变化");
        await page.getByRole("button", { name: "提交复核决定" }).click();
        await expect(
            page.getByText("A1 · AC1 · 已确认无实质影响"),
        ).toBeVisible();
        await revise("直接覆盖本地编辑");
        await author.getByRole("button", { name: "重新核对条款" }).click();
        await expect(author.getByText("A1 · AC1 · 须修订约定")).toBeVisible();
        await expect(author.getByLabel("申请理由")).toHaveCount(0);
        await expect(
            author.getByText("直接覆盖本地编辑", { exact: true }),
        ).toBeVisible();
    } finally {
        await author.close();
        await report(info);
    }
});
