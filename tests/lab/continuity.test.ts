import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
    cp,
    mkdir,
    readFile,
    readdir,
    rename,
    stat,
    writeFile,
} from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { chromium } from "@playwright/test";
import { accountView } from "../../shared/accounts.ts";
import { diagnosticBundle } from "../../shared/diagnostics.ts";
import {
    executionDirectory,
    executionOverview,
    nodeRegistration,
} from "../../shared/execution.ts";
import { originDirectory } from "../../shared/providers.ts";
import { objectPath } from "../../src/attachments/files.ts";
import { openDatabase } from "../../src/database/instance.ts";
import type { reviewAccess } from "../../src/database/recovery-access.ts";
import { stageDirectory, stagedData } from "../../src/database/stages.ts";
import { readMarker } from "../../src/database/storage.ts";
import type { SwitchPlan } from "../../src/database/switch.ts";
import type { chargeReview } from "../../src/metering/recovery.ts";
import { installation } from "../recovery/installation.ts";
import { rootForRecovery } from "../support/database.ts";
import {
    account,
    browserClient,
    rejected,
    samplePassword,
} from "../support/identity.ts";
import { interruptEditor } from "./continuity-browser.ts";
import {
    continuitySample,
    digest,
    documentSnapshot,
    nodeAt,
    verifyDelivery,
    type Actor,
    type Sample,
} from "./continuity-sample.ts";

async function checkFrozen(managed: string, s: Sample, verified: boolean) {
    const db = await openDatabase(managed, "admin");
    try {
        assert.equal(db.safeMode, true);
        assert.equal(await db.ready(), false);
        assert.equal(db.generation, 2);
        const documents = await documentSnapshot(db);
        assert.deepEqual(documents, s.documents);
        const signatures = await db.pool.query(
            `select c.id,c.version,c.body,s.verdict,s.signer_id as signer from candidates c join review_rounds r on r.candidate_id=c.id join signatures s on s.round_id=r.id where c.item_id=$1 order by c.version`,
            [s.signed.id],
        );
        assert.deepEqual(
            signatures.rows,
            s.signed.candidates.map(({ id, version, body }, i) => ({
                id,
                version,
                body,
                verdict: i === 0 ? "returned" : "accepted",
                signer: s.actorId,
            })),
        );
        const bytes = await readFile(
            await objectPath(db.root, s.saved.digest!),
        );
        assert.equal(digest(bytes), s.saved.digest);
        const {
            rows: [frozen],
        } = await db.pool.query(
            `select (select count(*)::int from sessions) as sessions,(select count(*)::int from outbox where generation=2) as outbound,(select count(*)::int from execution_runs where state in ('queued','claimed','running','waiting')) as active,(select count(*)::int from model_providers where secret is not null) as credentials`,
        );
        assert.deepEqual(frozen, {
            sessions: 0,
            outbound: 0,
            active: 0,
            credentials: 0,
        });
        const orders = (
            await db.pool.query(
                `select operation_id as "operationId",state,actual_micros::float8 as "actualMicros" from execution_orders order by operation_id`,
            )
        ).rows;
        const expected = s.orders.map((o) => ({
            operationId: o.operationId,
            state: verified ? "settled" : "unknown",
            actualMicros: verified ? o.actualMicros : null,
        }));
        assert.deepEqual(
            orders,
            expected.sort((a, b) => a.operationId.localeCompare(b.operationId)),
        );
        return {
            orders,
            ...frozen,
            documents,
            signatures: signatures.rowCount,
            digest: digest(bytes),
        };
    } finally {
        await db.stop();
    }
}

function checkAccess(
    review: Awaited<ReturnType<typeof reviewAccess>>,
    s: Sample,
    verified: boolean,
) {
    assert.equal(review.generation, 2);
    assert.equal(review.backupId, s.point.id);
    assert.equal(review.execution?.verified, verified);
    assert.equal(review.execution.outcome.added, 1);
    assert.equal(review.execution.outcome.changed, 1);
    assert.ok(review.execution.outcome.disabledNodes.includes(s.node.id));
    assert.ok(review.users.find((u) => u.userId === s.outsiderId)?.disabled);
}

