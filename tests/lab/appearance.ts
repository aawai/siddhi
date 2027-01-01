// node --import ./scripts/offline.ts --import reylo/register tests/lab/appearance.ts <evidence directory>
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { chromium, expect, type Page, type Locator } from "@playwright/test";
import { itemDetail } from "../../shared/items.ts";
import { reviewResults } from "../../shared/reviews.ts";
import { openDatabase } from "../../src/database/instance.ts";
import { listen } from "../../src/server.ts";
import { dataRoot } from "../support/database.ts";
import { samplePassword } from "../support/identity.ts";
import { editor, save } from "../support/pending-create.ts";
import { evidence, themes } from "./appearance-evidence.ts";
import { appearanceFixture } from "./appearance-fixture.ts";

async function preferences(page: Page, scheme: "light" | "dark") {
    const style = page.getByLabel("视觉风格");
    const mode = page.getByLabel("明暗模式");
    const other = scheme === "dark" ? "light" : "dark";
    const ink = () =>
        page.evaluate<string>(
            "getComputedStyle(document.documentElement).color",
        );
    await expect(mode).toHaveValue("system");
    const initial = await ink();
    await page.emulateMedia({ colorScheme: other, reducedMotion: "reduce" });
    await expect.poll(ink).not.toBe(initial);
    const changed = await ink();
    await mode.selectOption(scheme);
    await expect.poll(ink).toBe(initial);
    await style.selectOption({ label: "Searcher 像素" });
    await page.reload();
    await expect(style).toHaveValue("pixel");
    await expect(mode).toHaveValue(scheme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", "pixel");
    await page.keyboard.press("Alt+Shift+t");
    await expect(style).toHaveValue("standard");
    await expect.poll(ink).toBe(initial);
    return {
        system: scheme,
        initial,
        switchedTo: other,
        changed,
        remembered: scheme,
        rememberedTheme: "pixel",
    };
}

type VisibleControl = {
    ownerDocument: {
        defaultView: {
            visualViewport: {
                width: number;
                height: number;
                scale: number;
                offsetTop: number;
                offsetLeft: number;
            };
            getComputedStyle: (element: unknown) => {
                color: string;
                backgroundColor: string;
                boxShadow: string;
            };
        };
        documentElement: unknown;
        elementFromPoint: (x: number, y: number) => unknown;
    };
    scrollIntoView(opts: {
        block: string;
        inline: string;
        behavior: string;
    }): void;
    closest(selector: string): VisibleControl;
    querySelector(selector: string): VisibleControl;
    getBoundingClientRect(): {
        left: number;
        top: number;
        width: number;
        height: number;
    };
    contains(element: unknown): boolean;
};
async function zoomFrame(page: Page, target: Locator, path: string) {
    const result = await target.evaluate((element) => {
        const el = element as VisibleControl;
        const document = el.ownerDocument;
        const { visualViewport } = document.defaultView;
        el.scrollIntoView({
            block: "center",
            inline: "center",
            behavior: "instant",
        });
        const v = visualViewport,
            r = el.getBoundingClientRect();
        const x = r.left + r.width / 2,
            y = r.top + r.height / 2;
        const ok =
            x >= v.offsetLeft &&
            x < v.offsetLeft + v.width &&
            y >= v.offsetTop &&
            y < v.offsetTop + v.height &&
            el.contains(document.elementFromPoint(x, y));
        return {
            ok,
            scale: v.scale,
            x: x - v.offsetLeft,
            y: y - v.offsetTop,
            height: v.height,
            width: v.width,
        };
    });
    await page.screenshot({ path });
    expect(result).toMatchObject({ ok: true, scale: 2 });
    return result;
}

async function zoomText(page: Page, target: Locator, path: string) {
    const session = await page.context().newCDPSession(page);
    try {
        await session.send("Emulation.setPageScaleFactor", {
            pageScaleFactor: 2,
        });
        return await zoomFrame(page, target, path);
    } finally {
        await session.send("Emulation.setPageScaleFactor", {
            pageScaleFactor: 1,
        });
        await session.detach();
        await page.waitForFunction("visualViewport.scale === 1");
    }
}

// Exercise the browser's IME and pinch zoom with keyboard-only submission.
// Use the personal workspace so the shared unanswered review fixture is unchanged.
async function zoom(page: Page, output: string, label: string) {
    const session = await page.context().newCDPSession(page);
    await page.goto("/");
    const root = page.locator("html");
    const dialog = page.getByRole("dialog", { name: "记一件事" });
    const title = dialog.getByLabel("事项标题");
    const create = page.getByRole("button", { name: "记一件事", exact: true });
    const submit = dialog.getByRole("button", {
        name: "创建事项",
        exact: true,
    });
    const text = "缩放和中文输入 · " + label;
    const png = label + "-zoom.png";
    try {
        await create.press("Enter");
        await expect(title).toBeFocused();
        await session.send("Input.imeSetComposition", {
            text: "缩放",
            selectionStart: 2,
            selectionEnd: 2,
        });
        await expect(title).toHaveValue("缩放");
        await page.keyboard.press("Alt+Shift+t");
        await expect(root).toHaveAttribute("data-theme", "standard");
        await session.send("Input.insertText", { text });
        await expect(root).toHaveAttribute("data-theme", "clarify");
        await page.keyboard.press("Alt+Shift+t");
        await expect(root).toHaveAttribute("data-theme", "pixel");
        await expect(title).toHaveValue(text);
        await expect(title).toBeFocused();
        await expect(dialog).toHaveCSS("box-shadow", /5px 5px/);
        await page.screenshot({
            path: join(output, label + "-pixel-dialog.png"),
        });
        await session.send("Emulation.setPageScaleFactor", {
            pageScaleFactor: 2,
        });
        await page.keyboard.press("Tab");
        await page.keyboard.press("Tab");
        await expect(submit).toBeFocused();
        const hit = await zoomFrame(page, submit, join(output, png));
        await page.keyboard.press("Enter");
        await expect(
            page.getByRole("heading", { name: text, exact: true }),
        ).toBeVisible();
        await page.keyboard.press("Alt+Shift+t");
        await expect(root).toHaveAttribute("data-theme", "standard");
        return {
            png,
            hit,
            keys: ["Enter", "Tab", "Tab", "Enter"],
            composition: "Chromium Input.imeSetComposition → commit",
            submitted: text,
        };
    } finally {
        await session.send("Emulation.setPageScaleFactor", {
            pageScaleFactor: 1,
        });
        await session.detach();
        await page.waitForFunction("visualViewport.scale === 1");
    }
}

test("S19 · 三种外观实屏与连续复核（独立走查，不作性能基线）", async (t) => {
    const output = process.argv[2];
    assert.ok(output, "需要证据目录");
    assert.equal(process.env.REYLO_OFFLINE, "1", "请先加载 scripts/offline.ts");
    await mkdir(output, { recursive: true, mode: 0o700 });
    const cases: object[] = [];
    const failures: string[] = [];
    const summary = {
        purpose: "S19 usability walkthrough",
        performanceBaseline: false,
        chromium: "",
        cases,
        failures,
    };
    const cleanup: (() => Promise<void>)[] = [];
    t.after(async () => {
        for (const close of cleanup.reverse()) await close();
    });
    let stage = "启动隔离实例";
    try {
        const db = await openDatabase(await dataRoot(t));
        cleanup.push(db.stop);
        const server = await listen({
            database: () => db,
            ready: db.ready,
            port: 0,
            log: () => {},
        });
        cleanup.push(server.stop);
        const origin = "http://127.0.0.1:" + server.port;
        stage = "创建联验数据";
        const fixture = await appearanceFixture(origin);
        const [first, second] = fixture.items;
        stage = "启动 Chromium";
        const browser = await chromium.launch();
        cleanup.push(() => browser.close());
        summary.chromium = browser.version();
        for (const viewport of [
            { width: 1440, height: 900 },
            { width: 390, height: 844 },
        ]) {
            const narrow = viewport.width === 390;
            for (const scheme of ["light", "dark"] as const) {
                const label = `${viewport.width}x${viewport.height}-${scheme}`;
                stage = label + " 登录";
                const context = await browser.newContext({
                    baseURL: origin,
                    viewport,
                    colorScheme: scheme,
                    reducedMotion: "reduce",
                    serviceWorkers: "block",
                });
                context.setDefaultTimeout(10000);
                const page = await context.newPage();
                const { networkGuard, cycle, capture, report } = evidence(
                    page,
                    output,
                    scheme,
                );
                const extra: Record<string, unknown> = {};
                cases.push({ ...report, extra });
                const button = (name: string) =>
                    page.getByRole("button", { name, exact: true });
                const html = page.locator("html");
                try {
                    await networkGuard(origin);
                    await page.goto("/");
                    await page.getByLabel("账号名").fill("甲");
                    await page.getByLabel(/口令/).fill(samplePassword);
                    await button("登录").click();
                    await expect(button("记一件事")).toBeVisible();

                    stage = label + " 设置";
                    await page.goto(fixture.space + "/settings");
                    extra.preferences = await preferences(page, scheme);
                    const style = page.getByLabel("视觉风格");
                    const mode = page.getByLabel("明暗模式");
                    await style.focus();
                    await cycle(style, async (theme, closing) => {
                        await expect(style).toHaveValue(theme);
                        await expect(mode).toHaveValue(scheme);
                        if (!closing)
                            await capture(theme, "settings", {
                                视觉风格: style,
                                明暗模式: mode,
                            });
                    });

                    stage = label + " 工作台";
                    await page.goto(fixture.space);
                    const create = button("记一件事");
                    const write = page.getByRole("link", { name: "写文档" });
                    await expect(
                        page.getByRole("heading", { level: 1, name: "工作台" }),
                    ).toBeVisible();
                    await create.focus();
                    await page.keyboard.press("Tab");
                    await cycle(write, async (theme, closing) => {
                        if (!closing)
                            await capture(
                                theme,
                                "dashboard",
                                { 记一件事: create, 写文档: write },
                                { tabFocus: "写文档" },
                            );
                    });
                    stage = label + " 放大与输入法";
                    extra.zoom = await zoom(page, output, label);

                    stage = label + " 事项";
                    await page.goto("/items/" + first.id);
                    const original = page.getByRole("link", {
                        name: /查看原文 · 修订 2/,
                    });
                    const reply = page.getByLabel("答复内容", { exact: true });
                    await expect(
                        page.getByRole("heading", {
                            name: first.title,
                            exact: true,
                        }),
                    ).toBeVisible();
                    await reply.focus();
                    await cycle(reply, async (theme, closing) => {
                        await expect(original).toHaveAttribute(
                            "href",
                            new RegExp(fixture.path),
                        );
                        if (!closing)
                            await capture(
                                theme,
                                "item",
                                {
                                    提交答复: button("提交答复"),
                                    查看原文: original,
                                },
                                { title: first.title, revision: 2 },
                            );
                    });

                    stage = label + " 版本差异";
                    await page.goto(fixture.path);
                    await page.getByText(/修订记录 · 2/).press("Enter");
                    await button("比较修订 1 与最新正文").press("Enter");
                    const comparison = page.getByRole("region", {
                        name: "修订比较",
                    });
                    const restore = button("恢复修订 1 到编辑器");
                    await expect(restore).toBeEnabled();
                    await restore.focus();
                    await cycle(restore, async (theme, closing) => {
                        const del = comparison.locator("del");
                        const ins = comparison.locator("ins");
                        await expect(
                            comparison.getByRole("heading", {
                                name: "历史修订 1",
                            }),
                        ).toBeVisible();
                        await expect(
                            comparison.getByRole("heading", {
                                name: "最新修订 2",
                            }),
                        ).toBeVisible();
                        await expect(del).toContainText(fixture.old);
                        await expect(ins).toContainText(first.quote);
                        await expect(del).toBeVisible();
                        await expect(ins).toBeVisible();
                        await expect(del).toHaveCSS(
                            "text-decoration-line",
                            "line-through",
                        );
                        await expect(ins).toHaveCSS(
                            "text-decoration-line",
                            "underline",
                        );
                        if (theme === "pixel") {
                            extra.zoomDeletion = await zoomText(
                                page,
                                del,
                                join(output, label + "-pixel-deleted.png"),
                            );
                            extra.zoomInsertion = await zoomText(
                                page,
                                ins,
                                join(output, label + "-pixel-inserted.png"),
                            );
                        }
                        if (!closing)
                            await capture(
                                theme,
                                "diff",
                                {
                                    关闭比较: button("关闭比较"),
                                    恢复修订: restore,
                                },
                                {
                                    from: 1,
                                    to: 2,
                                    deleted: "line-through",
                                    inserted: "underline",
                                },
                            );
                    });

                    stage = label + " 原文复核";
                    await page.goto(fixture.queue);
                    const desk = page.locator(".review-desk");
                    const queue = desk.getByRole("complementary", {
                        name: "复核队列",
                    });
                    const row = (title: string) =>
                        queue.getByRole("button", { name: new RegExp(title) });
                    const answer = desk.getByRole("textbox", {
                        name: "追加答复",
                    });
                    const selected = desk.locator(
                        ".rd-block[data-selected=true] p",
                    );
                    const source = desk.locator("#review-source");
                    const openItem = source.getByRole("link", {
                        name: "打开事项",
                    });
                    await expect(queue).toContainText("共 2 条");
                    await page.keyboard.press("/");
                    await expect(queue.getByRole("searchbox")).toBeFocused();
                    for (const item of fixture.items) {
                        await row(item.title).press("Enter");
                        await expect(selected).toHaveText(item.quote);
                        await expect(source).toContainText(
                            fixture.title + " · 修订 2",
                        );
                        await expect(
                            desk
                                .getByRole("article")
                                .getByText("阻塞", { exact: true }),
                        ).toBeVisible();
                        if (item === second) {
                            // Select browser text too, independently of the app's selected block.
                            await selected.click({ clickCount: 3 });
                            for (const theme of themes) {
                                await expect(html).toHaveAttribute(
                                    "data-theme",
                                    theme,
                                );
                                expect(
                                    await page.evaluate<string>(
                                        "getSelection().toString().trim()",
                                    ),
                                ).toBe(item.quote);
                                await expect(openItem).toHaveAttribute(
                                    "href",
                                    `/items/${item.id}#source`,
                                );
                                await expect(selected).toHaveText(item.quote);
                                await expect(
                                    button("批量操作 1"),
                                ).toBeVisible();
                                if (theme === "pixel") {
                                    extra.zoomRisk = await zoomText(
                                        page,
                                        desk
                                            .getByRole("article")
                                            .getByText("阻塞", { exact: true }),
                                        join(output, label + "-pixel-risk.png"),
                                    );
                                }
                                await capture(
                                    theme,
                                    "review",
                                    {
                                        批量操作: button("批量操作 1"),
                                        打开事项: openItem,
                                    },
                                    {
                                        quote: item.quote,
                                        sourceRevision: 2,
                                        risk: "阻塞",
                                        staged: [first.title],
                                    },
                                );
                                await page.keyboard.press("Alt+Shift+t");
                            }
                            await expect(html).toHaveAttribute(
                                "data-theme",
                                "standard",
                            );
                            expect(
                                await page.evaluate<string>(
                                    "getSelection().toString().trim()",
                                ),
                            ).toBe(item.quote);
                            await selected.click();
                        }
                        if (narrow) await button("处理问题").click();
                        else await page.keyboard.press("c");
                        await expect(answer).toBeFocused();
                        await answer.fill(item.answer);
                        await button("加入批次").click();
                        if (item === first && narrow) {
                            await button("返回原文").click();
                            await button("返回列表").click();
                            await expect(row(first.title)).toBeFocused();
                        }
                    }
                    const batch = button("批量操作 2");
                    await answer.focus();
                    await cycle(answer, async (theme, closing) => {
                        if (theme === "pixel") {
                            const active = desk.locator(
                                '.rd-tabs button[aria-pressed="true"]',
                            );
                            const palette = await active.evaluate((element) => {
                                const el = element as VisibleControl;
                                const document = el.ownerDocument;
                                const getComputedStyle =
                                    document.defaultView.getComputedStyle.bind(
                                        document.defaultView,
                                    );
                                const current = getComputedStyle(el);
                                const paper = getComputedStyle(
                                    el.closest(".rd-queue"),
                                ).backgroundColor;
                                const ink = getComputedStyle(
                                    document.documentElement,
                                ).color;
                                const row = el
                                    .closest(".review-desk")
                                    .querySelector(
                                        '.rd-list [aria-current="true"]',
                                    );
                                return {
                                    ink,
                                    paper,
                                    selected: current.backgroundColor,
                                    text: current.color,
                                    hit: getComputedStyle(row).boxShadow,
                                };
                            });
                            expect(palette.selected).toBe(palette.ink);
                            expect(palette.text).not.toBe(palette.ink);
                            expect(palette.hit).toContain("inset");
                            extra.pixelSelection = palette;
                        }
                        await expect(answer).toHaveValue(second.answer);
                        await expect(selected).toHaveText(second.quote);
                        await expect(
                            desk.locator('[aria-current="true"]'),
                        ).toContainText(second.title);
                        await expect(
                            desk.locator(".rd-list").getByText(/已入批次/),
                        ).toHaveCount(2);
                        if (!closing)
                            await capture(
                                theme,
                                "staged",
                                {
                                    批量操作: batch,
                                    更新批次: button("更新批次"),
                                },
                                {
                                    focused: "追加答复",
                                    draft: second.answer,
                                    staged: fixture.items.map(
                                        (item) => item.title,
                                    ),
                                },
                            );
                    });
                    await batch.click();
                    const dialog = page.getByRole("dialog");
                    for (const item of fixture.items) {
                        await expect(
                            dialog
                                .locator("section")
                                .filter({ hasText: item.title }),
                        ).toContainText(item.answer);
                    }
                    // Submit only on the last pass so every viewport sees the same unanswered queue.
                    if (narrow && scheme === "dark") {
                        stage = label + " 批量提交至逐项回执";
                        const submit = button("提交批次（2）");
                        const started = performance.now();
                        const [response] = await Promise.all([
                            page.waitForResponse(
                                (r) =>
                                    r.url().endsWith("/reviews/batch") &&
                                    r.request().method() === "POST",
                            ),
                            submit.click(),
                        ]);
                        expect(response.ok()).toBe(true);
                        const { results } = reviewResults.parse(
                            await response.json(),
                        );
                        const responseMs = performance.now() - started;
                        await expect(
                            dialog.getByText("逐项回执", { exact: true }),
                        ).toBeVisible();
                        await expect(dialog.locator("section")).toHaveCount(
                            fixture.items.length,
                        );
                        extra.batch = {
                            responseMs,
                            receiptsMs: performance.now() - started,
                            results,
                        };
                        expect(
                            results.map((r) => r.ok && r.receipt.id),
                        ).toEqual(fixture.items.map((item) => item.id));
                        for (const [i, item] of fixture.items.entries()) {
                            const line = dialog
                                .locator("section")
                                .filter({ hasText: item.title });
                            await expect(line).toContainText(
                                "操作编号 " + results[i].operationId,
                            );
                            await expect(line).toContainText("成功 · 事项 v2");
                            const current = itemDetail.parse(
                                await (
                                    await page.request.get(
                                        "/api/v1/items/" + item.id,
                                    )
                                ).json(),
                            );
                            expect(
                                current.questions[0].answers.map((a) => a.body),
                            ).toEqual([item.answer]);
                        }
                        await capture("standard", "receipts", {
                            关闭: dialog.getByRole("button", { name: "关闭" }),
                        });
                    }
                    await dialog.getByRole("button", { name: "关闭" }).click();

                    stage = label + " 长文编辑";
                    // A new tab leaves staged (unsubmitted) review drafts intact.
                    const writer = await context.newPage();
                    const draft = evidence(writer, output, scheme);
                    extra.editorScreens = draft.report.screens;
                    await writer.goto(fixture.long);
                    const body = editor(writer);
                    await expect(
                        writer.getByText("修订 1 · 已保存", { exact: true }),
                    ).toBeVisible();
                    // The normal autosave delay is shorter than several screenshots.
                    // Recover a real encrypted draft first: only explicit save is
                    // allowed after recovery, irrespective of machine speed.
                    const heading = writer.getByLabel("文档标题");
                    const previous = await heading.inputValue();
                    await heading.fill("");
                    await expect(save(writer)).toBeDisabled();
                    await expect(
                        writer.getByText(
                            /已加密保留本机草稿 · 补全标题后才能保存新修订/,
                        ),
                    ).toBeVisible();
                    await writer.reload();
                    await writer
                        .getByRole("region", { name: "本机草稿" })
                        .getByRole("button", { name: "恢复到编辑器" })
                        .click();
                    await expect(heading).toHaveValue("");
                    await body.focus();
                    await writer.keyboard.press("Control+Home");
                    const prefix = "待复核：保留本地修订。";
                    await writer.keyboard.insertText(prefix);
                    await heading.fill(previous);
                    await expect(
                        writer.getByText(
                            /已加密保留本机草稿 · 核对后请手动保存为新修订/,
                        ),
                    ).toBeVisible();
                    await body.focus();
                    const expected = prefix + fixture.paragraphs.join("");
                    await draft.cycle(body, async (theme, closing) => {
                        await expect(heading).toHaveValue(previous);
                        await expect(
                            writer.getByText("有未保存的编辑", { exact: true }),
                        ).toBeVisible();
                        expect(
                            (await body.textContent()) === expected,
                            "全文及新增文字应逐字保留",
                        ).toBe(true);
                        if (!closing)
                            await draft.capture(
                                theme,
                                "editor",
                                { 保存文档: save(writer) },
                                {
                                    baseRevision: 1,
                                    unsaved: prefix,
                                    textBytes: Buffer.byteLength(expected),
                                    focused: "文档正文",
                                },
                            );
                    });
                    report.issues.push(...draft.report.issues);
                    const stored = await page.request.get(
                        "/api/v1" + fixture.long,
                    );
                    await expect(stored).toBeOK();
                    expect((await stored.json()).revision).toBe(1);
                } catch (error) {
                    report.issues.push(stage + "：走查中断");
                    t.diagnostic(stage + ": " + String(error));
                } finally {
                    await context.close();
                    const { requests, external, pageErrors, serverErrors } =
                        report.network;
                    if (!requests || external || pageErrors || serverErrors)
                        report.issues.push(label + "：浏览器或网络异常");
                    failures.push(...report.issues);
                }
            }
        }
    } catch (error) {
        failures.push(stage + "：初始化或清理失败");
        throw error;
    } finally {
        await writeFile(
            join(output, "appearance.json"),
            JSON.stringify(summary, null, 2) + "\n",
            { mode: 0o600 },
        );
    }
    assert.deepEqual(failures, []);
});
