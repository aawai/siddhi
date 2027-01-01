import { expect, test, type Page, type Request } from "@playwright/test";
import { documentDetail, saveDocument } from "../../shared/documents.ts";
import { editor, save, uncertainCreate } from "../support/pending-create.ts";
import {
    capture,
    createTeam,
    inviteMember,
    ownerLogin,
    password,
} from "./session.ts";

const title = (page: Page) => page.getByLabel("文档标题");
const drafts = (page: Page) => page.getByRole("region", { name: "本机草稿" });
function writes(page: Page) {
    const sent: Request[] = [];
    page.on("request", (request) => {
        if (
            request.method() === "POST" &&
            /^\/api\/v1\/documents(?:\/[a-f\d-]+)?$/.test(
                new URL(request.url()).pathname,
            )
        )
            sent.push(request);
    });
    return sent;
}
async function create(page: Page) {
    await page.getByRole("link", { name: "写文档" }).click();
    await title(page).fill("操作规范");
    await editor(page).fill("共同原文");
    await save(page).click();
    await expect(page).toHaveURL(/\/documents\/[a-f\d-]+$/);
    await expect(
        page.getByText("修订 1 · 已保存", { exact: true }),
    ).toBeVisible();
    return page.url();
}
async function latest(page: Page) {
    const response = await page.request.get(
        "/api/v1" + new URL(page.url()).pathname,
    );
    await expect(response).toBeOK();
    return documentDetail.parse(await response.json());
}
async function closeDraft(page: Page) {
    await expect(page.getByText(/已加密保留本机草稿/)).toBeVisible();
    await page.close();
}

test("S06 损坏分支不阻断正文或其他草稿，须确认才能单独丢弃", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    await createTeam(page, "分支隔离小组", "损坏恢复");
    const path = await create(page);
    await title(page).fill("");
    await editor(page).fill("仍可恢复的分支");
    await closeDraft(page);
    const next = await context.newPage();
    await next.goto(path);
    await expect(drafts(next)).toContainText("仍可恢复的分支");
    await next.evaluate(`new Promise((resolve, reject) => {
        const opened = indexedDB.open("siddhi.document-drafts");
        opened.onerror = () => reject(opened.error);
        opened.onsuccess = () => {
            const db = opened.result;
            const tx = db.transaction("branches", "readwrite");
            const table = tx.objectStore("branches");
            const rows = table.getAll();
            rows.onsuccess = () => table.add({...rows.result[0], writer:"01930799-74d1-7ba7-8686-cc1c1a1c0090",cipher:"damaged"});
            tx.onabort = () => reject(tx.error);
            tx.oncomplete = () => { db.close(); resolve(); };
        };
    })`);
    const posts = writes(next);
    await next.reload();
    await expect(editor(next)).toHaveText("共同原文");
    await expect(drafts(next)).toContainText("仍可恢复的分支");
    const discard = next.getByRole("button", { name: "丢弃无法验证的草稿" });
    next.once("dialog", (dialog) => dialog.dismiss());
    await discard.click();
    await expect(discard).toBeVisible();
    next.once("dialog", (dialog) => dialog.accept());
    await discard.click();
    await expect(discard).toHaveCount(0);
    await next.reload();
    await expect(drafts(next)).toContainText("仍可恢复的分支");
    await expect(discard).toHaveCount(0);
    await drafts(next).getByRole("button", { name: "恢复到编辑器" }).click();
    await expect(editor(next)).toHaveText("仍可恢复的分支");
    expect(posts).toHaveLength(0);
});

