import { boundHeaders } from "../support/bound.ts";
import { expect, test } from "@playwright/test";
import { session } from "../../shared/identity.ts";
import { receipt, itemDetail } from "../../shared/items.ts";
import { capture, createTeam, inviteMember, ownerLogin } from "./session.ts";

test("S19 | queue search and continuing at a shrinking page boundary keep the immediate successor", async ({
    page,
    baseURL,
}) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await ownerLogin(page);
    const project = await createTeam(page, "跨页复核组", "连续处理");
    const projectId = new URL(project).pathname.split("/").at(-1)!;
    const headers = await boundHeaders(page, new URL(baseURL!).origin);
    const active = session.parse(
        await (await page.request.get("/api/v1/session")).json(),
    );
    const workspaceId = active.workspaces.find((w) =>
        w.projects.some((p) => p.id === projectId),
    )!.id;
    const question = { respondentId: active.user!.id, blocking: true };
    const first = await page.request.post("/api/v1/items", {
        headers,
        data: {
            workspaceId,
            projectId,
            title: "连续问题",
            question: { ...question, body: "顺序问题1" },
            operationId: crypto.randomUUID(),
        },
    });
    await expect(first).toBeOK();
    const { id } = receipt.parse(await first.json());
    for (let revision = 1; revision < 52; revision++) {
        const result = await page.request.post(`/api/v1/items/${id}/commands`, {
            headers,
            data: {
                type: "ask",
                revision,
                ...question,
                body: "顺序问题" + (revision + 1),
                operationId: crypto.randomUUID(),
            },
        });
        await expect(result).toBeOK();
    }
    await page.goto(project + "/review");
    const desk = page.locator(".review-desk");
    const queue = desk.getByRole("complementary", { name: "复核队列" });
    await queue.getByRole("button", { name: "待答复", exact: true }).click();
    await expect(queue).toContainText("共 52 条");
    await page.keyboard.press("/");
    await expect(queue.getByRole("searchbox")).toBeFocused();
    await page.route(
        /\/reviews\?.*offset=50(?:&|$)/,
        (route) => route.abort(),
        { times: 1 },
    );
    await queue.getByRole("button", { name: "下一页" }).click();
    await expect(queue).toContainText("暂时无法读取");
    await expect(queue.getByRole("button", { name: /顺序问题/ })).toHaveCount(
        0,
    );
    await expect(desk.getByRole("textbox", { name: "追加答复" })).toHaveCount(
        0,
    );
    await desk.getByRole("button", { name: "刷新复核队列" }).click();
    await expect(queue).toContainText("51–52");
    await expect(queue).toContainText("顺序问题51");
    await queue.getByRole("button", { name: "上一页" }).click();
    await queue.getByRole("button", { name: /顺序问题50/ }).click();
    const answer = desk.getByRole("textbox", { name: "追加答复" });
    for (const next of [51, 52]) {
        await answer.fill("处理第" + (next - 1) + "条");
        await answer.press("Control+Enter");
        await expect(queue.locator('[aria-current="true"]')).toContainText(
            "顺序问题" + next,
        );
    }
});

