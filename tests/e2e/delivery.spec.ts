import { expect, test as base, type Page, type Route } from "@playwright/test";
import {
    itemCommand,
    itemDetail,
    type ItemDetail,
} from "../../shared/items.ts";
import {
    cases,
    firstDraft,
    reason,
    rule,
    secondDraft,
} from "../support/delivery.ts";
import { capture, createTeam, inviteMember, ownerLogin } from "./session.ts";

import { localTraffic } from "../support/traffic.ts";

type Actors = { owner: Page; executor: Page; outsider: Page };
const test = base.extend<{ actors: Actors }>({
    actors: async ({ page, browser, baseURL }, use, info) => {
        const origin = new URL(baseURL!).origin;
        const executor = await browser.newPage();
        const outsider = await browser.newPage();
        for (const actor of [page, executor, outsider])
            actor.setDefaultTimeout(15000);
        const report = await localTraffic(origin, page, executor, outsider);
        try {
            await use({ owner: page, executor, outsider });
        } finally {
            await Promise.all([executor.close(), outsider.close()]);
            await report(info);
        }
    },
});
test.setTimeout(120_000);

const answer = "先查保存回执，再决定是否重试。";
const followUp = "补充：保存回执不明确时保留本地编辑。";
const decision = "先核对原操作";
const receipt = "见候选首句，禁止直接重试";
const failure = "没有说明本地新增编辑";
const failedDraft = "先核对原操作。撤权后不得重试或展示正文。";
const button = (page: Page, name: string) =>
    page.getByRole("button", { name, exact: true });
const field = (page: Page, name: string) =>
    page.getByLabel(name, { exact: true });
const choice = (page: Page, name: string) =>
    page.getByRole("combobox", { name, exact: true });
const itemPath = (page: Page) => "/api/v1" + new URL(page.url()).pathname;

async function readItem(owner: Page) {
    const response = await owner.request.get(itemPath(owner));
    expect(response.status()).toBe(200);
    return itemDetail.parse(await response.json());
}

// Observe the actual form POST, including rejected attempts that never change the item.
async function command(page: Page, label: string) {
    const path = itemPath(page) + "/commands";
    const [response] = await Promise.all([
        page.waitForResponse(
            (r) =>
                r.request().method() === "POST" &&
                new URL(r.url()).pathname === path,
        ),
        button(page, label).click(),
    ]);
    await expect(page.locator('form[aria-busy="true"]')).toHaveCount(0);
    return response;
}

