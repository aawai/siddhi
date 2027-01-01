import { boundHeaders } from "../support/bound.ts";
import { expect, test } from "@playwright/test";
import { join } from "node:path";
import {
    reviewPage,
    reviewResults,
    type ReviewRow,
} from "../../shared/reviews.ts";
import { capture, createTeam, ownerLogin } from "./session.ts";

test("M2-05 · 双来源同批决定，三风格核对回执并在窄窗恢复冲突草稿", async ({
    page,
    baseURL,
}, info) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await ownerLogin(page);
    const project = await createTeam(page, "双来源联验组", "归档交接联验");
    const dialog = page.getByRole("dialog");
    const close = () => dialog.getByRole("button", { name: "关闭" }).click();
    async function load(file: string, status: string) {
        await page.getByRole("button", { name: "导入历史材料" }).click();
        await dialog
            .getByLabel("导出文件")
            .setInputFiles(
                join(import.meta.dirname, "../fixtures/imports", file),
            );
        await dialog.getByRole("button", { name: "读取材料" }).click();
        await dialog.getByRole("button", { name: "确认导入" }).click();
        await expect(dialog.getByRole("status")).toContainText(status);
        const href = await dialog
            .getByRole("link", { name: "查看导入文档" })
            .getAttribute("href");
        await close();
        return new URL(href!, project).pathname.split("/").at(-1)!;
    }
    const searcher = await load("searcher.zip", "附件已核验 1 份");
    const spec = await load("clarifications.json", "4 个待复核事项");
    const link = page.getByRole("link", { name: "连续复核", exact: true });
    const initial = page.waitForResponse(
        (r) => r.url().includes("/reviews?") && r.request().method() === "GET",
    );
    await link.click();
    await expect(page).toHaveURL(project + "/review");
    const { rows } = reviewPage.parse(await (await initial).json());
    const note = rows.find((r) => r.documentId === searcher)!;
    const changed = rows.find(
        (r) => r.documentId === spec && r.externalId === "A2",
    )!;
    const applied = rows.find(
        (r) => r.documentId === spec && r.externalId === "A4",
    )!;
    const targets = [note, changed, applied];
    expect(targets.map((r) => r.importedState)).toEqual([
        "unverified",
        "clarified",
        "applied",
    ]);
    const sourceText = ["归档材料", "确认两个归档目录。", "请附拷贝回执。"];
    const decisions = [
        "保留原包内可核验的附件",
        "按两个目录归档",
        "先补交摘要再认定落地",
    ];
    // Only seed replies and race the open decision form. All decisions are submitted in the desk.
    async function answer(row: ReviewRow, revision: number, body: string) {
        const { itemId, questionId } = row.basis;
        const response = await page.request.post(
            `/api/v1/items/${itemId}/commands`,
            {
                headers: await boundHeaders(page, new URL(baseURL!).origin),
                data: {
                    operationId: crypto.randomUUID(),
                    type: "answer",
                    questionId,
                    revision,
                    body,
                },
            },
        );
        await expect(response).toBeOK();
    }
    await answer(note, 1, "原包只有一份可读回执");
    await answer(changed, 1, "两份目录均已就绪");
    await answer(applied, 1, "缺少当前修订的摘要");
    const desk = page.locator(".review-desk");
    const queue = desk.getByRole("complementary", { name: "复核队列" });
    const rowButton = (row: ReviewRow) =>
        queue.locator("#rd-" + row.basis.questionId);
    const button = (name: string) =>
        desk.getByRole("button", { name, exact: true });
    const article = desk.getByRole("article");
    const editor = desk.getByRole("textbox", { name: "确认决定" });
    const theme = async (name: string) => {
        await page.keyboard.press("Alt+Shift+t");
        await expect(page.locator("html")).toHaveAttribute("data-theme", name);
    };
    async function source(i: number) {
        const row = targets[i];
        await expect(article.getByRole("heading", { level: 1 })).toHaveText(
            row.title,
        );
        await expect(
            article.locator(".rd-block[data-selected=true]"),
        ).toContainText(sourceText[i]);
        await expect(
            article.getByRole("link", { name: "打开事项" }),
        ).toHaveAttribute("href", `/items/${row.basis.itemId}#source`);
        await expect(article.locator("#review-source")).toContainText(
            row.documentTitle + " · 修订 1",
        );
    }
    const all = queue.getByRole("button", { name: "全部", exact: true });
    await all.click();
    await expect(all).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("html")).toHaveAttribute(
        "data-theme",
        "standard",
    );
    for (const [i, row] of targets.entries()) {
        await rowButton(row).click();
        await source(i);
        await editor.fill(decisions[i]);
        await editor.press("Shift+ArrowLeft");
        await theme("clarify");
        await expect(editor).toBeFocused();
        await expect(editor).toHaveValue(decisions[i]);
        await expect(editor).toHaveJSProperty(
            "selectionStart",
            decisions[i].length - 1,
        );
        await expect(editor).toHaveJSProperty(
            "selectionEnd",
            decisions[i].length,
        );
        await expect(rowButton(row)).toHaveAttribute("aria-current", "true");
        await source(i);
        if (i === 2) await capture(page, info, "journey-clarify-staged");
        await theme("pixel");
        await expect(editor).toBeFocused();
        await expect(editor).toHaveValue(decisions[i]);
        await expect(editor).toHaveJSProperty(
            "selectionStart",
            decisions[i].length - 1,
        );
        await source(i);
        await theme("standard");
        await expect(editor).toBeFocused();
        await button("加入批次").click();
        await expect(rowButton(row)).toContainText("已入批次");
    }
    await answer(changed, 2, "更正：第二份目录还在补齐");
    await button("批量操作 3").click();
    const submitted = page.waitForResponse(
        (r) =>
            r.url().endsWith("/reviews/batch") &&
            r.request().method() === "POST",
    );
    await dialog.getByRole("button", { name: "提交批次（3）" }).click();
    const { results } = reviewResults.parse(await (await submitted).json());
    expect(results.map((r) => (r.ok ? r.receipt.id : r.code))).toEqual([
        note.basis.itemId,
        "ITEM_STALE",
        applied.basis.itemId,
    ]);
    async function checkReceipts() {
        await expect(
            dialog.getByText("逐项回执", { exact: true }),
        ).toBeVisible();
        for (const [i, row] of targets.entries()) {
            const section = dialog
                .locator("section")
                .filter({ hasText: row.title });
            await expect(section).toContainText(
                "操作编号 " + results[i].operationId,
            );
            await expect(section).toContainText(
                i === 1 ? "失败 · 事项版本已变化" : "成功 · 事项 v3",
            );
        }
    }
    await checkReceipts();
    await capture(page, info, "journey-standard-receipts");
    await theme("clarify");
    await checkReceipts();
    await capture(page, info, "journey-clarify-receipts");
    await theme("pixel");
    await checkReceipts();
    await capture(page, info, "journey-pixel-receipts");
    await theme("standard");
    await theme("clarify");
    await close();
    for (const i of [0, 2]) {
        await rowButton(targets[i]).click();
        for (const style of ["pixel", "standard", "clarify"]) {
            await theme(style);
            await source(i);
            await expect(
                article.getByText(decisions[i], { exact: true }),
            ).toBeVisible();
            await expect(
                article.getByText("尚无落地证据", { exact: true }),
            ).toBeVisible();
            await capture(
                page,
                info,
                `journey-${style}-${i === 0 ? "searcher" : "clarifications"}`,
            );
        }
    }
    await rowButton(changed).click();
    await expect(editor).toHaveValue(decisions[1]);
    await expect(desk.getByText("草稿依据", { exact: true })).toBeVisible();
    await expect(
        article.getByText("更正：第二份目录还在补齐", { exact: true }),
    ).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await source(1);
    await button("处理问题").click();
    await expect(editor).toBeFocused();
    for (const style of ["pixel", "standard", "clarify"]) {
        await theme(style);
        await expect(editor).toBeFocused();
        await expect(editor).toHaveValue(decisions[1]);
        await expect(button("仅提交")).toBeDisabled();
        await capture(page, info, `journey-${style}-narrow-conflict`);
    }
    await button("返回原文").click();
    await source(1);
    await button("返回列表").click();
    await expect(rowButton(changed)).toBeFocused();
    await expect(rowButton(changed)).toHaveAttribute("aria-current", "true");
    await expect(all).toHaveAttribute("aria-pressed", "true");
    await expect(queue).toContainText("共 5 条");
    await theme("pixel");
    await expect(rowButton(changed)).toBeFocused();
    await theme("standard");
    await expect(rowButton(changed)).toBeFocused();
    await capture(page, info, "journey-standard-narrow-queue");
    await button("查看回执 3").click();
    await checkReceipts();
    await close();
    await rowButton(changed).click();
    await button("处理问题").click();
    await expect(editor).toHaveValue(decisions[1]);
    await button("已核对差异，沿用草稿").click();
    await editor.fill("补齐第二份目录后再归档");
    await button("仅提交").click();
    await expect(desk.getByRole("status")).toContainText("已保存");
    await button("返回原文").click();
    await source(1);
    await expect(
        article.getByText("补齐第二份目录后再归档", { exact: true }),
    ).toBeVisible();
});
