import { test, expect } from "@playwright/test";
import { session } from "../../shared/identity.ts";
import { receipt } from "../../shared/items.ts";
import { documentDetail } from "../../shared/documents.ts";
import { templateVersion } from "../../shared/knowledge.ts";
import { boundHeaders } from "../support/bound.ts";
import { localTraffic } from "../support/traffic.ts";
import { capture, createTeam, inviteMember, ownerLogin } from "./session.ts";

test("S02/S12/S14/S15 · 在窄屏从文档发布、跨项目引用并按旧版复核草案", async ({
    page,
    baseURL,
}, info) => {
    test.setTimeout(90000);
    const origin = new URL(baseURL!).origin;
    const report = await localTraffic(origin, page);
    await ownerLogin(page);
    await createTeam(page, "模板核验组", "来源与依据");
    const identity = session.parse(
        await (await page.request.get("/api/v1/session")).json(),
    );
    const workspace = identity.workspaces.find((w) => w.name === "模板核验组")!;
    const headers = await boundHeaders(page, origin);
    async function write(path: string, data: object) {
        const result = await page.request.post(`/api/v1${path}`, {
            headers,
            data: { ...data, operationId: crypto.randomUUID() },
        });
        expect(result.ok()).toBe(true);
        return receipt.parse(await result.json());
    }
    const doc = await write("/documents", {
        workspaceId: workspace.id,
        projectId: workspace.projects[0].id,
        title: "专业检查手册",
        body: {
            type: "doc",
            content: [
                {
                    type: "paragraph",
                    attrs: { blockId: crypto.randomUUID() },
                    content: [{ type: "text", text: "仅供授权编辑查阅。" }],
                },
            ],
        },
    });
    const item = await write("/items", {
        workspaceId: workspace.id,
        projectId: null,
        title: "验收本轮分镜",
    });
    const path = `/items/${item.id}`;
    await write(`${path}/commands`, {
        type: "expand",
        revision: item.revision,
    });
    const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
    const toggle = async (name: string) => {
        const target = page
            .locator("summary")
            .filter({ hasText: new RegExp(`^${name}$`) });
        await target.focus();
        await page.keyboard.press("Enter");
    };
    await page.goto(`/documents/${doc.id}`);
    await toggle("知识关联与模板");
    await button("新建验收模板").click();
    await page.getByLabel("模板类别").selectOption("comic");
    await page.getByLabel("模板名称").fill("分镜核验");
    await page.getByLabel("适用范围").fill("审片与交付");
    await page.getByLabel("保持不变").fill("锁定镜头");
    await button("补充漫画转动漫检查示例").click();
    await page.getByRole("checkbox", { name: /可独立公开复用/ }).check();
    await page.route(
        "**/api/v1/documents/" + doc.id + "/templates",
        async (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            const response = await route.fetch();
            expect(response.ok()).toBe(true);
            await route.abort("failed");
        },
        { times: 1 },
    );
    await button("发布模板 V1").click();
    await expect(button("核对原发布")).toBeEnabled();
    await toggle("知识关联与模板");
    await toggle("知识关联与模板");
    await expect(button("新建验收模板")).toHaveCount(0);
    const marker =
        "siddhi:knowledge:" +
        identity.epoch +
        ":" +
        identity.user!.id +
        ":" +
        doc.id;
    const operationId = await page.evaluate(
        (key) => localStorage.getItem(key),
        marker,
    );
    expect(operationId).toMatch(/^[a-f0-9-]{36}$/);
    await page.reload();
    await toggle("知识关联与模板");
    await expect(button("核对原发布")).toBeEnabled();
    await expect(button("新建验收模板")).toHaveCount(0);
    await button("核对原发布").click();
    await expect(page.getByText(/模板 V1 已发布/)).toBeVisible();
    expect(
        await page.evaluate((key) => localStorage.getItem(key), marker),
    ).toBeNull();
    const versions = templateVersion
        .array()
        .parse(
            await (
                await page.request.get(
                    "/api/v1/documents/" + doc.id + "/templates",
                )
            ).json(),
        );
    expect(versions).toHaveLength(1);
    await toggle("知识关联与模板");
    const linked = await write("/items", {
        workspaceId: workspace.id,
        projectId: null,
        title: "折叠后新增的关联",
    });
    await write("/items/" + linked.id + "/knowledge", {
        documentId: doc.id,
        revision: doc.revision,
        itemRevision: linked.revision,
    });
    await write("/documents/" + doc.id + "/templates", {
        revision: 1,
        independentRules: true,
        previous: null,
        rules: {
            kind: "team",
            name: "远端新增",
            scope: "按图核验",
            preserve: "",
            exclusions: "",
            checks: ["逐条说明验收意见"],
        },
    });
    await toggle("知识关联与模板");
    await expect(
        page.getByRole("link", { name: /折叠后新增的关联/ }),
    ).toBeVisible();
    await expect(
        page.locator("summary").filter({ hasText: "远端新增" }),
    ).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(path);
    await toggle("关联知识文档");
    await page.getByLabel("选择已保存的文档").selectOption(`${doc.id}:1`);
    await button("关联此修订").click();
    await expect(page.getByText("已关联固定修订，未复制正文。")).toBeVisible();
    await toggle("从模板起草");
    const select = page.getByLabel("选择验收模板");
    await select.selectOption({
        label: "漫画转动漫 · 分镜核验 · V1 · 专业检查手册",
    });
    await expect(select.locator("option:checked")).toHaveText(/分镜核验/);
    const dialogs: string[] = [];
    page.on("dialog", async (dialog) => {
        dialogs.push(dialog.message());
        await dialog.dismiss();
    });
    await page
        .getByRole("link", { name: "专业检查手册 · 修订 1" })
        .last()
        .click();
    await expect(page).toHaveURL(/revision=1/);
    expect(dialogs).toEqual([]);
    await page.goto(path);
    await toggle("从模板起草");
    await select.selectOption({
        label: "漫画转动漫 · 分镜核验 · V1 · 专业检查手册",
    });
    await button("使用 V1 起草").press("Enter");
    await expect(page.getByLabel("AC1", { exact: true })).toHaveValue(
        /人物表情/,
    );
    await expect(page.getByLabel("AC2", { exact: true })).toHaveValue(
        /锁定镜头/,
    );
    await capture(page, info, "knowledge-draft");
    await button("保存草案").click();
    await expect(button("提交确认 A1")).toBeVisible();
    await toggle("核对模板来源");
    await expect(
        page.getByText("漫画转动漫 · 分镜核验 · V1", { exact: true }),
    ).toBeVisible();
    await capture(page, info, "knowledge-original");
    await page
        .getByRole("link", { name: "专业检查手册 · 修订 1" })
        .last()
        .click();
    await expect(page).toHaveURL(/revision=1/);
    await toggle("知识关联与模板");
    await expect(
        page.getByRole("link", { name: /验收本轮分镜 · 关联时事项修订/ }),
    ).toBeVisible();
    await expect(button("新建验收模板")).toHaveCount(0);
    await toggle("漫画转动漫 · 分镜核验 · V1");
    await expect(button("修订模板")).toHaveCount(0);
    await page.goto("/documents/" + doc.id);
    await toggle("知识关联与模板");
    await button("新建验收模板").click();
    await page.getByLabel("模板名称").fill("协同期间保留的草稿");
    await page.getByLabel("适用范围").fill("局部核验");
    await button("补充团队检查示例").click();
    await toggle("知识关联与模板");
    await toggle("知识关联与模板");
    await expect(page.getByLabel("模板名称")).toHaveValue("协同期间保留的草稿");
    const current = documentDetail.parse(
        await (await page.request.get("/api/v1/documents/" + doc.id)).json(),
    );
    await write("/documents/" + doc.id, {
        base: { revision: current.revision, digest: current.digest },
        title: "修订后的规则",
        body: current.body,
    });
    await expect(button("已对照，改用修订 2")).toBeVisible({ timeout: 20000 });
    await expect(page.getByLabel("模板名称")).toHaveValue("协同期间保留的草稿");
    await expect(page.getByLabel("必需检查（每行一项）")).toHaveValue(
        /回退步骤/,
    );
    await button("已对照，改用修订 2").click();
    await expect(page.getByLabel("适用范围")).toHaveValue("局部核验");
    await page.getByRole("checkbox", { name: /可独立公开复用/ }).check();
    const endpoint = "**/api/v1/documents/" + doc.id + "/templates";
    await page.route(
        endpoint,
        (route) =>
            route.request().method() === "POST"
                ? route.abort("failed")
                : route.fallback(),
        { times: 1 },
    );
    await button("发布模板 V1").click();
    await expect(button("核对原发布")).toBeEnabled();
    await page.getByRole("link", { name: /折叠后新增的关联/ }).click();
    await expect(page).toHaveURL(new RegExp("/items/" + linked.id));
    await page.goBack();
    await toggle("知识关联与模板");
    await expect(
        page.locator("summary").filter({ hasText: "远端新增" }),
    ).toBeVisible();
    await button("核对原发布").click();
    await button("按原操作重试").click();
    await expect(
        page.locator("summary").filter({ hasText: "协同期间保留的草稿" }),
    ).toBeVisible();
    await button("新建验收模板").click();
    await page.getByLabel("模板名称").fill("未提交的私有草稿");
    await page.getByLabel("适用范围").fill("独立核验");
    await button("补充团队检查示例").click();
    await page.getByRole("checkbox", { name: /可独立公开复用/ }).check();
    await page.route(
        endpoint,
        (route) =>
            route.request().method() === "POST"
                ? route.abort("failed")
                : route.fallback(),
        { times: 1 },
    );
    await button("发布模板 V1").click();
    await expect(button("核对原发布")).toBeEnabled();
    await page.reload();
    await toggle("知识关联与模板");
    await button("核对原发布").click();
    await expect(button("按原操作重试")).toHaveCount(0);
    await button("核对并停止原操作").click();
    await expect(button("新建验收模板")).toBeVisible();
    await expect(
        page.locator("summary").filter({ hasText: "未提交的私有草稿" }),
    ).toHaveCount(0);
    await report(info);
});

