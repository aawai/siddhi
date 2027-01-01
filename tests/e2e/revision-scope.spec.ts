import { test, expect, type Page } from "@playwright/test";
import { session } from "../../shared/identity.ts";
import { itemDetail, receipt } from "../../shared/items.ts";
import { boundHeaders } from "../support/bound.ts";
import { localTraffic } from "../support/traffic.ts";
import { createTeam, inviteMember, ownerLogin } from "./session.ts";

test("S12 · 退回范围固定正文，负责人明确扩大后才能修改首行", async ({
    page,
    browser,
    baseURL,
}, info) => {
    test.setTimeout(90000);
    const origin = new URL(baseURL!).origin;
    const writer = await browser.newPage({
        viewport: { width: 390, height: 844 },
    });
    const report = await localTraffic(origin, page, writer);
    const button = (actor: Page, name: string) =>
        actor.getByRole("button", { name, exact: true });
    try {
        await ownerLogin(page);
        await createTeam(page, "校对组", "纠错");
        const writerHandle = "局部修订乙";
        await inviteMember(page, writer, writerHandle);
        const { user, workspaces } = session.parse(
            await (await page.request.get("/api/v1/session")).json(),
        );
        const team = workspaces.find((w) => w.name === "校对组")!;
        const assigneeId = team.members.find(
            (m) => m.handle === writerHandle,
        )!.id;
        async function write(actor: Page, path: string, data: object) {
            const response = await actor.request.post("/api/v1" + path, {
                headers: await boundHeaders(actor, origin),
                data: { operationId: crypto.randomUUID(), ...data },
            });
            expect(response.ok()).toBe(true);
            return receipt.parse(await response.json());
        }
        const created = await write(page, "/items", {
            workspaceId: team.id,
            projectId: team.projects.find((p) => p.name === "纠错")!.id,
            title: "超时处理校对",
        });
        const path = "/items/" + created.id;
        async function readItem() {
            return itemDetail.parse(
                await (await page.request.get("/api/v1" + path)).json(),
            );
        }
        let item = await readItem();
        async function command(actor: Page, input: object) {
            await write(actor, path + "/commands", {
                ...input,
                revision: item.revision,
            });
            item = await readItem();
        }
        await command(page, { type: "expand" });
        await command(page, {
            type: "propose",
            sourceRevision: null,
            assigneeId,
            acceptorId: user!.id,
            scope: "",
            exclusions: "",
            preserve: "",
            conditions: [{ body: "超时说明准确", required: true }],
        });
        const agreementId = item.agreements[0].id;
        await command(page, { type: "requestConfirmation", agreementId });
        await command(page, { type: "activate", agreementId });
        await command(page, { type: "assign", assigneeId });
        await command(writer, {
            type: "submit",
            agreementId,
            body: "保留草稿\n查询\n不得重发",
            implementations: [],
        });
        const condition = item.agreements[0].conditions[0];
        await command(writer, {
            type: "verify",
            candidateId: item.candidateId,
            conditionId: condition.id,
            conditionRevision: condition.revision,
            verdict: "pass",
            body: "已核对",
        });
        await command(writer, {
            type: "requestReview",
            candidateId: item.candidateId,
        });
        await page.goto(origin + path);
        await button(page, "退回修改").click();
        await page.getByLabel("退回理由").fill("补充查询方式");
        await page.getByLabel("仅允许局部修订").check();
        await page.getByLabel("起始行", { exact: true }).fill("2");
        await page.getByLabel("结束行", { exact: true }).fill("2");
        await button(page, "确认退回 V1").click();
        const scope = "仅限修订 V1 正文第 2 行";
        await expect(page.getByText(scope, { exact: true })).toBeVisible();
        await writer.goto(origin + path);
        await expect(writer.getByText(scope, { exact: true })).toBeVisible();
        await expect(
            writer.getByText("扩大修订范围", { exact: true }),
        ).toHaveCount(0);
        await expect(
            writer.getByText("沿用旧候选文稿", { exact: true }),
        ).toHaveCount(0);
        const body = writer.getByLabel("候选正文", { exact: true });
        await expect(body).not.toBeEditable();
        await writer
            .getByLabel("修改第 2 行", { exact: true })
            .fill("先查询原操作");
        await expect(body).toHaveValue("保留草稿\n先查询原操作\n不得重发");
        await button(writer, "提交候选 V2").click();
        await expect(button(writer, "送验 V2")).toBeVisible();
        await page.reload();
        await page.getByText("扩大修订范围", { exact: true }).click();
        await page.getByLabel("起始行", { exact: true }).fill("1");
        await page.getByLabel("扩大理由").fill("还需注明草稿保存位置");
        await button(page, "确认扩大授权").click();
        await expect(
            page.getByText("仅限修订 V1 正文第 1 至 2 行", { exact: true }),
        ).toBeVisible();
        await writer.reload();
        await writer.getByText("提交新版本 V3", { exact: true }).click();
        await writer
            .getByLabel("修改第 1 至 2 行", { exact: true })
            .fill("本地保留草稿\n先查询原操作");
        await button(writer, "提交候选 V3").click();
        await expect(button(writer, "送验 V3")).toBeVisible();
        const final = await readItem();
        expect(final.candidates.map((c) => c.body)).toEqual([
            "保留草稿\n查询\n不得重发",
            "保留草稿\n先查询原操作\n不得重发",
            "本地保留草稿\n先查询原操作\n不得重发",
        ]);
    } finally {
        await writer.close();
        await report(info);
    }
});
