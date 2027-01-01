import { boundHeaders } from "../support/bound.ts";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";
import { exportManifest } from "../../shared/exports.ts";
import { session } from "../../shared/identity.ts";
import { receipt } from "../../shared/items.ts";
import { localTraffic } from "../support/traffic.ts";
import { capture, createTeam, ownerLogin } from "./session.ts";

test("S06 · 窄屏工作区可下载项目，并用标准 tar 离线读取历史与校验清单", async ({
    page,
    baseURL,
}, info) => {
    const origin = new URL(baseURL!).origin;
    const report = await localTraffic(origin, page);
    await ownerLogin(page);
    await createTeam(page, "离线导出组", "资料留存");
    const current = session.parse(
        await (await page.request.get("/api/v1/session")).json(),
    );
    const team = current.workspaces.find((w) => w.name === "离线导出组")!;
    const projectId = team.projects.find((p) => p.name === "资料留存")!.id;
    async function create(project: string | null, text: string) {
        const response = await page.request.post("/api/v1/documents", {
            headers: await boundHeaders(page, origin),
            data: {
                workspaceId: team.id,
                projectId: project,
                operationId: crypto.randomUUID(),
                title: "留存记录",
                body: {
                    type: "doc",
                    content: [
                        {
                            type: "paragraph",
                            attrs: { blockId: crypto.randomUUID() },
                            content: [{ type: "text", text }],
                        },
                    ],
                },
            },
        });
        expect(response.ok()).toBe(true);
        return receipt.parse(await response.json());
    }
    const doc = await create(projectId, "发布前核对清单");
    const sibling = await create(null, "其他范围的资料");
    await page.setViewportSize({ width: 390, height: 844 });
    const summary = page.getByText("导出项目资料", { exact: true });
    await summary.focus();
    await summary.press("Enter");
    const button = page.getByRole("button", { name: "下载 TAR 归档" });
    await button.scrollIntoViewIfNeeded();
    await capture(page, info, "project-export");
    const [download] = await Promise.all([
        page.waitForEvent("download"),
        button.click(),
    ]);
    expect(download.suggestedFilename()).toBe(`siddhi-${projectId}.tar`);
    expect(await download.failure()).toBeNull();
    const archive = await download.path();
    const manifest = exportManifest.parse(
        JSON.parse(
            execFileSync("tar", ["-xOf", archive, "manifest.json"], {
                encoding: "utf8",
            }),
        ),
    );
    expect(manifest.projectId).toBe(projectId);
    expect(manifest.files.some((f) => f.path.includes(sibling.id))).toBe(false);
    const file = manifest.files.find(
        (f) => f.path === `documents/${doc.id}/1.md`,
    )!;
    const markdown = execFileSync("tar", ["-xOf", archive, file.path]);
    expect(markdown.toString().trim()).toBe("发布前核对清单");
    expect(createHash("sha256").update(markdown).digest("hex")).toBe(
        file.sha256,
    );
    await report(info);
});
