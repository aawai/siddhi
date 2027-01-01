import { execFile } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import {
    exitHistory,
    modelDirectory,
    originDirectory,
} from "../../shared/providers.ts";
import { receipt as writeReceipt } from "../../shared/items.ts";
import { account, browserClient, rejected } from "../support/identity.ts";
import { localTraffic } from "../support/traffic.ts";
import { installation } from "./installation.ts";

test("S10/S13: closing in flight survives restart; restored connections require new credentials and permission", async ({
    page,
}, info) => {
    test.setTimeout(180000);
    const root = await mkdtemp(join(tmpdir(), "siddhi-models-"));
    const managed = join(root, "managed");
    const key = randomBytes(32).toString("hex");
    const replacement = randomBytes(32).toString("hex");
    const containsKey = (value: string) =>
        value.includes(key) || value.includes(replacement);
    const calls: boolean[] = [];
    let hold = false,
        interrupted = false;
    const server = createServer((request, response) => {
        const valid =
            request.method === "GET" &&
            request.url === "/v1/models" &&
            request.headers.authorization === "Bearer " + key &&
            !request.headers.cookie;
        calls.push(valid);
        if (!valid) return response.writeHead(401).end();
        if (hold) {
            response.once("close", () => {
                interrupted = !response.writableEnded;
            });
            return;
        }
        response
            .writeHead(200, { "Content-Type": "application/json" })
            .end(JSON.stringify({ data: [{ id: "recovery-alpha" }] }));
    });
    try {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        if (!address || typeof address === "string")
            throw new Error("Missing fixture port");
        const upstream = "http://127.0.0.1:" + address.port;
        const { serve, admin } = installation(managed, {
            port: address.port,
            containsKey,
        });
        let browserWrites = 0,
            consoleLeak = false;
        page.on("request", (request) => {
            if (
                request.method() !== "GET" &&
                new URL(request.url()).pathname.includes("/ai/")
            )
                browserWrites++;
        });
        page.on("console", (message) => {
            consoleLeak ||= containsKey(message.text());
        });
        const provider = {
            name: "隔离回环",
            protocol: "openai",
            baseUrl: upstream + "/v1",
            enabled: true,
        };
        const { owner, actorId, workspaceId, report, api } = await serve(
            "database_ready",
            async (origin) => {
                const report = await localTraffic(origin, page);
                const owner = browserClient(origin);
                await owner.write("/setup", account("甲"));
                const actorId = (await owner.who()).user!.id;
                const { id: workspaceId } = await owner.write("/teams", {
                    name: "恢复核对组",
                });
                return {
                    owner,
                    actorId,
                    workspaceId,
                    report,
                    api: "/workspaces/" + workspaceId + "/ai",
                };
            },
        );
        async function checked(response: Response) {
            const text = await response.text();
            expect(containsKey(text)).toBe(false);
            expect(response.ok).toBe(true);
            return JSON.parse(text) as unknown;
        }
        const directory = async () =>
            modelDirectory.parse(await checked(await owner.send(api)));
        const exits = async () =>
            exitHistory.parse(await checked(await owner.send(api + "/exits")));
        const origins = async () =>
            originDirectory.parse(
                await checked(await owner.send(api + "/origins")),
            );
        const write = async (path: string, data: object) =>
            writeReceipt.parse(
                await checked(await owner.post(api + path, data)),
            );
        const control = async (enabled: boolean) => {
            await write("/control", {
                operationId: randomUUID(),
                generation: (await directory()).generation,
                enabled,
            });
            const view = await directory();
            expect(view.enabled).toBe(enabled);
            return view.generation;
        };
        async function settings(origin: string, enabled: boolean) {
            const login = await page.request.post(origin + "/api/v1/login", {
                headers: { Origin: origin },
                data: account("甲"),
            });
            await expect(login).toBeOK();
            await page.goto(origin + "/spaces/" + workspaceId + "/settings");
            await page.getByText("服务商与模型", { exact: true }).click();
            await expect(
                page.getByText(provider.baseUrl, { exact: true }),
            ).toBeVisible();
            await expect(
                page.getByRole("button", { name: "刷新清单", exact: true }),
            ).toBeEnabled({ enabled });
            expect(containsKey(await page.content())).toBe(false);
            expect(browserWrites).toBe(0);
            await page.goto("about:blank");
        }
        const { refresh, receipt } = await serve(
            "database_ready",
            async (origin) => {
                const saved = await write("/providers", {
                    ...provider,
                    providerId: null,
                    revision: 0,
                    key,
                    operationId: randomUUID(),
                });
                await write("/origins", {
                    operationId: randomUUID(),
                    origin: upstream,
                    kind: "loopback",
                    purpose: "catalog",
                    allow: true,
                    plaintext: true,
                });
                expect(await origins()).toMatchObject([
                    { allow: true, plaintext: true, origin: upstream },
                ]);
                await write("/origins", {
                    operationId: randomUUID(),
                    origin: "https://blocked.invalid",
                    kind: "public",
                    purpose: "generation",
                    allow: false,
                    plaintext: false,
                });
                const generation = await control(true);
                await settings(origin, true);
                expect(calls).toEqual([]);
                const refresh = {
                    operationId: randomUUID(),
                    providerId: saved.id,
                    providerRevision: saved.revision,
                    generation,
                    purpose: "catalog",
                };
                const receipt = await write("/catalog", refresh);
                const view = await directory();
                expect(view.providers[0].credential).toBe("configured");
                const { id, ...model } = view.models[0];
                expect(model.name).toBe("recovery-alpha");
                await write("/models", {
                    ...model,
                    operationId: randomUUID(),
                    modelId: id,
                    providerRevision: refresh.providerRevision,
                    enabled: true,
                    isDefault: true,
                });
                expect((await directory()).models[0]).toMatchObject({
                    enabled: true,
                    isDefault: true,
                });
                expect(calls).toEqual([true]);
                return { refresh, receipt };
            },
        );
        // Back up while the provider, default model, grant and switch are live.
        const { backup } = await admin("backup");
        const pending = { ...refresh, operationId: randomUUID() };
        const closed = await serve("database_ready", async (origin) => {
            await settings(origin, true);
            expect(calls).toEqual([true]);
            pending.generation = (await directory()).generation;
            expect(pending.generation).toBeGreaterThan(refresh.generation);
            hold = true;
            const inFlight = owner.post(api + "/catalog", pending);
            await expect.poll(() => calls.length).toBe(2);
            const generation = await control(false);
            const result = await inFlight;
            expect(result.status).toBe(503);
            expect(containsKey(await result.text())).toBe(false);
            await expect.poll(() => interrupted).toBe(true);
            hold = false;
            return generation;
        });
        await serve("database_ready", async (origin) => {
            await settings(origin, false);
            expect(await directory()).toMatchObject({
                generation: closed,
                enabled: false,
            });
            await rejected(
                await owner.post(api + "/catalog", pending),
                409,
                "AI_DISABLED",
            );
            expect(await write("/catalog", refresh)).toEqual(receipt);
            const reopened = await control(true);
            expect(reopened).toBeGreaterThan(closed);
            await rejected(
                await owner.post(api + "/catalog", {
                    ...refresh,
                    operationId: randomUUID(),
                }),
                409,
                "AI_GENERATION",
            );
            const history = await exits();
            expect(history.lastClosure?.generation).toBe(closed);
            expect(history.lastExit).toMatchObject({
                operationId: pending.operationId,
                generation: pending.generation,
            });
            expect(
                history.recent
                    .filter((e) => e.event === "dispatched")
                    .map((e) => e.operationId),
            ).toEqual([pending.operationId, refresh.operationId]);
            expect(
                history.recent
                    .filter((e) => e.event === "refused")
                    .map((e) => e.code),
            ).toEqual(["AI_GENERATION", "AI_DISABLED"]);
            await control(false);
            expect(calls).toEqual([true, true]);
        });
        const rehearsal = await admin("verify", backup.id);
        expect(rehearsal.switched).toBe(false);
        expect(await admin("restore", backup.id, "--confirm")).toEqual({
            ...rehearsal,
            switched: true,
        });
        await serve("recovery_required", async () => {
            await rejected(await owner.send(api), 503, "NOT_READY");
        });
        const review: {
            memberships: {
                workspaceId: string;
                userId: string;
                role: string;
                active: boolean;
                personalOwner: string | null;
            }[];
        } = await admin("review");
        expect(containsKey(JSON.stringify(review))).toBe(false);
        expect(review).toMatchObject({ generation: 2, backupId: backup.id });
        const memberships = review.memberships
            .filter(
                (m) =>
                    m.active &&
                    m.userId === actorId &&
                    m.role === "owner" &&
                    (m.personalOwner === actorId ||
                        m.workspaceId === workspaceId),
            )
            .map(({ workspaceId, userId, role }) => ({
                workspaceId,
                userId,
                role,
            }));
        const file = join(root, "approvals.json");
        await writeFile(
            file,
            JSON.stringify({
                generation: 2,
                backupId: backup.id,
                userIds: [actorId],
                memberships,
                projects: [],
            }),
            { mode: 0o600 },
        );
        await admin("recovery-token");
        expect(await admin("resume", file, "--confirm")).toEqual({
            generation: 2,
            manualAccess: true,
        });
        await serve("database_ready", async (origin) => {
            await rejected(await owner.send(api), 401, "SIGN_IN_REQUIRED");
            await owner.write("/login", account("甲"));
            await settings(origin, false);
            const view = await directory();
            expect(view.enabled).toBe(false);
            expect(view.generation).toBeGreaterThan(refresh.generation);
            expect(view.providers[0]).toMatchObject({
                id: refresh.providerId,
                enabled: false,
                credential: "missing",
            });
            expect(view.models[0]).toMatchObject({
                name: "recovery-alpha",
                enabled: false,
                isDefault: false,
            });
            expect(await origins()).toEqual([
                {
                    origin: "https://blocked.invalid",
                    kind: "public",
                    purpose: "generation",
                    allow: false,
                    plaintext: false,
                },
            ]);
            const generation = await control(true);
            await rejected(
                await owner.post(api + "/catalog", pending),
                409,
                "AI_GENERATION",
            );
            const edit = {
                ...provider,
                providerId: refresh.providerId,
                revision: view.providers[0].revision,
                operationId: randomUUID(),
            };
            await write("/providers", edit);
            const attempt = async () =>
                owner.post(api + "/catalog", {
                    ...refresh,
                    generation,
                    providerRevision: (await directory()).providers[0].revision,
                    operationId: randomUUID(),
                });
            await rejected(await attempt(), 409, "PROVIDER_CREDENTIAL");
            await write("/providers", {
                ...edit,
                operationId: randomUUID(),
                revision: (await directory()).providers[0].revision,
                key: replacement,
            });
            await rejected(await attempt(), 403, "MODEL_TARGET");
            await control(false);
            expect((await exits()).lastExit?.operationId).toBe(
                refresh.operationId,
            );
        });
        expect(calls).toEqual([true, true]);
        expect(browserWrites).toBe(0);
        expect(consoleLeak).toBe(false);
        await report(info);
    } finally {
        server.close();
        server.closeAllConnections();
        await promisify(execFile)("chmod", ["-R", "u+rwX", root]);
        await rm(root, { recursive: true, force: true });
    }
});
