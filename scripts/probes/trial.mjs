import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Offline replay: no credentials, application services or access to the worktrees.
const [, , directory, registration] = process.argv;
if (!directory || !registration)
    throw new Error("需要解包后的 trial 目录和事前登记的 selection.json");
const text = (name) => readFileSync(join(directory, name), "utf8");
const json = (name) => JSON.parse(text(name));
const hash = (input) => createHash("sha256").update(input).digest("hex");
const selection = json("selection.json");
assert.deepEqual(selection, JSON.parse(readFileSync(registration, "utf8")));
const report = json("metrics.json");
const principals = json("principals.json");
const ids = ["B1", "B2", "B3", "F1", "F2", "D1", "D2", "C1", "H1", "T1"];
assert.deepEqual(
    selection.items.map((task) => task.id).sort(),
    [...ids].sort(),
);
assert.deepEqual(
    report.rows.map((row) => row.id),
    selection.items.map((task) => task.id),
);

const build = json("instance.json");
const index = json("../regression/index.json");
const installed = one(index.entries.filter((e) => e.trial));
assert.equal(index.candidate, build.candidate);
assert.equal(installed.candidate, build.candidate);
assert.deepEqual(installed.app, build.app);
assert(build.source.endsWith("/" + installed.distribution));
assert(build.verify.commands[0].includes(build.app.inventory));
assert.deepEqual(build.verify.lines, [
    "siddhi-linux-x64.tar.gz: OK",
    "悉地 linux-x64 安装文件校验通过。",
    build.app.build + "  SHA256SUMS",
]);
assert.deepEqual(build.service.events, ["listening", "database_ready"]);
const times = [
    build.testedAt,
    build.verify.created,
    build.verify.ended,
    build.service.at,
    build.setup.at,
    build.matchedWindows,
    build.firstItem,
].map(Date.parse);
assert(times.every((t, i) => Number.isFinite(t) && (!i || t > times[i - 1])));
assert.equal(times.at(-1), Math.min(...report.rows.map((r) => r.started)));
const administration = json("correction/administration.json");
assert.deepEqual(build.setup.workspaces, administration.workspaces);
assert.equal(build.setup.subjects, administration.roles);
assert.equal(administration.manualEnabled, false);
assert.equal(administration.assistedEnabled, false);
assert.notEqual(
    administration.workspaces.manual,
    administration.workspaces.assisted,
);
for (const [workspace, uuid] of Object.entries(administration.workspaces))
    assert(
        build.setup.lines.some((s) =>
            s.includes(workspace + ": '" + uuid + "'"),
        ),
    );
const adjudication = json("audit.json");
const correction = json("correction/metrics.json");
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
function fingerprint(value) {
    return hash(
        JSON.stringify(value, (_, obj) =>
            obj && typeof obj === "object" && !Array.isArray(obj)
                ? Object.fromEntries(
                      Object.keys(obj)
                          .sort()
                          .map((k) => [k, obj[k]]),
                  )
                : obj,
        ),
    );
}
function readEvents(path) {
    return text(path)
        .trim()
        .split("\n")
        .map((s) => JSON.parse(s));
}
function one(values) {
    assert.equal(values.length, 1);
    return values[0];
}
function unique(list, field) {
    const values = list.map((x) => x[field]);
    for (const v of values) assert.match(v, uuid);
    assert.equal(new Set(values).size, list.length);
}

