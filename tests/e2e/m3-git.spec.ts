import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { expect, test } from "@playwright/test";
import { capture, ownerLogin } from "./session.ts";
import { localTraffic } from "../support/traffic.ts";
import { boundHeaders } from "../support/bound.ts";
import { gitReferences } from "../../shared/git-reference.ts";
import { itemDetail } from "../../shared/items.ts";

function fixture() {
    const repository = process.env.SIDDHI_GIT_FIXTURE;
    if (!repository || !isAbsolute(repository))
        throw new Error("SIDDHI_GIT_FIXTURE 必须指向测试用本地裸仓库");
    const refs = execFileSync(
        "git",
        ["ls-remote", "--heads", repository, "main", "repair"],
        { encoding: "utf8" },
    );
    const sha = (branch: string) => {
        const value = refs
            .split("\n")
            .find((line) => line.endsWith("\trefs/heads/" + branch))
            ?.split("\t")[0];
        if (!value) throw new Error("测试仓库缺少分支 " + branch);
        return value;
    };
    return { repository, baseline: sha("main"), commit: sha("repair") };
}

test("S07: 人工检出、提交、补丁交付和按提交保留外部回执", async ({
    page,
    baseURL,
}, info) => {
    const { repository, baseline, commit } = fixture();
    expect(commit).not.toBe(baseline);
    const traffic = await localTraffic(new URL(baseURL!).origin, page);
    await ownerLogin(page);
    const title = "新建文档保存响应丢失后按原操作核对";
    await page
        .getByRole("button", { name: "记一件事", exact: true })
        .press("Enter");
    const dialog = page.getByRole("dialog", { name: "记一件事" });
    await dialog.getByLabel("事项标题").fill(title);
    await dialog.getByRole("button", { name: "创建事项" }).press("Enter");
    await expect(page.getByRole("heading", { name: title })).toBeVisible();
    await page.getByRole("button", { name: "开始处理" }).press("Enter");
    await expect(page.getByText("进行中", { exact: true })).toBeVisible();
    const open = () =>
        page.getByText("Git 工作区", { exact: true }).press("Enter");
    await open();
    const git = page.getByRole("region", { name: "Git 工作区" });
    const field = (name: string) => page.getByLabel(name, { exact: true });
    const choice = (name: string) =>
        page.getByRole("combobox", { name, exact: true });
    const submit = (name: string) =>
        page.getByRole("button", { name, exact: true }).press("Enter");
    await submit("新建检出");
    await choice("授权仓库").selectOption(repository);
    await field("分支、标签或提交 SHA").fill("main");
    await field("允许修改").fill("src/save.ts");
    await submit("检出基线");
    await expect(git.getByText(baseline, { exact: true })).toBeVisible();
    await submit("添加候选");
    await choice("提交方式").selectOption("patch");
    const forbidden =
        "diff --git a/private.txt b/private.txt\nnew file mode 100644\n--- /dev/null\n+++ b/private.txt\n@@ -0,0 +1 @@\n+not allowed\n";
    await field("统一差异补丁").fill(forbidden);
    await submit("提交候选");
    await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
    await expect(field("统一差异补丁")).toHaveValue(forbidden);
    await expect(choice("查看候选")).toHaveCount(0);
    await choice("提交方式").selectOption("commit");
    await field("完整提交 SHA").fill(commit);
    await submit("提交候选");
    const diff = git.getByRole("region", { name: "基线与候选差异" });
    await expect(diff).toContainText("diff --git a/src/save.ts b/src/save.ts");
    await expect(git.getByText(commit, { exact: true })).toBeVisible();
    const download = page.waitForEvent("download");
    await git.getByRole("link", { name: "下载补丁" }).press("Enter");
    const patch = await readFile(await (await download).path(), "utf8");
    expect(await diff.textContent()).toBe(patch);
    const remote = execFileSync(
        "git",
        [
            "--git-dir",
            repository,
            "diff",
            "--no-ext-diff",
            baseline,
            commit,
            "--",
            "src/save.ts",
        ],
        { encoding: "utf8" },
    );
    const changes = /^[+-](?!\+\+ |-- ).*$/gm;
    expect(remote).toMatch(/^\+[^+]/m);
    expect(patch.match(changes)).toEqual(remote.match(changes));
    await expect(choice("查看候选").getByRole("option")).toHaveCount(1);
    await capture(page, info, "git-review");
    await git.getByText("登记外部 CI", { exact: true }).press("Enter");
    await field("检查名称").fill("保存回归 AC1");
    await field("外部运行编号").fill("repair-71");
    await choice("检查状态").selectOption("passed");
    await field("检查链接").fill("https://ci.example.org/build/71");
    await submit("保存 CI 回执");
    const ci = git.getByRole("link", { name: "保存回归 AC1" });
    await expect(ci).toHaveAttribute("href", "https://ci.example.org/build/71");
    await expect(git.getByText(/人工登记 · 通过/)).toBeVisible();
    await git.getByText("关联已有 PR 或 MR", { exact: true }).press("Enter");
    const url = "https://git.example.org/team/project/merge_requests/1";
    await field("请求链接").fill(url);
    await submit("保存关联");
    const mr = git.getByRole("link", { name: url });
    await expect(mr).toHaveAttribute("href", url);
    await submit("添加候选");
    await choice("提交方式").selectOption("patch");
    const updated = patch.replace(/^\+(?!\+\+)/m, "+/* second */ ");
    await field("统一差异补丁").fill(updated);
    await submit("提交候选");
    await expect(diff).toContainText("/* second */");
    await expect(ci).toHaveCount(0);
    await expect(mr).toHaveCount(0);
    await page.reload();
    await open();
    await expect(diff).toContainText("/* second */");
    await expect(choice("查看候选").getByRole("option")).toHaveCount(2);
    await page.keyboard.press("Alt+Shift+t");
    await page.setViewportSize({ width: 390, height: 844 });
    await choice("查看候选").selectOption({ index: 1 });
    await expect(ci).toBeVisible();
    await expect(mr).toBeVisible();
    expect(await diff.textContent()).toBe(patch);
    await ci.scrollIntoViewIfNeeded();
    await capture(page, info, "git-history-narrow");
    await choice("查看候选").selectOption({ index: 0 });
    await expect(diff).toContainText("/* second */");
    await expect(ci).toHaveCount(0);
    // Compare two deposited patches with an identical delivery description. The
    // Git panel's selected revision must never stand in for either side.
    const path = new URL(page.url()).pathname;
    const headers = await boundHeaders(page, new URL(baseURL!).origin);
    const read = async () =>
        itemDetail.parse(
            await (await page.request.get("/api/v1" + path)).json(),
        );
    const command = async (type: string, extra: object = {}) => {
        const response = await page.request.post(
            "/api/v1" + path + "/commands",
            {
                headers,
                data: {
                    operationId: crypto.randomUUID(),
                    revision: (await read()).revision,
                    type,
                    ...extra,
                },
            },
        );
        expect(response.ok(), type + " " + response.status()).toBe(true);
    };
    await command("expand");
    const { ownerId } = await read();
    await command("propose", {
        scope: "核验提交与退修补丁",
        exclusions: "不改测试",
        preserve: "保留草稿",
        sourceRevision: null,
        assigneeId: ownerId,
        acceptorId: ownerId,
        conditions: [{ body: "保存响应丢失时查原单", required: true }],
    });
    const agreementId = (await read()).agreements[0].id;
    await command("requestConfirmation", { agreementId });
    await command("activate", { agreementId });
    await command("assign", { assigneeId: ownerId });
    const route = "/api/v1" + path + "/git/revisions";
    const [newer, older] = gitReferences.parse(
        await (await page.request.get(route)).json(),
    );
    for (const version of [older, newer])
        await command("submit", {
            agreementId,
            body: "修复保存",
            implementations: [],
            gitRevisionId: version.id,
        });
    const reads: string[] = [];
    page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname.startsWith(route + "/")) reads.push(url.pathname);
    });
    await page.reload();
    await submit("比较 V1 与 V2");
    expect(reads).toEqual([]);
    await submit("比较代码补丁");
    const comparison = page.getByRole("region", { name: "代码差异" });
    await expect(
        comparison.locator("ins").filter({ hasText: "/* second */" }),
    ).toContainText("/* second */");
    await expect(
        comparison.locator("del").filter({ hasText: "/* second */" }),
    ).toHaveCount(0);
    await expect(comparison).toContainText("修改 · src/save.ts");
    expect(reads.sort()).toEqual(
        [route + "/" + older.id, route + "/" + newer.id].sort(),
    );
    await comparison.scrollIntoViewIfNeeded();
    await capture(page, info, "patch-pair-narrow");
    await submit("比较代码补丁");
    await expect(comparison).not.toContainText("/* second */");
    await traffic(info);
});
