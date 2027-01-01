import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test, type Page } from "@playwright/test";
import type { reviewAccess } from "../../src/database/recovery-access.ts";
import { itemDetail, type ItemDetail } from "../../shared/items.ts";
import { capture } from "../e2e/session.ts";
import {
    account,
    peopleAt,
    rejected,
    samplePassword,
} from "../support/identity.ts";
import {
    cases,
    firstDraft,
    reason,
    signedDelivery,
} from "../support/delivery.ts";
import {
    blankWriter,
    documents,
    uncertainCreate,
} from "../support/pending-create.ts";
import { withWitness } from "../support/witness.ts";
import { localTraffic } from "../support/traffic.ts";
import { installation } from "./installation.ts";

async function history(page: Page, origin: string, signed: ItemDetail) {
    const path = "/items/" + signed.id;
    await page.goto(origin + path);
    await expect(page.getByText("已签署并交付 V2")).toBeVisible();
    await page.getByText("查看历史版本", { exact: true }).click();
    for (const text of [firstDraft, reason, "已核对：" + cases[1]]) {
        await expect(
            page.getByText(text, { exact: true }).last(),
        ).toBeVisible();
    }
    const response = await page.request.get(origin + "/api/v1" + path);
    await expect(response).toBeOK();
    expect(itemDetail.parse(await response.json())).toEqual(signed);
}