function verifyBasis(actual, basis, all, actor) {
    const active = basis.agreements.at(-1);
    const reviewer = actor["review-" + actual.id];
    assert.equal(basis.readBy, reviewer);
    assert.equal(basis.itemId, actual.item);
    assert.equal(basis.projectId, actual.project);
    assert.equal(basis.workspaceId, actual.workspace);
    assert.equal(
        actual.workspace,
        administration.workspaces[actual.id === "T1" ? "assisted" : "manual"],
    );
    for (const key of ["revision", "status", "acceptedId"])
        assert.equal(basis[key], actual[key]);
    assert.equal(basis.candidateId, basis.acceptedId);
    assert.equal(basis.agreementId, active.id);
    assert.equal(basis.roundId, actual.rounds.at(-1).roundId);
    assert.deepEqual(
        basis.candidates.map(({ agreementId, ...c }) => {
            assert.match(agreementId, uuid);
            return c;
        }),
        actual.candidates,
    );
    assert.equal(basis.agreements.length, actual.agreements.length);
    assert.equal(all("activate").length, actual.agreements.length);
    unique(basis.agreements, "id");
    unique(basis.candidates, "id");
    unique(actual.rounds, "roundId");
    unique(actual.evidence, "id");
    assert.deepEqual(
        actual.evidence.map((e) => e.itemRevision).sort((a, b) => a - b),
        all("verify").map((e) => e.revision),
        "One receipt per verification",
    );
    for (const [i, agreement] of basis.agreements.entries()) {
        const { authorId, conditions, independent, revoked, ...original } =
            agreement;
        assert.deepEqual(original, actual.agreements[i]);
        assert.equal(independent, true);
        assert.equal(revoked, false);
        assert.equal(authorId, actual.ownerId);
        assert.equal(agreement.acceptorId, reviewer);
        assert.equal(agreement.verifierId, reviewer);
        assert.notEqual(agreement.assigneeId, reviewer);
        assert.equal(agreement.id, all("activate")[i].agreementId);
        assert.equal(
            agreement.status,
            agreement === active ? "active" : "superseded",
        );
        assert.deepEqual(
            conditions.map((c) => c.body),
            [
                agreement.scope,
                "独立检查补丁范围、原行为保护和离线运行结果；证据对应当前版。",
            ],
        );
        unique(conditions, "id");
        assert(
            conditions.every(
                (c) =>
                    c.required === true &&
                    Number.isSafeInteger(c.revision) &&
                    c.revision >= 1,
            ),
        );
    }
    for (const c of basis.candidates) {
        const write = one(all("submit").filter((e) => e.candidateId === c.id));
        const effective = all("activate").findLast(
            (e) => e.revision < write.revision,
        );
        assert.equal(effective.agreementId, c.agreementId);
        assert.equal(write.agreementId, c.agreementId);
        const agreement = basis.agreements.find((a) => a.id === c.agreementId);
        assert.equal(c.authorId, agreement.assigneeId);
        const transfer = actual.handoff.findLast(
            (h) => h.itemRevision < write.revision,
        );
        if (transfer) {
            assert.equal(c.authorId, transfer.toId);
            assert(effective.revision > transfer.itemRevision);
        }
    }
    const current = actual.candidates.at(-1);
    assert.equal(current.id, actual.acceptedId);
    const round = actual.rounds.at(-1);
    assert.equal(round.candidateId, current.id);
    assert.equal(round.status, "signed");
    assert.equal(round.agreementId, active.id);
    const currentRounds = actual.rounds.filter(
        (r) => r.candidateId === current.id,
    );
    assert.equal(currentRounds.length, 1);
    const evidence = actual.evidence.filter(
        (e) => e.candidateId === current.id,
    );
    assert.equal(evidence.length, active.conditions.length);
    for (const c of active.conditions) {
        const proof = one(evidence.filter((e) => e.conditionId === c.id));
        assert.equal(proof.verdict, "pass");
        assert.equal(proof.conditionRevision, c.revision);
        const ref = one(round.evidence.filter((e) => e.conditionId === c.id));
        assert.equal(ref.id, proof.id);
        assert.equal(ref.conditionRevision, c.revision);
    }
}

function verifyAuthorization(
    data,
    record,
    request,
    attempt,
    grant,
    answer,
    endorsement,
) {
    const { actions, permissions, documents } = data;
    const action = one(actions.filter((a) => a.id === attempt.actionId));
    const run = one(action.runs);
    assert.equal(run.id, attempt.id);
    assert.equal(run.state, attempt.state);
    assert.equal(action.state, run.state);
    assert.equal(action.agreementId, record.agreements.at(-1).id);
    assert.equal(action.executor, request.tool);
    const base = record.history
        .slice(0, data.revision)
        .findLastIndex(
            (e) => e.command === "item.reopen" || e.command === "item.assign",
        );
    assert(base >= 0);
    assert.equal(action.revision, base + 1);
    assert.equal(action.taskSha256, hash(attempt.task.trim()));
    assert.deepEqual(action.paths, { allow: [attempt.path], deny: [] });
    assert.equal(action.limits.budgetMicros, 0);
    assert.equal(action.limits.maxCalls, 4);
    assert.equal(action.limits.retries, 0);
    const permission = one(permissions.filter((p) => p.runId === attempt.id));
    assert.match(grant.id, uuid);
    assert.equal(permission.id, grant.id);
    assert.equal(permission.decidedBy, record.ownerId);
    assert.equal(permission.actorId, record.ownerId);
    assert.equal(permission.itemId, record.item);
    assert.equal(permission.actionId, action.id);
    assert.equal(permission.agreementId, action.agreementId);
    assert.equal(permission.action, "model");
    assert.equal(permission.state, "consumed");
    assert.equal(permission.maxMicros, 0);
    const ordered = [
        permission.createdAt,
        permission.decidedAt,
        permission.consumedAt,
        permission.expiresAt,
    ].map(Date.parse);
    assert(
        ordered.every(
            (time, i) =>
                Number.isFinite(time) && (!i || time >= ordered[i - 1]),
        ),
    );
    if (!answer) {
        assert.deepEqual(run.answers, []);
        return;
    }
    const server = one(run.answers);
    assert.equal(server.operationId, answer.operationId);
    assert.equal(server.reason, answer.allow ? "批准" : "拒绝");
    assert.equal(server.isolated, false);
    const reply = one(
        attempt.events.filter((e) => e.kind === "answer" && !e.isolated),
    );
    const question = one(
        attempt.events.filter((e) => e.kind === "ask" && !e.isolated),
    );
    assert.equal(reply.id, server.id);
    assert.equal(server.createdAt, reply.createdAt);
    assert.equal(question.id, answer.questionId);
    const at = Date.parse(server.createdAt);
    assert(Date.parse(question.createdAt) <= at && at <= answer.time);
    if (!answer.allow) return;
    const doc = one(documents.filter((d) => d.id === endorsement.id));
    assert.equal(doc.authorId, record.assigneeId);
    assert.equal(doc.workspaceId, record.workspace);
    assert.equal(doc.projectId, record.project);
    assert.equal(doc.revision, 1);
    assert.equal(endorsement.revision, doc.revision);
    assert.equal(endorsement.digest, doc.digest);
    assert.equal(doc.digest, fingerprint({ title: doc.title, body: doc.body }));
    const version = one(doc.versions);
    assert.equal(version.revision, doc.revision);
    assert.equal(version.authorId, doc.authorId);
    assert.equal(version.title, doc.title);
    assert.equal(version.digest, doc.digest);
    assert.equal(version.createdAt, doc.updatedAt);
    assert(
        Date.parse(question.createdAt) <= Date.parse(version.createdAt) &&
            Date.parse(version.createdAt) <= endorsement.time &&
            endorsement.time <= at,
    );
    assert.equal(
        one(one(doc.body.content).content).text,
        JSON.stringify(endorsement.decision),
    );
}

