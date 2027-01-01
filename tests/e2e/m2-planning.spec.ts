import { test, expect, type Page } from "@playwright/test";
import { session } from "../../shared/identity.ts";
import { receipt } from "../../shared/items.ts";
import { boundHeaders } from "../support/bound.ts";
import {
    capture,
    createTeam,
    inviteMember,
    ownerLogin,
    password,
} from "./session.ts";

test("M2-03a: planning, keyboard board return and batch archive recovery", async ({
    page,
}, info) => {
    await ownerLogin(page);
    const main = page.getByRole("main");
    const dialog = page.getByRole("dialog");
    const title = "复查首轮出样的说明";
    const queue = main.getByRole("region", { name: "事项", exact: true });
    const item = queue.getByRole("link", { name: new RegExp(title) });
    const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
    await queue.getByRole("button", { name: "里程碑" }).click();
    await dialog.getByLabel("里程碑名称").fill("首轮出样");
    await dialog.getByLabel("目标日期").fill("2030-01-18");
    await button("创建里程碑").click();
    await expect(
        dialog.getByRole("heading", { name: "首轮出样", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await button("记一件事").press("Enter");
    await dialog.getByLabel("事项标题").fill(title);
    await button("创建事项").press("Enter");
    await button("编辑计划").click();
    await dialog.getByLabel("优先级").selectOption("3");
    await dialog.getByLabel("标签").fill("出样，说明");
    await dialog.getByLabel("截止日期").fill("2030-01-17");
    await dialog.getByLabel("计划交付版本").fill("1.3");
    await dialog.getByLabel("里程碑").selectOption({ label: "首轮出样" });
    await button("保存计划").click();
    await expect(main.getByText("首轮出样 · 0/1")).toBeVisible();
    await button("关注事项").click();
    await expect(button("取消关注")).toBeVisible();
    const back = main.getByRole("link", { name: "返回工作台" });
    await back.press("Enter");
    await queue.getByLabel("筛选事项").selectOption("pending");
    await queue.getByRole("button", { name: /筛选与排序/ }).click();
    await dialog.getByLabel("标签").fill("出样");
    await dialog.getByLabel("只看我关注的").check();
    await dialog
        .getByRole("combobox", { name: "排序", exact: true })
        .selectOption("due");
    await button("应用筛选").press("Enter");
    await expect(item).toContainText("版本 1.3");
    await expect(queue.getByRole("link")).toHaveCount(1);
    await queue.getByLabel("选择事项 " + title).check();
    await queue.getByLabel("事项视图").selectOption("board");
    await expect(queue.getByLabel("选择事项 " + title)).toBeChecked();
    await capture(page, info, "planning-board");
    await page.setViewportSize({ width: 390, height: 844 });
    await item.press("Enter");
    await back.press("Enter");
    await expect(item).toBeFocused();
    await expect(queue.getByLabel("事项视图")).toHaveValue("board");
    await expect(queue.getByLabel("筛选事项")).toHaveValue("pending");
    await expect(queue.getByLabel("选择事项 " + title)).toBeChecked();
    await capture(page, info, "planning-return");
    await queue.getByRole("button", { name: /批量操作/ }).press("Enter");
    await dialog.getByLabel("更改内容").selectOption("archived");
    await button("归档事项").click();
    await expect(dialog.getByText("已成功 1 / 1 项")).toBeVisible();
    await button("返回队列").click();
    await expect(item).toHaveCount(0);
    await queue.getByRole("button", { name: /筛选与排序/ }).click();
    await dialog.getByLabel("归档").selectOption("yes");
    await button("应用筛选").click();
    const archive = main.getByRole("region", { name: "已归档事项" });
    await archive.getByLabel("选择事项 " + title).check();
    await archive.getByRole("button", { name: /批量操作/ }).click();
    await button("找回事项").click();
    await expect(dialog.getByText("已成功 1 / 1 项")).toBeVisible();
    await button("返回队列").click();
    await archive.getByRole("button", { name: /筛选与排序/ }).click();
    await button("清除全部筛选").click();
    await expect(item).toBeVisible();
});

async function refreshSession(page: Page) {
    const refreshed = page.waitForResponse("/api/v1/session");
    await page.evaluate('window.dispatchEvent(new Event("focus"))');
    await (await refreshed).finished();
    await page.evaluate(
        "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))",
    );
}

async function addItem(page: Page, title: string) {
    await page.getByRole("button", { name: "记一件事" }).click();
    await page.getByLabel("事项标题").fill(title);
    await page.getByRole("button", { name: "创建事项" }).click();
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
}

test("计划修订冲突：保留焦点刷新前的草稿，对照新旧版本后明确重提", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    await addItem(page, "修订对照的样稿");
    const dialog = page.getByRole("dialog");
    await page.getByRole("button", { name: "编辑计划" }).click();
    await dialog.getByLabel("计划交付版本").fill("本机候选版");
    await dialog.getByLabel("标签").fill("检视，校对");
    await refreshSession(page);
    await expect(dialog.getByLabel("计划交付版本")).toHaveValue("本机候选版");
    const other = await context.newPage();
    await other.goto(page.url());
    await other.getByRole("button", { name: "编辑计划" }).click();
    await other.getByLabel("计划交付版本").fill("另一窗口的定稿");
    await other.getByRole("button", { name: "保存计划" }).click();
    await expect(other.getByText("计划交付 另一窗口的定稿")).toBeVisible();
    await other.close();
    await page.getByRole("button", { name: "保存计划" }).click();
    await expect(
        dialog.getByRole("heading", { name: /本地草稿/ }),
    ).toBeVisible();
    await expect(
        dialog.getByRole("heading", { name: /最新计划/ }),
    ).toBeVisible();
    await expect(dialog).toContainText("本机候选版");
    await expect(dialog).toContainText("另一窗口的定稿");
    await expect(dialog.getByRole("button", { name: "保存计划" })).toHaveCount(
        0,
    );
    await dialog
        .getByRole("button", { name: "按最新修订继续编辑草稿" })
        .click();
    await expect(dialog.getByLabel("标签")).toHaveValue("检视，校对");
    await expect(dialog.getByLabel("计划交付版本")).toHaveValue("本机候选版");
    await dialog.getByRole("button", { name: "保存计划" }).click();
    await expect(page.getByText("计划交付 本机候选版")).toBeVisible();
});

test("批量归档已提交但断流：队列刷新后仍可按原操作核对，不重放成功行", async ({
    page,
}) => {
    await ownerLogin(page);
    const titles = ["回执校对甲", "回执校对乙"];
    for (const title of titles) {
        await addItem(page, title);
        await page.getByRole("link", { name: "返回工作台" }).click();
    }
    const dialog = page.getByRole("dialog");
    for (const title of titles)
        await page.getByLabel("选择事项 " + title).check();
    await page.getByRole("button", { name: /批量操作/ }).click();
    await dialog.getByLabel("更改内容").selectOption("archived");
    await refreshSession(page);
    await expect(dialog.getByLabel("更改内容")).toHaveValue("archived");
    const writes: { path: string; body: string | null }[] = [];
    let operationId = "";
    await page.route("**/items/*/planning", async (route) => {
        const request = route.request();
        writes.push({ path: request.url(), body: request.postData() });
        if (writes.length !== 1) return route.continue();
        const response = await route.fetch();
        expect(response.ok()).toBeTruthy();
        operationId = (await response.json()).operationId;
        await refreshSession(page);
        await route.abort();
    });
    await dialog.getByRole("button", { name: "归档事项" }).click();
    await expect(dialog).toContainText("已成功 1 / 2 项");
    await expect(dialog).toContainText("结果未知");
    await expect(dialog).toContainText(operationId);
    await refreshSession(page);
    await dialog.getByRole("button", { name: "返回队列" }).click();
    await page.getByRole("button", { name: /待核对回执/ }).click();
    await expect(dialog).toContainText(operationId);
    await dialog.getByRole("button", { name: "按原操作重试" }).click();
    await expect(dialog).toContainText("已成功 1 / 1 项");
    await dialog.getByText(/已保存 · 修订/).click();
    await expect(dialog.getByText("操作编号 " + operationId)).toBeVisible();
    expect(writes).toHaveLength(3);
    expect(writes[2]).toEqual(writes[0]);
    expect(writes[1]?.path).not.toBe(writes[0]?.path);
    await dialog.getByRole("button", { name: "返回队列" }).click();
    await expect(page.getByRole("button", { name: /待核对回执/ })).toHaveCount(
        0,
    );
});

test("批量处理期间切换账号：停止剩余行且不向新身份展示旧回执", async ({
    page,
    browser,
}) => {
    const member = await browser.newPage();
    const handle = "计划回执隔离员";
    await ownerLogin(page);
    await createTeam(page, "回执检查组", "隔离计划");
    try {
        await inviteMember(page, member, handle);
    } finally {
        await member.close();
    }
    const project = page.url();
    const titles = ["换号前的第一份", "换号前的第二份"];
    for (const title of titles) {
        await addItem(page, title);
        await page.goto(project);
    }
    for (const title of titles)
        await page.getByLabel("选择事项 " + title).check();
    await page.getByRole("button", { name: /批量操作/ }).click();
    const dialog = page.getByRole("dialog");
    const writes: string[] = [];
    const completed = page.waitForEvent("requestfailed", (req) =>
        req.url().endsWith("/planning"),
    );
    await page.route("**/items/*/planning", async (route) => {
        writes.push(route.request().url());
        if (writes.length === 1) {
            expect((await route.fetch()).ok()).toBeTruthy();
            const login = await page.request.post("/api/v1/login", {
                headers: { Origin: new URL(page.url()).origin },
                data: { handle, password },
            });
            await expect(login).toBeOK();
            await refreshSession(page);
            await expect(dialog).toHaveCount(0);
        }
        await route.abort();
    });
    await dialog
        .getByRole("combobox", { name: "优先级", exact: true })
        .selectOption("2");
    await dialog.getByRole("button", { name: "应用更改" }).click();
    await completed;
    await refreshSession(page);
    await expect(page.getByRole("button", { name: /待核对回执/ })).toHaveCount(
        0,
    );
    expect(writes).toHaveLength(1);
});

for (const archived of [false, true])
    test(
        (archived ? "归档" : "优先级") +
            "批次中增减项目授权：继续无关事项，受限回执保留状态且仅在恢复授权后允许核对",
        async ({ page, browser }) => {
            const owner = await browser.newPage();
            try {
                await ownerLogin(owner);
                const project = await createTeam(
                    owner,
                    archived ? "归档批次变更组" : "批次变更组",
                    "授权起稿区",
                );
                await inviteMember(
                    owner,
                    page,
                    archived ? "批次归档协作者" : "计划授权协作者",
                );
                const { origin, pathname } = new URL(project);
                const projectId = pathname.split("/").at(-1)!;
                const member = session.parse(
                    await (await page.request.get("/api/v1/session")).json(),
                );
                const workspaceId = member.workspaces.find((w) =>
                    w.projects.some((p) => p.id === projectId),
                )!.id;
                const headers = await boundHeaders(owner, origin);
                const memberHeaders = await boundHeaders(page, origin);
                const titles = [
                    "独立计划",
                    "撤权后不发出",
                    "断流计划",
                    "先提交计划",
                ];
                const paths: string[] = [];
                // The queue is newest-first. Issue commands for the two restricted
                // results, revoke before the third, then finish the workspace item.
                for (const title of titles) {
                    const result = await page.request.post("/api/v1/items", {
                        headers: memberHeaders,
                        data: {
                            workspaceId,
                            projectId: title === "独立计划" ? null : projectId,
                            title,
                            operationId: crypto.randomUUID(),
                        },
                    });
                    await expect(result).toBeOK();
                    paths.push(
                        "/api/v1/items/" +
                            receipt.parse(await result.json()).id +
                            "/planning",
                    );
                }
                await page.goto("/spaces/" + workspaceId);
                for (const title of titles)
                    await page.getByLabel("选择事项 " + title).check();
                await page.getByRole("button", { name: /批量操作/ }).click();
                const dialog = page.getByRole("dialog");
                const writes: string[] = [];
                const grant = async (allowed: boolean) => {
                    await expect(
                        await owner.request.post(
                            "/api/v1" + pathname + "/access",
                            {
                                headers,
                                data: {
                                    userId: member.user!.id,
                                    grant: allowed,
                                },
                            },
                        ),
                    ).toBeOK();
                    await refreshSession(page);
                    await expect(
                        page.locator('a[href="' + pathname + '"]'),
                    ).toHaveCount(allowed ? 1 : 0);
                };
                await page.route("**/items/*/planning", async (route) => {
                    const path = new URL(route.request().url()).pathname;
                    writes.push(path);
                    if (writes.length > 2) return route.continue();
                    const response = await route.fetch();
                    expect(response.ok()).toBeTruthy();
                    if (path === paths[3]) {
                        await expect(
                            await owner.request.post(
                                "/api/v1/workspaces/" +
                                    workspaceId +
                                    "/projects",
                                {
                                    headers,
                                    data: {
                                        name: "无关公共项目",
                                        private: false,
                                    },
                                },
                            ),
                        ).toBeOK();
                        await refreshSession(page);
                        await expect(
                            page
                                .locator("a")
                                .filter({ hasText: "无关公共项目" }),
                        ).toHaveCount(1);
                        return route.fulfill({ response });
                    }
                    await grant(false);
                    await route.abort();
                });
                if (archived) {
                    await dialog
                        .getByLabel("更改内容")
                        .selectOption("archived");
                    await dialog
                        .getByRole("button", { name: "归档事项" })
                        .click();
                } else {
                    await dialog
                        .getByRole("combobox", { name: "优先级", exact: true })
                        .selectOption("2");
                    await dialog
                        .getByRole("button", { name: "应用更改" })
                        .click();
                }
                await expect(dialog).toContainText("已成功 2 / 4 项");
                expect(writes).toEqual([paths[3], paths[2], paths[0]]);
                await expect(dialog).toContainText("受限事项 · 已保存");
                await expect(dialog).toContainText("受限事项 · 结果未知");
                await expect(dialog).toContainText("受限事项 · 未保存");
                await expect(dialog).toContainText("独立计划");
                for (const title of titles.slice(1))
                    await expect(dialog).not.toContainText(title);
                await dialog.getByRole("button", { name: "返回队列" }).click();
                await page.getByRole("button", { name: /待核对回执/ }).click();
                await expect(dialog).toContainText("受限事项 · 结果未知");
                const retry = dialog.getByRole("button", {
                    name: "按原操作重试",
                });
                await expect(retry).toHaveCount(0);
                await grant(true);
                await expect(dialog).toContainText("断流计划");
                // Revoke without refreshing the member's open tab. The original write
                // committed, but the replay cannot tell us that while access is denied.
                await expect(
                    await owner.request.post("/api/v1" + pathname + "/access", {
                        headers,
                        data: { userId: member.user!.id, grant: false },
                    }),
                ).toBeOK();
                await retry.click();
                await expect(dialog).toContainText("受限事项 · 结果未知");
                await dialog.getByRole("button", { name: "返回队列" }).click();
                await page.getByRole("button", { name: /待核对回执/ }).click();
                await expect(dialog).not.toContainText("断流计划");
                await expect(retry).toHaveCount(0);
                await grant(true);
                await dialog
                    .getByRole("button", { name: "核对权限并重试原操作" })
                    .click();
                await expect(dialog).toContainText("断流计划");
                await expect(dialog).toContainText("已成功 1 / 1 项");
                expect(writes).toEqual([
                    paths[3],
                    paths[2],
                    paths[0],
                    paths[2],
                    paths[2],
                ]);
            } finally {
                await owner.close();
            }
        },
    );