test("S06 首次明确共享，重开草稿仅到编辑器，组合输入与源码期间不自动提交", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    await createTeam(page, "本机草稿小组", "键盘校订");
    await page.getByRole("link", { name: "写文档" }).click();
    const sent = writes(page);
    await title(page).fill("私人构思");
    await editor(page).fill("尚未确认范围");
    await page.waitForTimeout(2100);
    expect(sent).toHaveLength(0);
    const path = page.url();
    await closeDraft(page);
    const reopened = await context.newPage();
    const posts = writes(reopened);
    await reopened.goto(path);
    await expect(drafts(reopened)).toContainText("尚未确认范围");
    await expect(title(reopened)).toHaveValue("");
    await drafts(reopened)
        .getByRole("button", { name: "恢复到编辑器" })
        .click();
    await expect(editor(reopened)).toHaveText("尚未确认范围");
    await reopened.getByRole("checkbox", { name: "仅自己可见" }).check();
    await save(reopened).click();
    await expect(
        reopened.getByText("修订 1 · 已保存", { exact: true }),
    ).toBeVisible();
    expect(posts).toHaveLength(1);
    expect((await latest(reopened)).private).toBe(true);
    await title(reopened).dispatchEvent("compositionstart");
    await title(reopened).fill("组合中");
    await reopened.waitForTimeout(2100);
    expect(posts).toHaveLength(1);
    await title(reopened).dispatchEvent("compositionend");
    await reopened
        .getByRole("button", { name: "Markdown", exact: true })
        .click();
    await reopened
        .getByRole("textbox", { name: "Markdown 源码" })
        .fill("未应用");
    await reopened.waitForTimeout(2100);
    expect(posts).toHaveLength(1);
    await reopened.getByRole("button", { name: "取消", exact: true }).click();
    await title(reopened).fill("最后修改");
    await editor(reopened).fill("最新输入");
    await expect(
        reopened.getByText("修订 2 · 已保存", { exact: true }),
    ).toBeVisible();
    expect(posts).toHaveLength(2);
    expect((await latest(reopened)).title).toBe("最后修改");
});

test("S06 组字的中间值等于原文，窗口中断仍能恢复组字前草稿", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    const path = await create(page);
    await title(page).fill("组字前已写入的标题");
    await expect(page.getByText(/已加密保留本机草稿/)).toBeVisible();
    await title(page).dispatchEvent("compositionstart");
    await title(page).fill("操作规范");
    await expect(
        page.getByText("有未保存的编辑", { exact: true }),
    ).toBeVisible();
    await closeDraft(page);
    const reopened = await context.newPage();
    await reopened.goto(path);
    await expect(drafts(reopened)).toContainText("组字前已写入的标题");
    await drafts(reopened)
        .getByRole("button", { name: "恢复到编辑器" })
        .click();
    await expect(title(reopened)).toHaveValue("组字前已写入的标题");
    expect((await latest(reopened)).revision).toBe(1);
});

test("S06 离线自动保存失败，重开只查单，远端变化后显式重比再恢复", async ({
    page,
    context,
}, info) => {
    await ownerLogin(page);
    const path = await create(page);
    const remote = await context.newPage();
    await remote.goto(path);
    await expect(editor(remote)).toHaveText("共同原文");
    await context.setOffline(true);
    await editor(page).fill("早先未发送的段落");
    await expect(page.getByRole("button", { name: "继续核对" })).toBeEnabled();
    await editor(page).fill("超时后的最后一句");
    await closeDraft(page);
    await context.setOffline(false);
    await editor(remote).fill("远端第一次校订");
    await save(remote).click();
    await expect(
        remote.getByText("修订 2 · 已保存", { exact: true }),
    ).toBeVisible();
    const next = await context.newPage();
    const sent = writes(next);
    const checked = next.waitForResponse(
        /\/receipts\/document\.save\/[^/]+\/check\?/,
    );
    await next.goto(path);
    expect((await checked).request().postData()).toBe("null");
    await expect(drafts(next)).toContainText("超时后的最后一句");
    await expect(drafts(next)).toContainText("远端第一次校订");
    await expect(editor(next)).toHaveText("远端第一次校订");
    await editor(remote).fill("远端第二次校订");
    await save(remote).click();
    await expect(
        remote.getByText("修订 3 · 已保存", { exact: true }),
    ).toBeVisible();
    const restore = drafts(next).getByRole("button", { name: "恢复到编辑器" });
    await restore.click();
    await expect(drafts(next)).toContainText("远端第二次校订");
    await next.setViewportSize({ width: 390, height: 844 });
    await capture(next, info, "offline-recovery");
    await restore.click();
    await expect(editor(next)).toHaveText("超时后的最后一句");
    await next.waitForTimeout(2100);
    expect(sent).toHaveLength(0);
    await save(next).click();
    await expect(
        next.getByText("修订 4 · 已保存", { exact: true }),
    ).toBeVisible();
    expect(sent).toHaveLength(1);
    expect(saveDocument.parse(sent[0]!.postDataJSON()).base.revision).toBe(3);
});