test("S06 · 两个标签页独立起草，其他页完成发布或核对丢失响应不丢弃本页输入", async ({
    page,
    context,
    baseURL,
}, info) => {
    test.setTimeout(90000);
    const origin = new URL(baseURL!).origin;
    const report = await localTraffic(origin, page);
    await ownerLogin(page);
    await createTeam(page, "双页核对组", "模板工作区");
    const identity = session.parse(
        await (await page.request.get("/api/v1/session")).json(),
    );
    const workspace = identity.workspaces.find((w) => w.name === "双页核对组")!;
    const result = await page.request.post("/api/v1/documents", {
        headers: await boundHeaders(page, origin),
        data: {
            workspaceId: workspace.id,
            projectId: null,
            title: "模板发布说明",
            body: {
                type: "doc",
                content: [
                    {
                        type: "paragraph",
                        attrs: { blockId: crypto.randomUUID() },
                        content: [{ type: "text", text: "仅供核对。" }],
                    },
                ],
            },
            operationId: crypto.randomUUID(),
        },
    });
    const doc = receipt.parse(await result.json());
    const path = "/documents/" + doc.id;
    const other = await context.newPage();
    const action = (tab: typeof page, name: string) =>
        tab.getByRole("button", { name, exact: true });
    async function begin(tab: typeof page, name: string) {
        await action(tab, "新建验收模板").click();
        await tab.getByLabel("模板名称").fill(name);
        await tab.getByLabel("适用范围").fill("只核对" + name);
        await tab.getByLabel("必需检查（每行一项）").fill(name + "检查项");
        await tab.getByRole("checkbox", { name: /可独立公开复用/ }).check();
    }
    async function preserved() {
        await expect(other.getByLabel("模板名称")).toBeVisible();
        await expect(other.getByLabel("模板名称")).toHaveValue("乙页草稿");
        await expect(other.getByLabel("适用范围")).toHaveValue(
            "只核对乙页草稿",
        );
        await expect(other.getByLabel("必需检查（每行一项）")).toHaveValue(
            "乙页草稿检查项",
        );
        await expect(
            other.getByRole("checkbox", { name: /可独立公开复用/ }),
        ).toBeChecked();
    }
    for (const tab of [page, other]) {
        await tab.goto(path);
        await tab.getByText("知识关联与模板", { exact: true }).click();
    }
    await begin(other, "乙页草稿");
    await begin(page, "甲页正常发布");
    const endpoint = "**/api/v1" + path + "/templates";
    let release!: () => void;
    const delivered = new Promise<void>((resolve) => {
        release = resolve;
    });
    await page.route(
        endpoint,
        async (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            const response = await route.fetch();
            await delivered;
            await route.fulfill({ response });
        },
        { times: 1 },
    );
    try {
        await action(page, "发布模板 V1").click();
        await expect(action(other, "核对原发布")).toBeVisible();
        await preserved();
    } finally {
        release();
    }
    await expect(action(page, "新建验收模板")).toBeVisible();
    await expect(action(other, "核对原发布")).toHaveCount(0);
    await preserved();
    await begin(page, "甲页丢失响应");
    await page.route(
        endpoint,
        async (route) => {
            if (route.request().method() !== "POST") return route.fallback();
            const response = await route.fetch();
            expect(response.ok()).toBe(true);
            await route.abort("failed");
        },
        { times: 1 },
    );
    await action(page, "发布模板 V1").click();
    await expect(action(page, "核对原发布")).toBeEnabled();
    await action(other, "核对原发布").click();
    await expect(action(other, "核对原发布")).toHaveCount(0);
    await preserved();
    await action(page, "核对原发布").click();
    await begin(page, "甲页停止后恢复");
    let attempts = 0;
    await page.route(endpoint, async (route) => {
        if (route.request().method() !== "POST") return route.fallback();
        attempts++;
        await route.abort("failed");
    });
    await action(page, "发布模板 V1").click();
    await expect(action(page, "核对原发布")).toBeEnabled();
    await action(other, "核对原发布").click();
    await action(other, "核对并停止原操作").click();
    await expect(action(other, "核对并停止原操作")).toHaveCount(0);
    await preserved();
    await action(page, "核对原发布").click();
    await expect(page.getByLabel("模板名称")).toBeEditable();
    await expect(page.getByLabel("模板名称")).toHaveValue("甲页停止后恢复");
    await expect(page.getByLabel("适用范围")).toHaveValue(
        "只核对甲页停止后恢复",
    );
    await expect(page.getByLabel("必需检查（每行一项）")).toHaveValue(
        "甲页停止后恢复检查项",
    );
    await expect(
        page.getByRole("checkbox", { name: /可独立公开复用/ }),
    ).toBeChecked();
    await expect(action(page, "按原操作重试")).toHaveCount(0);
    expect(attempts).toBe(1);
    await page.getByLabel("模板名称").fill("可继续编辑的草稿");
    await action(other, "发布模板 V1").click();
    await expect(
        other.locator("summary").filter({ hasText: "乙页草稿" }),
    ).toBeVisible();
    const entries = templateVersion
        .array()
        .parse(
            await (
                await page.request.get("/api/v1" + path + "/templates")
            ).json(),
        );
    expect(entries.map((v) => v.rules.name).sort()).toEqual(
        ["甲页正常发布", "甲页丢失响应", "乙页草稿"].sort(),
    );
    await report(info);
});

