import { expect, test, type Page, type Route } from "@playwright/test";
import { session } from "../../shared/identity.ts";
import { itemDetail } from "../../shared/items.ts";
import { capture, ownerLogin } from "./session.ts";
import { localTraffic } from "../support/traffic.ts";

async function currentItem(page: Page) {
    const path = new URL(page.url()).pathname;
    const response = await page.request.get("/api/v1" + path);
    await expect(response).toBeOK();
    const item = itemDetail.parse(await response.json());
    expect(path).toBe("/items/" + item.id);
    return item;
}

test("S01: personal quick delivery and in-place expansion from the filtered workbench", async ({
    page,
    baseURL,
}, info) => {
    const report = await localTraffic(new URL(baseURL!).origin, page);
    await ownerLogin(page);
    const main = page.getByRole("main");
    const create = main.getByRole("button", { name: "记一件事", exact: true });
    const dialog = page.getByRole("dialog", { name: "记一件事" });
    const back = main.getByRole("link", { name: "返回工作台" });
    const history = main.getByText(/^操作记录 · /);
    const typo = "把帮助页的「帐户」改为「账户」";
    const result = "已改为「账户」，并核对了帮助页标题。";
    const title = "统一导出说明中的账户用词";
    const description = "核对导出步骤和示例，保留示例中的原始文件名。";
    const completed = main.getByRole("link", { name: typo });
    const pending = main.getByRole("link", { name: title });

    async function record(name: string, body?: string) {
        await create.press("Enter");
        await dialog.getByLabel("事项标题").fill(name);
        if (body) {
            await dialog.getByText("补充说明", { exact: true }).press("Enter");
            await dialog.getByLabel("事项说明").fill(body);
        }
        await dialog.getByRole("button", { name: "创建事项" }).press("Enter");
        await expect(
            main.getByRole("heading", { name, exact: true }),
        ).toBeVisible();
        await expect(main.getByText("快速事项", { exact: true })).toBeVisible();
    }

    await record(typo);
    const original = new URL(page.url());
    const readPath = "/api/v1" + original.pathname;
    let hold!: (route: Route) => void;
    const pendingRead = new Promise<Route>((resolve) => {
        hold = resolve;
    });
    await page.route(readPath, hold, { times: 1 });
    await main.getByRole("button", { name: "检查更新" }).click();
    const route = await pendingRead;
    const responseAtCreation = await route.fetch();
    await main.getByLabel("处理结果", { exact: true }).fill(result);
    await main.getByRole("button", { name: "提交处理结果" }).press("Enter");
    const confirm = main.getByRole("button", { name: "确认结果 V1" });
    await expect(confirm).toBeVisible();
    const delayed = page.waitForResponse(
        (r) => new URL(r.url()).pathname === readPath,
    );
    await route.fulfill({ response: responseAtCreation });
    await (await delayed).finished();
    await confirm.dblclick();
    const signed = main.getByText(/^已签署并交付/);
    await expect(signed).toBeVisible();
    await page.reload();
    await expect(signed).toBeVisible();
    await expect(confirm).toHaveCount(0);
    await expect(main.getByText(result, { exact: true })).toBeVisible();
    await history.press("Enter");
    for (const action of ["创建事项", "提交结果", "验收通过"]) {
        await expect(
            main.getByText("甲 · " + action, { exact: true }),
        ).toBeVisible();
    }
    const done = await currentItem(page);
    const response = await page.request.get("/api/v1/session");
    await expect(response).toBeOK();
    const owner = session.parse(await response.json());
    expect(
        owner.workspaces.find((space) => space.id === done.workspaceId),
    ).toMatchObject({
        personal: true,
        role: "owner",
        projects: [],
    });
    expect(done).toMatchObject({
        ownerId: owner.user?.id,
        projectId: null,
        kind: "quick",
        status: "done",
        title: typo,
        agreements: [{ conditions: [{ body: typo }] }],
        candidates: [{ version: 1, body: result, status: "accepted" }],
        rounds: [
            {
                status: "signed",
                signatures: [{ signerId: owner.user?.id, verdict: "accepted" }],
            },
        ],
    });
    await back.press("Enter");
    await expect(completed).toBeVisible();
    await capture(page, info, "quick-workbench");

    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await create.press("Enter");
    await dialog.getByLabel("事项标题").focus();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    await expect(create).toBeFocused();
    await record(title, description);
    const before = await currentItem(page);
    expect(before).toMatchObject({
        workspaceId: done.workspaceId,
        projectId: null,
        kind: "quick",
        title,
        description,
        history: [{ command: "item.create" }],
    });
    await back.press("Enter");
    await expect(pending).toBeVisible();
    await expect(completed).toBeVisible();
    const filter = main.getByLabel("筛选事项");
    await filter.selectOption("pending");
    await expect(filter.locator("option:checked")).toHaveText("待处理");
    await expect(completed).toHaveCount(0);
    await pending.press("Enter");
    await main
        .getByRole("button", { name: "展开为标准事项", exact: true })
        .press("Enter");
    await page
        .getByRole("dialog", { name: "展开为标准事项" })
        .getByRole("button", { name: "确认展开为标准事项" })
        .press("Enter");
    await expect(main.getByText("标准事项", { exact: true })).toBeVisible();
    await expect(main.getByRole("heading", { name: title })).toBeVisible();
    await expect(main.getByText(description, { exact: true })).toBeVisible();
    await history.press("Enter");
    await expect(
        main.getByText("甲 · 创建事项", { exact: true }),
    ).toBeVisible();
    await expect(
        main.getByText("甲 · 展开为标准事项", { exact: true }),
    ).toBeVisible();
    const after = await currentItem(page);
    expect(after).toMatchObject({
        id: before.id,
        kind: "standard",
        title,
        description,
        projectId: null,
        history: [...before.history, { command: "item.expand" }],
    });
    await back.press("Enter");
    await expect(filter).toHaveValue("pending");
    await expect(pending).toBeFocused();
    await expect(completed).toHaveCount(0);
    await capture(page, info, "mobile-quick-workbench");
    await report(info);
});