async function prepare(actors: Actors, group: string, draft?: string) {
    const { owner, executor, outsider } = actors;
    const handle = group + "乙";
    const title = group + " · 核对超时规则";
    await ownerLogin(owner);
    await createTeam(owner, group + "组", "保存处理规范");
    await inviteMember(owner, executor, handle);
    await inviteMember(owner, outsider, group + "丙", true);
    await owner.reload();
    await owner.getByRole("link", { name: "写文档" }).click();
    await owner.getByLabel("文档标题").fill("保存异常处理");
    const body = owner.getByLabel("文档正文");
    await body.click();
    await owner.keyboard.insertText(rule);
    await button(owner, "保存文档").click();
    await expect(
        owner.getByText("修订 1 · 已保存", { exact: true }),
    ).toBeVisible();
    await body.click();
    await owner.keyboard.press("Control+Home");
    await owner.keyboard.press("Shift+End");
    await button(owner, "选区提问").click();
    const question = owner.getByRole("dialog", { name: "从选区创建事项" });
    await expect(question.locator("blockquote")).toHaveText(rule);
    await question.getByLabel("指定答复人").selectOption({ label: handle });
    await question.getByLabel("事项标题").fill(title);
    await button(owner, "创建并提问").click();
    await expect(owner.getByRole("heading", { name: title })).toBeVisible();
    const itemUrl = owner.url();
    const original = owner.getByRole("link", { name: /查看原文 · 修订 1/ });
    await original.click();
    await expect(body).toHaveAttribute("contenteditable", "false");
    await expect(body).toHaveText(rule);
    const revisionUrl = owner.url();
    await owner.getByRole("link", { name: "返回事项" }).click();
    await expect(original).toBeVisible();

    await executor.goto(itemUrl);
    await field(executor, "答复内容").fill(answer);
    await button(executor, "提交答复").click();
    await expect(executor.getByText(answer)).toBeVisible();
    const answered = await readItem(owner);
    expect(answered.source).toMatchObject({
        revision: 1,
        quote: rule,
        start: 0,
        end: rule.length,
    });
    const discussion = answered.questions[0];
    expect(discussion).toMatchObject({
        body: rule,
        blocking: true,
        answers: [{ body: answer, authorId: discussion.respondentId }],
        decisions: [],
    });
    await owner.reload();
    await expect(owner.getByText(answer)).toBeVisible();
    await field(owner, "正式决定").fill(decision);
    await button(owner, "确认决定").click();
    await expect(
        owner.getByText(decision, { exact: true }).first(),
    ).toBeVisible();
    await button(owner, "起草约定").click();
    await choice(owner, "执行人").selectOption({ label: handle });
    await choice(owner, "验收人").selectOption({ label: "甲" });
    await field(owner, "包含范围").fill("只交处理规范");
    await field(owner, "不包含").fill("不改代码");
    await field(owner, "保持不变").fill("不允许重复创建");
    for (const [index, text] of cases.entries()) {
        if (index) await button(owner, "添加条件").click();
        await field(owner, `AC${index + 1}`).fill(text);
    }
    await button(owner, "保存草案").click();
    await button(owner, "提交确认 A1").click();
    await button(owner, "固定约定 A1").click();
    const assigned = await command(owner, "指派给 " + handle);
    expect(assigned.ok()).toBe(true);
    const item = await readItem(owner);
    const executorId = discussion.respondentId;
    expect(item.assigneeId).toBe(executorId);
    expect(item.questions[0].decisions).toMatchObject([
        { authorId: item.ownerId, body: decision },
    ]);
    expect(item.agreements).toMatchObject([
        {
            id: item.agreementId,
            version: 1,
            status: "active",
            acceptorId: item.ownerId,
            snapshot: {
                sourceRevision: 1,
                decisionIds: [item.questions[0].decisions[0].id],
                assigneeId: executorId,
            },
            conditions: cases.map((body) => ({ body, required: true })),
        },
    ]);
    await executor.reload();
    await executor.getByText("补充答复", { exact: true }).click();
    await field(executor, "答复内容").fill(followUp);
    await button(executor, "提交答复").click();
    await expect(executor.getByText(followUp)).toBeVisible();
    const updated = await readItem(owner);
    expect(updated.questions[0].decisions).toEqual(item.questions[0].decisions);
    expect(updated.agreementId).toBe(item.agreementId);
    if (draft) await submit(executor, 1, draft);
    return { itemUrl, revisionUrl };
}

async function submit(page: Page, version: number, text: string) {
    await field(page, "候选正文").fill(text);
    await field(page, "改动位置 1").fill("首句写明先核对原操作");
    await field(page, "落地证据 1").fill(receipt);
    await button(page, `提交候选 V${version}`).click();
    await expect(button(page, `送验 V${version}`)).toBeVisible();
}

function proof(version: number, ac: number) {
    return `V${version} 已核对：${cases[ac - 1]}`;
}
async function verify(
    page: Page,
    version: number,
    ac: number,
    verdict = "pass",
) {
    await choice(page, `AC${ac} 结果`).selectOption(verdict);
    const evidence = verdict === "pass" ? proof(version, ac) : failure;
    await field(page, `AC${ac} 证据`).fill(evidence);
    const result = await command(page, `记录 AC${ac}`);
    expect(result.ok()).toBe(true);
    await expect(page.getByText(evidence).first()).toBeVisible();
}