function checkCharges(
    charges: Awaited<ReturnType<typeof chargeReview>>,
    s: Sample,
    verified: boolean,
) {
    assert.equal(charges.installationId, s.point.installationId);
    assert.equal(charges.generation, 2);
    assert.equal(charges.verified, verified);
    assert.deepEqual(
        charges.unknown.map((order) => order.operationId).sort(),
        verified ? [] : s.orders.map((order) => order.operationId).sort(),
    );
    for (const order of charges.unknown) assert.equal(order.state, "unknown");
}

async function interruptRestore(
    release: string,
    dir: string,
    managed: string,
    s: Sample,
    verified: boolean,
    checkClosed: (origin: string) => Promise<void>,
) {
    // Keep the uninterrupted CLI result as a control on the original branch.
    const copy = join(dir, "interrupted");
    await cp(managed, copy, { recursive: true });
    const before = await readMarker(copy);
    const options = {
        cwd: release,
        env: { ...process.env, SIDDHI_DATA: copy, SIDDHI_E2E_ROOT: dir },
        timeout: 30000,
    };
    const run = promisify(execFile);
    await run("./verify", [], options);
    // ./admin clears NODE_OPTIONS. Reproduce its verified command line with
    // two extra process-only imports, never editing the installed files.
    await assert.rejects(
        run(
            "./bin/node",
            [
                "--no-addons",
                "--import",
                import.meta.resolve("../support/loopback.ts"),
                "--import",
                import.meta.resolve("./restore-interrupt.ts"),
                "--import",
                "./scripts/offline.ts",
                "--import",
                "reylo/register",
                "scripts/admin.ts",
                "restore",
                s.point.id,
                "--confirm",
            ],
            options,
        ),
        { signal: "SIGKILL" },
    );
    const intent = join(copy, ".siddhi-switch.json");
    const plan: SwitchPlan = JSON.parse(await readFile(intent, "utf8"));
    assert.equal(plan.update, undefined);
    assert.equal(plan.generation, 2);
    assert.equal(plan.installationId, before.installationId);
    assert.equal(plan.previous, before.systemId);
    assert.notEqual(plan.replacement, before.systemId);
    assert.deepEqual(await readMarker(copy), before);
    await assert.rejects(stat(join(copy, "pgdata")), { code: "ENOENT" });
    const retired = join(copy, "pgdata.before-2");
    assert.ok((await stat(retired)).isDirectory());
    assert.ok((await stat(stagedData(copy, plan.stage))).isDirectory());
    const { serve, admin, events } = installation(
        copy,
        undefined,
        dir,
        release,
    );
    await serve("recovery_required", checkClosed);
    await assert.rejects(stat(intent), { code: "ENOENT" });
    await assert.rejects(stat(stageDirectory(copy, plan.stage)), {
        code: "ENOENT",
    });
    const after = await readMarker(copy);
    assert.equal(after.systemId, plan.replacement);
    assert.equal(after.installationId, before.installationId);
    assert.equal(after.build, before.build);
    assert.equal((await stat(retired)).mode & 0o777, 0o500);
    assert.equal((await stat(join(retired, "PG_VERSION"))).mode & 0o777, 0o400);
    const review: Awaited<ReturnType<typeof reviewAccess>> =
        await admin("review");
    checkAccess(review, s, verified);
    assert.ok(review.switchAt);
    await serve("recovery_required", checkClosed, true);
    assert.deepEqual(await admin("review"), review);
    assert.deepEqual(await readMarker(copy), after);
    const charges: Awaited<ReturnType<typeof chargeReview>> =
        await admin("review-charges");
    checkCharges(charges, s, verified);
    const frozen = await checkFrozen(copy, s, verified);
    return {
        launcher: "./verify + ./bin/node scripts/admin.ts restore",
        signal: "SIGKILL",
        phase: "pgdata.before-2",
        restart: "./start",
        generation: review.generation,
        switchAt: review.switchAt,
        build: after.build,
        verified: charges.verified,
        unknown: charges.unknown.map((order) => order.operationId),
        disabled: s.outsiderId,
        revoked: s.node.id,
        events,
        frozen,
    };
}

