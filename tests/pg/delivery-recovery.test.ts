import assert from "node:assert/strict";
import { test } from "node:test";
import type { ItemDetail } from "../../shared/items.ts";
import { openDatabase } from "../../src/database/instance.ts";
import { createBackup } from "../../src/database/backup.ts";
import { reviewAccess } from "../../src/database/recovery-access.ts";
import { rootForRecovery } from "../support/database.ts";
import { account, startApi, threePeople } from "../support/identity.ts";
import { baseline, firstDraft, selection } from "../support/delivery.ts";
import { admin, resumeReviewed } from "../support/recover.ts";
import { writePrivate } from "../../src/database/storage.ts";
import { join } from "node:path";

for (const outcome of ["success", "unknown"] as const)
    test(`S13 · 退役库的撤权与私有发布结果跨空快照保留，移交不暴露私稿，不重复授权（${outcome}）`, async (t) => {
        const root = await rootForRecovery(t);
        let db = await openDatabase(root);
        try {
            const blank = await createBackup(db, "manual");
            const people = await threePeople(t, db);
            const {
                a,
                api,
                workspaceId,
                projectId,
                actorId,
                executorId,
                outsiderId,
            } = people;
            const space = "/workspaces/" + workspaceId;
            const access = (grant: boolean) =>
                a.write("/projects/" + projectId + "/access", {
                    userId: outsiderId,
                    grant,
                });
            await access(true);
            await a.write(space + "/owners", {
                operationId: crypto.randomUUID(),
                toId: executorId,
            });
            const shared = await selection(people, "核验权限连续性");
            await shared.agree();
            const draft = await shared.send(a, {
                ...shared.proposal(),
                verifierId: outsiderId,
                independent: true,
            });
            const agreementId = draft.agreements.at(-1)!.id;
            await shared.send(a, { type: "requestConfirmation", agreementId });
            await shared.send(a, { type: "activate", agreementId });
            const flow = await selection(
                {
                    ...people,
                    b: a,
                    executorId: actorId,
                    scope: { ...people.scope, private: true },
                },
                "仅本人可读的发布说明",
            );
            await flow.agree();
            const target = "私有手册";
            const privateDraft = await flow.send(a, {
                ...flow.proposal(),
                endpoint: "publish",
                publishTarget: target,
            });
            const publication = privateDraft.agreements.at(-1)!.id;
            await flow.send(a, {
                type: "requestConfirmation",
                agreementId: publication,
            });
            await flow.send(a, { type: "activate", agreementId: publication });
            await flow.send(a, flow.candidate(firstDraft));
            const signed = await flow.send(a, {
                type: "accept",
                baseline: baseline(await flow.checkAndSend()),
            });
            const before = await createBackup(db, "manual");
            const base = {
                candidateId: signed.candidateId!,
                digest: signed.candidates.at(-1)!.digest,
                target,
            };
            const approved = await flow.send(a, {
                type: "approvePublish",
                ...base,
                roundId: signed.roundId!,
                expiresAt: new Date(Date.now() + 3600000).toISOString(),
            });
            const pending = await createBackup(db, "manual");
            const approvalId = approved.publications[0].id;
            await flow.send(a, {
                type: "recordPublish",
                ...base,
                approvalId,
                outcome,
                identifier: "手册编号",
                evidence: "恢复点之后的私人说明",
            });
            await access(false);
            await access(true);
            if (outcome === "success")
                await a.write(space + "/transfer-project", {
                    operationId: crypto.randomUUID(),
                    projectId,
                    toId: executorId,
                });
            await api.stop();
            await db.restore(blank.id, true);
            db = await openDatabase(root, "admin");
            assert.ok(
                (
                    await reviewAccess(db)
                ).execution?.outcome.missingAgreements?.includes(agreementId),
            );
            if (outcome === "unknown") {
                await db.restore(before.id, true);
                db = await openDatabase(root);
                await resumeReviewed(db);
                await db.stop();
                db = await openDatabase(root);
                const active = await startApi(db);
                const move = {
                    operationId: crypto.randomUUID(),
                    projectId,
                    toId: executorId,
                };
                try {
                    const owner = active.client();
                    await owner.write("/login", account("甲"));
                    const blocked = await owner.read<ItemDetail>(flow.path);
                    assert.equal(blocked.publicationHold, true);
                    assert.equal(
                        (await owner.post(space + "/transfer-project", move))
                            .status,
                        422,
                    );
                    assert.equal(
                        (
                            await owner.post(flow.path + "/commands", {
                                type: "cancel",
                                operationId: crypto.randomUUID(),
                                revision: blocked.revision,
                            })
                        ).status,
                        422,
                    );
                } finally {
                    await active.stop();
                }
                await db.stop();
                const { installationId, generation, unknown } = JSON.parse(
                    (await admin(root, "review-publications")).stdout,
                );
                assert.deepEqual(
                    unknown.map(
                        (row: { approvalId: string }) => row.approvalId,
                    ),
                    [approvalId],
                );
                const input = join(root, "核对原单.json");
                const submit = () =>
                    admin(root, "settle-publication", input, "--confirm");
                const resolution = {
                    installationId,
                    generation,
                    approvalId,
                    roundId: signed.roundId,
                    outcome: "success",
                    proof: "对照独立登记的原发布单，手册已经发布",
                };
                await writePrivate(
                    input,
                    JSON.stringify({
                        ...resolution,
                        roundId: crypto.randomUUID(),
                    }),
                );
                await assert.rejects(
                    submit(),
                    /INVALID_PUBLICATION_CONFIRMATION/,
                );
                await writePrivate(input, JSON.stringify(resolution));
                assert.equal(
                    JSON.parse((await submit()).stdout).outcome,
                    "success",
                );
                await assert.rejects(
                    submit(),
                    /INVALID_PUBLICATION_CONFIRMATION/,
                );
                db = await openDatabase(root);
                const released = await startApi(db);
                try {
                    const owner = released.client();
                    await owner.write("/login", account("甲"));
                    assert.equal(
                        (await owner.read<ItemDetail>(flow.path))
                            .publicationHold,
                        false,
                    );
                    await owner.write(space + "/transfer-project", {
                        ...move,
                        operationId: crypto.randomUUID(),
                    });
                } finally {
                    await released.stop();
                }
            }
            await db.restore(pending.id, true);
            db = await openDatabase(root);
            const review = await reviewAccess(db);
            assert.equal(review.execution?.outcome.closedPublications, 1);
            assert.doesNotMatch(
                JSON.stringify(review),
                /恢复点之后的私人说明|手册编号/,
            );
            await resumeReviewed(db);
            await db.stop();
            db = await openDatabase(root);
            const current = await startApi(db);
            try {
                const original = current.client(),
                    successor = current.client();
                await original.write("/login", account("甲"));
                await successor.write("/login", account("乙"));
                const item = await original.read<ItemDetail>(flow.path);
                assert.equal(item.publications[0].status, "revoked");
                assert.equal(
                    item.publications[0].recovered?.outcome,
                    "success",
                );
                assert.equal(item.publishedId, null);
                assert.equal(item.deliveredId, null);
                assert.equal((await successor.send(flow.path)).status, 404);
                assert.equal(
                    (
                        await original.read<ItemDetail>(shared.path)
                    ).agreements.at(-1)!.revoked,
                    true,
                );
                await successor.write(space + "/transfer-project", {
                    operationId: crypto.randomUUID(),
                    projectId,
                    toId: actorId,
                });
                const duplicate = await original.post(flow.path + "/commands", {
                    type: "approvePublish",
                    operationId: crypto.randomUUID(),
                    revision: item.revision,
                    ...base,
                    roundId: item.roundId!,
                    expiresAt: new Date(Date.now() + 3600000).toISOString(),
                });
                assert.equal(
                    duplicate.status,
                    outcome === "success" ? 422 : 409,
                );
            } finally {
                await current.stop();
            }
            if (outcome === "unknown") return;
            // A second rollback before the authorization must not make the signed
            // round reusable, even though the first recovery has already resumed.
            await db.restore(before.id, true);
            db = await openDatabase(root);
            assert.equal(
                (await reviewAccess(db)).execution?.outcome.heldPublications,
                1,
            );
            assert.equal(
                (
                    await db.pool.query(
                        "select from delivery_revocations where agreement_id=$1",
                        [publication],
                    )
                ).rowCount,
                1,
            );
        } finally {
            await db.stop();
        }
    });