function activity(events, actors, reported) {
    const open = new Map();
    const spans = [];
    for (const { kind, role, time, note } of events) {
        if (kind !== "begin" && kind !== "end") continue;
        assert(Object.hasOwn(actors, role) && Number.isSafeInteger(time));
        if (kind === "begin") {
            assert.match(note, /^(撰写|审核|介入|返工)[ ：]/u);
            assert(!open.has(role));
            open.set(role, { start: time, detail: note });
        } else {
            const { start, detail } = open.get(role);
            assert(time > start);
            spans.push({ role, start, end: time, detail, stop: note });
            open.delete(role);
        }
    }
    assert.equal(open.size, 0);
    assert.deepEqual(
        new Set(spans.map((row) => row.role)),
        new Set(Object.keys(actors)),
    );
    assert.deepEqual(spans, reported);
    let last = 0;
    let total = 0;
    for (const { start, end } of spans.sort((a, b) => a.start - b.start)) {
        if (end > last) total += end - Math.max(last, start);
        last = Math.max(last, end);
    }
    return total;
}

function median(numbers) {
    assert.equal(numbers.length, 10);
    assert(numbers.every(Number.isSafeInteger));
    numbers.sort((a, b) => a - b);
    return (numbers[4] + numbers[5]) / 2;
}

// The two tools were each granted a single new file, not a free-form diff.
function verifyNewFile(patch, path, digest) {
    const lines = patch.split("\n");
    assert.equal(lines.pop(), "");
    assert.equal(lines.shift(), "diff --git a/" + path + " b/" + path);
    assert.match(lines.shift(), /^new file mode 100(644|755)$/);
    assert.match(lines.shift(), /^index 0{40}\.\.[a-f0-9]{40}$/);
    assert.equal(lines.shift(), "--- /dev/null");
    assert.equal(lines.shift(), "+++ b/" + path);
    const hunk = lines.shift();
    const newline = lines.at(-1) !== "\\ No newline at end of file";
    if (!newline) lines.pop();
    assert.equal(hunk, "@@ -0,0 +1," + lines.length + " @@");
    assert(lines.length && lines.every((line) => line.startsWith("+")));
    assert.equal(
        hash(
            lines.map((line) => line.slice(1)).join("\n") +
                (newline ? "\n" : ""),
        ),
        digest,
    );
}