test("S19 | refreshing workspace grants removes restricted drafts and receipts without losing unrelated staged work", async ({
    page,
    browser,
}) => {
    const owner = await browser.newPage();
    try {
        await ownerLogin(owner);
        const project = await createTeam(owner, "复核授权组", "受限项目");
        await inviteMember(owner, page, "复核成员");
        const { origin, pathname } = new URL(project);
        const projectId = pathname.split("/").at(-1)!;
        const member = session.parse(
            await (await page.request.get("/api/v1/session")).json(),
        );
        const workspaceId = member.workspaces.find((w) =>
            w.projects.some((p) => p.id === projectId),
        )!.id;
        const userId = member.user!.id;
        const headers = await boundHeaders(owner, origin);
        let archivedId = "";
        for (const title of [
            "受限记录",
            "受限草稿",
            "开放记录",
            "即将归档",
            "待核对记录",
        ]) {
            const result = await owner.request.post("/api/v1/items", {
                headers,
                data: {
                    title,
                    workspaceId,
                    projectId: title === "开放记录" ? null : projectId,
                    question: {
                        body: title + "的问题",
                        blocking: true,
                        respondentId: userId,
                    },
                    operationId: crypto.randomUUID(),
                },
            });
            await expect(result).toBeOK();
            if (title === "即将归档")
                archivedId = receipt.parse(await result.json()).id;
        }
        await page.goto(`/spaces/${workspaceId}/review`);
        const desk = page.locator(".review-desk");
        const queue = desk.getByRole("complementary", { name: "复核队列" });
        const answer = desk.getByRole("textbox", { name: "追加答复" });
        await queue.getByRole("button", { name: /受限记录/ }).click();
        await answer.fill("仅受限项目可见");
        await desk.getByRole("button", { name: "仅提交" }).click();
        await expect(desk.getByRole("status")).toContainText("已保存");
        for (const title of ["受限草稿", "开放记录"]) {
            await queue
                .getByRole("button", { name: new RegExp(title) })
                .click();
            await answer.fill(title + "的本地内容");
            await desk.getByRole("button", { name: "加入批次" }).click();
        }
        await expect(
            await owner.request.post(`/api/v1/items/${archivedId}/planning`, {
                headers,
                data: {
                    operationId: crypto.randomUUID(),
                    revision: 1,
                    change: { archived: true },
                },
            }),
        ).toBeOK();
        await queue.getByRole("button", { name: /即将归档/ }).click();
        await expect(desk.getByRole("status")).toContainText("此事项已不可用");
        await expect(queue).toContainText("共 4 条");
        await expect(queue).not.toContainText("即将归档");
        await queue.getByRole("button", { name: /开放记录/ }).click();
        await expect(answer).toHaveValue("开放记录的本地内容");
        await queue.getByRole("button", { name: /待核对记录/ }).click();
        await answer.fill("响应丢失的答复");
        await page.route(
            "**/reviews/batch",
            async (route) => {
                await expect(await route.fetch()).toBeOK();
                await route.abort();
            },
            { times: 1 },
        );
        await desk.getByRole("button", { name: "仅提交" }).click();
        await expect(
            desk.getByRole("button", { name: /结果未知/ }),
        ).toBeVisible();
        await queue.getByRole("searchbox").fill("开放记录");
        await expect(queue).toContainText("共 1 条");
        await expect(
            desk.getByRole("button", { name: /批量操作 2/ }),
        ).toBeVisible();
        await expect(
            await owner.request.post("/api/v1" + pathname + "/access", {
                headers,
                data: { userId, grant: false },
            }),
        ).toBeOK();
        await desk.getByRole("button", { name: "刷新复核队列" }).click();
        await desk.getByRole("button", { name: /批量操作 1/ }).click();
        const dialog = page.getByRole("dialog");
        await expect(dialog).toContainText("开放记录的本地内容");
        await expect(dialog).not.toContainText("受限草稿");
        await dialog.getByRole("button", { name: "关闭" }).click();
        await desk.getByRole("button", { name: /查看回执/ }).click();
        await expect(dialog).toBeVisible();
        await expect(dialog).not.toContainText("受限记录");
        await expect(dialog).not.toContainText("待核对记录");
        await expect(dialog).toContainText("成功 · 内容已不可用");
        await expect(dialog).toContainText("结果未知 · 内容已不可用");
        await expect(dialog).not.toContainText("失败");
    } finally {
        await owner.close();
    }
});

