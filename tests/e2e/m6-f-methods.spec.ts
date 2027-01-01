import { test, expect } from "@playwright/test";
import { session } from "../../shared/identity.ts";
import { receipt } from "../../shared/items.ts";
import { nodeRegistration, executionOverview } from "../../shared/execution.ts";
import { boundHeaders } from "../support/bound.ts";
import { localTraffic } from "../support/traffic.ts";
import { createTeam, inviteMember, ownerLogin } from "./session.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });
test("M6-02f · 手机键盘核准方法，在线后先核对再交出，未勾选的来源不发送", async ({
    page,
    browser,
    baseURL,
    request,
}, info) => {
    test.setTimeout(120000);
    const origin = new URL(baseURL!).origin;
    const colleague = await browser.newPage();
    const report = await localTraffic(origin, page, colleague);
    const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
    try {
        await ownerLogin(page);
        await createTeam(page, "方法维护组", "校对项目");
        await inviteMember(page, colleague, "方法乙");
        const { workspaces } = session.parse(
            await (await page.request.get("/api/v1/session")).json(),
        );
        const space = workspaces.find((w) => w.name === "方法维护组")!;
        const scope = {
            workspaceId: space.id,
            projectId: space.projects.find((p) => p.name === "校对项目")!.id,
        };
        const post = async (path: string, data: object) => {
            const response = await page.request.post("/api/v1" + path, {
                headers: await boundHeaders(page, origin),
                data: { ...data, operationId: crypto.randomUUID() },
            });
            expect(response.ok()).toBe(true);
            return response.json();
        };
        const doc = receipt.parse(
            await post("/documents", {
                ...scope,
                title: "团队校对法",
                body: {
                    type: "doc",
                    content: [
                        {
                            type: "paragraph",
                            attrs: { blockId: crypto.randomUUID() },
                            content: [
                                { type: "text", text: "不允许外发的原文" },
                            ],
                        },
                    ],
                },
            }),
        );
        const item = receipt.parse(
            await post("/items", { ...scope, title: "校对标题" }),
        );
        const path = "/items/" + item.id;
        await post(path + "/commands", {
            type: "expand",
            revision: item.revision,
        });
        const directory = "/workspaces/" + space.id + "/execution";
        const ref = { key: "team.titles", version: 1 };
        const cap = receipt.parse(
            await post(directory + "/capabilities", {
                capability: {
                    ...ref,
                    name: "标题检查",
                    inputs: ["document"],
                    outputs: ["text"],
                    permissions: ["read", "submit"],
                    prerequisites: [],
                    executors: ["node"],
                    estimateMicros: 0,
                    limits: {
                        budgetMicros: 0,
                        maxSeconds: 300,
                        maxCalls: 0,
                        maxParallel: 1,
                        retries: 1,
                    },
                    interruptible: false,
                    reversible: false,
                    checkpoint: "none",
                    unit: "text",
                    dependencies: [],
                    verification: "核对所有标题",
                    preview: "text",
                    metering: "free",
                    lookup: "manual",
                },
            }),
        );
        const node = nodeRegistration.parse(
            await post(directory + "/nodes", {
                name: "校对器",
                kind: "node",
                capabilities: [ref],
                projectId: scope.projectId,
                expiresAt: new Date(Date.now() + 3600000).toISOString(),
            }),
        );
        await page.goto(origin + path);
        await button("起草约定").click();
        await page
            .getByRole("combobox", { name: "执行人", exact: true })
            .selectOption({ label: "方法乙" });
        await page.getByLabel("AC1", { exact: true }).fill("标题无错字");
        for (const name of [
            "保存草案",
            "提交确认 A1",
            "固定约定 A1",
            "指派给 方法乙",
        ])
            await button(name).click();
        await expect(page.getByText(/等待 方法乙 提交候选/)).toBeVisible();
        await page.setViewportSize({ width: 390, height: 844 });
        await page.getByText("行动与运行", { exact: true }).click();
        await page
            .getByText("团队方法与执行推荐", { exact: true })
            .press("Enter");
        await button("新建团队方法").press("Enter");
        await page.getByLabel("方法来源").selectOption(doc.id);
        await page.getByLabel("绑定能力").selectOption(cap.id);
        await page.getByLabel("适用范围").fill("项目标题");
        await page.getByLabel("方法步骤").fill("报告重复标题");
        await button("提交核准").click();
        await button("核准方法 v1").click();
        await expect(page.getByText(/近 90 秒未拉取/)).toBeVisible();
        await expect(button("选择 校对器 并核对范围")).toHaveCount(0);
        // A second tab registers an identity after this panel read its directory.
        const fresh = nodeRegistration.parse(
            await post(directory + "/nodes", {
                name: "新校对器",
                kind: "node",
                capabilities: [ref],
                projectId: scope.projectId,
                expiresAt: new Date(Date.now() + 3600000).toISOString(),
            }),
        );
        const available = await request.get(
            origin + "/api/execution/v1/actions",
            { headers: { Authorization: "Bearer " + fresh.token } },
        );
        expect(available.ok()).toBe(true);
        await button("刷新推荐").click();
        await expect(page.getByText(/质量未采样/).first()).toBeVisible();
        await expect(button("选择 校对器 并核对范围")).toHaveCount(0);
        await button("选择 新校对器 并核对范围").press("Enter");
        await page.getByLabel("行动名称").fill("按方法处理");
        await button("核对授权范围").click();
        const overview = async () =>
            executionOverview.parse(
                await (
                    await page.request.get("/api/v1" + path + "/execution")
                ).json(),
            );
        expect((await overview()).actions).toEqual([]);
        expect(fresh.id).not.toBe(node.id);
        await button("确认交出").press("Enter");
        await expect(
            page.getByText("等待领取", { exact: true }).first(),
        ).toBeVisible();
        const action = (await overview()).actions[0];
        expect(action.plan?.method?.version).toBe(1);
        expect(action.plan?.materials).toEqual([]);
        expect(action.plan?.task).toBe("报告重复标题");
        await button("接回行动").click();
        await page.getByLabel("操作理由").fill("准备换方法");
        await button("确认接回行动").click();
        await expect(button("新建尝试")).toBeVisible();
        const methods = path + "/execution/methods";
        const next = receipt.parse(
            await post(methods, {
                documentId: doc.id,
                sourceRevision: doc.revision,
                version: 2,
                capabilityId: cap.id,
                contributorIds: [],
                scope: "标题",
                instructions: "按新版处理",
            }),
        );
        await post(methods + "/approve", { methodId: next.id, version: 2 });
        await button("刷新进展").click();
        await expect(page.getByText(/方法已有新核准版/)).toBeVisible();
        await expect(button("新建尝试")).toHaveCount(0);
        await expect(button("改派执行者")).toHaveCount(0);
        expect(
            await page.evaluate(
                "document.documentElement.scrollWidth<=window.innerWidth",
            ),
        ).toBe(true);
    } finally {
        await colleague.close();
        await report(info);
    }
});
