import { expect, test, type Page } from "@playwright/test";
import { session } from "../../shared/identity.ts";
import { documentDetail } from "../../shared/documents.ts";
import { itemDetail, receipt } from "../../shared/items.ts";
import { boundHeaders } from "../support/bound.ts";
import { ownerLogin } from "./session.ts";

async function holdReport(page: Page, item: string) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route(
        "**" + item + "/condition-review",
        async (route) => {
            await gate;
            await route.continue();
        },
        { times: 1 },
    );
    return release;
}
async function workspace(page: Page) {
    await ownerLogin(page);
    await expect(page.getByRole("heading", { name: "工作台" })).toBeVisible();
    const origin = new URL(page.url()).origin;
    const headers = await boundHeaders(page, origin);
    const identity = session.parse(
        await (await page.request.get("/api/v1/session")).json(),
    );
    const scope = {
        workspaceId: identity.workspaces.find((w) => w.personal)!.id,
        projectId: null,
    };
    async function write(path: string, data: object) {
        const response = await page.request.post("/api/v1" + path, {
            headers,
            data: { operationId: crypto.randomUUID(), ...data },
        });
        expect(response.ok()).toBe(true);
        return receipt.parse(await response.json());
    }
    return { scope, userId: identity.user!.id, write };
}

test("M6-02b | 依赖变更后不替换已填写表单的核验版本", async ({ page }) => {
    const { write, scope, userId } = await workspace(page);
    const item =
        "/items/" + (await write("/items", { ...scope, title: "交付核验" })).id;
    const child =
        "/items/" + (await write("/items", { ...scope, title: "上游原稿" })).id;
    const read = async (path: string) =>
        itemDetail.parse(
            await (await page.request.get("/api/v1" + path)).json(),
        );
    async function command(path: string, type: string, data: object = {}) {
        return write(path + "/commands", {
            ...data,
            type,
            revision: (await read(path)).revision,
        });
    }
    async function deliver(body: string) {
        await command(child, "submit", { body });
        const { rounds } = await read(child);
        const { roundId, candidateId, agreementId, evidence } = rounds.at(-1)!;
        await command(child, "accept", {
            baseline: { roundId, candidateId, agreementId, evidence },
        });
    }
    await deliver("初版");
    await command(item, "expand");
    await write(item + "/edges", {
        revision: (await read(item)).revision,
        targetId: (await read(child)).id,
        relation: "child",
        required: true,
    });
    await command(item, "propose", {
        sourceRevision: null,
        assigneeId: userId,
        acceptorId: userId,
        scope: "",
        exclusions: "",
        preserve: "",
        conditions: [
            { body: "对照上游", required: true },
            { body: "核对附注", required: true },
        ],
    });
    const agreementId = (await read(item)).agreements[0].id;
    await command(item, "requestConfirmation", { agreementId });
    await command(item, "activate", { agreementId });
    await command(item, "assign", { assigneeId: userId });
    await command(item, "submit", {
        agreementId,
        body: "执行结果",
        implementations: [],
    });
    await page.goto(item);
    await expect(page.getByText("AC1 核验依据：上游原稿 · V1")).toBeVisible();
    const result = (label: string) =>
        page.getByRole("combobox", { name: label + " 结果", exact: true });
    const proof = page.getByLabel("AC1 证据", { exact: true });
    const sibling = page.getByLabel("AC2 证据", { exact: true });
    await sibling.fill("初版附注待核验");
    await proof.fill("按第一版核对");
    await result("AC1").selectOption("pass");
    await command(child, "reopen");
    await deliver("二版");
    await page.getByRole("button", { name: "记录 AC1", exact: true }).click();
    await expect(page.getByText("AC1 核验依据：上游原稿 · V2")).toBeVisible();
    await expect(proof).toHaveValue("按第一版核对");
    expect((await read(item)).evidence).toEqual([]);
    await proof.fill("重新核对第二版");
    await page
        .getByRole("button", { name: "已按最新依赖重新核验 AC1" })
        .click();
    await page.getByRole("button", { name: "记录 AC1", exact: true }).click();
    await expect(
        page.getByText("重新核对第二版", { exact: true }),
    ).toBeVisible();
    await expect(sibling).toHaveValue("初版附注待核验");
    await page
        .getByRole("button", { name: "已按最新依赖重新核验 AC2" })
        .click();
    await sibling.fill("第二版附注已核验");
    await result("AC2").selectOption("pass");
    await page.getByRole("button", { name: "记录 AC2", exact: true }).click();
    await expect(
        page.getByText("第二版附注已核验", { exact: true }),
    ).toBeVisible();
    await expect(
        page.locator('.delivery-check [data-verdict="pass"]'),
    ).toHaveCount(2);
    // Hold only the pending round's read until the child is replaced. No
    // client-side reload may reset the delivery component during recheck.
    const release = await holdReport(page, item);
    try {
        await page
            .getByRole("button", { name: "送验 V1", exact: true })
            .click();
        await expect(
            page.getByRole("button", { name: "验收通过 V1", exact: true }),
        ).toBeVisible();
        await command(child, "reopen");
        await deliver("三版");
    } finally {
        release();
    }
    await expect(
        page.locator('.delivery-check [data-verdict="review"]'),
    ).toHaveText(["依赖已更新，须重验", "依赖已更新，须重验"]);
    await page.getByText("条件依赖与增量复审", { exact: true }).click();
    await page.getByRole("button", { name: "结束旧轮次并开始复审" }).click();
    await expect(
        page.getByRole("button", { name: "已按最新依赖重新核验 AC1" }),
    ).toBeVisible();
    const first = page
        .locator(".delivery-check")
        .filter({ hasText: "对照上游" });
    const second = page
        .locator(".delivery-check")
        .filter({ hasText: "核对附注" });
    await expect(first.locator("[data-verdict]")).toHaveText(
        "依赖已更新，须重验",
    );
    await expect(first.locator("[data-verdict]")).not.toHaveAttribute(
        "data-verdict",
        "pass",
    );
    await expect(first).toContainText("历史证据 1 · 通过");
    await expect(second.locator("[data-verdict]")).toHaveText(
        "依赖已更新，须重验",
    );
    await sibling.fill("三版附注仍在核验");
    await proof.fill("第三版逐项重验");
    await result("AC1").selectOption("pass");
    await expect(
        page.getByRole("button", { name: "记录 AC1", exact: true }),
    ).toBeDisabled();
    await page
        .getByRole("button", { name: "已按最新依赖重新核验 AC1" })
        .click();
    await page.getByRole("button", { name: "记录 AC1", exact: true }).click();
    await expect(first.locator("[data-verdict]")).toHaveText("通过");
    await expect(second.locator("[data-verdict]")).toHaveText(
        "依赖已更新，须重验",
    );
    await expect(sibling).toHaveValue("三版附注仍在核验");
    await expect(
        page.getByRole("button", { name: "已按最新依赖重新核验 AC2" }),
    ).toBeVisible();
});

