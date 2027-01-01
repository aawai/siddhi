import { boundHeaders } from "../support/bound.ts";
import { test, expect, type Page } from "@playwright/test";
import { session } from "../../shared/identity.ts";
import { itemDetail, receipt } from "../../shared/items.ts";
import { localTraffic } from "../support/traffic.ts";
import { capture, createTeam, inviteMember, ownerLogin } from "./session.ts";

const button = (page: Page, name: string) =>
    page.getByRole("button", { name, exact: true });
test("S03 · 交稿人不能自批，跨身份会签退回后沿用文稿、重新核对并签齐", async ({
    page,
    browser,
    baseURL,
}, info) => {
    test.setTimeout(120000);
    const origin = new URL(baseURL!).origin;
    const executor = await browser.newPage();
    const signer = await browser.newPage({
        viewport: { width: 390, height: 844 },
        colorScheme: "dark",
    });
    const report = await localTraffic(origin, page, executor, signer);
    try {
        await ownerLogin(page);
        await createTeam(page, "独立会签组", "会签项目");
        await inviteMember(page, executor, "会签乙");
        await inviteMember(page, signer, "会签丙");
        const { workspaces } = session.parse(
            await (await page.request.get("/api/v1/session")).json(),
        );
        const team = workspaces.find((w) => w.name === "独立会签组")!;
        const scope = {
            workspaceId: team.id,
            projectId: team.projects.find((p) => p.name === "会签项目")!.id,
        };
        async function write(path: string, input: object) {
            const response = await page.request.post("/api/v1" + path, {
                headers: await boundHeaders(page, origin),
                data: { operationId: crypto.randomUUID(), ...input },
            });
            expect(response.ok()).toBe(true);
            return receipt.parse(await response.json());
        }
        await write("/documents", {
            ...scope,
            title: "交付规则",
            body: {
                type: "doc",
                content: [
                    {
                        type: "paragraph",
                        attrs: { blockId: crypto.randomUUID() },
                        content: [
                            { type: "text", text: "核对成功和失败两条路径。" },
                        ],
                    },
                ],
            },
        });
        const created = await write("/items", {
            ...scope,
            title: "会签规则复核",
        });
        const path = "/items/" + created.id;
        const url = origin + path;
        await write(path + "/commands", {
            revision: created.revision,
            type: "expand",
        });
        await page.goto(url);
        await button(page, "起草约定").click();
        await page
            .getByRole("combobox", { name: "执行人", exact: true })
            .selectOption({ label: "会签乙" });
        await page.getByText("独立审核与会签", { exact: true }).click();
        await page.getByRole("checkbox", { name: /独立审核/ }).check();
        await button(page, "添加会签人").click();
        await page
            .getByRole("combobox", { name: "会签人 1" })
            .selectOption({ label: "会签丙" });
        await page.getByLabel("AC1", { exact: true }).fill("含两条路径");
        for (const name of [
            "保存草案",
            "提交确认 A1",
            "固定约定 A1",
            "指派给 会签乙",
        ])
            await button(page, name).click();
        await expect(page.getByText(/等待 会签乙 提交候选/)).toBeVisible();
        await executor.goto(url);
        await executor.getByLabel("候选正文").fill("成功时记录回执。");
        await executor.getByText("选择附件和来源", { exact: true }).click();
        await executor
            .getByRole("combobox", { name: "来源文档", exact: true })
            .selectOption({ label: "交付规则" });
        await executor
            .getByRole("combobox", { name: "固定文档修订", exact: true })
            .selectOption("1");
        await executor
            .getByLabel("外部链接", { exact: true })
            .fill("https://example.invalid/manual");
        await button(executor, "添加链接").click();
        async function review(version: number) {
            await button(executor, "提交候选 V" + version).click();
            await executor.getByLabel("AC1 结果").selectOption("pass");
            await executor
                .getByLabel("AC1 证据")
                .fill("逐项复核第 " + version + " 稿");
            await button(executor, "记录 AC1").click();
            await expect(
                executor.getByText("逐项复核第 " + version + " 稿", {
                    exact: true,
                }),
            ).toBeVisible();
            await button(executor, "送验 V" + version).click();
            await expect(
                executor.getByText("会签进度：0 / 2 人通过", { exact: true }),
            ).toBeVisible();
            await expect(button(executor, "验收通过 V" + version)).toHaveCount(
                0,
            );
            await page.reload();
            await button(page, "验收通过 V" + version).click();
            await expect(
                page.locator(".delivery-version").first(),
            ).toContainText("会签进度：1 / 2 人通过");
            await expect(button(page, "验收通过 V" + version)).toHaveCount(0);
            await signer.goto(url);
        }
        await review(1);
        await expect(
            signer.getByRole("link", { name: "查看文档 1 · 修订 1" }),
        ).toBeVisible();
        await expect(signer.getByText(/仅供参考，不作验收依据/)).toBeVisible();
        await button(signer, "退回修改").click();
        await signer.getByLabel("退回理由").fill("请补失败路径");
        await button(signer, "确认退回 V1").click();
        await expect(
            signer.getByText("请补失败路径", { exact: true }),
        ).toBeVisible();
        await executor.reload();
        await executor.getByText("沿用旧候选文稿", { exact: true }).click();
        await button(executor, "沿用 V1").click();
        await expect(executor.getByLabel("候选正文")).toHaveValue(
            "成功时记录回执。",
        );
        await executor
            .getByLabel("候选正文")
            .fill("成功时记录回执。失败时提示重试。");
        await review(2);
        await button(signer, "验收通过 V2").click();
        await expect(signer.getByText("已签署并交付 V2")).toBeVisible();
        await capture(signer, info, "cosigned-mobile");
        const result = itemDetail.parse(
            await (await page.request.get("/api/v1" + path)).json(),
        );
        expect(result.candidates[1].sources).toEqual(
            result.candidates[0].sources,
        );
        expect(result.rounds.map((r) => r.status)).toEqual([
            "returned",
            "signed",
        ]);
        expect(
            result.rounds[1].signatures.map((s) => s.signerId).sort(),
        ).toEqual(
            team.members
                .filter((m) => m.handle !== "会签乙")
                .map((m) => m.id)
                .sort(),
        );
    } finally {
        await Promise.all([signer.close(), executor.close()]);
        await report(info);
    }
});