test("S13: restart and restore signed V2 in isolation; an old tab cannot resend a post-backup create", async ({
    page,
}, info) => {
    test.setTimeout(180000);
    const root = await mkdtemp(join(tmpdir(), "siddhi-drill-"));
    const managed = join(root, "managed");
    const other = join(root, "witness");
    await mkdir(other, { mode: 0o700 });
    const { serve, admin, events } = installation(managed);
    try {
        await withWitness(other, async (verifyOther) => {
            const { people, signed, unused, report } = await serve(
                "database_ready",
                async (origin) => {
                    const report = await localTraffic(origin, page);
                    const people = await peopleAt(origin);
                    const signed = await signedDelivery(people);
                    const unused = await people.a.invite(
                        people.workspaceId,
                        people.projectId,
                    );
                    await page.goto(origin + "/items/" + signed.id);
                    await page.getByLabel("账号名").fill("甲");
                    await page.getByLabel("口令").fill(samplePassword);
                    await page.getByRole("button", { name: "登录" }).click();
                    await expect(
                        page.getByText("已签署并交付 V2"),
                    ).toBeVisible();
                    await verifyOther();
                    return { people, signed, unused, report };
                },
            );
            const { backup } = await admin("backup");
            expect(backup).toMatchObject({ generation: 1, kind: "manual" });
            const {
                a,
                b,
                c,
                workspaceId,
                actorId,
                executorId,
                outsiderId,
                projectId,
            } = people;
            const interrupted = await serve(
                "database_ready",
                async (origin) => {
                    await history(page, origin, signed);
                    await a.write("/workspaces/" + workspaceId + "/disable", {
                        userId: outsiderId,
                    });
                    await rejected(
                        await c.send("/items/" + signed.id),
                        401,
                        "SIGN_IN_REQUIRED",
                    );
                    await page.goto(origin);
                    await page.getByRole("link", { name: "写文档" }).click();
                    return uncertainCreate(
                        page,
                        "恢复点之后的草稿",
                        "本次正文不应出现在旧备份里",
                    );
                },
            );
            const counts = { documents: 1, candidates: 2, signatures: 2 };
            const rehearsal = await admin("verify", backup.id);
            expect(rehearsal).toEqual({
                manifest: backup,
                counts,
                switched: false,
            });
            expect(await admin("restore", backup.id, "--confirm")).toEqual({
                ...rehearsal,
                switched: true,
            });
            expect(
                (await stat(join(managed, "pgdata.before-2"))).mode & 0o777,
            ).toBe(0o500);
            await verifyOther();
            for (let start = 0; start < 2; start++) {
                await serve("recovery_required", async () => {
                    await rejected(
                        await b.send("/items/" + signed.id),
                        503,
                        "NOT_READY",
                    );
                });
            }
            const review: Awaited<ReturnType<typeof reviewAccess>> =
                await admin("review");
            expect(review).toMatchObject({
                generation: 2,
                backupId: backup.id,
            });
            expect(
                review.users.find((u) => u.userId === outsiderId)?.disabled,
            ).toBe(false);
            // Only these two synthetic actors retain access. Never copy all snapshot grants.
            const userIds = [actorId, executorId];
            const memberships = review.memberships
                .filter(
                    (m) =>
                        userIds.includes(m.userId) &&
                        m.active &&
                        (m.personalOwner === m.userId ||
                            m.workspaceId === workspaceId),
                )
                .map(({ workspaceId, userId, role }) => ({
                    workspaceId,
                    userId,
                    role,
                }));
            const projects = review.projects
                .filter(
                    (p) =>
                        p.projectId === projectId && userIds.includes(p.userId),
                )
                .map(({ projectId, userId }) => ({ projectId, userId }));
            const file = join(root, "approvals.json");
            await writeFile(
                file,
                JSON.stringify({
                    generation: 2,
                    backupId: backup.id,
                    userIds,
                    memberships,
                    projects,
                }),
                { mode: 0o600 },
            );
            await admin("recovery-token");
            expect(await admin("resume", file, "--confirm")).toEqual({
                generation: 2,
                manualAccess: true,
            });
            // The old editor must make the first authenticated request after
            // sign-in here. Otherwise a live inbox retry could correctly sign
            // the tab out before it exercises the document epoch fence.
            const snapshots = /\/api\/v1\/workspaces\/[^/]+\/inbox\?/;
            await page.route(snapshots, (route) =>
                route.abort("internetdisconnected"),
            );
            await serve("database_ready", async (origin) => {
                await rejected(
                    await a.send("/items/" + signed.id),
                    401,
                    "SIGN_IN_REQUIRED",
                );
                await rejected(
                    await c.post("/login", account("丙")),
                    401,
                    "INVALID_CREDENTIALS",
                );
                await rejected(
                    await c.post("/redeem", {
                        ...account("丁"),
                        token: unused.token,
                    }),
                    422,
                    "INVALID_INVITATION",
                );
                // Refresh the cookie without notifying the old tab: its editor is still on generation 1.
                const login = await page.request.post(
                    origin + "/api/v1/login",
                    { headers: { Origin: origin }, data: account("甲") },
                );
                await expect(login).toBeOK();
                const { checks, writes, original } = interrupted;
                const checking = page.waitForResponse(checks[0]);
                await page.getByRole("button", { name: "继续核对" }).click();
                const response = await checking;
                expect(response.request().headers()["x-expected-epoch"]).toBe(
                    people.owner.epoch,
                );
                expect(response.status()).toBe(401);
                expect(await response.json()).toMatchObject({
                    error: { code: "EPOCH_CHANGED" },
                });
                await blankWriter(page);
                await page.unroute(snapshots);
                const inbox = page.waitForResponse(
                    (r) => snapshots.test(r.url()) && r.ok(),
                );
                await page.reload();
                await blankWriter(page);
                await inbox;
                expect(await documents(page, original.workspaceId)).toEqual([]);
                expect(checks).toEqual([checks[0], checks[0]]);
                expect(writes).toEqual(["/api/v1/documents"]);
                await history(page, origin, signed);
                await page
                    .getByText(reason, { exact: true })
                    .scrollIntoViewIfNeeded();
                await capture(page, info, "recovered-history");
                await b.write("/login", account("乙"));
                expect(await b.read("/items/" + signed.id)).toEqual(signed);
            });
            await report(info);
            console.info("S13 lifecycle", events.join(" -> "));
            console.info("S13 restored", {
                ...counts,
                evidence: signed.evidence.length,
                audit: signed.history.length,
                postRestoreCreates: interrupted.writes.length - 1,
            });
        });
    } finally {
        await promisify(execFile)("chmod", ["-R", "u+rwX", root]);
        await rm(root, { recursive: true, force: true });
    }
});
