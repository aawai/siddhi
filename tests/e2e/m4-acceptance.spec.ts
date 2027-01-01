import { test, expect, type Page } from "@playwright/test";
import { session } from "../../shared/identity.ts";
import { itemDetail, receipt } from "../../shared/items.ts";
import { boundHeaders } from "../support/bound.ts";
import { localTraffic } from "../support/traffic.ts";
import { capture, createTeam, inviteMember, ownerLogin } from "./session.ts";

const button = (page: Page, name: string) =>
    page.getByRole("button", { name, exact: true });
const facts = (page: Page) => page.getByRole("region", { name: "交付版本" });
const delivery = (page: Page) =>
    page.getByRole("region", { name: "交付与验收" });

async function deadline(page: Page, label: RegExp, seconds: number) {
    const value = await page.evaluate((offset) => {
        const date = new Date(Date.now() + offset * 1000);
        return new Date(date.getTime() - date.getTimezoneOffset() * 60000)
            .toISOString()
            .slice(0, 19);
    }, seconds);
    await page.getByLabel(label).fill(value);
}

test("S12 · 独立验证、多人退回、例外到期、恢复与人工发布对账", async ({
    page,
    browser,
    baseURL,
}, info) => {
    test.setTimeout(120000);
    const origin = new URL(baseURL!).origin;
    const author = await browser.newPage();
    const reviewer = await browser.newPage({
        viewport: { width: 390, height: 844 },
        colorScheme: "dark",
    });
    const report = await localTraffic(origin, page, author, reviewer);
    try {
        await ownerLogin(page);
        await createTeam(page, "终验协作组", "保存响应复核");
        await inviteMember(page, author, "终验乙");
        await inviteMember(page, reviewer, "终验丙");
        const { workspaces } = session.parse(
            await (await page.request.get("/api/v1/session")).json(),
        );
        const team = workspaces.find((w) => w.name === "终验协作组")!;
        async function write(path: string, data: object) {
            const result = await page.request.post("/api/v1" + path, {
                headers: await boundHeaders(page, origin),
                data: { operationId: crypto.randomUUID(), ...data },
            });
            expect(result.ok()).toBe(true);
            return receipt.parse(await result.json());
        }
        const created = await write("/items", {
            workspaceId: team.id,
            projectId: team.projects.find((p) => p.name === "保存响应复核")!.id,
            title: "保存回执不明确时的处理规则",
        });
        const path = "/items/" + created.id;
        const url = origin + path;
        await write(path + "/commands", {
            type: "expand",
            revision: created.revision,
        });
        async function readItem() {
            return itemDetail.parse(
                await (await page.request.get("/api/v1" + path)).json(),
            );
        }
        await page.goto(url);
        await button(page, "起草约定").click();
        await page
            .getByRole("combobox", { name: "执行人", exact: true })
            .selectOption({ label: "终验乙" });
        await page.getByText("独立审核与会签", { exact: true }).click();
        await page.getByRole("checkbox", { name: /独立审核/ }).check();
        await button(page, "添加会签人").click();
        await page
            .getByRole("combobox", { name: "会签人 1" })
            .selectOption({ label: "终验丙" });
        await page.getByLabel("指定独立验证人").check();
        await page
            .getByRole("combobox", { name: /验证人/ })
            .selectOption({ label: "终验丙" });
        await page.getByLabel("交付终点").selectOption("publish");
        await page.getByLabel(/发布目标/).fill("隔离样本环境 / 处理规范");
        await page.getByLabel("保持不变").fill("首行的保存规则不变");
        await page
            .getByLabel("AC1", { exact: true })
            .fill("核对保存及查询回执的说明");
        await page.getByText("AC1 验证规则与例外", { exact: true }).click();
        const waiver = page.getByLabel("允许限时例外");
        const riskOwner = page.getByLabel("风险承担人");
        await waiver.check();
        await riskOwner.selectOption({ label: "甲" });
        await page.getByLabel("条件类别").selectOption("budget");
        await expect(page.getByLabel("允许限时例外")).toHaveCount(0);
        await page.getByLabel("条件类别").selectOption("quality");
        await expect(waiver).not.toBeChecked();
        await expect(riskOwner).toHaveCount(0);
        for (const field of [
            page.getByLabel("必需", { exact: true }),
            page.getByLabel("启用文件内容核对"),
        ]) {
            await waiver.check();
            await riskOwner.selectOption({ label: "甲" });
            await field.press("Space");
            await expect(waiver).toHaveCount(0);
            await field.press("Space");
            await expect(waiver).not.toBeChecked();
            await expect(riskOwner).toHaveCount(0);
        }
        await waiver.check();
        await riskOwner.selectOption({ label: "甲" });
        await button(page, "添加条件").click();
        await page
            .getByLabel("AC2", { exact: true })
            .fill("受托时核对保存说明中的字面文本");
        await page
            .getByRole("checkbox", { name: "必需", exact: true })
            .nth(1)
            .uncheck();
        await page.getByText("AC2 验证规则与例外", { exact: true }).click();
        await page.getByLabel("启用文件内容核对").last().check();
        await page.getByLabel("仓库相对文件路径").fill("docs/save.txt");
        await button(page, "添加必含片段").click();
        await page.getByLabel("必含片段 1").fill("保留草稿");
        await button(page, "添加禁用片段").click();
        await page.getByLabel("禁用片段 1").fill("自动重发");
        for (const name of [
            "保存草案",
            "提交确认 A1",
            "固定约定 A1",
            "指派给 终验乙",
        ])
            await button(page, name).click();
        await expect(page.getByText(/等待 终验乙 提交候选/)).toBeVisible();
        expect((await readItem()).agreements[0].conditions[1].match).toEqual({
            path: "docs/save.txt",
            includes: ["保留草稿"],
            excludes: ["自动重发"],
        });

        async function submit(version: number, instruction: string) {
            await author.goto(url);
            if (version === 3) {
                await expect(author.getByLabel("候选正文")).toHaveValue(
                    "保留草稿\n查询不到回执时重试",
                );
                await expect(author.getByLabel("候选正文")).not.toBeEditable();
                await author.getByLabel("修改第 2 行").fill(instruction);
                await expect(author.getByLabel("候选正文")).toHaveValue(
                    "保留草稿\n" + instruction,
                );
            } else {
                await author
                    .getByLabel("候选正文")
                    .fill("保留草稿\n" + instruction);
            }
            await button(author, `提交候选 V${version}`).click();
            await expect(button(author, `送验 V${version}`)).toBeVisible();
            await expect(button(author, "记录 AC1")).toHaveCount(0);
        }
        async function verify(version: number, verdict: "pass" | "fail") {
            await reviewer.goto(url);
            await reviewer.getByLabel("AC1 结果").selectOption(verdict);
            const body = `V${version} · ${verdict === "pass" ? "两项说明齐备" : "缺少超时样例"}`;
            await reviewer.getByLabel("AC1 证据").fill(body);
            await button(reviewer, "记录 AC1").click();
            await expect(
                reviewer.getByText(body, { exact: true }),
            ).toBeVisible();
            await expect(reviewer.getByText("批准 AC1 限时例外")).toHaveCount(
                0,
            );
            await page.reload();
            await expect(button(page, `送验 V${version}`)).toBeVisible();
            await expect(button(page, "记录 AC1")).toHaveCount(0);
        }
        async function exception(version: number, seconds: number) {
            await button(page, `送验 V${version}`).click();
            await expect(delivery(page)).toContainText(
                "必需条件都通过后再送验",
            );
            await page.getByText("批准 AC1 限时例外", { exact: true }).click();
            await page
                .getByLabel("例外原因")
                .fill("样本环境无网络，保留失败结论");
            await page.getByLabel("后续处理").fill("补测超时样例并复核");
            await deadline(page, /例外截止/, seconds);
            await button(page, `确认例外 V${version} · AC1`).click();
            await expect(delivery(page)).toContainText("限时例外 · 未到期");
            await expect(delivery(page)).toContainText("证据 1 · 未通过");
        }
        async function review(version: number) {
            await button(page, `送验 V${version}`).click();
            await expect(facts(page)).toContainText(
                `最新候选 V${version} · A1 · 待验收`,
            );
        }
        async function cosign(version: number) {
            if (version === 3 || version === 7)
                await page.getByLabel("确认带例外验收").check();
            await button(page, `验收通过 V${version}`).click();
            await expect(delivery(page)).toContainText(
                "会签进度：1 / 2 人通过",
            );
            await reviewer.reload();
        }
        async function accept(version: number) {
            await cosign(version);
            if (version === 3 || version === 7)
                await reviewer.getByLabel("确认带例外验收").check();
            await button(reviewer, `验收通过 V${version}`).click();
            await expect(facts(reviewer)).toContainText(
                `最近认可 V${version} · A1`,
            );
            await expect(
                reviewer.getByText(`授权发布 V${version}`, { exact: true }),
            ).toHaveCount(0);
            await page.reload();
            await expect(
                page.getByText(`授权发布 V${version}`, { exact: true }),
            ).toBeVisible();
        }
        async function approve(version: number) {
            await page
                .getByText(`授权发布 V${version}`, { exact: true })
                .click();
            await deadline(page, /授权截止/, 1800);
            await button(page, `确认授权发布 V${version}`).click();
            await expect(button(page, "记录发布回执")).toBeVisible();
        }
        async function record(
            outcome: "success" | "failed" | "unknown",
            identifier: string,
            reconcile = false,
        ) {
            await page.getByLabel("发布结果").selectOption(outcome);
            const field = page.getByLabel("回执标识");
            if (reconcile) {
                await expect(field).toHaveValue(identifier);
                await expect(field).not.toBeEditable();
            } else await field.fill(identifier);
            const proof = `隔离样本的人工记录 ${identifier} · ${outcome}`;
            await page.getByLabel("核对依据", { exact: true }).fill(proof);
            await button(
                page,
                reconcile ? "确认对账结果" : "记录发布回执",
            ).click();
            await expect(
                delivery(page).getByText(proof, { exact: true }),
            ).toBeVisible();
        }

        await submit(1, "按编号查询回执");
        await verify(1, "pass");
        await review(1);
        await accept(1);
        await expect(facts(page)).toContainText("实际交付 暂无");
        await approve(1);
        await record("success", "样本-1");
        await expect(facts(page)).toContainText("已发布 V1 · A1");
        await button(page, "重开纠错").click();
        await expect(page.getByText(/等待 终验乙 提交候选 V2/)).toBeVisible();
        await submit(2, "查询不到回执时重试");
        await verify(2, "pass");
        await review(2);
        await cosign(2);
        await button(reviewer, "退回修改").click();
        await reviewer.getByLabel("退回理由").fill("只改第二行，不得自动重发");
        await reviewer.getByLabel("仅允许局部修订").check();
        await reviewer.getByLabel("起始行").fill("2");
        await reviewer.getByLabel("结束行").fill("2");
        await button(reviewer, "确认退回 V2").click();
        await expect(
            delivery(reviewer)
                .getByRole("article")
                .getByText("只改第二行，不得自动重发", { exact: true }),
        ).toBeVisible();
        await expect(delivery(reviewer)).toContainText(
            "仅限修订 V2 正文第 2 行",
        );
        await submit(3, "查不到回执时提示人工核对");
        await verify(3, "fail");
        await button(page, "比较 V2 与 V3").click();
        await button(page, "比较验证证据").click();
        const diff = page.getByRole("region", { name: "验证证据差异" });
        await expect(diff.locator("del")).toContainText("V2 · 两项说明齐备");
        await expect(diff.locator("ins")).toContainText("V3 · 缺少超时样例");
        await diff.scrollIntoViewIfNeeded();
        await capture(page, info, "s12-evidence");
        await button(page, "比较 V2 与 V3").click();
        await exception(3, 3600);
        await review(3);
        await accept(3);
        await approve(3);
        await record("failed", "样本-3-失败");
        await expect(delivery(page)).toContainText("V3 · 发布失败");
        await expect(facts(page)).toContainText("实际交付 V1 · A1");
        await expect(button(page, "重开纠错")).toHaveCount(0);
        await button(page, "取消事项").click();
        await button(page, "确认取消事项").click();
        await button(page, "恢复处理").click();
        await expect(delivery(page)).toContainText("原签署轮次已失效");
        await expect(
            page.getByText("授权发布 V3", { exact: true }),
        ).toHaveCount(0);
        await author.goto(url);
        await author.getByText("恢复为新候选 V4", { exact: true }).click();
        await author
            .getByLabel("恢复来源")
            .selectOption({ label: "V3 · 已认可" });
        await button(author, "确认恢复为 V4").click();
        await expect(button(author, "送验 V4")).toBeVisible();
        await expect(delivery(author)).toContainText("从 V3 恢复为新候选");
        await verify(4, "pass");
        await review(4);
        await reviewer.reload();
        await expect(facts(reviewer)).toContainText(
            "最新候选 V4 · A1 · 待验收",
        );
        await expect(facts(reviewer)).toContainText("最近认可 V3 · A1");
        await expect(facts(reviewer)).toContainText("实际交付 V1 · A1");
        await expect(facts(reviewer)).toContainText("已发布 V1 · A1");
        await facts(reviewer).scrollIntoViewIfNeeded();
        await capture(reviewer, info, "s12-versions-mobile");
        await facts(page).scrollIntoViewIfNeeded();
        await capture(page, info, "s12-versions");
        const pending = await readItem();
        expect(pending.acceptedId).toBe(pending.candidates[2].id);
        expect(pending.deliveredId).toBe(pending.candidates[0].id);
        expect(pending.rounds.map((r) => r.status)).toEqual([
            "signed",
            "returned",
            "signed",
            "pending",
        ]);
        expect(pending.rounds[2].evidence[0].exceptionId).toBe(
            pending.exceptions[0].id,
        );
        await author.reload();
        await button(author, "放弃候选 V4").click();
        await button(author, "确认放弃 V4").click();
        await author.getByText("恢复为新候选 V5", { exact: true }).click();
        await author
            .getByLabel("恢复来源")
            .selectOption({ label: "V4 · 已放弃" });
        await button(author, "确认恢复为 V5").click();
        await expect(button(author, "送验 V5")).toBeVisible();
        const restored = await readItem();
        expect(restored.candidates[3].status).toBe("abandoned");
        expect(restored.candidates[4].restoredFrom).toBe(
            pending.candidates[3].id,
        );
        expect(restored.candidates[4].digest).toBe(
            pending.candidates[3].digest,
        );
        expect(restored.candidates[4].id).not.toBe(pending.candidates[3].id);
        expect(
            restored.evidence.some(
                (e) => e.candidateId === restored.candidates[4].id,
            ),
        ).toBe(false);
        await verify(5, "fail");
        await exception(5, 6);
        await review(5);
        await expect(delivery(page)).toContainText("例外已到期，不能签署", {
            timeout: 12000,
        });
        await expect(button(page, "验收通过 V5")).toHaveCount(0);
        await button(page, "退回修改").click();
        await page.getByLabel("退回理由").fill("例外到期，补充超时样例");
        await button(page, "确认退回 V5").click();
        await expect(delivery(page)).toContainText("例外到期，补充超时样例");
        await submit(6, "原操作超时 30 秒后提示核对，不重发");
        await verify(6, "pass");
        await review(6);
        await accept(6);
        await approve(6);
        await record("unknown", "样本-6-待查");
        await expect(facts(page)).toContainText("实际交付 V1 · A1");
        await expect(
            page.getByText("授权发布 V6", { exact: true }),
        ).toHaveCount(0);
        await record("success", "样本-6-待查", true);
        await page.reload();
        await expect(facts(page)).toContainText("实际交付 V6 · A1");
        await expect(facts(page)).toContainText("已发布 V6 · A1");
        const final = await readItem();
        expect(final.status).toBe("done");
        expect(final.publications.map((p) => p.status)).toEqual([
            "success",
            "failed",
            "success",
        ]);
        expect(
            final.publications
                .at(-1)
                ?.receipts.map((r) => [r.outcome, r.reconciled]),
        ).toEqual([
            ["unknown", false],
            ["success", true],
        ]);
        expect(final.deliveredId).toBe(final.candidates[5].id);

        const historical = "candidate-" + final.candidates[2].id;
        await reviewer.goto(url + "#" + historical);
        const article = reviewer.locator("#" + historical);
        await expect(article).toBeFocused();
        await expect(article).toBeVisible();
        await expect(article).toContainText("AC1 证据 1（带例外验收）");
        await expect(
            reviewer.getByText("隔离样本的人工记录 样本-3-失败 · failed", {
                exact: true,
            }),
        ).toBeVisible();
        await reviewer.goto(url);

        await button(page, "重开纠错").click();
        await expect(page.getByText(/等待 终验乙 提交候选 V7/)).toBeVisible();
        await submit(7, "核对超时回执，不要重复操作");
        await verify(7, "fail");
        await exception(7, 15);
        await review(7);
        await accept(7);
        await approve(7);
        await expect(button(page, "确认对账结果")).toBeVisible({
            timeout: 20000,
        });
        await expect(
            page.getByLabel("发布结果").locator('option[value="unknown"]'),
        ).toHaveCount(0);
        await page.getByLabel("发布结果").selectOption("success");
        await page.getByLabel("回执标识").fill("样本-7-补录");
        await page
            .getByLabel("核对依据", { exact: true })
            .fill("签署依据到期后收到外部成功回执");
        await button(page, "确认对账结果").click();
        await expect(delivery(page)).toContainText(
            "本轮已记录成功回执，不可重复发布",
        );
        await expect(facts(page)).toContainText("实际交付 V6 · A1");
        await expect(
            page.getByText("授权发布 V7", { exact: true }),
        ).toHaveCount(0);
        await button(page, "移交负责人").click();
        const handoff = page.getByRole("dialog", { name: "移交事项负责人" });
        const frozen = "已认可 V7 · 实际交付 V6 · 已发布 V6";
        await expect(handoff).toContainText(frozen);
        await handoff.getByLabel("接手人").selectOption({ label: "终验丙" });
        await handoff.getByLabel("已做工作").fill("核对了历史回执");
        await handoff.getByLabel("下一步").fill("重新验证后再签署");
        await button(page, "确认交接").click();
        await expect(handoff).toHaveCount(0);
        await expect(
            page.getByRole("region", { name: "事项交接" }),
        ).toContainText(frozen);
    } finally {
        await Promise.all([author.close(), reviewer.close()]);
        await report(info);
    }
});
