import { boundHeaders } from "../support/bound.ts";
import { expect, test, type Page } from "@playwright/test";
import { session } from "../../shared/identity.ts";
import { itemDetail, receipt } from "../../shared/items.ts";
import { capture, createTeam, inviteMember, ownerLogin } from "./session.ts";
import { localTraffic } from "../support/traffic.ts";

const button = (page: Page, name: string) =>
    page.getByRole("button", { name, exact: true });
test("S05 · 交接候选、移交项目和团队，退出后接手人确认新版约定继续交稿", async ({
    page,
    browser,
    baseURL,
}, info) => {
    test.setTimeout(120000);
    const origin = new URL(baseURL!).origin;
    const next = await browser.newPage({
        viewport: { width: 390, height: 844 },
    });
    const report = await localTraffic(origin, page, next);
    try {
        await ownerLogin(page);
        const handle = "交接组乙";
        const project = await createTeam(page, "成员交接组", "交接工作区");
        await inviteMember(page, next, handle);
        const current = session.parse(
            await (await page.request.get("/api/v1/session")).json(),
        );
        const team = current.workspaces.find((w) => w.name === "成员交接组")!;
        const projectId = team.projects.find(
            (p) => p.name === "交接工作区",
        )!.id;
        async function write(path: string, data: object) {
            const response = await page.request.post("/api/v1" + path, {
                headers: await boundHeaders(page, origin),
                data: { operationId: crypto.randomUUID(), ...data },
            });
            expect(response.ok()).toBe(true);
            return receipt.parse(await response.json());
        }
        const created = await write("/items", {
            workspaceId: team.id,
            projectId,
            title: "校对规则交接",
        });
        const path = `/items/${created.id}`;
        await write(path + "/commands", {
            type: "expand",
            revision: created.revision,
        });
        await page.goto(path);
        await button(page, "起草约定").click();
        await page
            .getByRole("combobox", { name: "执行人", exact: true })
            .selectOption({ label: "甲" });
        await page.getByLabel("AC1", { exact: true }).fill("覆盖撤权场景");
        await button(page, "保存草案").click();
        await button(page, "提交确认 A1").click();
        await button(page, "固定约定 A1").click();
        await button(page, "指派给 甲").click();
        await page.getByLabel("候选正文").fill("已核对登录。");
        await button(page, "提交候选 V1").click();
        await expect(button(page, "送验 V1")).toBeVisible();
        await button(page, "移交负责人").click();
        const handoff = page.getByRole("dialog", { name: "移交事项负责人" });
        const frozen =
            "约定 A1 · 候选 V1 · 尚无认可版 · 尚无交付版 · 尚无发布版";
        await expect(handoff).toContainText(frozen);
        await handoff.getByLabel("接手人").selectOption({ label: handle });
        await handoff.getByLabel("已做工作").fill("已核对登录分支");
        await handoff.getByLabel("阻塞（选填）").fill("待确认退出策略");
        await handoff.getByLabel("下一步").fill("补全撤权后的处理");
        await button(page, "确认交接").click();
        await expect(
            page.getByText("已核对登录分支", { exact: true }),
        ).toBeVisible();
        const settings = `/spaces/${team.id}/settings`;
        await page.goto(settings);
        await button(page, "退出团队").click();
        await button(page, "确认退出团队").click();
        await expect(
            page.getByRole("alert").filter({ hasText: "最后一名所有者" }),
        ).toBeVisible();
        await page.keyboard.press("Escape");
        await button(page, "添加团队所有者").click();
        await page.getByLabel("新团队所有者").selectOption({ label: handle });
        await button(page, "确认添加所有者").click();
        await expect(
            page.getByText("已添加团队所有者。", { exact: true }),
        ).toBeVisible();
        await button(page, "移交项目：交接工作区").click();
        await page.getByLabel("项目接手人").selectOption({ label: handle });
        await button(page, "确认移交项目").click();
        await expect(
            page.getByText("已移交项目「交接工作区」。"),
        ).toBeVisible();
        await button(page, "退出团队").click();
        await button(page, "确认退出团队").click();
        await expect(
            page.getByRole("heading", { name: "登录悉地" }),
        ).toBeVisible();
        expect(
            (await page.request.get("/api/v1" + path + "/handoffs")).status(),
        ).toBe(401);
        await next.goto(new URL(path, project).href);
        await next.getByText("查看交接记录", { exact: true }).click();
        await expect(
            next.getByText("补全撤权后的处理", { exact: true }),
        ).toBeVisible();
        await expect(next.getByText(frozen, { exact: true })).toBeVisible();
        await capture(next, info, "mobile-handoff");
        await expect(button(next, "提交候选 V2")).toHaveCount(0);
        await next
            .getByRole("button", { name: /^(起草约定|重拟约定)$/ })
            .click();
        for (const name of ["执行人", "验收人"])
            await next
                .getByRole("combobox", { name, exact: true })
                .selectOption({ label: handle });
        await expect(next.getByLabel("AC1", { exact: true })).toHaveValue(
            "覆盖撤权场景",
        );
        await button(next, "保存草案").click();
        await button(next, "提交确认 A2").click();
        await button(next, "固定约定 A2").click();
        await next
            .getByLabel("候选正文")
            .fill("已核对登录。撤权后清除旧会话。");
        await button(next, "提交候选 V2").click();
        await expect(button(next, "送验 V2")).toBeVisible();
        const item = itemDetail.parse(
            await (await next.request.get(origin + "/api/v1" + path)).json(),
        );
        expect(item.candidates[1].parentId).toBe(item.candidates[0].id);
        expect(item.candidates[1].authorId).toBe(
            team.members.find((m) => m.handle === handle)!.id,
        );
        expect(item.candidates[1].agreementId).not.toBe(
            item.candidates[0].agreementId,
        );
    } finally {
        await next.close();
        await report(info);
    }
});