async function denyPrivateLinks(
    outsider: Page,
    links: { itemUrl: string; revisionUrl: string },
) {
    for (const url of [links.itemUrl, links.revisionUrl]) {
        await outsider.goto(url);
        await expect(
            outsider.getByText("内容不存在，或当前账号无权查看。"),
        ).toBeVisible();
        await expect(outsider.getByLabel("文档正文")).toHaveCount(0);
        for (const secret of [
            rule,
            answer,
            followUp,
            decision,
            reason,
            receipt,
        ]) {
            await expect(outsider.locator("body")).not.toContainText(secret);
        }
    }
}

test("S02: missing and failed AC2 each reject review without a return", async ({
    actors,
}, info) => {
    const { owner, executor, outsider } = actors;
    const links = await prepare(actors, "缺项核对", failedDraft);
    await verify(executor, 1, 1);
    await verify(executor, 1, 3);
    await owner.reload();
    await choice(owner, "AC2 结果").selectOption("pass");
    await field(owner, "AC2 证据").fill("待与乙的核对结果比较");
    for (const missing of [true, false]) {
        if (!missing) await verify(executor, 1, 2, "fail");
        const before = await readItem(owner);
        const ac2 = before.agreements[0].conditions[1];
        expect(
            before.evidence.filter((e) => e.conditionId === ac2.id),
        ).toMatchObject(missing ? [] : [{ verdict: "fail", body: failure }]);
        const rejected = await command(executor, "送验 V1");
        expect(
            itemCommand.parse(rejected.request().postDataJSON()),
        ).toMatchObject({
            type: "requestReview",
            candidateId: before.candidateId,
        });
        expect(rejected.status()).toBe(422);
        expect(await rejected.json()).toMatchObject({
            error: { code: "INVALID_TRANSITION" },
        });
        const alert = executor.getByText("请逐条核对，必需条件都通过后再送验");
        await expect(alert).toBeVisible();
        await alert.scrollIntoViewIfNeeded();
        const after = await readItem(owner);
        expect(after).toEqual(before);
        expect(after).toMatchObject({
            status: "working",
            roundId: null,
            rounds: [],
            acceptedId: null,
            deliveredId: null,
            candidates: [
                { version: 1, status: "submitted", body: failedDraft },
            ],
        });
    }
    await capture(executor, info, "delivery-rejected");
    expect((await command(owner, "记录 AC2")).status()).toBe(409);
    await expect(field(owner, "AC2 证据")).toHaveValue("待与乙的核对结果比较");
    const changes = owner.locator(".conflict ins");
    await expect(changes.filter({ hasText: failure })).toContainText(
        "AC2 证据 1 · 未通过",
    );
    await expect(owner.locator(".conflict")).toContainText("候选 V1 · 约定 A1");
    await denyPrivateLinks(outsider, links);
});

