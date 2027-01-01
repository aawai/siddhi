import { expect, test } from "@playwright/test";
import { isAbsolute } from "node:path";
import { ownerLogin, createTeam, inviteMember } from "./session.ts";
import { boundHeaders } from "../support/bound.ts";
import { itemDetail } from "../../shared/items.ts";
import { session } from "../../shared/identity.ts";

test("S07 · 窄窗键盘进入固定代码并返回，只读仓库没有建分支确认", async ({
    page,
}) => {
    const remote = process.env.SIDDHI_GIT_FIXTURE;
    if (!remote || !isAbsolute(remote)) throw new Error("需要测试用本地裸仓库");
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
    await ownerLogin(page);
    const press = (name: string) =>
        page.getByRole("button", { name, exact: true }).press("Enter");
    await press("记一件事");
    const dialog = page.getByRole("dialog", { name: "记一件事" });
    const title = "核对初始保存逻辑";
    await dialog.getByLabel("事项标题").fill(title);
    await press("创建事项");
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await press("开始处理");
    await expect(page.getByText("进行中", { exact: true })).toBeVisible();
    await page.getByText("Git 工作区", { exact: true }).press("Enter");
    await press("新建检出");
    await page
        .getByRole("combobox", { name: "授权仓库", exact: true })
        .selectOption(remote);
    await page.getByLabel("分支、标签或提交 SHA", { exact: true }).fill("main");
    await page.getByLabel("允许修改", { exact: true }).fill("src/save.ts");
    await press("检出基线");
    await page.getByText("浏览固定版本代码", { exact: true }).press("Enter");
    await press("src/");
    await press("save.ts");
    const code = page.getByRole("region", { name: "src/save.ts" });
    await expect(code).toContainText("const id = await api.create");
    await expect(page.getByRole("button", { name: "test/" })).toHaveCount(0);
    expect(
        await page.evaluate("document.documentElement.scrollWidth<=innerWidth"),
    ).toBe(true);
    await press("返回上级");
    await expect(code).toHaveCount(0);
    await press("返回上级");
    await expect(page.getByRole("button", { name: "src/" })).toBeVisible();
    await page.getByText("远程分支与授权记录", { exact: true }).press("Enter");
    await expect(page.getByText(/当前只读。需要可处理的事项/)).toBeVisible();
    await expect(
        page.getByRole("button", { name: "新建远程分支" }),
    ).toHaveCount(0);
});

test("S05 · 空路径检出按成员的实际操作资格提示", async ({ page, browser }) => {
    const remote = process.env.SIDDHI_GIT_FIXTURE;
    if (!remote || !isAbsolute(remote)) throw new Error("需要测试用本地裸仓库");
    const member = await browser.newPage();
    try {
        await ownerLogin(page);
        await createTeam(page, "基线核对组", "只读检出");
        await inviteMember(page, member, "分支核对乙");
        await page.reload();
        const press = (name: string) =>
            page.getByRole("button", { name, exact: true }).press("Enter");
        await press("记一件事");
        const dialog = page.getByRole("dialog", { name: "记一件事" });
        await dialog.getByLabel("事项标题").fill("仅记录固定基线");
        await press("创建事项");
        await page.getByText("Git 工作区", { exact: true }).press("Enter");
        await press("新建检出");
        await page
            .getByRole("combobox", { name: "授权仓库", exact: true })
            .selectOption(remote);
        await page
            .getByLabel("分支、标签或提交 SHA", { exact: true })
            .fill("main");
        await page.getByLabel("允许修改", { exact: true }).fill("");
        await press("检出基线");
        await page
            .getByText("浏览固定版本代码", { exact: true })
            .press("Enter");
        await expect(
            page.getByText(/请新建检出并指定允许修改的路径/),
        ).toBeVisible();
        await member.goto(page.url());
        await member.getByText("Git 工作区", { exact: true }).press("Enter");
        await member
            .getByText("浏览固定版本代码", { exact: true })
            .press("Enter");
        await expect(
            member.getByText(/请联系事项负责人或执行人补充检出路径/),
        ).toBeVisible();
        await expect(
            member.getByRole("button", { name: "新建检出" }),
        ).toHaveCount(0);
        await expect(
            member.getByText(/请新建检出并指定允许修改的路径/),
        ).toHaveCount(0);
    } finally {
        await member.close();
    }
});

test("S05 · 另一端移交负责人后保留本页草稿，拒绝后不再循环查询恢复记录", async ({
    page,
    browser,
    baseURL,
}) => {
    const member = await browser.newPage();
    const other = await page.context().newPage();
    const origin = new URL(baseURL!).origin;
    try {
        await ownerLogin(page);
        await createTeam(page, "分支移交组", "恢复回执移交");
        const handle = "核对接手人";
        await inviteMember(page, member, handle);
        await page.reload();
        const press = (name: string) =>
            page.getByRole("button", { name, exact: true }).press("Enter");
        await press("记一件事");
        await page
            .getByRole("dialog", { name: "记一件事" })
            .getByLabel("事项标题")
            .fill("移交后保留处理草稿");
        await press("创建事项");
        await press("开始处理");
        const draft = page.getByLabel("处理结果", { exact: true });
        const text = "尚未提交的核对说明";
        await draft.fill(text);
        const path = new URL(page.url()).pathname;
        await other.goto(page.url());
        const current = itemDetail.parse(
            await (await other.request.get(origin + "/api/v1" + path)).json(),
        );
        const target = session.parse(
            await (await member.request.get(origin + "/api/v1/session")).json(),
        );
        const moved = await other.request.post(
            origin + "/api/v1" + path + "/transfer-owner",
            {
                headers: await boundHeaders(other, origin),
                data: {
                    operationId: crypto.randomUUID(),
                    revision: current.revision,
                    toId: target.user!.id,
                    progress: "待核对分支",
                    blockers: "",
                    next: "查看历史回执",
                },
            },
        );
        expect(moved.ok()).toBe(true);
        const deniedPath = "/api/v1" + path + "/git/recovered-branches";
        let reads = 0;
        page.on("request", (request) => {
            if (new URL(request.url()).pathname === deniedPath) reads++;
        });
        const toggle = page.getByText("Git 工作区", { exact: true });
        const denied = page.waitForResponse(
            (response) => new URL(response.url()).pathname === deniedPath,
        );
        await toggle.press("Enter");
        expect((await denied).status()).toBe(404);
        await expect(
            page.getByRole("button", { name: "查看最新事项" }),
        ).toBeVisible();
        const paused = page.getByText(/恢复记录访问权限已变化/);
        await expect(paused).toBeVisible();
        await expect(draft).toHaveValue(text);
        await toggle.press("Enter");
        await expect(paused).toHaveCount(0);
        await toggle.press("Enter");
        await expect(paused).toBeVisible();
        await expect(draft).toHaveValue(text);
        expect(reads).toBe(1);
        await press("查看最新事项");
        await expect(
            page.getByText("负责人 · " + handle, { exact: true }),
        ).toBeVisible();
        await expect(paused).toHaveCount(0);
        await expect(page.getByText(/只读模式，可审阅已有差异/)).toBeVisible();
        expect(reads).toBe(1);
    } finally {
        await other.close();
        await member.close();
    }
});