test("复核重试只核对可见操作，归档和撤权不能把已提交的未知结果改成失败", async ({
    page,
    browser,
}) => {
    const owner = await browser.newPage();
    try {
        await ownerLogin(owner);
        const project = await createTeam(owner, "复核回执保留组", "追溯项目");
        await inviteMember(owner, page, "追溯成员");
        const { origin, pathname } = new URL(project);
        const projectId = pathname.split("/").at(-1)!;
        const member = session.parse(
            await (await page.request.get("/api/v1/session")).json(),
        );
        const workspaceId = member.workspaces.find((w) =>
            w.projects.some((p) => p.id === projectId),
        )!.id;
        const headers = await boundHeaders(owner, origin);
        const titles = ["撤销项目权限", "提交后归档", "仍然可见"];
        let archive = "";
        for (const [i, title] of titles.entries()) {
            const response = await owner.request.post("/api/v1/items", {
                headers,
                data: {
                    title,
                    workspaceId,
                    projectId: i === 0 ? projectId : null,
                    question: {
                        body: title + "待办",
                        blocking: true,
                        respondentId: member.user!.id,
                    },
                    operationId: crypto.randomUUID(),
                },
            });
            await expect(response).toBeOK();
            if (i === 1) archive = receipt.parse(await response.json()).id;
        }
        await page.goto("/spaces/" + workspaceId + "/review");
        const desk = page.locator(".review-desk"),
            dialog = page.getByRole("dialog");
        const queue = desk.getByRole("complementary", { name: "复核队列" });
        for (const title of titles) {
            await queue
                .getByRole("button", { name: new RegExp(title) })
                .click();
            await desk
                .getByRole("textbox", { name: "追加答复" })
                .fill(title + "，已复核");
            await desk.getByRole("button", { name: "加入批次" }).click();
        }
        let operations: string[] = [];
        await page.route(
            "**/reviews/batch",
            async (route) => {
                operations = route
                    .request()
                    .postDataJSON()
                    .entries.map((e: { operationId: string }) => e.operationId);
                await expect(await route.fetch()).toBeOK();
                await route.abort();
            },
            { times: 1 },
        );
        await desk.getByRole("button", { name: /批量操作 3/ }).click();
        await dialog.getByRole("button", { name: /提交批次/ }).click();
        const retry = desk.getByRole("button", { name: /结果未知/ });
        await expect(retry).toBeVisible();
        await expect(
            await owner.request.post("/api/v1" + pathname + "/access", {
                headers,
                data: { userId: member.user!.id, grant: false },
            }),
        ).toBeOK();
        await desk.getByRole("button", { name: "刷新复核队列" }).click();
        await expect(queue).not.toContainText(titles[0]);
        await expect(
            await owner.request.post("/api/v1/items/" + archive + "/planning", {
                headers,
                data: {
                    revision: 2,
                    operationId: crypto.randomUUID(),
                    change: { archived: true },
                },
            }),
        ).toBeOK();
        await retry.click();
        await expect(dialog).toBeVisible();
        await expect(dialog.getByText(/结果未知 · 内容已不可用/)).toHaveCount(
            2,
        );
        await expect(dialog).not.toContainText("失败");
        for (const id of operations.slice(0, 2))
            await expect(dialog).toContainText(id);
        await expect(dialog).toContainText(titles[2]);
        await expect(dialog).not.toContainText(titles[0]);
        await expect(dialog).not.toContainText(titles[1]);
    } finally {
        await owner.close();
    }
});

const cases = [
    [
        "AC1",
        "已保存但响应丢失",
        "保存超时后如何确认是否创建了一篇文档？请核对请求记录与服务端实际文档数量。",
        "已保存但响应丢失：先核对原操作，不再盲目创建。",
    ],
    [
        "AC3",
        "访问权发生变化",
        "请在另一会话撤权后，检查页面与本地存储是否仍显示原文。",
        "访问权发生变化：后续重试和草稿恢复不得泄露已无权查看的内容。",
    ],
    [
        "AC2",
        "有后续远端修改",
        "请明确哪些情况需要显示冲突。",
        "有后续远端修改：本地未再编辑时读取新版；有新编辑时保留草稿并显示冲突。",
    ],
];

