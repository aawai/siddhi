import assert from "node:assert/strict";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { cases, firstDraft, reason, rule } from "../support/delivery.ts";
import { account, samplePassword } from "../support/identity.ts";
import {
    blankWriter,
    documents,
    editor,
    uncertainCreate,
} from "../support/pending-create.ts";
import type { Sample } from "./continuity-sample.ts";

export async function interruptEditor(
    page: Page,
    origin: string,
    sample: Sample,
    proof: string | undefined,
) {
    const traffic = { requests: 0, external: 0, edits: 0 };
    const context = page.context();
    await context.route("**/*", (route) => {
        traffic.requests++;
        if (new URL(route.request().url()).origin === origin)
            return route.continue();
        traffic.external++;
        return route.abort();
    });
    await context.routeWebSocket(/.*/, async (socket) => {
        traffic.external++;
        await socket.close();
    });
    context.on("request", (request) => {
        if (
            request.method() === "POST" &&
            /^\/api\/v1\/documents(?:\/[a-f0-9-]+)?$/.test(
                new URL(request.url()).pathname,
            )
        )
            traffic.edits++;
    });
    await page.goto(origin);
    await page.getByLabel("账号名").fill("甲");
    await page.getByLabel("口令").fill(samplePassword);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    await page.getByRole("link", { name: "写文档" }).click();
    const { checks, writes, original } = await uncertainCreate(
        page,
        "恢复点之后的创建",
        "丢失响应时禁止重新派发",
    );
    const source = origin + "/documents/" + sample.signed.source!.documentId;
    // An incomplete title deliberately prevents autosave; reopen from disk
    // before switching to prove this is a recoverable branch, not just DOM text.
    const draft = await context.newPage();
    await draft.goto(source);
    await expect(editor(draft)).toHaveText(rule);
    await draft.getByLabel("文档标题").fill("");
    const marker = "仅旧代次可见的校订";
    await editor(draft).fill(marker);
    await expect(draft.getByText(/已加密保留本机草稿/)).toBeVisible();
    await draft.reload();
    await expect(draft.getByRole("region", { name: "本机草稿" })).toContainText(
        marker,
    );
    if (proof) await draft.screenshot({ path: join(proof, "t1-draft.png") });
    await draft.close();
    const snapshots = /\/api\/v1\/workspaces\/[^/]+\/inbox\?/;
    await page.route(snapshots, (route) => route.abort("internetdisconnected"));
    return async () => {
        // Update only the shared session cookie. The old writer must send its
        // original epoch before a reconnecting inbox can reset the page.
        const login = await page.request.post(origin + "/api/v1/login", {
            headers: { Origin: origin },
            data: account("甲"),
        });
        await expect(login).toBeOK();
        const checking = page.waitForResponse(checks[0]);
        await page.getByRole("button", { name: "继续核对" }).click();
        const result = await checking;
        assert.equal(
            result.request().headers()["x-expected-epoch"],
            sample.epoch,
        );
        assert.equal(result.status(), 401);
        const { error } = await result.json();
        assert.equal(error.code, "EPOCH_CHANGED");
        await blankWriter(page);
        await page.unroute(snapshots);
        const inbox = page.waitForResponse(
            (r) => snapshots.test(r.url()) && r.ok(),
        );
        await page.reload();
        await blankWriter(page);
        await inbox;
        assert.deepEqual(await documents(page, original.workspaceId), []);
        if (proof)
            await page.screenshot({ path: join(proof, "t2-writer.png") });
        const ready = page.waitForResponse(
            (r) => r.url().includes("/draft-key?") && r.ok(),
        );
        await page.goto(source);
        await ready;
        await expect(editor(page)).toHaveText(rule);
        await expect(
            page.getByRole("region", { name: "本机草稿" }),
        ).toHaveCount(0);
        await expect(page.locator("body")).not.toContainText(marker);
        if (proof)
            await page.screenshot({ path: join(proof, "t2-document.png") });
        await page.goto(origin + "/items/" + sample.signed.id);
        await expect(page.getByText("已签署并交付 V2")).toBeVisible();
        await page.getByText("查看历史版本", { exact: true }).click();
        for (const text of [firstDraft, reason, "已核对：" + cases[1]])
            await expect(
                page.getByText(text, { exact: true }).last(),
            ).toBeVisible();
        await page
            .getByText(reason, { exact: true })
            .last()
            .scrollIntoViewIfNeeded();
        if (proof)
            await page.screenshot({ path: join(proof, "t2-history.png") });
        assert.deepEqual(checks, [checks[0], checks[0]]);
        assert.deepEqual(writes, ["/api/v1/documents"]);
        assert.equal(traffic.edits, 1);
        assert.equal(traffic.external, 0);
        assert.ok(traffic.requests > 0);
        return {
            operationId: original.operationId,
            checks: checks.length,
            writes,
            epochError: error.code,
            traffic,
        };
    };
}
