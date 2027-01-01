import { expect, test } from "@playwright/test";
import { endpoint } from "../../shared/providers.ts";
import { capture, createTeam, ownerLogin } from "./session.ts";

test("S10 服务商与模型只在明确操作后核对出口，关闭及未放行的请求不出站", async ({
    page,
}, info) => {
    await ownerLogin(page);
    await createTeam(page, "清单核对组", "手填与授权");
    const catalog: string[] = [];
    let writes = 0;
    page.on("request", (request) => {
        const path = new URL(request.url()).pathname;
        if (path.endsWith("/ai/catalog"))
            catalog.push(request.postDataJSON().purpose);
        if (path.endsWith("/ai/providers")) writes++;
    });
    await page
        .getByRole("navigation", { name: "工作空间" })
        .getByRole("link", { name: "空间设置" })
        .click();
    const open = page.getByText("服务商与模型", { exact: true });
    const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
    const dialog = page.getByRole("dialog");
    const connection = dialog.getByLabel("连接凭据");
    const origin = "http://127.0.0.1:18641";
    const key = crypto.randomUUID();
    const replacement = crypto.randomUUID();
    await open.click();
    await button("添加服务商").click();
    await dialog.getByLabel("服务商名称").fill("回环测试");
    const address = dialog.getByLabel("基础地址");
    for (const invalid of [
        "http://user@127.0.0.1/v1",
        origin + "/v1?q=1",
        origin + "#fragment",
        origin + "/v1//api",
        origin + "/v1/./api",
        origin + "/v1/../api",
        origin + "/v1/%2Fapi",
        origin + "/v1/%2e%2e/api",
    ]) {
        await address.fill(invalid);
        await button("保存服务商").click();
        const result = endpoint.safeParse(invalid);
        if (result.success) throw new Error("不应接受无效的基础地址");
        await expect(dialog.getByRole("alert")).toHaveText(
            result.error.issues[0].message,
        );
    }
    expect(writes).toBe(0);
    await address.fill(origin + "/v1");
    await connection.selectOption("replace");
    await dialog.getByLabel("新密钥").fill(key);
    await button("保存服务商").click();
    await expect(button("刷新清单")).toBeDisabled();
    await expect(button("测试连接")).toBeDisabled();
    await expect(
        page.getByText(origin + " · 端口 18641", { exact: true }),
    ).toBeVisible();
    await button("编辑服务商").click();
    await connection.selectOption("replace");
    await expect(dialog.getByLabel("新密钥")).toHaveValue("");
    await dialog.getByLabel("新密钥").fill(replacement);
    const directory = page.waitForResponse(
        (response) =>
            response.url().endsWith("/ai") &&
            response.request().method() === "GET",
    );
    await button("保存服务商").click();
    const body = await (await directory).text();
    expect(body).toContain('"configured"');
    for (const token of [key, replacement]) {
        expect(body.includes(token)).toBe(false);
        expect((await page.content()).includes(token)).toBe(false);
        expect(
            await page.evaluate(
                (value) =>
                    JSON.stringify([localStorage, sessionStorage]).includes(
                        value,
                    ),
                token,
            ),
        ).toBe(false);
    }
    await page.reload();
    await open.click();
    await expect(button("测试连接")).toBeDisabled();
    expect(writes).toBe(2);
    expect(catalog).toEqual([]);

    await button("手填模型").click();
    await dialog.getByLabel("模型 ID").fill("alpha-01");
    await dialog.getByLabel("显示名称").fill("甲版");
    await button("保存模型").click();
    const first = page.getByRole("article", { name: "甲版" });
    await expect(first).toContainText("上下文：未知");
    await button("手填模型").click();
    await dialog.getByLabel("模型 ID").fill("alpha-01");
    await dialog.getByLabel("显示名称").fill("校对版");
    await button("保存模型").click();
    await expect(dialog.getByRole("alert")).toContainText("已登记");
    await page.keyboard.press("Alt+Shift+t");
    await expect(dialog.getByLabel("显示名称")).toHaveValue("校对版");
    await page.keyboard.press("Alt+Shift+t");
    await dialog.getByLabel("模型 ID").fill("beta-02");
    await dialog.getByLabel("文本").selectOption("yes");
    await dialog.getByLabel("上下文上限").fill("8192");
    await dialog.getByLabel("输入单价").fill("0");
    await dialog.getByLabel("设为空间默认模型").check();
    await button("保存模型").click();
    const second = page.getByRole("article", { name: "校对版" });
    await expect(second).toContainText("空间默认");
    await expect(second).toContainText("文本：支持（人工填写）");
    await expect(second).toContainText("输入 0 · 输出 未知");
    await expect(page.locator(".model-entry").first()).toContainText("校对版");
    const search = page.getByLabel("筛选模型");
    await search.fill(" ALPHA-0 ");
    await expect(first).toBeVisible();
    await expect(second).toHaveCount(0);
    await search.fill("校对");
    await expect(first).toHaveCount(0);
    await second.getByRole("button", { name: "编辑模型" }).click();
    await dialog.getByLabel("启用模型").uncheck();
    await expect(dialog.getByLabel("设为空间默认模型")).not.toBeChecked();
    await button("保存模型").click();
    await expect(second).toContainText("已停用");
    await expect(search).toHaveValue("校对");
    await search.clear();
    await expect(first).toBeVisible();
    await button("编辑服务商").click();
    await dialog.getByLabel("启用服务商").uncheck();
    await button("保存服务商").click();
    await expect(
        first.getByRole("button", { name: "编辑模型" }),
    ).toBeDisabled();
    await expect(
        second.getByRole("button", { name: "编辑模型" }),
    ).toBeEnabled();
    await button("编辑服务商").click();
    await dialog.getByLabel("启用服务商").check();
    await button("保存服务商").click();
    await expect(first.getByRole("button", { name: "编辑模型" })).toBeEnabled();
    await expect(first).toContainText("已启用");
    await expect(second).toContainText("已停用");
    await button("开启 AI").click();
    await expect(button("刷新清单")).toBeEnabled();
    expect(catalog).toEqual([]);

    // Neither catalog nor probe receives a loopback grant. The E2E server's
    // socket guard independently records any TCP attempt, even to loopback.
    for (const action of ["测试连接", "刷新清单"]) {
        await button(action).click();
        const risk = dialog.getByRole("checkbox", { name: /HTTP 明文/ });
        await expect(risk).not.toBeChecked();
        await risk.check();
        const denied = page.waitForResponse((response) =>
            response.url().endsWith("/ai/catalog"),
        );
        const reloaded = page.waitForResponse(
            (response) =>
                response.url().endsWith("/ai") &&
                response.request().method() === "GET",
        );
        await button("确认" + action).click();
        expect((await reloaded).ok()).toBe(true);
        expect((await denied).status()).toBe(403);
        await expect(
            page.getByRole("alert").filter({ hasText: "未获准" }),
        ).toBeVisible();
    }
    await expect(second).toContainText("已停用");
    await expect(first).toBeVisible();
    await page.getByText("实例放行设置", { exact: true }).click();
    await page.getByLabel("网络类别").selectOption("loopback");
    await button("放行生成内容").click();
    await expect(dialog).toContainText(origin + " · 本机回环 · 生成内容");
    await button("确认放行").click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("checkbox", { name: /HTTP 明文/ }).check();
    await button("确认放行").click();
    await expect(dialog).not.toBeVisible();
    await expect(page.getByLabel("网络类别")).toHaveValue("loopback");
    await expect(button("拒绝生成内容")).toBeVisible();
    await expect(button("放行测试连接")).toBeVisible();
    await expect(button("放行刷新清单")).toBeVisible();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.locator(".model-grants").scrollIntoViewIfNeeded();
    await capture(page, info, "model-grants-desktop");
    await button("关闭 AI").click();
    await expect(button("测试连接")).toBeDisabled();
    await expect(button("刷新清单")).toBeDisabled();
    await page.getByText("出口回执", { exact: true }).click();
    await expect(page.getByText(/最近关闭：.*关闭 AI/)).toBeVisible();
    await expect(page.getByText("最后出站：尚无记录")).toBeVisible();
    await expect(page.getByText(/刷新清单 · 已拒绝/)).toBeVisible();
    await button("编辑服务商").click();
    await connection.selectOption("clear");
    await button("保存服务商").click();
    await expect(page.getByText(/已启用 · 未配置密钥/)).toBeVisible();
    await button("编辑服务商").click();
    await address.fill("http://127.0.0.1:18642/v1");
    await expect(connection).toHaveValue("");
    await connection.selectOption("anonymous");
    await button("保存服务商").click();
    await expect(page.getByText(/已启用 · 匿名连接/)).toBeVisible();
    await page.getByText("实例放行设置", { exact: true }).click();
    await page.getByLabel("网络类别").selectOption("loopback");
    await expect(button("放行生成内容")).toBeVisible();
    expect(catalog).toEqual(["probe", "catalog"]);
    await page.setViewportSize({ width: 390, height: 844 });
    await page
        .getByRole("heading", { name: "发送目标" })
        .scrollIntoViewIfNeeded();
    await capture(page, info, "model-target-narrow");
    await page.getByLabel("视觉风格").selectOption("clarify");
    await page.getByLabel("明暗模式").selectOption("dark");
    await search.scrollIntoViewIfNeeded();
    await capture(page, info, "model-list-dark-narrow");
});