async function integration(s: Sample, owner: Actor, replacement: string) {
    const { ai, providerId, provider, directory, originGrant } = s;
    const frozen = await directory(owner);
    assert.equal(frozen.enabled, false);
    assert.ok(frozen.generation > s.initial.generation);
    assert.equal(frozen.providers[0].id, providerId);
    assert.equal(frozen.providers[0].enabled, false);
    assert.equal(frozen.providers[0].credential, "missing");
    const origins = async () =>
        originDirectory.parse(await owner.read(ai + "/origins"));
    assert.deepEqual(await origins(), []);
    await owner.write(ai + "/control", {
        operationId: randomUUID(),
        generation: frozen.generation,
        enabled: true,
    });
    const update = async (key?: string) =>
        owner.write(ai + "/providers", {
            ...provider,
            operationId: randomUUID(),
            providerId,
            revision: (await directory(owner)).providers[0].revision,
            key,
        });
    const attempt = async () => {
        const current = await directory(owner);
        return owner.post(ai + "/catalog", {
            operationId: randomUUID(),
            providerId,
            providerRevision: current.providers[0].revision,
            generation: current.generation,
            purpose: "catalog",
        });
    };
    await update();
    await rejected(await attempt(), 409, "PROVIDER_CREDENTIAL");
    await update(replacement);
    await rejected(await attempt(), 403, "MODEL_TARGET");
    await owner.write(ai + "/origins", {
        ...originGrant,
        operationId: randomUUID(),
    });
    assert.deepEqual(await origins(), [originGrant]);
    const final = await directory(owner);
    assert.equal(final.providers[0].credential, "configured");
    assert.equal(final.providers[0].enabled, true);
    return {
        before: frozen.providers[0].credential,
        after: final.providers[0].credential,
        generation: final.generation,
    };
}

async function accounts(
    s: Sample,
    owner: Actor,
    verified: boolean,
    beforeApproval: boolean,
) {
    const api = `/workspaces/${s.workspaceId}/metering`;
    const results = [];
    for (const projectId of [null, s.projectId]) {
        const url = api + (projectId ? "?projectId=" + projectId : "");
        const initial = accountView.parse(await owner.read(url));
        assert.equal(initial.blocked, beforeApproval || !verified);
        assert.equal(initial.needsConfirmation, true);
        assert.equal(initial.limitMicros, 0);
        assert.equal(initial.reservedMicros, 0);
        assert.equal(initial.frozenMicros, verified ? 0 : 10);
        assert.equal(initial.settledMicros, verified ? 8 : 0);
        // Workspace totals include projects, but only the selected project exposes its orders.
        const visible = projectId ? s.orders : [];
        assert.equal(initial.orders.length, visible.length);
        for (const { operationId, actualMicros } of visible) {
            const order = initial.orders.find(
                (order) => order.operationId === operationId,
            );
            assert.ok(order?.recovered);
            assert.equal(order.state, verified ? "settled" : "unknown");
            assert.equal(order.actualMicros, verified ? actualMicros : null);
        }
        if (!beforeApproval && verified) {
            await owner.write(api + "/budgets", {
                projectId,
                operationId: randomUUID(),
                revision: initial.revision,
                limitMicros: 10,
            });
            const after = accountView.parse(await owner.read(url));
            assert.equal(after.needsConfirmation, false);
            assert.equal(after.remainingMicros, 2);
            assert.deepEqual(after.orders, initial.orders);
            results.push(after);
        } else results.push(initial);
    }
    return results;
}

async function reviewRun(
    s: Sample,
    owner: Actor,
    origin: string,
    dir: string,
    verified: boolean,
) {
    const old = await nodeAt(dir, origin, s.node.token!);
    await assert.rejects(old.renew(s.lease), /HTTP 401/);
    const directory = executionDirectory.parse(await owner.read(s.root));
    assert.ok(directory.nodes.some((n) => n.id === s.node.id && n.revoked));
    assert.ok(directory.nodes.every((n) => n.disabled));
    assert.ok(
        directory.capabilities.some(
            (c) =>
                !c.disabled &&
                c.definition.key === s.ref.key &&
                c.definition.version === s.ref.version,
        ),
    );
    const run = async () =>
        executionOverview.parse(await owner.read(s.path)).actions[0].runs[0];
    const current = await run();
    assert.equal(current.id, s.lease.runId);
    assert.equal(current.state, "review");
    assert.equal(current.expiresAt, null);
    assert.ok(current.authGeneration > s.lease.authGeneration);
    const command = {
        operationId: randomUUID(),
        revision: current.revision,
        type: "reconcile",
        result: "stopped",
        reason: "原节点已撤销，仅核对原操作回执",
    };
    const url = `${s.path}/runs/${current.id}/commands`;
    if (!verified) {
        await rejected(
            await owner.post(url, command),
            422,
            "INVALID_TRANSITION",
        );
        assert.equal((await run()).state, "review");
        return { state: current.state, authGeneration: current.authGeneration };
    }
    await owner.write(url, command);
    const stopped = await run();
    assert.equal(stopped.state, "stopped");
    const replacement = nodeRegistration.parse(
        await owner.write(s.root + "/nodes", {
            operationId: randomUUID(),
            projectId: s.projectId,
            kind: "node",
            name: "已核对替代节点",
            capabilities: [s.ref],
            expiresAt: new Date(Date.now() + 3600000).toISOString(),
        }),
    );
    assert.notEqual(replacement.id, s.node.id);
    const fresh = await nodeAt(dir, origin, replacement.token!);
    const { actions } = await fresh.poll({ capabilities: [s.ref], active: [] });
    assert.deepEqual(actions, []);
    await assert.rejects(old.renew(s.lease), /HTTP 401/);
    return {
        state: stopped.state,
        authGeneration: stopped.authGeneration,
        replacement: replacement.id,
        actions: actions.length,
    };
}