test("S05 换账号和项目撤权均不可恢复，重新授权后仍须核对原创建", async ({
    page,
    browser,
    context,
}) => {
    const owner = await browser.newPage();
    try {
        await ownerLogin(owner);
        const project = await createTeam(owner, "恢复边界小组", "草稿权限");
        const member = "重开恢复核验人";
        await inviteMember(owner, page, member);
        await owner.reload();
        await owner
            .getByRole("link", { name: "空间设置", exact: true })
            .first()
            .click();
        const grant = owner.getByRole("checkbox", { name: member });
        await page.goto(project);
        await page.getByRole("link", { name: "写文档" }).click();
        const path = page.url();
        const { checks } = await uncertainCreate(
            page,
            "机密标题",
            "第一次确认的版本",
        );
        await editor(page).fill("仅本机可见的后续记录");
        await closeDraft(page);
        const next = await context.newPage();
        const sent = writes(next);
        async function switchTo(handle: string) {
            const response = await context.request.post("/api/v1/login", {
                headers: { Origin: new URL(path).origin },
                data: { handle, password },
            });
            await expect(response).toBeOK();
            await next.goto(path);
        }
        await switchTo("甲");
        await expect(editor(next)).toHaveText("");
        await expect(drafts(next)).toHaveCount(0);
        await grant.click();
        await expect(grant).not.toBeChecked();
        await switchTo(member);
        await expect(
            next.getByRole("heading", { name: "内容不可用" }),
        ).toBeVisible();
        await expect(next.locator("body")).not.toContainText(
            "仅本机可见的后续记录",
        );
        await grant.click();
        await expect(grant).toBeChecked();
        const checked = next.waitForResponse(checks[0]!);
        await next.reload();
        expect((await checked).request().postData()).toBe("null");
        await expect(editor(next)).toHaveText("第一次确认的版本");
        await expect(drafts(next)).toContainText("仅本机可见的后续记录");
        // Revoke between preview and recovery; the browser still holds the old session view.
        const authority = /\/draft-key\?/;
        await next.route(
            authority,
            async (route) => {
                await grant.click();
                await expect(grant).not.toBeChecked();
                await route.continue();
            },
            { times: 1 },
        );
        const denied = next.waitForResponse(authority);
        await drafts(next)
            .getByRole("button", { name: "恢复到编辑器" })
            .click();
        expect((await denied).status()).toBe(404);
        await expect(drafts(next)).toHaveCount(0);
        await expect(editor(next)).toHaveCount(0);
        await expect(next.locator("body")).not.toContainText(
            "仅本机可见的后续记录",
        );
        expect(sent).toHaveLength(0);
    } finally {
        await owner.close();
    }
});