test("S02: source-only conflicts retain local edits and let the assignee retire the candidate", async ({
    actors,
}) => {
    const { owner, executor } = actors;
    await prepare(actors, "复核原文");
    await expect(button(executor, "取消事项")).toHaveCount(0);
    expect((await command(executor, "开始处理")).ok()).toBe(true);
    await expect(executor.getByText("进行中", { exact: true })).toBeVisible();
    await submit(executor, 1, firstDraft);
    const before = await readItem(owner);
    const original = executor.getByRole("link", { name: /查看原文 · 修订 1/ });
    // Successful answer and candidate forms must no longer block navigation.
    await original.press("Enter");
    await executor.getByRole("link", { name: "返回事项" }).click();
    await executor.getByText("提交新版本 V2", { exact: true }).click();
    await field(executor, "候选正文").fill(secondDraft);
    await field(executor, "落地证据 1").fill(receipt);
    await button(executor, "放弃候选 V1").click();
    const keepDraft = executor.waitForEvent("dialog").then(async (dialog) => {
        const text = dialog.message();
        await dialog.dismiss();
        return text;
    });
    await button(executor, "确认放弃 V1").click();
    expect(await keepDraft).toContain("未提交");
    await executor.keyboard.press("Escape");
    await expect(field(executor, "候选正文")).toHaveValue(secondDraft);
    const dismiss = executor.waitForEvent("dialog").then(async (dialog) => {
        const text = dialog.message();
        await dialog.dismiss();
        return text;
    });
    await original.press("Enter");
    expect(await dismiss).toContain("未提交");
    await expect(field(executor, "候选正文")).toHaveValue(secondDraft);

    await owner.getByRole("link", { name: /查看原文 · 修订 1/ }).click();
    await owner.getByRole("link", { name: "打开最新正文" }).click();
    await owner.getByLabel("文档标题").fill("保存异常处理修订版");
    await button(owner, "保存文档").click();
    await expect(
        owner.getByText("修订 2 · 已保存", { exact: true }),
    ).toBeVisible();
    expect((await readItem(executor)).revision).toBe(before.revision);
    await button(executor, "检查更新").click();
    await expect(executor.locator(".conflict")).toContainText(
        "最新定位 · 修订 2",
    );
    await expect(field(executor, "候选正文")).toHaveValue(secondDraft);
    await expect(field(executor, "落地证据 1")).toHaveValue(receipt);
    await button(executor, "查看最新事项").click();
    await expect(field(executor, "候选正文")).toHaveCount(0);
    await expect(button(executor, "送验 V1")).toHaveCount(0);
    await button(executor, "放弃候选 V1").click();
    expect((await command(executor, "确认放弃 V1")).ok()).toBe(true);
    await expect(
        executor.getByRole("heading", { name: /候选 V1 · 约定 A1 · 已放弃/ }),
    ).toBeVisible();
    await original.click();
    await executor.getByRole("link", { name: "返回事项" }).click();
    await expect(original).toBeFocused();

    await executor.goto("/spaces/" + before.workspaceId);
    const item = executor.getByRole("link", {
        name: /复核原文 · 核对超时规则/,
    });
    const doc = executor.getByRole("link", { name: /保存异常处理修订版/ });
    await expect(item).toBeVisible();
    await expect(doc).toBeVisible();
    await owner
        .getByRole("link", { name: "空间设置", exact: true })
        .first()
        .click();
    const grant = owner.getByRole("checkbox", { name: "复核原文乙" });
    await grant.click();
    await expect(grant).not.toBeChecked();
    let hold!: (route: Route) => void;
    const pendingList = new Promise<Route>((resolve) => {
        hold = resolve;
    });
    await executor.route(
        "/api/v1/workspaces/" + before.workspaceId + "/documents",
        hold,
        { times: 1 },
    );
    await executor.evaluate('window.dispatchEvent(new Event("focus"))');
    const held = await pendingList;
    try {
        await expect(item).toHaveCount(0);
        await expect(doc).toHaveCount(0);
    } finally {
        await held.continue();
    }
});