test("M6-02b | 记录相邻条件期间保留质量例外草稿，复审依据刷新前禁止批准", async ({
    page,
}) => {
    const { write, scope, userId } = await workspace(page);
    const item =
        "/items/" +
        (await write("/items", { ...scope, title: "质量例外草稿" })).id;
    const read = async () =>
        itemDetail.parse(
            await (await page.request.get("/api/v1" + item)).json(),
        );
    async function command(type: string, data: object = {}) {
        return write(item + "/commands", {
            ...data,
            type,
            revision: (await read()).revision,
        });
    }
    await command("expand");
    await command("propose", {
        sourceRevision: null,
        assigneeId: userId,
        acceptorId: userId,
        scope: "",
        exclusions: "",
        preserve: "",
        conditions: [
            {
                body: "交付质量",
                category: "quality",
                riskOwnerId: userId,
                required: true,
            },
            { body: "对照范围", required: true },
        ],
    });
    const { id: agreementId, conditions } = (await read()).agreements[0];
    await command("requestConfirmation", { agreementId });
    await command("activate", { agreementId });
    await command("assign", { assigneeId: userId });
    await command("submit", {
        agreementId,
        body: "候选正文",
        implementations: [],
    });
    await command("verify", {
        candidateId: (await read()).candidateId,
        conditionId: conditions[0].id,
        conditionRevision: conditions[0].revision,
        body: "少一条样例",
        verdict: "fail",
    });
    await page.goto(item);
    await page.getByText("批准 AC1 限时例外", { exact: true }).click();
    const reason = page.getByLabel("例外原因");
    const follow = page.getByLabel("后续处理");
    await reason.fill("先评审剩余部分");
    await follow.fill("补齐缺少的样例");
    const approve = page.getByRole("button", { name: "确认例外 V1 · AC1" });
    await expect(approve).toBeEnabled();
    await page
        .getByRole("combobox", { name: "AC2 结果", exact: true })
        .selectOption("pass");
    await page.getByLabel("AC2 证据", { exact: true }).fill("范围一致");
    const release = await holdReport(page, item);
    try {
        await page
            .getByRole("button", { name: "记录 AC2", exact: true })
            .click();
        await expect(page.getByText("范围一致", { exact: true })).toBeVisible();
        await expect(approve).toBeDisabled();
        await expect(reason).toHaveValue("先评审剩余部分");
        await expect(follow).toHaveValue("补齐缺少的样例");
    } finally {
        release();
    }
    await expect(approve).toBeEnabled();
    await expect(reason).toHaveValue("先评审剩余部分");
    await expect(follow).toHaveValue("补齐缺少的样例");
});

