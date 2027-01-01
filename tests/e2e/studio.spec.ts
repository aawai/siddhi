import { test, expect, type Page } from "@playwright/test";
import { session } from "../../shared/identity.ts";
import { itemDetail } from "../../shared/items.ts";
import { executionOverview } from "../../shared/execution.ts";
import {
    parseStudioTask,
    storyboard,
    type StudioBoard,
} from "../../shared/studio.ts";
import { recording } from "../support/recording.ts";
import { boundHeaders } from "../support/bound.ts";
import { localTraffic } from "../support/traffic.ts";
import { capture, createTeam, inviteMember, ownerLogin } from "./session.ts";

test.use({ trace: "off", screenshot: "off", video: "off" });
const button = (page: Page, name: string) =>
    page.getByRole("button", { name, exact: true });

for (const closed of [false, true])
    test(
        "S14 分镜逐镜确认，回稿撤销核价，派发响应丢失只查原单 · " +
            (closed ? "关页重开" : "保留原页"),
        async ({ page, browser, baseURL }, info) => {
            test.setTimeout(120000);
            const origin = new URL(baseURL!).origin;
            const submitter = await browser.newPage({
                viewport: { width: 960, height: 540 },
            });
            const reviewer = await browser.newPage();
            const report = await localTraffic(
                origin,
                page,
                submitter,
                reviewer,
            );
            try {
                const blank = await submitter.screenshot({ type: "png" });
                await ownerLogin(page);
                const teamName = closed ? "留样组" : "试片组";
                await createTeam(page, teamName, "窄屏审片");
                await inviteMember(
                    page,
                    submitter,
                    closed ? "关页乙" : "分镜乙",
                );
                await inviteMember(
                    page,
                    reviewer,
                    closed ? "关页丙" : "分镜丙",
                );
                const sessionInfo = session.parse(
                    await (await page.request.get("/api/v1/session")).json(),
                );
                const team = sessionInfo.workspaces.find(
                    (w) => w.name === teamName,
                )!;
                const projectId = team.projects.find(
                    (p) => p.name === "窄屏审片",
                )!.id;
                const settings = "/spaces/" + team.id + "/settings";
                await page.goto(settings);
                await page.getByText("执行能力与节点", { exact: true }).click();
                await button(page, "登记分镜能力").click();
                await button(page, "确认登记").click();
                await button(page, "登记执行身份").click();
                await page.getByLabel("执行身份名称").fill("本机试片");
                await page
                    .getByRole("combobox", { name: "可见范围", exact: true })
                    .selectOption(projectId);
                await button(page, "签发凭据").click();
                await button(page, "已安全保存").click();
                const headers = await boundHeaders(page, origin);
                async function write(path: string, body: object) {
                    const result = await page.request.post("/api/v1" + path, {
                        headers,
                        data: { operationId: crypto.randomUUID(), ...body },
                    });
                    expect(result.ok()).toBe(true);
                    return (await result.json()) as { id: string };
                }
                const item = await write("/items", {
                    workspaceId: team.id,
                    projectId,
                    title: "分镜不越权",
                });
                const path = "/items/" + item.id;
                const read = async () =>
                    itemDetail.parse(
                        await (await page.request.get("/api/v1" + path)).json(),
                    );
                async function edit(type: string, extra: object = {}) {
                    await write(path + "/commands", {
                        revision: (await read()).revision,
                        type,
                        ...extra,
                    });
                }
                await edit("expand");
                const assigneeId = team.members.find(
                    (m) => m.handle === (closed ? "关页乙" : "分镜乙"),
                )!.id;
                await edit("propose", {
                    independent: true,
                    scope: "只按批准清单",
                    exclusions: "不重制",
                    preserve: "原文",
                    sourceRevision: null,
                    assigneeId,
                    acceptorId: sessionInfo.user!.id,
                    verifierId: team.members.find(
                        (m) => m.handle === (closed ? "关页丙" : "分镜丙"),
                    )!.id,
                    conditions: [{ body: "检查画面", required: true }],
                });
                const agreementId = (await read()).agreements[0].id;
                await edit("requestConfirmation", { agreementId });
                await edit("activate", { agreementId });
                await edit("assign", { assigneeId });
                async function uploadFile(
                    name: string,
                    mime: string,
                    bytes: Buffer,
                ) {
                    const { id } = await write("/attachments", {
                        itemId: item.id,
                        name,
                        mime,
                        bytes: bytes.length,
                    });
                    const upload = "/api/v1/attachments/" + id;
                    expect(
                        (
                            await page.request.post(
                                upload + "/chunks?offset=0",
                                {
                                    headers: {
                                        ...headers,
                                        "Content-Type":
                                            "application/octet-stream",
                                    },
                                    data: bytes,
                                },
                            )
                        ).ok(),
                    ).toBe(true);
                    expect(
                        (
                            await page.request.post(upload + "/complete", {
                                headers,
                                data: {},
                            })
                        ).ok(),
                    ).toBe(true);
                    return id;
                }
                const id = await uploadFile("底图", "image/png", blank);
                const voice = await uploadFile(
                    "配音",
                    "audio/wav",
                    recording(1200),
                );
                const invalid = closed
                    ? await uploadFile(
                          "坏尾原作.txt",
                          "text/plain",
                          Buffer.concat([
                              Buffer.alloc(65536, 65),
                              Buffer.from([255]),
                          ]),
                      )
                    : null;
                const board: StudioBoard = {
                    title: "双镜校样",
                    kind: "comic",
                    sourceId: id,
                    license: "测试自制",
                    direction: "由左到右",
                    shots: ["C01", "C02"].map((key, i) => ({
                        id: key,
                        source: "第" + (i + 1) + "格",
                        scene: "留白",
                        speaker: "旁白",
                        line: "顺序" + i,
                        durationMs: i ? 1000 : 4000,
                        offsetMs: i ? 200 : 0,
                        voice: i ? voice : null,
                        layers: i
                            ? [{ file: id }]
                            : [{ file: id }, { file: id, show: [29, 30] }],
                        expression: null,
                    })),
                };
                await page.goto(path);
                await page.getByText("行动与运行", { exact: true }).click();
                await button(page, "分镜工作室").click();
                const dialog = page.getByRole("dialog");
                if (closed) {
                    const sourceId = invalid!;
                    const draft = {
                        ...board,
                        title: "断尾原文",
                        kind: "novel" as const,
                        sourceId,
                    };
                    await dialog.getByLabel("导入脚本").setInputFiles({
                        name: "draft.json",
                        mimeType: "application/json",
                        buffer: Buffer.from(storyboard(draft)),
                    });
                    await expect(dialog.getByLabel("片名")).toHaveValue(
                        draft.title,
                    );
                    await button(page, "核价并核对范围").click();
                    await expect(dialog).toContainText("无法读取完整原文");
                    await expect(
                        dialog.getByRole("checkbox", {
                            name: "制作 C01",
                            exact: true,
                        }),
                    ).toBeDisabled();
                    await expect(button(page, "批准并派发")).toBeDisabled();
                    await button(page, "返回改稿并撤销本次核价").click();
                }

                await dialog.getByLabel("导入脚本").setInputFiles({
                    name: "script.json",
                    mimeType: "application/json",
                    buffer: Buffer.from(storyboard(board)),
                });
                await expect(dialog.getByLabel("片名")).toHaveValue(
                    board.title,
                );
                const monitor = dialog.locator(".studio-monitor");
                const scrub = dialog.getByRole("slider", { name: "预览进度" });
                const layers = monitor.getByRole("img", {
                    name: "底图",
                    exact: true,
                });
                await scrub.press("Home");
                for (let i = 0; i < 28; i++) await scrub.press("ArrowRight");
                await expect(monitor).toContainText("00:01.120");
                await expect(layers).toHaveCount(1);
                await scrub.press("ArrowRight");
                await expect(monitor).toContainText("00:01.160");
                await expect(layers).toHaveCount(2);
                await scrub.press("ArrowRight");
                await expect(monitor).toContainText("00:01.200");
                await expect(layers).toHaveCount(1);
                await button(page, "查看镜头 C02").click();
                await dialog.getByLabel("台词", { exact: true }).fill("改稿前");
                await button(page, "核价并核对范围").click();
                const check = (key: string) =>
                    dialog.getByRole("checkbox", { name: key, exact: true });
                await expect(dialog).toContainText("配音不可截断");
                await expect(check("制作 C02")).toBeDisabled();
                await check("制作 C01").check();
                await check("确认本次整片导出").check();
                await expect(button(page, "批准并派发")).toBeDisabled();
                await button(page, "返回改稿并撤销本次核价").click();
                await dialog
                    .getByLabel("时长（毫秒）", { exact: true })
                    .fill("1400");
                await dialog.getByLabel("台词", { exact: true }).fill("新稿");
                await page.setViewportSize({ width: 390, height: 844 });
                await button(page, "核价并核对范围").click();
                await expect(check("制作 C01")).not.toBeChecked();
                await check("制作 C01").check();
                await check("制作 C02").check();
                await expect(button(page, "批准并派发")).toBeDisabled();
                await check("确认本次整片导出").check();
                await expect(dialog).toContainText("新稿");
                expect(
                    await dialog.evaluate((el) => {
                        const box = el as {
                            scrollWidth: number;
                            clientWidth: number;
                        };
                        return box.scrollWidth <= box.clientWidth + 1;
                    }),
                ).toBe(true);
                await capture(page, info, "studio-quote-narrow");
                if (!closed) {
                    // Hold the actual POST before the server sees it. A check in another
                    // tab can now fence it; neither tab may silently treat it as successful.
                    const checker = await page.context().newPage();
                    let send!: () => void;
                    const heldPost = new Promise<void>((resolve) => {
                        send = resolve;
                    });
                    const target = "**" + path + "/execution/actions";
                    await page.route(
                        target,
                        async (route) => {
                            await heldPost;
                            await route.continue();
                        },
                        { times: 1 },
                    );
                    const late = page.waitForResponse(target);
                    try {
                        const started = page.waitForRequest(target);
                        await button(page, "批准并派发").click();
                        await started;
                        await checker.goto(path);
                        await checker
                            .getByText("行动与运行", { exact: true })
                            .click();
                        await button(checker, "分镜工作室").click();
                        await button(checker, "核对原操作").click();
                        await expect(checker.getByRole("dialog")).toContainText(
                            "原编号已封存",
                        );
                    } finally {
                        send();
                    }
                    expect((await late).status()).toBe(409);
                    await expect(dialog).toContainText("原编号已封存");
                    expect(
                        executionOverview.parse(
                            await (
                                await page.request.get(
                                    "/api/v1" + path + "/execution",
                                )
                            ).json(),
                        ).actions,
                    ).toHaveLength(0);
                    await checker.close();
                    await button(page, "核价并核对范围").click();
                    for (const label of [
                        "制作 C01",
                        "制作 C02",
                        "确认本次整片导出",
                    ])
                        await check(label).check();
                }
                let sent = 0;
                let complete!: (ok: boolean) => void, resume!: () => void;
                const committed = new Promise<boolean>((resolve) => {
                    complete = resolve;
                });
                const held = new Promise<void>((resolve) => {
                    resume = resolve;
                });
                await page
                    .context()
                    .route(
                        "**" + path + "/execution/actions",
                        async (route) => {
                            if (
                                route.request().method() !== "POST" ||
                                ++sent > 1
                            )
                                return route.fallback();
                            const result = await route.fetch();
                            complete(result.ok());
                            await held;
                            await route.abort();
                        },
                    );
                try {
                    await button(page, "批准并派发").click();
                    expect(await committed).toBe(true);
                    await expect(dialog).toContainText("正在派发");
                    await expect(dialog).not.toContainText("结果未知");
                } finally {
                    resume();
                }
                await expect(dialog).toContainText("派发结果未知");
                const next = await page.context().newPage();
                if (closed) await page.close();
                await next.goto(path);
                await next.getByText("行动与运行", { exact: true }).click();
                await button(next, "分镜工作室").click();
                await expect(button(next, "核价并核对范围")).toHaveCount(0);
                await button(next, "核对原操作").click();
                await expect(next.getByRole("dialog")).toHaveCount(0);
                await expect(button(next, "复制行动编号")).toBeVisible();
                if (!closed) {
                    await expect(dialog).toHaveCount(0);
                    await expect(button(page, "批准并派发")).toHaveCount(0);
                    await expect(button(page, "复制行动编号")).toBeVisible();
                }
                const actions = executionOverview.parse(
                    await (
                        await next.request.get("/api/v1" + path + "/execution")
                    ).json(),
                ).actions;
                expect(sent).toBe(1);
                expect(actions).toHaveLength(1);
                const task = parseStudioTask(actions[0].plan!)!;
                expect(task.board.shots[1].line).toBe("新稿");
                expect(task.shots.map((s) => s.approved)).toEqual([true, true]);
                expect(actions[0].state).toBe("ready");
                expect((await read()).candidateId).toBeNull();
            } finally {
                await submitter.close();
                await reviewer.close();
                await report(info);
            }
        },
    );