test("S02: a return conflict preserves its draft; compare a receipt-only revision by decision", async ({
    actors,
}) => {
    const { owner, executor } = actors;
    await prepare(actors, "复核回执", firstDraft);
    await sendForReview(actors, 1);
    const explanation = "改动位置没有注明对应段落。";
    await button(owner, "退回修改").click();
    await field(owner, "退回理由").fill(explanation);
    await executor.getByText("补充答复", { exact: true }).click();
    await field(executor, "答复内容").fill("统一使用段落号定位");
    expect((await command(executor, "提交答复")).ok()).toBe(true);
    expect((await command(owner, "确认退回 V1")).status()).toBe(409);
    await expect(owner.locator(".conflict")).toContainText(
        "统一使用段落号定位",
    );
    await button(owner, "查看最新事项").click({ trial: true });
    await button(owner, "收起退回理由").click();
    await button(owner, "退回修改").click();
    await expect(field(owner, "退回理由")).toHaveValue(explanation);
    // Switching to the new basis is an explicit discard, not a retry.
    await button(owner, "查看最新事项").click();
    await button(owner, "退回修改").click();
    await field(owner, "退回理由").fill(explanation);
    expect((await command(owner, "确认退回 V1")).ok()).toBe(true);
    await executor.reload();
    const corrected = "第 1 段第 1 句";
    const evidence = "第 1 段要求先核对原操作，再处理重试";
    await field(executor, "候选正文").fill(firstDraft);
    await field(executor, "改动位置 1").fill(corrected);
    await field(executor, "落地证据 1").fill(evidence);
    expect((await command(executor, "提交候选 V2")).ok()).toBe(true);
    await owner.reload();
    await button(owner, "比较 V1 与 V2").click();
    const changed = owner.getByRole("region", { name: "落地回执差异" });
    await expect(changed).toContainText(decision);
    await expect(changed.locator("del")).toContainText("首句写明先核对原操作");
    await expect(changed.locator("del")).toContainText(receipt);
    await expect(changed.locator("ins")).toContainText(corrected);
    await expect(changed.locator("ins")).toContainText(evidence);

    // Editing an agreement and an extra question must not assign either one
    // to the remaining member when the chosen executor leaves the project.
    await button(owner, "重拟约定").click();
    await owner.getByText("追加问题", { exact: true }).click();
    const respondent = choice(owner, "指定答复人");
    await respondent.selectOption({ label: "复核回执乙" });
    const assignee = choice(owner, "执行人");
    const previous = (await readItem(owner)).assigneeId!;
    await expect(assignee).toHaveValue(previous);
    await expect(respondent).toHaveValue(previous);
    const settings = await owner.context().newPage();
    await settings.goto(owner.url());
    await settings
        .getByRole("link", { name: "空间设置", exact: true })
        .first()
        .click();
    const access = settings.getByRole("checkbox", { name: "复核回执乙" });
    await access.click();
    await expect(access).not.toBeChecked();
    await settings.close();
    await owner.evaluate('window.dispatchEvent(new Event("focus"))');
    await expect(assignee).toHaveValue("");
    await expect(respondent).toHaveValue("");
    await expect(choice(owner, "验收人")).toHaveValue(
        (await readItem(owner)).ownerId,
    );
});

async function sendForReview({ owner, executor }: Actors, version: number) {
    for (const ac of [1, 2, 3]) await verify(executor, version, ac);
    await button(executor, `送验 V${version}`).click();
    await expect(
        executor.getByText("待验收", { exact: true }).first(),
    ).toBeVisible();
    await expect(button(executor, `验收通过 V${version}`)).toHaveCount(0);
    await expect(button(executor, "退回修改")).toHaveCount(0);
    await owner.reload();
    await expect(button(owner, `验收通过 V${version}`)).toBeVisible();
    const item = await readItem(owner);
    const round = item.rounds[version - 1];
    expect(round).toMatchObject({
        status: "pending",
        candidateId: item.candidateId,
        roundId: item.roundId,
        agreementId: item.agreementId,
        signatures: [],
    });
    expect(round.evidence).toHaveLength(3);
    for (const [i, condition] of item.agreements[0].conditions.entries()) {
        const entry = round.evidence.find(
            (e) => e.conditionId === condition.id,
        );
        expect(item.evidence.find((e) => e.id === entry?.id)).toMatchObject({
            candidateId: item.candidateId,
            authorId: item.assigneeId,
            conditionId: condition.id,
            conditionRevision: condition.revision,
            verdict: "pass",
            body: proof(version, i + 1),
        });
    }
    return item;
}