test("S06 历史恢复保留在用块，退役块换新编号，比较后竞写不得覆盖", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    // Miss invalidations to exercise a real compare/write race.
    await page.route("**/documents/*/live?*", (route) => route.abort());
    const path = await create(page);
    await editor(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.press("Enter");
    await page.keyboard.insertText("将要移除的段落");
    await save(page).click();
    await expect(
        page.getByText("修订 2 · 已保存", { exact: true }),
    ).toBeVisible();
    const prior = await latest(page);
    await editor(page).click();
    await page.keyboard.press("Control+End");
    await page.keyboard.press("Shift+Home");
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Backspace");
    await save(page).click();
    await expect(
        page.getByText("修订 3 · 已保存", { exact: true }),
    ).toBeVisible();
    expect((await latest(page)).body.content).toHaveLength(1);
    await page.getByText(/修订记录 · 3/).click();
    const compare = page.getByRole("button", { name: "比较修订 2 与最新正文" });
    await compare.click();
    const panel = page.getByRole("region", { name: "修订比较" });
    await expect(panel.locator("del")).toContainText("将要移除的段落");
    const other = await context.newPage();
    await other.goto(path);
    await title(other).fill("竞写修订");
    await save(other).click();
    await expect(
        other.getByText("修订 4 · 已保存", { exact: true }),
    ).toBeVisible();
    await panel.getByRole("button", { name: "恢复修订 2 到编辑器" }).click();
    await save(page).click();
    await expect(
        page.getByRole("alert").filter({ hasText: "文档已被修改" }),
    ).toContainText("竞写修订");
    expect((await latest(page)).revision).toBe(4);
    await page
        .getByRole("button", { name: "保留草稿，基于新版继续编辑" })
        .click();
    await save(page).click();
    await expect(
        page.getByText("修订 5 · 已保存", { exact: true }),
    ).toBeVisible();
    const restored = await latest(page);
    expect(restored.body.content[0]).toEqual(prior.body.content[0]);
    expect(restored.body.content[1]!.content).toEqual(
        prior.body.content[1]!.content,
    );
    expect(restored.body.content[1]!.attrs.blockId).not.toBe(
        prior.body.content[1]!.attrs.blockId,
    );
    expect(restored.versions.map((v) => v.revision).sort()).toEqual([
        1, 2, 3, 4, 5,
    ]);
});
async function holdNextCheckpoint(page: Page) {
    // Hold only the completion notification for the next real read/write
    // transaction. The editor can keep receiving input before the checkpoint returns.
    await page.evaluate(`(() => {
        const proto = IDBTransaction.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(proto, "oncomplete");
        Object.defineProperty(proto, "oncomplete", {...descriptor, set(callback){
            if(this.mode !== "readwrite" || this.db.name !== "siddhi.document-drafts") return descriptor.set.call(this,callback);
            Object.defineProperty(proto,"oncomplete",descriptor);
            descriptor.set.call(this, function(event){ window.deliverCheckpoint=()=>callback.call(this,event); });
        }});
    })()`);
}

test("S06 撤销须等迟到的写入和清理完成，清理期间的新编辑仍能恢复", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    const path = await create(page);
    const posts = writes(page);
    const saved = page.getByText("修订 1 · 已保存", { exact: true });
    const clearing = page.getByText("正在清理本机草稿…", { exact: true });
    await holdNextCheckpoint(page);
    await title(page).fill("");
    await page.waitForFunction(
        "typeof window.deliverCheckpoint === 'function'",
    );
    await title(page).fill("操作规范");
    await expect(clearing).toBeVisible();
    await expect(saved).toHaveCount(0);
    await page.evaluate("window.deliverCheckpoint()");
    await expect(saved).toBeVisible();
    await page.reload();
    await expect(editor(page)).toHaveText("共同原文");
    await expect(drafts(page)).toHaveCount(0);

    await title(page).fill("");
    await expect(page.getByText(/已加密保留本机草稿/)).toBeVisible();
    await holdNextCheckpoint(page);
    await title(page).fill("操作规范");
    await page.waitForFunction(
        "typeof window.deliverCheckpoint === 'function'",
    );
    await expect(clearing).toBeVisible();
    await title(page).fill("");
    await editor(page).fill("撤销后继续写入的段落");
    await page.evaluate("window.deliverCheckpoint()");
    await closeDraft(page);
    expect(posts).toHaveLength(0);
    const next = await context.newPage();
    await next.goto(path);
    await expect(drafts(next)).toContainText("撤销后继续写入的段落");
    await expect(editor(next)).toHaveText("共同原文");
});
test("S06 本机检查点落盘期间发生新编辑和组字，中断后恢复最后一次完整输入", async ({
    page,
    context,
}) => {
    await ownerLogin(page);
    const path = await create(page);
    const posts = writes(page);
    await title(page).fill("自动保存的标题");
    await expect(page.getByText(/已加密保留本机草稿/)).toBeVisible();
    await holdNextCheckpoint(page);
    await page.waitForFunction(
        "typeof window.deliverCheckpoint === 'function'",
    );
    await title(page).fill("最后完成的标题");
    await title(page).dispatchEvent("compositionstart");
    await title(page).fill("尚未选定的组字");
    await page.evaluate("window.deliverCheckpoint()");
    await closeDraft(page);
    expect(posts).toHaveLength(0);
    const next = await context.newPage();
    await next.goto(path);
    await expect(drafts(next)).toContainText("最后完成的标题");
    await drafts(next).getByRole("button", { name: "恢复到编辑器" }).click();
    await expect(title(next)).toHaveValue("最后完成的标题");
    expect((await latest(next)).revision).toBe(1);
});