test("S10 响应丢失后重试不重复创建，开关回执不打断编辑，清单只回读站内状态", async ({
    page,
}) => {
    await ownerLogin(page);
    await createTeam(page, "服务商回执组", "响应核对");
    await page
        .getByRole("navigation", { name: "工作空间" })
        .getByRole("link", { name: "空间设置" })
        .click();
    await page.getByText("服务商与模型", { exact: true }).click();
    const button = (name: string) =>
        page.getByRole("button", { name, exact: true });
    const dialog = page.getByRole("dialog");
    await button("添加服务商").click();
    await dialog.getByLabel("服务商名称").fill("核对回环");
    await dialog.getByLabel("基础地址").fill("http://127.0.0.1:18643/v1");
    await dialog.getByLabel("连接凭据").selectOption("replace");
    const key = crypto.randomUUID();
    const password = dialog.getByLabel("新密钥");
    await password.fill(key);
    await page.route(
        "**/ai/providers",
        async (route) => {
            expect((await route.fetch()).ok()).toBe(true);
            await route.abort();
        },
        { times: 1 },
    );
    await button("保存服务商").click();
    await expect(dialog.getByRole("alert")).toContainText("连接中断");
    await expect(password).toHaveValue("");
    await expect(page.getByLabel("当前服务商").locator("option")).toHaveText([
        "核对回环",
    ]);
    await password.fill(key);
    await button("保存服务商").click();
    await expect(page.getByLabel("当前服务商").locator("option")).toHaveText([
        "核对回环",
    ]);

    let release!: () => void;
    const held = new Promise<void>((done) => {
        release = done;
    });
    await page.route(
        "**/ai/control",
        async (route) => {
            const response = await route.fetch();
            await held;
            await route.fulfill({ response });
        },
        { times: 1 },
    );
    await page.getByText("实例放行设置", { exact: true }).click();
    await expect(button("放行生成内容")).toBeEnabled();
    await button("开启 AI").click();
    await expect(button("放行生成内容")).toBeDisabled();
    await button("手填模型").click();
    const model = dialog.getByLabel("模型 ID");
    await model.fill("unsubmitted-model");
    release();
    await expect(
        page.getByText("空间 AI 已开启", { exact: true }),
    ).toBeVisible();
    await expect(model).toHaveValue("unsubmitted-model");
    await page.route(
        "**/ai/models",
        async (route) => {
            expect((await route.fetch()).ok()).toBe(true);
            await route.abort();
        },
        { times: 1 },
    );
    await button("保存模型").click();
    await expect(dialog.getByRole("alert")).toContainText("连接中断");
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(page.locator(".model-entry")).toContainText(
        "unsubmitted-model",
    );

    await page.getByText("实例放行设置", { exact: true }).click();
    await page.getByLabel("网络类别").selectOption("loopback");
    const grants: string[] = [];
    await page.route("**/ai/origins", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        grants.push(route.request().postDataJSON().operationId);
        const response = await route.fetch();
        expect(response.ok()).toBe(true);
        if (grants.length === 1 || grants.length === 2) await route.abort();
        else await route.fulfill({ response });
    });
    await button("放行生成内容").click();
    await dialog.getByRole("checkbox", { name: /HTTP 明文/ }).check();
    await button("确认放行").click();
    await expect(dialog.getByRole("alert")).toContainText("连接中断");
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await button("拒绝生成内容").click();
    await button("确认拒绝").click();
    await expect(dialog.getByRole("alert")).toContainText("连接中断");
    await button("确认拒绝").click();
    await expect(button("放行生成内容")).toBeVisible();
    expect(grants).toHaveLength(3);
    expect(grants[1]).not.toEqual(grants[0]);
    expect(grants[2]).toEqual(grants[1]);

    let requests = 0;
    await page.route("**/ai/catalog", async (route) => {
        requests++;
        expect((await route.fetch()).status()).toBe(403);
        await route.abort();
    });
    await button("刷新清单").click();
    await dialog.getByRole("checkbox", { name: /HTTP 明文/ }).check();
    const reloaded = page.waitForResponse(
        (response) =>
            response.url().endsWith("/ai") &&
            response.request().method() === "GET",
    );
    await button("确认刷新清单").click();
    expect((await reloaded).ok()).toBe(true);
    await expect(page.getByRole("alert")).toContainText("请求结果未确认");
    await expect(page.getByRole("alert")).not.toContainText("原清单已保留");
    await expect(button("刷新清单")).toBeEnabled();
    expect(requests).toBe(1);
    await button("关闭 AI").click();
    await expect(button("刷新清单")).toBeDisabled();
});