test("S05 · 同页关联遭拒即清除模板来源和选择器，无需切换窗口", async ({
    page,
    browser,
    baseURL,
}, info) => {
    test.setTimeout(90000);
    const origin = new URL(baseURL!).origin;
    const user = await browser.newPage();
    const report = await localTraffic(origin, page, user);
    try {
        await ownerLogin(page);
        await createTeam(page, "授权同步核验组", "内部工作组");
        await inviteMember(page, user, "模板使用乙");
        const ownerHeaders = await boundHeaders(page, origin);
        const actorHeaders = await boundHeaders(user, origin);
        const identity = session.parse(
            await (await page.request.get("/api/v1/session")).json(),
        );
        const workspace = identity.workspaces.find(
            (w) => w.name === "授权同步核验组",
        )!;
        const projectId = workspace.projects[0].id;
        const userId = actorHeaders["X-Expected-User-Id"];
        async function write(asOwner: boolean, path: string, data: object) {
            const actor = asOwner ? page : user;
            const result = await actor.request.post(origin + "/api/v1" + path, {
                headers: asOwner ? ownerHeaders : actorHeaders,
                data: { ...data, operationId: crypto.randomUUID() },
            });
            expect(result.ok()).toBe(true);
            return receipt.parse(await result.json());
        }
        const doc = await write(true, "/documents", {
            workspaceId: workspace.id,
            projectId,
            title: "受限规范标题",
            body: {
                type: "doc",
                content: [
                    {
                        type: "paragraph",
                        attrs: { blockId: crypto.randomUUID() },
                        content: [{ type: "text", text: "不可传递的内容" }],
                    },
                ],
            },
        });
        const rules = {
            name: "私有模板标题",
            kind: "software",
            scope: "手工核验",
            preserve: "",
            exclusions: "",
            checks: ["附回归命令和结果"],
        };
        const template = await write(
            true,
            "/documents/" + doc.id + "/templates",
            { revision: 1, rules, independentRules: true, previous: null },
        );
        const item = await write(false, "/items", {
            workspaceId: workspace.id,
            projectId: null,
            title: "可见事项",
        });
        const path = "/items/" + item.id;
        const expanded = await write(false, path + "/commands", {
            type: "expand",
            revision: item.revision,
        });
        await write(false, path + "/commands", {
            type: "propose",
            revision: expanded.revision,
            assigneeId: userId,
            acceptorId: userId,
            template: { templateId: template.id, version: 1 },
            scope: rules.scope,
            preserve: "",
            exclusions: "",
            conditions: [{ body: rules.checks[0], required: true }],
            sourceRevision: null,
        });
        await user.goto(origin + path);
        for (const label of ["核对模板来源", "从模板起草", "关联知识文档"])
            await user.getByText(label, { exact: true }).click();
        await user.getByLabel("选择验收模板").selectOption(template.id + ":1");
        await user.getByLabel("选择已保存的文档").selectOption(doc.id + ":1");
        await expect(
            user.getByRole("link", { name: /受限规范标题/ }),
        ).toHaveCount(2);
        const revoked = await page.request.post(
            "/api/v1/projects/" + projectId + "/access",
            { headers: ownerHeaders, data: { userId, grant: false } },
        );
        expect(revoked.ok()).toBe(true);
        const denied = user.waitForResponse(
            (response) =>
                response.url().endsWith(path + "/knowledge") &&
                response.request().method() === "POST",
        );
        await user.getByRole("button", { name: "关联此修订" }).click();
        expect((await denied).status()).toBe(404);
        await expect(user.getByText("没有可查看的模板来源。")).toBeVisible();
        await expect(user.getByText(/没有可选模板。/)).toBeVisible();
        await expect(user.locator("body")).not.toContainText("受限规范标题");
        await expect(user.locator("body")).not.toContainText("私有模板标题");
        await report(info);
    } finally {
        await user.close();
    }
});