function assertSigned(item: ItemDetail, first: ItemDetail, second: ItemDetail) {
    expect(item).toMatchObject({
        status: "done",
        acceptedId: second.candidateId,
        deliveredId: second.candidateId,
        publishedId: null,
        candidates: [
            { id: first.candidateId, body: firstDraft, status: "returned" },
            {
                id: second.candidateId,
                body: secondDraft,
                parentId: first.candidateId,
                status: "accepted",
            },
        ],
        rounds: [
            {
                ...first.rounds[0],
                status: "returned",
                signatures: [
                    { signerId: item.ownerId, verdict: "returned", reason },
                ],
            },
            {
                ...second.rounds[1],
                status: "signed",
                signatures: [{ signerId: item.ownerId, verdict: "accepted" }],
            },
        ],
    });
    expect(item.evidence).toEqual(second.evidence);
    expect(item.evidence.slice(0, 3)).toEqual(first.evidence);
    expect(
        item.history.filter((h) => h.command === "item.accept"),
    ).toMatchObject([{ actorId: item.ownerId }]);
}

test("S02: return a passing V1, reject stale signoff and deliver only rechecked V2", async ({
    actors,
}, info) => {
    const { owner, executor, outsider } = actors;
    const links = await prepare(actors, "双轮验收", firstDraft);
    const first = await sendForReview(actors, 1);
    for (const text of [rule, followUp, decision, receipt, firstDraft]) {
        await expect(owner.getByText(text).first()).toBeVisible();
    }
    await button(owner, "退回修改").scrollIntoViewIfNeeded();
    await capture(owner, info, "delivery-review");
    const stale = await owner.context().newPage();
    await stale.goto(links.itemUrl);
    await expect(button(stale, "验收通过 V1")).toBeVisible();
    await button(owner, "退回修改").click();
    await field(owner, "退回理由").fill(reason);
    const returned = await command(owner, "确认退回 V1");
    expect(returned.ok()).toBe(true);
    await executor.reload();
    await expect(executor.getByText(reason).first()).toBeVisible();
    await submit(executor, 2, secondDraft);
    const second = await sendForReview(actors, 2);
    const rejected = await command(stale, "验收通过 V1");
    expect(itemCommand.parse(rejected.request().postDataJSON())).toMatchObject({
        type: "accept",
        revision: first.revision,
        baseline: { candidateId: first.candidateId, roundId: first.roundId },
    });
    expect(rejected.status()).toBe(409);
    expect(await rejected.json()).toMatchObject({
        error: { code: "SIGNATURE_STALE" },
    });
    await expect(stale.locator(".conflict")).toContainText(
        "第 2 轮验收 · V2 · 待签署",
    );
    await button(stale, "查看最新事项").click();
    await expect(button(stale, "验收通过 V2")).toBeVisible();
    await stale.close();
    expect(await readItem(owner)).toEqual(second);

    await owner.getByText("比较 V1 与 V2", { exact: true }).click();
    await expect(owner.locator("del")).toHaveText(firstDraft);
    await expect(owner.locator("ins")).toHaveText(secondDraft);
    await owner.locator("ins").scrollIntoViewIfNeeded();
    await capture(owner, info, "delivery-diff");
    await owner.reload();
    for (const ac of [1, 2, 3]) {
        await expect(owner.getByText(proof(2, ac)).first()).toBeVisible();
    }
    await button(owner, "验收通过 V2").click();
    const signed = owner.getByText("已签署并交付 V2");
    await expect(signed).toBeVisible();
    await owner.reload();
    await expect(signed).toBeVisible();
    await signed.scrollIntoViewIfNeeded();
    await capture(owner, info, "delivery-signed");
    assertSigned(await readItem(owner), first, second);
    await owner.getByText("查看历史版本", { exact: true }).click();
    for (const text of [firstDraft, reason, proof(1, 2)]) {
        await expect(owner.getByText(text).first()).toBeVisible();
    }
    await executor.setViewportSize({ width: 390, height: 844 });
    await executor.reload();
    await executor.getByText("已签署并交付 V2").scrollIntoViewIfNeeded();
    await capture(executor, info, "mobile-delivery");
    await denyPrivateLinks(outsider, links);
});