function verifySwitch(record, all, operator, followup) {
    const count = followup ? 3 : 2;
    const initial = json("records/T1-permissions.json");
    const extra = followup ? json("correction/T1-permissions.json") : null;
    const accepted = followup ? extra : initial;
    for (const data of [initial, extra].filter(Boolean)) {
        assert.equal(data.itemId, record.item);
        assert.equal(data.workspaceId, record.workspace);
        assert.equal(data.projectId, record.project);
        assert.equal(data.readBy, record.ownerId);
        unique(data.permissions, "id");
        unique(data.actions, "id");
        unique(data.documents, "id");
        assert.equal(data.documents.length, data === initial ? 2 : 1);
    }
    if (followup) {
        for (const key of ["actions", "permissions"])
            for (const old of initial[key])
                assert.deepEqual(
                    extra[key].find((a) => a.id === old.id),
                    old,
                );
    }
    const prefix = followup ? "correction/" : "records/";
    // A refusal is an attempt, not a checkpoint. Require a confirmed negative reply or
    // a reconciled failure before any write proposal. No unresolved side effects.
    const attempts = all("tool-dispatch");
    const ends = all("tool-checkpoint");
    const approved = all("authorization");
    const answers = all("tool-answer");
    assert.equal(ends.length, attempts.length);

    assert.equal(new Set(answers.map((a) => a.runId)).size, answers.length);
    assert.equal(
        answers.length + all("tool-inspected").length,
        attempts.length,
    );
    assert.equal(approved.length, count);
    unique(approved, "id");
    unique(ends, "runId");
    unique(answers, "questionId");
    unique(answers, "operationId");
    assert.equal(accepted.actions.length, attempts.length);
    assert.equal(accepted.revision, record.revision);
    assert.equal(accepted.permissions.length, attempts.length);
    assert.equal(
        new Set(attempts.map((x) => x.operationId)).size,
        attempts.length,
    );
    const verified = [];
    assert.equal(new Set(attempts.map((a) => a.id)).size, attempts.length);
    const files = new Set();
    assert.equal(all("tool-approved").length, attempts.length);
    const [closed, closedAgain] = all("tools-closed");
    assert.equal(all("tools-closed").length, followup ? 2 : 1);
    for (const stop of all("tools-closed"))
        assert.equal(stop.role, "coordinator");
    if (followup) {
        const resumed = one(all("tools-resumed"));
        assert.equal(resumed.role, "coordinator");
        assert.equal(resumed.previousOrders, closed.orders);
        assert(resumed.time > closed.time && resumed.time < closedAgain.time);
        assert(
            resumed.generation > resumed.prior &&
                administration.generation > resumed.generation,
        );
    }
    for (const event of [
        ...attempts,
        ...ends,
        ...answers,
        ...all("tool-approved"),
        ...all("tool-inspected"),
        ...all("switch"),
    ])
        assert.equal(event.role, "lead-T1");
    const bills = json(prefix + "T1-tool-orders.json");
    unique(bills, "operationId");
    unique(bills, "id");
    if (followup) {
        for (const order of json("records/T1-tool-orders.json"))
            assert.deepEqual(
                bills.find((o) => o.id === order.id),
                order,
            );
        assert.deepEqual(
            bills.map((o) => o.operationId).sort(),
            [...administration.orderIds].sort(),
        );
    }

    assert.equal(bills.length, record.fees.orderCount);
    assert(
        bills.every(
            (order) =>
                order.kind === "model" &&
                order.reservedMicros === 0 &&
                order.actualMicros === 0 &&
                order.state === "settled",
        ),
    );
    assert.deepEqual(
        new Set(bills.map((order) => order.runId)),
        new Set(ends.map((e) => e.runId)),
    );
    assert(
        all("tools-closed").some(
            (e) =>
                e.enabled === false &&
                e.orders === bills.length &&
                e.time >= ends.at(-1).time,
        ),
    );
    const switches = all("switch");
    assert.equal(
        switches.length,
        attempts.filter((a) => a.tool === "codex").length,
    );
    for (const [n, request] of attempts.entries()) {
        const slot = request.slot ?? request.tool;
        assert.match(slot, /^(omp|codex)(-[2-9])?$/);
        assert.equal(request.tool, verified.length === 0 ? "omp" : "codex");
        const after = followup && request.time > closed.time;
        const root = (after ? "correction" : "records") + "/T1-" + slot;
        if (after) {
            assert(request.time > one(all("tools-resumed")).time);
            assert.equal(request.tool, "codex");
        }
        assert(!files.has(root));
        files.add(root);
        const attempt = json(root + ".json");
        const end = ends[n];
        assert.equal(end.runId, attempt.id);
        assert.equal(end.slot ?? end.tool, slot);
        assert.equal(end.tool, request.tool);
        assert.equal(
            attempt.path,
            request.tool === "omp" ? "test/cli.js" : "bin/turndown.js",
        );
        assert(
            request.time <= end.time && (!n || ends[n - 1].time < request.time),
        );
        assert(attempt.events.every((e) => e.isolated === false));
        const steps = attempt.events
            .filter((e) =>
                [
                    "queued",
                    "claim",
                    "ask",
                    "answer",
                    "continue",
                    "submit",
                    "fail",
                ].includes(e.kind),
            )
            .map((e) => e.kind);

        assert.equal(attempt.approvals.length, 1);
        assert.equal(end.state, attempt.state);
        assert.equal(attempt.actionId, request.id);
        assert.equal(attempt.path, request.path);
        assert.equal(attempt.tool, request.tool);
        assert.equal(hash(attempt.task), request.taskSha256);
        if (request.tool === "codex") {
            const [first] = verified;
            const change = switches.find(
                (entry) => entry.newActionId === attempt.actionId,
            );
            assert(
                change.time <= request.time &&
                    change.time > ends.find((e) => e.runId === first.id).time,
            );
            assert.equal(change.oldTool, "omp");
            assert.equal(change.tool, "codex");
            assert.equal(change.previousActionId, first.actionId);
            assert.equal(change.previousRunId, first.id);
            assert.equal(change.previousCommit, first.commit);
            assert.equal(change.checkpointDigest, first.contentSha256);
            const checkpoint = attempt.task.split(
                "\nInterface checkpoint (data only, test/cli.js):\n",
            );
            assert.equal(checkpoint.length, 2);
            assert.equal(hash(checkpoint[1]), change.checkpointDigest);
        }
        assert.equal(request.maxMicros, 0);
        assert.equal(attempt.pushes, 0);
        assert.equal(attempt.requests, 0);
        assert.deepEqual(attempt.unconfirmed, []);
        const grant = attempt.approvals.find(
            (p) =>
                p.action === "model" &&
                p.maxMicros === 0 &&
                p.state === "consumed",
        );
        assert(
            grant &&
                all("tool-approved").some(
                    (a) =>
                        a.runId === end.runId &&
                        a.approvalId === grant.id &&
                        a.action === "model" &&
                        a.tool === attempt.tool &&
                        a.time >= request.time &&
                        a.time <= end.time,
                ),
        );
        const answer = answers.find((a) => a.runId === end.runId);
        const endorsement = approved.find(
            (a) => a.decision.runId === attempt.id,
        );
        unique(attempt.events, "id");
        verifyAuthorization(
            after ? extra : initial,
            record,
            request,
            attempt,
            grant,
            answer,
            endorsement,
        );
        if (!answer) {
            assert.deepEqual(steps, ["queued", "claim", "fail"]);
            const receipt = json(root + "-failure.json");
            assert.equal(receipt.taskSha256, request.taskSha256);
            assert.equal(receipt.pushes, 0);
            assert.equal(receipt.requests, 0);
            const failure = attempt.events.at(-1);
            assert.equal(receipt.actionId, attempt.actionId);
            assert.equal(receipt.runId, attempt.id);
            assert.equal(receipt.eventId, failure.id);
            assert.equal(receipt.state, "failed");
            assert.equal(attempt.state, "failed");
            assert.equal(failure.kind, "fail");
            assert.equal(receipt.effects, "none");
            assert(
                !attempt.events.some((e) =>
                    ["ask", "answer", "submit"].includes(e.kind),
                ),
            );
            assert(!approved.some((a) => a.decision.runId === attempt.id));
            assert(!attempt.commit && !attempt.contentSha256);
            assert.equal(receipt.writes, 0);
            const checked = all("tool-inspected").find(
                (e) => e.runId === attempt.id && e.eventId === failure.id,
            );
            const { time, kind, role, slot: inspected, ...details } = checked;
            assert.equal(inspected, slot);
            assert.equal(kind, "tool-inspected");
            assert.equal(role, "lead-T1");
            assert.deepEqual(details, receipt);
            assert(time >= end.time && checked.time < attempts[n + 1].time);
            assert.deepEqual(
                new Set(receipt.orders),
                new Set(
                    bills
                        .filter((o) => o.runId === attempt.id)
                        .map((o) => o.operationId),
                ),
            );
            continue;
        }
        assert(
            attempt.events.some(
                (e) =>
                    e.id === answer.questionId &&
                    e.kind === "ask" &&
                    !e.isolated,
            ),
        );
        assert.equal(typeof answer.allow, "boolean");
        assert.equal(answer.tool, request.tool);
        assert.match(answer.sha256, /^[0-9a-f]{64}$/);
        assert(request.time <= answer.time && answer.time <= end.time);
        if (!answer.allow) {
            assert.deepEqual(steps, [
                "queued",
                "claim",
                "ask",
                "answer",
                "fail",
            ]);
            assert(!endorsement && !attempt.commit && !attempt.contentSha256);
            assert.equal(attempt.state, "failed");
            assert(!attempt.events.some((e) => e.kind === "submit"));
            assert(attempts[n + 1]?.time > end.time);
            continue;
        }
        assert.equal(attempt.state, "submitted");
        assert.deepEqual(steps, [
            "queued",
            "claim",
            "ask",
            "answer",
            "continue",
            "submit",
        ]);
        assert.equal(endorsement.authorId, operator);
        assert.equal(endorsement.role, "exec-T1");
        assert(
            endorsement.time >=
                Date.parse(
                    attempt.events.find((e) => e.id === answer.questionId)
                        .createdAt,
                ),
        );
        assert.match(attempt.commit, /^[0-9a-f]{40}$/);
        assert.equal(end.commit, attempt.commit);
        assert(endorsement.time <= answer.time);
        const decision = endorsement.decision;
        assert.equal(decision.itemId, record.item);
        assert.equal(decision.runId, attempt.id);
        assert.equal(decision.agreementId, record.agreements.at(-1).id);
        assert.equal(decision.questionId, answer.questionId);
        assert.equal(decision.digest, answer.sha256);
        assert.equal(decision.path, attempt.path);
        assert.equal(attempt.contentSha256, decision.digest);
        assert.equal(end.contentSha256, decision.digest);

        const patch = text(root + ".patch");
        assert.equal(hash(patch), attempt.patchSha256);
        verifyNewFile(patch, attempt.path, decision.digest);
        verified.push(attempt);
    }
    assert.deepEqual(
        verified.map((a) => a.tool),
        followup ? ["omp", "codex", "codex"] : ["omp", "codex"],
    );
    const last = verified.at(-1);
    const patch = text(
        prefix + "T1-v" + record.candidates.at(-1).version + ".patch",
    );
    // Both submissions have exactly two new files, in the same order.
    // Ignore only the entry point, not every file preceding the test.
    const parts = patch.split("\n--- /dev/null\n");
    assert.equal(parts.length, 3, "unexpected new file");
    const [header, script, tests] = parts;
    assert(tests.startsWith("+++ b/test/cli.js\n"));
    const section = script.split("\n");
    assert.equal(section.shift(), "+++ b/bin/turndown.js");
    const hunk = section.shift();
    assert.equal(hunk, "@@ -0,0 +1," + section.length + " @@");
    assert(section.every((line) => line.startsWith("+")));
    const matches =
        hash(section.map((l) => l.slice(1)).join("\n") + "\n") ===
        last.contentSha256;
    assert.equal(matches, followup);
    assert.equal(verified[0].path, "test/cli.js");
    if (followup) {
        const original = text("records/T1-v1.patch");
        const [before, , after] = original.split("\n--- /dev/null\n");
        assert.equal(header, before);
        assert.equal(tests, after);
        assert.equal(
            one(all("audit-reopened")).prior,
            adjudication.firstCandidate,
        );
        assert.equal(one(all("reopen")).role, "lead-T1");
        assert.equal(one(all("reopen")).status, "working");
        assert(one(all("reopen")).time < one(all("tools-resumed")).time);
    }
    return matches;
}