test("S19 | source, queue, composition, continuous submission and per-question receipts", async ({
    page,
    baseURL,
}, info) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await ownerLogin(page);
    const url = await createTeam(page, "复核工作组", "新建文档保存响应丢失");
    const projectId = new URL(url).pathname.split("/").at(-1)!;
    const active = session.parse(
        await (await page.request.get("/api/v1/session")).json(),
    );
    const workspaceId = active.workspaces.find((w) =>
        w.projects.some((p) => p.id === projectId),
    )!.id;
    const scope = { workspaceId, projectId };
    const post = async (path: string, data: object) => {
        const response = await page.request.post("/api/v1" + path, {
            headers: await boundHeaders(page, new URL(baseURL!).origin),
            data: { operationId: crypto.randomUUID(), ...data },
        });
        await expect(response).toBeOK();
        return receipt.parse(await response.json());
    };
    const content = cases.map(([code, , , text]) => ({
        type: "paragraph",
        attrs: { blockId: crypto.randomUUID() },
        content: [{ type: "text", text: code + " " + text }],
    }));
    const doc = await post("/documents", {
        ...scope,
        title: "保存重试",
        body: { type: "doc", content },
    });
    const ids: string[] = [];
    for (const [i, [code, title, body]] of cases.entries()) {
        const quote = content[i].content[0].text;
        const item = await post("/items", {
            ...scope,
            title: code + " " + title,
            question: { respondentId: active.user!.id, blocking: true, body },
            source: {
                documentId: doc.id,
                revision: 1,
                blockId: content[i].attrs.blockId,
                start: 0,
                end: quote.length,
                quote,
            },
        });
        ids.push(item.id);
    }
    await page.goto("/projects/" + projectId + "/review");
    const desk = page.locator(".review-desk");
    const heading = desk.getByRole("heading", { level: 1 });
    const queue = desk.getByRole("complementary", { name: "复核队列" });
    const currentBlock = desk.locator(".rd-block[data-selected=true]");
    await expect(heading).toContainText("AC1");
    await expect(currentBlock).toContainText(cases[0][3]);
    await page.keyboard.press("Alt+Shift+t");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "clarify");
    for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await capture(page, info, "review-queue-" + colorScheme);
        await page.keyboard.press("n");
        await page.keyboard.press("c");
        await expect(heading).toContainText("AC3");
        await expect(currentBlock).toContainText(cases[1][3]);
        const input = desk.getByRole("textbox", { name: "追加答复" });
        await expect(input).toBeFocused();
        await capture(page, info, "review-split-" + colorScheme);
        await heading.focus();
        await page.keyboard.press("p");
        await expect(heading).toContainText("AC1");
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload();
    const first = queue.getByRole("button", { name: /AC1/ });
    for (const colorScheme of ["light", "dark"] as const) {
        await page.emulateMedia({ colorScheme });
        await expect(first).toBeVisible();
        await expect(heading).toBeHidden();
        await capture(page, info, "review-narrow-queue-" + colorScheme);
        await first.click();
        await expect(heading).toBeFocused();
        await expect(currentBlock).toContainText(cases[0][3]);
        await capture(page, info, "review-narrow-detail-" + colorScheme);
        await desk.getByRole("button", { name: "处理问题" }).click();
        await desk.getByRole("button", { name: "返回原文" }).click();
        await expect(heading).toContainText("AC1");
        await desk.getByRole("button", { name: "返回列表" }).click();
        await expect(first).toBeFocused();
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.keyboard.press("j");
    await expect(heading).toContainText("AC1");
    await page.keyboard.press("Enter");
    await expect(heading).toContainText("AC3");
    await page.keyboard.press("p");
    await page.keyboard.press("c");
    const answer = desk.getByRole("textbox", { name: "追加答复" });
    await answer.fill("核对原操作");
    await answer.press("Shift+ArrowLeft");
    await answer.dispatchEvent("compositionstart", { data: "核" });
    await page.keyboard.press("Alt+Shift+t");
    await page.keyboard.press("Control+Enter");
    await expect(page.locator("html")).toHaveAttribute("data-theme", "clarify");
    await answer.dispatchEvent("compositionend", { data: "核" });
    await expect(page.locator("html")).toHaveAttribute("data-theme", "pixel");
    await expect(answer).toBeFocused();
    await expect(answer).toHaveValue("核对原操作");
    await page.keyboard.press("Alt+Shift+t");
    await expect(page.locator("html")).toHaveAttribute(
        "data-theme",
        "standard",
    );
    await expect(answer).toBeFocused();
    await expect(answer).toHaveValue("核对原操作");
    await expect(answer).toHaveJSProperty(
        "selectionStart",
        "核对原操作".length - 1,
    );
    await expect(answer).toHaveJSProperty("selectionEnd", "核对原操作".length);
    await answer.press("End");
    await answer.press("n");
    await answer.press("Control+z");
    await expect(answer).toHaveValue("核对原操作");
    await answer.press("Control+Enter");
    await expect(heading).toContainText("AC3");
    await expect(desk.getByRole("status")).toContainText("跳转下一条");
    await answer.fill("重验权限");
    await desk.getByRole("button", { name: "加入批次" }).click();
    await page.keyboard.press("n");
    await expect(heading).toContainText("AC2");
    await answer.fill("保留草稿");
    await desk.getByRole("button", { name: "加入批次" }).click();
    await post(`/items/${ids[1]}/commands`, { type: "start", revision: 1 });
    await desk.getByRole("button", { name: /批量操作/ }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: /提交批次/ }).click();
    await expect(dialog).toContainText("失败 · 事项版本已变化");
    await expect(dialog).toContainText("成功 · 事项 v2");
    await dialog.getByRole("button", { name: "关闭" }).click();
    await queue.getByRole("button", { name: /AC3/ }).click();
    await expect(answer).toHaveValue("重验权限");
    await expect(desk.getByText("草稿依据")).toBeVisible();
    await desk.getByRole("button", { name: "已核对差异，沿用草稿" }).click();
    await desk.getByRole("button", { name: "仅提交" }).click();
    await expect(desk.getByRole("status")).toContainText("已保存");
    for (const [i, id] of ids.entries()) {
        const item = itemDetail.parse(
            await (await page.request.get("/api/v1/items/" + id)).json(),
        );
        expect(item.questions[0].answers.map((a) => a.body)).toEqual([
            ["核对原操作", "重验权限", "保留草稿"][i],
        ]);
        expect(item.questions[0].decisions).toEqual([]);
    }
});