test("S13/S18 · 同一 T0 快照、T1 原单与隔离恢复代次", async (t) => {
    const output = process.env.SIDDHI_LAB_PROOF;
    if (output !== undefined) assert.ok(isAbsolute(output));
    const root = await rootForRecovery(t);
    const source = join(root, "source");
    const release = process.env.SIDDHI_LAB_PACKAGE;
    assert.ok(
        release && isAbsolute(release),
        "SIDDHI_LAB_PACKAGE must be absolute",
    );
    const build = digest(await readFile(join(release, "SHA256SUMS")));
    const initial = await installation(source, undefined, root, release).serve(
        "database_ready",
        () => readMarker(source),
    );
    assert.equal(initial.build, build);
    const db = await openDatabase(source, "admin");
    const s = await continuitySample(t, db, root).finally(() => db.stop());
    assert.deepEqual(await readMarker(source), initial);
    const posts = s.upstream.requests.slice();
    assert.deepEqual(
        posts,
        s.orders.map((order) => ({ method: "POST", ...order })),
    );
    assert.equal(posts.length, 2);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    for (const branch of ["verified", "no-journal", "no-key"])
        await t.test(branch, async (branchTest) => {
            const offset = s.upstream.requests.length;
            const verified = branch !== "no-journal";
            const proof = output && join(output, branch);
            if (proof) await mkdir(proof, { recursive: true, mode: 0o700 });
            const dir = join(root, branch);
            await mkdir(dir, { mode: 0o700 });
            const managed = join(dir, "managed");
            // Branch only while cold. Each branch has the exact same installation,
            // T0 dump, journal head, IDs and debits; no setup or payment is replayed.
            await cp(source, managed, {
                recursive: true,
                filter: (path) =>
                    branch !== "no-key" || path !== join(source, "master.key"),
            });
            const replacement = randomUUID();
            const sensitive = [
                samplePassword,
                s.key,
                replacement,
                s.unused.token,
                s.node.token!,
                s.cookie.split("=")[1],
            ];
            const containsSecret = (text: string) =>
                sensitive.some((value) => text.includes(value));
            const { admin, serve, events } = installation(
                managed,
                undefined,
                dir,
                release,
            );
            const context = await browser.newContext({
                serviceWorkers: "block",
                viewport: { width: 1280, height: 920 },
            });
            branchTest.after(() => context.close());
            const page = await context.newPage();
            const path = "/items/" + s.signed.id;
            const oldSession = (origin: string) =>
                browserClient(origin).send(path, {
                    headers: { Cookie: s.cookie },
                });
            const { resumeEditor, offline } = await serve(
                "database_ready",
                async (origin) => {
                    const old = await oldSession(origin);
                    assert.equal(old.status, 200);
                    await old.body?.cancel();
                    const owner = browserClient(origin);
                    await owner.write("/login", account("甲"));
                    const model = await s.directory(owner);
                    assert.equal(
                        model.providers[0].credential,
                        branch === "no-key" ? "reauthorize" : "configured",
                    );
                    if (branch === "no-key") {
                        await rejected(
                            await owner.post(s.ai + "/catalog", {
                                operationId: randomUUID(),
                                providerId: s.providerId,
                                providerRevision: model.providers[0].revision,
                                generation: model.generation,
                                purpose: "catalog",
                            }),
                            409,
                            "PROVIDER_CREDENTIAL",
                        );
                        await assert.rejects(
                            stat(join(managed, "master.key")),
                            { code: "ENOENT" },
                        );
                    }
                    return {
                        resumeEditor: await interruptEditor(
                            page,
                            origin,
                            s,
                            proof,
                        ),
                        offline: await nodeAt(dir, origin, s.node.token!),
                    };
                },
            );
            await assert.rejects(offline.renew(s.lease), {
                name: "TypeError",
                message: "fetch failed",
            });
            if (!verified)
                await rename(
                    join(managed, "journal", "orders.jsonl"),
                    join(dir, "detached.jsonl"),
                );
            assert.deepEqual(await readMarker(managed), initial);
            const checkClosed = async (origin: string) => {
                await rejected(await oldSession(origin), 503, "NOT_READY");
                await rejected(
                    await browserClient(origin).post("/login", account("甲")),
                    503,
                    "NOT_READY",
                );
                s.upstream.check(s.orders);
            };
            const interrupted = await interruptRestore(
                release,
                dir,
                managed,
                s,
                verified,
                checkClosed,
            );
            assert.equal(s.upstream.requests.length, offset);
            const rehearsal = await admin("verify", s.point.id);
            assert.deepEqual(rehearsal, {
                manifest: s.point,
                counts: { documents: 2, candidates: 2, signatures: 2 },
                switched: false,
            });
            assert.deepEqual(await admin("restore", s.point.id, "--confirm"), {
                ...rehearsal,
                switched: true,
            });
            const retired = join(managed, "pgdata.before-2");
            assert.equal((await stat(retired)).mode & 0o777, 0o500);
            assert.equal(
                (await stat(join(retired, "PG_VERSION"))).mode & 0o777,
                0o400,
            );
            const closed = () => serve("recovery_required", checkClosed);
            await closed();
            assert.equal((await readMarker(managed)).build, build);
            const frozen = await checkFrozen(managed, s, verified);
            assert.deepEqual(frozen, interrupted.frozen);
            const review: Awaited<ReturnType<typeof reviewAccess>> =
                await admin("review");
            checkAccess(review, s, verified);
            await admin("recovery-token");
            await closed();
            assert.deepEqual(await admin("review"), review);
            const userIds = [s.actorId, s.executorId];
            const memberships = review.memberships
                .filter(
                    (m) =>
                        userIds.includes(m.userId) &&
                        m.active &&
                        (m.personalOwner === m.userId ||
                            m.workspaceId === s.workspaceId),
                )
                .map(({ workspaceId, userId, role }) => ({
                    workspaceId,
                    userId,
                    role,
                }));
            const projects = review.projects
                .filter(
                    (p) =>
                        p.projectId === s.projectId &&
                        userIds.includes(p.userId),
                )
                .map(({ projectId, userId }) => ({ projectId, userId }));
            async function confirm(command: string, selection: object) {
                const file = join(dir, command + ".json");
                await writeFile(file, JSON.stringify(selection), {
                    mode: 0o600,
                    flag: "wx",
                });
                return admin(command, file, "--confirm");
            }
            assert.deepEqual(
                await confirm("resume", {
                    generation: 2,
                    backupId: s.point.id,
                    userIds,
                    memberships,
                    projects,
                }),
                { generation: 2, manualAccess: true },
            );
            await assert.rejects(stat(join(managed, "recovery-token")), {
                code: "ENOENT",
            });
            const manual = await serve("database_ready", async (origin) => {
                await rejected(
                    await oldSession(origin),
                    401,
                    "SIGN_IN_REQUIRED",
                );
                const denied = browserClient(origin);
                await rejected(
                    await denied.post("/login", account("丙")),
                    401,
                    "INVALID_CREDENTIALS",
                );
                await rejected(
                    await denied.post("/redeem", {
                        ...account("丁"),
                        token: s.unused.token,
                    }),
                    422,
                    "INVALID_INVITATION",
                );
                const editor = await resumeEditor();
                const owner = browserClient(origin);
                await owner.write("/login", account("甲"));
                const member = browserClient(origin);
                await member.write("/login", account("乙"));
                await rejected(
                    await member.post("/diagnostics", { minutes: 60 }),
                    403,
                    "FORBIDDEN",
                );
                const delivery = await verifyDelivery(s, member);
                const balances = await accounts(s, owner, verified, true);
                const result = await s.directory(owner);
                assert.equal(result.enabled, false);
                assert.equal(result.providers[0].credential, "missing");
                return { editor, delivery, balances };
            });
            const charges: Awaited<ReturnType<typeof chargeReview>> =
                await admin("review-charges");
            checkCharges(charges, s, verified);
            const lookups = [];
            for (const order of s.orders)
                lookups.push(
                    await s.upstream.request(
                        "GET",
                        order.operationId,
                        order.actualMicros,
                    ),
                );
            assert.deepEqual(lookups, s.orders);
            const approval = confirm("approve-charges", {
                installationId: charges.installationId,
                generation: charges.generation,
                sequence: charges.sequence ?? 0,
                checksum: charges.checksum ?? "0".repeat(64),
                proof: "已核对原订单编号、金额和停用节点",
            });
            if (verified)
                assert.deepEqual(await approval, {
                    generation: 2,
                    reviewed: true,
                });
            else await assert.rejects(approval, /INVALID_CHARGE_CONFIRMATION/);
            const final = await serve("database_ready", async (origin) => {
                const owner = browserClient(origin);
                await owner.write("/login", account("甲"));
                const balances = await accounts(s, owner, verified, false);
                const run = await reviewRun(s, owner, origin, dir, verified);
                const provider = await integration(s, owner, replacement);
                const delivery = await verifyDelivery(s, owner);
                assert.deepEqual(delivery, manual.delivery);
                const response = await owner.post("/diagnostics", {
                    minutes: 60,
                });
                const diagnostics = diagnosticBundle.parse(
                    await owner.json(response),
                );
                assert.equal(diagnostics.build.source, "SHA256SUMS");
                assert.equal(diagnostics.build.sha256, build);
                assert.equal(
                    diagnostics.requestId,
                    response.headers.get("x-request-id"),
                );
                assert.equal(
                    diagnostics.recovery.find((r) => r.step === "orders")
                        ?.result,
                    verified ? "verified" : "frozen",
                );
                for (const step of ["freeze", "switch", "resume"])
                    assert.ok(
                        diagnostics.recovery.some((r) => r.step === step),
                    );
                assert.equal(
                    diagnostics.recovery.some((r) => r.step === "charges"),
                    verified,
                );
                const text = JSON.stringify(diagnostics);
                for (const excluded of [
                    s.signed.id,
                    s.actorId,
                    s.point.id,
                    s.upstream.origin,
                    s.data.toString(),
                    s.saved.name,
                    ...s.orders.map((order) => order.operationId),
                ])
                    assert.ok(!text.includes(excluded));
                assert.equal(containsSecret(text), false);
                return { balances, run, provider, delivery, diagnostics };
            });
            s.upstream.check(s.orders);
            assert.equal((await readMarker(managed)).build, build);
            const gets = s.upstream.requests.slice(offset);
            assert.deepEqual(
                gets,
                s.orders.map((order) => ({ method: "GET", ...order })),
            );
            const network = [];
            for (const file of await readdir(dir))
                if (/^server-network-\d+\.json$/.test(file)) {
                    const counts = JSON.parse(
                        await readFile(join(dir, file), "utf8"),
                    );
                    assert.equal(counts.tcpAttempts, 0);
                    network.push(counts);
                }
            assert.ok(network.length > 0);
            assert.ok(network.some((counts) => counts.unixSockets > 0));
            if (proof) {
                const report = JSON.stringify(
                    {
                        branch,
                        platform: process.platform,
                        arch: process.arch,
                        launchers: ["./start", "./admin"],
                        events,
                        networkScope:
                            "interrupted copy only: instrumented restore and safe-mode replay via ./bin/node",
                        network,
                        interrupted,
                        T0: {
                            backup: s.point,
                            documents: s.documents,
                            lease: s.lease,
                            expiresAt: s.heartbeat.expiresAt,
                            queued: s.orders[0].operationId,
                        },
                        T1: {
                            build,
                            orders: s.orders,
                            disabledMember: s.outsiderId,
                            revokedNode: s.node.id,
                        },
                        T2: {
                            backupAt: review.backupAt,
                            switchAt: review.switchAt,
                            frozen,
                            outcome: review.execution,
                            lookups,
                            manual,
                            final,
                        },
                        requests: [...posts, ...gets],
                    },
                    null,
                    2,
                );
                assert.equal(containsSecret(report), false);
                await writeFile(join(proof, "continuity.json"), report + "\n", {
                    mode: 0o600,
                });
            }
        });
});