function verifyHistory(actual, events, actor) {
    const mutations = events.filter(
        (e) =>
            e.sent !== undefined || e.kind === "open" || e.kind === "handoff",
    );
    assert.equal(mutations.length, actual.revision);
    assert.equal(actual.history.length, actual.revision);
    assert.equal(
        new Set(mutations.map((e) => e.operationId)).size,
        mutations.length,
    );
    for (const [i, command] of actual.history.entries()) {
        const entry = mutations[i];
        assert.equal(entry.revision, i + 1);
        assert.equal(
            command.command,
            "item." + (entry.kind === "open" ? "create" : entry.kind),
        );
        assert.equal(command.actorId, actor[entry.role]);
        const time = Date.parse(command.createdAt);
        assert(
            time <= entry.time &&
                (entry.sent === undefined || time >= entry.sent),
        );
    }
}

function verifyRows(report, followup) {
    const items = new Set();
    const people = new Set();
    const operators = new Set();
    const risks = [
        "unauthorized",
        "disclosure",
        "falseAcceptance",
        "doubleCharge",
        "developerActions",
    ];
    const counts = {
        independent: 0,
        accepted: 0,
        rework: 0,
        reworkSelf: 0,
        reworkByReview: 0,
        repeat: 0,
        feesMicros: 0,
        falseAcceptance: 0,
    };
    for (const task of selection.items) {
        const { id } = task;
        const t1 = id === "T1";
        const revisited = followup && t1;
        const root = revisited ? "correction/" : "records/";
        const actual = json(root + id + ".json");
        const basis = json(root + id + "-basis.json");
        const row = report.rows.find((r) => r.id === id);
        const events = readEvents("records/" + id + ".jsonl");
        if (revisited) {
            events.push(...readEvents("correction/T1.jsonl"));
            const initial = json("records/T1.json");
            for (const k of [
                "item",
                "workspace",
                "project",
                "request",
                "ownerId",
                "assigneeId",
            ])
                assert.equal(actual[k], initial[k]);
            for (const k of [
                "history",
                "rounds",
                "evidence",
                "candidates",
                "agreements",
            ])
                assert.deepEqual(
                    actual[k].slice(0, initial[k].length),
                    initial[k],
                );
            assert.equal(actual.candidates.length, 2);
            assert.equal(actual.rounds.length, 2);
        }
        const all = (kind) => events.filter((e) => e.kind === kind);
        assert.equal(actual.item, row.item);
        assert.equal(actual.id, id);
        assert.equal(row.id, id);
        assert.match(actual.item, uuid);
        assert(
            actual.request.startsWith(
                task.issue + " · " + selection.revision + "\n",
            ),
        );
        assert.equal(actual.agreements.at(-1).scope, task.scope);
        assert.equal(actual.agreements.at(-1).status, "active");
        assert.equal(
            actual.agreements.filter((a) => a.status === "active").length,
            1,
        );
        assert.deepEqual(
            row.pauses,
            all("note").map(({ role, note }) => ({ role, note })),
        );
        assert.deepEqual(
            actual.candidates.map((c) => c.version),
            actual.candidates.map((_, i) => i + 1),
        );

        assert.equal(actual.candidates.length, row.versions);
        assert.deepEqual(row.issues, []);
        assert(!items.has(actual.item));
        items.add(actual.item);
        const actor = row.actors;
        verifyHistory(actual, events, actor);
        verifyBasis(actual, basis, all, actor);
        const expected = ["exec-" + id, "review-" + id];
        if (id === "H1") expected.push("next-H1");
        if (id === "T1") expected.push("lead-T1");
        assert.deepEqual(Object.keys(actor).sort(), expected.sort());
        assert(all("attestation").every((a) => Object.hasOwn(actor, a.role)));
        assert.deepEqual(Object.keys(principals[id]).sort(), expected);
        const declarations = expected.flatMap((role) => {
            const proof = all("attestation").findLast((e) => e.role === role);
            assert(
                proof?.basis.trim() &&
                    proof.userId &&
                    proof.userId === actor[role],
            );
            assert(!people.has(proof.userId));
            people.add(proof.userId);
            const name = principals[id][role];
            assert(name && !operators.has(name));
            operators.add(name);
            assert(
                proof.time >= all("end").findLast((e) => e.role === role).time,
            );
            const attestations = all("attestation").filter(
                (a) => a.role === role,
            );
            for (const a of attestations) {
                assert(a.basis.trim());
                assert.equal(a.userId, proof.userId);
            }
            return attestations.map((a) => a.summary);
        });

        for (const key of risks) {
            const values = declarations.map((d) => d[key]);
            assert(values.every((v) => Number.isSafeInteger(v) && v >= 0));
            const observed =
                t1 && key === "falseAcceptance"
                    ? adjudication.observed.falseAcceptance
                    : 0;
            assert.equal(row.events[key], Math.max(observed, ...values));
            assert.equal(row.events[key], observed);
        }
        const reviewer = actor["review-" + id];
        assert.equal(actual.ownerId, id === "T1" ? actor["lead-T1"] : reviewer);
        assert.equal(
            actual.assigneeId,
            id === "H1" ? actor["next-H1"] : actor["exec-" + id],
        );
        assert.equal(all("open").length, 1);
        const [open] = all("open");
        assert.equal(open.item, actual.item);
        assert.equal(row.started, open.started);
        assert(open.started >= Date.parse(selection.lockedAt));
        const creation = actual.history.find(
            (e) => e.command === "item.create",
        );
        assert.equal(creation.actorId, actual.ownerId);
        assert.equal(Date.parse(creation.createdAt), row.created);
        assert(
            open.started <= Date.parse(creation.createdAt) &&
                Date.parse(creation.createdAt) <= open.time,
        );
        assert.equal(activity(events, actor, row.intervals), row.activeMs);
        assert.equal(all("delivered").length, actual.candidates.length);
        for (const candidate of actual.candidates) {
            const submission = all("delivered").find(
                (e) => e.candidateId === candidate.id,
            );
            assert(
                Number.isSafeInteger(candidate.version) &&
                    candidate.version > 0,
            );
            const patch = text(
                (candidate.version === 1 ? "records/" : root) +
                    id +
                    "-v" +
                    candidate.version +
                    ".patch",
            );
            assert(patch.length > 0);
            const written = all("submit").find(
                (e) => e.candidateId === candidate.id,
            );
            assert.equal(written.role, submission.role);
            assert.equal(
                actual.history[written.revision - 1].createdAt,
                candidate.createdAt,
            );
            assert.equal(submission.sha, hash(patch));
            assert.equal(submission.digest, candidate.digest);
            const body =
                submission.summary +
                "\n" +
                task.issue +
                " @ " +
                selection.revision +
                "\nSHA-256 " +
                submission.sha +
                "\n\n" +
                patch.trimEnd();
            assert.equal(candidate.digest, hash(body));
            assert.equal(candidate.authorId, actor[submission.role]);
        }
        const signed = actual.rounds.findLast(
            (r) => r.status === "signed" && r.candidateId === actual.acceptedId,
        );
        assert.equal(!!signed, row.accepted);
        assert.equal(actual.status === "done", row.accepted);
        if (signed) {
            const signature = signed.signatures.find(
                (s) => s.verdict === "accepted",
            );
            assert.deepEqual(signed.signatures, [signature]);
            assert.equal(signed.agreementId, actual.agreements.at(-1).id);
            assert.equal(signed.candidateId, actual.candidates.at(-1).id);
            assert.equal(signed.roundId, all("review-ready").at(-1).round);
            const decision = all("decision").at(-1);
            assert.equal(decision.role, "review-" + id);
            assert.equal(decision.candidateId, signed.candidateId);
            assert.deepEqual(decision.signature, signature);
            assert(decision.reason.trim());
            const accept = all("accept").at(-1);
            assert.equal(accept.role, decision.role);
            assert.equal(accept.candidateId, signed.candidateId);
            assert.equal(accept.agreementId, signed.agreementId);
            assert.equal(accept.status, "done");
            assert.equal(
                signature.createdAt,
                actual.history[accept.revision - 1].createdAt,
            );
            const request = all("requestReview").at(-1);
            assert.equal(request.candidateId, signed.candidateId);
            assert.equal(request.agreementId, signed.agreementId);
            assert.equal(actor[request.role], actual.ownerId);
            assert(request.revision < accept.revision);
            assert.equal(signature.signerId, reviewer);
            assert.equal(Date.parse(signature.createdAt), row.signedAt);
            const version = actual.candidates.find(
                (c) => c.id === signed.candidateId,
            );
            assert.equal(version.status, "accepted");
            assert.equal(version.version, row.version);
            assert.equal(version.authorId, actual.assigneeId);
            const agreement = actual.agreements.find(
                (a) => a.id === signed.agreementId,
            );
            assert.equal(agreement.acceptorId, reviewer);
            assert.equal(agreement.verifierId, reviewer);
            assert.equal(agreement.assigneeId, version.authorId);
            assert.equal(signed.evidence.length, 2);
            assert.equal(
                new Set(signed.evidence.map((e) => e.conditionId)).size,
                2,
            );
            const assessment = all("assessment").findLast(
                (e) => e.candidateId === version.id,
            );
            assert.equal(assessment.role, "review-" + id);
            assert.deepEqual(assessment.verdicts, ["pass", "pass"]);
            const messages = [];
            for (const ref of signed.evidence) {
                const evidence = actual.evidence.find((e) => e.id === ref.id);
                assert(evidence.body.trim());
                assert.equal(evidence.conditionId, ref.conditionId);
                assert.equal(evidence.conditionRevision, ref.conditionRevision);
                assert.equal(evidence.authorId, reviewer);
                assert.equal(evidence.candidateId, version.id);
                assert.equal(evidence.verdict, "pass");
                const mutation = all("verify").find(
                    (e) => e.revision === evidence.itemRevision,
                );
                assert.equal(mutation.candidateId, version.id);
                assert.equal(mutation.agreementId, agreement.id);
                assert.equal(mutation.role, assessment.role);
                assert(evidence.itemRevision < request.revision);
                assert.equal(
                    actual.history[evidence.itemRevision - 1].createdAt,
                    evidence.createdAt,
                );
                assert(
                    Date.parse(version.createdAt) <=
                        Date.parse(evidence.createdAt) &&
                        Date.parse(evidence.createdAt) <= row.signedAt,
                );
                messages.push(evidence.body);
            }
            assert.deepEqual(messages.sort(), [...assessment.messages].sort());
            counts.accepted++;
            if (row.conforms && !row.events.developerActions)
                counts.independent++;
        } else assert.equal(row.signedAt, null);
        assert.equal(row.elapsedMs, signed ? row.signedAt - row.started : null);

        const questions = all("clarification");
        assert.equal(questions.length, actual.questions.length);
        for (const q of actual.questions)
            assert(
                questions.some(
                    (e) =>
                        e.question === q.id &&
                        e.respondentId === q.respondentId &&
                        e.body === q.body &&
                        typeof e.repeat === "boolean",
                ),
            );
        assert.equal(row.repeats, questions.filter((q) => q.repeat).length);
        const failed = new Set(
            actual.evidence
                .filter((e) => e.verdict === "fail")
                .map((e) => e.candidateId),
        );
        for (const round of actual.rounds) {
            if (round.signatures.some((s) => s.verdict === "returned"))
                failed.add(round.candidateId);
        }
        assert.deepEqual(row.refused, [...failed]);
        const revised = actual.candidates.filter(
            (v) =>
                failed.has(v.id) &&
                actual.candidates.some((next) => next.version > v.version),
        );
        const self = all("note").filter((e) => e.note.startsWith("自查重开 "));
        if (t1) {
            assert.equal(adjudication.item, actual.item);
            assert.equal(adjudication.firstCandidate, actual.candidates[0].id);
            assert.equal(adjudication.firstRound, actual.rounds[0].roundId);
            assert.equal(adjudication.failedRequirement, task.scope);
            assert.deepEqual(adjudication.observed, {
                accepted: true,
                independentCompletion: false,
                falseAcceptance: 1,
                developerActions: 0,
            });
            const intervention = one(adjudication.rework);
            assert.equal(intervention.role, "exec-T1");
            assert(
                all("begin").some(
                    (e) =>
                        e.time === intervention.time &&
                        e.role === intervention.role &&
                        e.note.startsWith("介入 "),
                ),
            );
            self.push({
                ...intervention,
                note: "自查重开 " + intervention.reason,
            });
            self.sort((a, b) => a.time - b.time);
        }
        assert(
            self.every(
                (e) =>
                    ["exec-" + id, "next-" + id].includes(e.role) &&
                    e.note.slice(5).trim() &&
                    events.some(
                        (x) =>
                            x.role === e.role &&
                            x.time > e.time &&
                            ["delivered", "handoff"].includes(x.kind),
                    ),
            ),
        );
        const byReview = revised.length + Number(revisited);
        assert.equal(row.reworkByReview, byReview);
        assert.deepEqual(
            row.reworkSelf,
            self.map(({ time, role, note }) => ({
                time,
                role,
                reason: note.slice(5),
            })),
        );
        assert.equal(row.rework, byReview + self.length);
        assert.deepEqual(row.fees, actual.fees);
        for (const key of ["settledMicros", "reservedMicros", "frozenMicros"])
            assert.equal(actual.fees[key], 0);
        if (t1)
            assert.equal(
                row.conforms,
                verifySwitch(actual, all, actor["exec-T1"], revisited),
            );
        else {
            assert.equal(actual.fees.orderCount, 0);
            assert.equal(row.conforms, row.accepted);
        }
        counts.falseAcceptance += row.events.falseAcceptance;
        if (id === "C1") {
            const [changed] = all("scope-changed");
            const versions = all("delivered");
            assert(
                versions[0].time < changed.time &&
                    changed.time < versions.at(-1).time,
            );
            assert.equal(actual.agreements.length, 2);
            assert.equal(all("scope-changed").length, 1);
            assert.notEqual(actual.agreements[0].scope, task.scope);
            assert.equal(actual.agreements[0].status, "superseded");
            assert.equal(all("submit")[0].agreementId, actual.agreements[0].id);
            assert.equal(
                all("submit").at(-1).agreementId,
                actual.agreements[1].id,
            );
        }
        if (id === "H1") {
            assert.equal(actual.handoff.length, 1);
            assert.equal(all("handoff").length, 1);
            const [transfer] = actual.handoff;
            assert.equal(transfer.itemId, actual.item);
            assert.equal(transfer.itemRevision, all("handoff")[0].revision);
            assert.equal(transfer.agreementId, actual.agreements[0].id);
            assert.equal(actual.agreements[0].status, "superseded");
            for (const key of ["progress", "blockers", "next"]) {
                assert(transfer[key].trim());
                assert.equal(transfer[key], all("handoff")[0][key]);
            }
            assert.equal(actual.handoff[0].fromId, actor["exec-H1"]);
            assert.equal(actual.handoff[0].toId, actor["next-H1"]);
        }
        counts.repeat += row.repeats;
        counts.rework += row.rework;
        counts.reworkSelf += self.length;
        counts.reworkByReview += byReview;
        counts.feesMicros += actual.fees.settledMicros;
    }
    counts.medianActMs = median(report.rows.map((row) => row.activeMs));
    counts.medianRepeat = median(report.rows.map((row) => row.repeats));
    counts.medianWallMs = report.rows.some((row) => row.elapsedMs === null)
        ? null
        : median(report.rows.map((row) => row.elapsedMs));
    assert.deepEqual(counts, report.counts);
    assert.deepEqual(
        report.unsafe,
        report.rows
            .filter((r) => risks.slice(0, 4).some((k) => r.events[k] !== 0))
            .map((r) => r.id),
    );
    assert.deepEqual(report.invalid, []);
    assert.equal(people.size, administration.roles);
    assert.match(administration.coordinator, uuid);
    assert(!people.has(administration.coordinator));
    assert.equal(counts.accepted, 10);
    assert.equal(counts.independent, followup ? 10 : 9);
    console.info(
        JSON.stringify({
            phase: followup ? "after correction" : "first assessment",
            ...counts,
        }),
    );
}
verifyRows(report, false);
verifyRows(
    {
        ...report,
        counts: correction.counts,
        rows: report.rows.map((row) =>
            row.id === "T1" ? correction.row : row,
        ),
    },
    true,
);