test("M6-02b | 重拟约定的草案及待确认阶段，旧候选只读而非无限加载", async ({
    page,
}) => {
    const { scope, write, userId } = await workspace(page);
    const item =
        "/items/" +
        (await write("/items", { ...scope, title: "旧候选回看" })).id;
    const read = async () =>
        itemDetail.parse(
            await (await page.request.get("/api/v1" + item)).json(),
        );
    async function command(type: string, data: object = {}) {
        await write(item + "/commands", {
            type,
            ...data,
            revision: (await read()).revision,
        });
    }
    await command("expand");
    await command("propose", {
        sourceRevision: null,
        assigneeId: userId,
        acceptorId: userId,
        scope: "",
        exclusions: "",
        preserve: "",
        conditions: [{ body: "确认原范围", required: true }],
    });
    const { id: agreementId, conditions } = (await read()).agreements[0];
    await command("requestConfirmation", { agreementId });
    await command("activate", { agreementId });
    await command("assign", { assigneeId: userId });
    await command("submit", {
        agreementId,
        body: "原候选",
        implementations: [],
    });
    await command("verify", {
        candidateId: (await read()).candidateId,
        conditionId: conditions[0].id,
        conditionRevision: conditions[0].revision,
        verdict: "pass",
        body: "原范围的证据",
    });
    await page.goto(item);
    const status = page.locator(".delivery-check [data-verdict]");
    await expect(status).toHaveText("通过");
    const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
    await button("重拟约定").click();
    await page.getByLabel("AC1", { exact: true }).fill("确认新范围");
    await button("保存草案").click();
    for (const action of ["提交确认 A2", "固定约定 A2"]) {
        await expect(button(action)).toBeVisible();
        await expect(
            page.getByText("新约定待固定，旧候选证据仅供回看。", {
                exact: true,
            }),
        ).toBeVisible();
        await expect(status).toHaveText("仅供回看");
        await expect(page.locator(".delivery-check")).toContainText(
            "历史证据 1 · 通过",
        );
        await expect(
            page.getByText("正在读取核验依据…", { exact: true }),
        ).toHaveCount(0);
        await expect(button("记录 AC1")).toHaveCount(0);
        if (action === "提交确认 A2") {
            await button(action).click();
            await expect(button("固定约定 A2")).toBeVisible();
            await page.reload();
        }
    }
});

test("M6-02b | 一条冲突不因处理下一条而消失", async ({ page }) => {
    const { write, scope } = await workspace(page);
    const blockId = crypto.randomUUID();
    const title = "逐条处理冲突";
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
    const { id } = await write("/documents", {
        ...scope,
        title,
        body: body("核对原稿"),
    });
    const path = "/documents/" + id;
    const { revision, digest } = documentDetail.parse(
        await (await page.request.get("/api/v1" + path)).json(),
    );
    for (const [start, quote, replacement] of [
        [0, "核对", "检查"],
        [2, "原稿", "版本"],
    ] as const) {
        await write(path + "/suggestions", {
            source: {
                documentId: id,
                blockId,
                revision,
                start,
                end: start + quote.length,
                quote,
            },
            digest,
            replacement,
        });
    }
    await write(path, {
        title,
        base: { revision, digest },
        body: body("核对新稿"),
    });
    await page.goto(path);
    await page.getByText("修订建议", { exact: true }).click();
    const row = (quote: string) =>
        page
            .locator(".suggestion-panel section")
            .filter({ has: page.locator("del", { hasText: quote }) });
    const conflict = row("原稿");
    await conflict.getByRole("button", { name: "采纳建议" }).click();
    await expect(conflict.getByRole("alert")).toContainText("选区已变化");
    await row("核对").getByRole("button", { name: "拒绝建议" }).click();
    await expect(row("核对")).toHaveCount(0);
    await expect(conflict.getByRole("alert")).toContainText("选区已变化");
    await expect(
        conflict.getByRole("button", { name: "采纳建议" }),
    ).toBeDisabled();
    await expect(
        conflict.getByRole("button", { name: "拒绝建议" }),
    ).toBeEnabled();
});
