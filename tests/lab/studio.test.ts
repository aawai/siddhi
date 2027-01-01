import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { hash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createServer, request } from "node:http";
import { test } from "node:test";
import type {
    StudioAsset,
    StudioBoard,
    StudioCut,
} from "../../shared/studio.ts";
import { captions, formatStudioCut, storyboard } from "../../shared/studio.ts";
import { runStudio } from "../../scripts/studio/worker.ts";
import { recording } from "../support/recording.ts";
import { verifySource } from "../../scripts/studio/ffmpeg.ts";
import { renderShot } from "../../scripts/studio/render.ts";
import { rejected } from "../support/identity.ts";
import { studioFixture } from "../support/studio.ts";

// Real FFmpeg on a private node. Generated geometry is only a protocol
// regression: it does not replace pilot reviews of the two original works.
function plate(color: string) {
    return execFileSync("ffmpeg", [
        "-nostdin",
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=" + color + ":s=960x540",
        "-frames:v",
        "1",
        "-threads",
        "1",
        "-c:v",
        "png",
        "-f",
        "image2pipe",
        "pipe:1",
    ]);
}
function frames(input: Buffer) {
    return execFileSync(
        "ffmpeg",
        [
            "-v",
            "error",
            "-xerror",
            "-fflags",
            "+noparse+nofillin",
            "-i",
            "pipe:0",
            "-map",
            "0:v",
            "-f",
            "framemd5",
            "pipe:1",
        ],
        { input, encoding: "utf8" },
    )
        .trim()
        .split("\n")
        .filter((line) => !line.startsWith("#"))
        .map((line) => line.split(",").at(-1)!.trim());
}

test("S14 离线节点：复用镜头按帧一致，变更须重做，拒绝伪称由节点采纳的手工副本", async (t) => {
    const f = await studioFixture(t);
    const file = (name: string, color: string) =>
        f.upload(name + ".png", "image/png", plate(color));
    const page = await file("page", "midnightblue");
    const original = await file("first", "orange");
    const face = await file("second", "skyblue");
    const first = {
        id: "C01",
        source: "左格",
        scene: "暗色天际",
        speaker: "旁白",
        line: "转场：100% '无替换' %{pts}",
        durationMs: 1000,
        offsetMs: 400,
        voice: await f.upload("voice.wav", "audio/wav", recording(200)),
        expression: null,
        layers: [{ file: page }],
    };
    const board: StudioBoard = {
        title: "双色",
        direction: "左到右",
        sourceId: page,
        kind: "comic",
        license: "原创测试图形",
        shots: [
            first,
            {
                ...first,
                id: "C02",
                source: "右格",
                line: "一二三田",
                layers: [
                    { file: page },
                    {
                        file: original,
                        from: [-400, 0],
                        show: [0, 100],
                        fade: [5, 0],
                    },
                ],
                expression: { layer: 1, description: "橙色" },
            },
        ],
    };
    async function bytes(file: StudioAsset) {
        const path = "/attachments/" + file.id + "/content";
        const response = await f.c.send(path);
        assert.equal(response.status, 200);
        const data = Buffer.from(await response.arrayBuffer());
        assert.equal(hash("sha256", data), file.digest);
        const last = await f.b.send(path, { headers: { Range: "bytes=-60" } });
        assert.equal(last.status, 206);
        assert.deepEqual(
            Buffer.from(await last.arrayBuffer()),
            data.subarray(-60),
        );
        return data;
    }
    async function inspect(cut: StudioCut) {
        assert.equal(
            (await bytes(cut.script)).toString(),
            storyboard(cut.board),
        );
        assert.equal(
            (await bytes(cut.subtitles)).toString(),
            captions(cut.board),
        );
        const film = await bytes(cut.movie);
        // Measure the *decoded* burned-in subtitle. Equal tofu boxes, a missing
        // overlay or a valid sidecar alone must not satisfy the Chinese fixture.
        const pixels = execFileSync(
            "ffmpeg",
            [
                "-nostdin",
                "-v",
                "error",
                "-fflags",
                "+noparse+nofillin",
                "-i",
                "pipe:0",
                "-vf",
                "select=eq(n\\,42),crop=104:56:428:474,format=gray",
                "-frames:v",
                "1",
                "-threads",
                "1",
                "-f",
                "rawvideo",
                "pipe:1",
            ],
            { input: film },
        );
        assert.equal(pixels.length, 104 * 56);
        function whiteRows(glyph: number) {
            let rows = 0;
            for (let y = 0; y < 56; y++) {
                const start = y * 104 + glyph * 26 + 3;
                if (pixels.subarray(start, start + 20).some((v) => v > 218))
                    rows++;
            }
            return rows;
        }
        assert(whiteRows(0) > 0 && whiteRows(0) < 7, "一应为单横");
        assert(whiteRows(3) > 16, "田的四边和中竖应可见");
        const audio = execFileSync(
            "ffmpeg",
            [
                "-v",
                "error",
                "-xerror",
                "-fflags",
                "+noparse+nofillin",
                "-i",
                "pipe:0",
                "-map",
                "0:a",
                "-f",
                "s16le",
                "pipe:1",
            ],
            { input: film },
        );
        assert.equal(audio.length, 2000 * 96);
        const active = (start: number, ms: number) => {
            for (let i = start * 96; i < (start + ms) * 96; i += 2)
                if (Math.abs(audio.readInt16LE(i)) > 1000) return true;
            return false;
        };
        for (const time of [400, 1400]) {
            assert(!active(time - 120, 100));
            assert(active(time, 10));
            assert(active(time + 190, 10));
            assert(!active(time + 220, 100));
        }
        const movie = frames(film);
        assert.equal(movie.length, 50);
        for (const [i, clip] of cut.clips.entries())
            assert.deepEqual(
                frames(await bytes(clip.file)),
                movie.slice(25 * i, 25 * (i + 1)),
            );
        return movie;
    }
    const badSource = "reference.txt";
    const stop = new AbortController();
    await writeFile(
        join(f.root, badSource),
        Buffer.concat([Buffer.alloc(65536, 65), Buffer.from([0xff])]),
    );
    await assert.rejects(
        verifySource(f.root, badSource, "novel", stop.signal),
        /UTF-8/,
    );
    await writeFile(
        join(f.root, badSource),
        Buffer.concat([Buffer.alloc(65535, 65), Buffer.from("界")]),
    );
    await verifySource(f.root, badSource, "novel", stop.signal);
    await writeFile(
        join(f.root, "truncated.png"),
        plate("green").subarray(0, 100),
    );
    await assert.rejects(
        verifySource(f.root, "truncated.png", "comic", stop.signal),
        /PNG/,
    );
    // An unassigned code point would otherwise become .notdef in a valid WebM.
    const missing = await f.plan(
        await f.request({
            ...board,
            shots: [{ ...first, line: "这一字缺失：\u0378" }],
        }),
    );
    await assert.rejects(
        runStudio(f.connection, missing.id),
        /字幕含当前字体无法显示的字符.*失败回执/,
    );
    async function expectNoClip(id: string) {
        const failed = (await f.overview()).actions.find((a) => a.id === id)!;
        assert.equal(failed.runs[0].state, "failed");
        assert(!failed.runs[0].events.some((e) => e.kind === "submit"));
    }
    await expectNoClip(missing.id);
    const stopped = await f.plan(await f.request(board));
    await assert.rejects(
        runStudio(f.connection, stopped.id, stop.signal, () => stop.abort()),
        /取消.*停止回执/,
    );
    const halted = (await f.overview()).actions.find(
        (a) => a.id === stopped.id,
    )!;
    assert.equal(halted.runs[0].state, "stopped");
    assert(!halted.runs[0].events.some((e) => e.kind === "submit"));
    const abortUpload = new AbortController();
    const upload = await f.plan(await f.request(board));
    await assert.rejects(
        runStudio(f.connection, upload.id, abortUpload.signal, (stage) => {
            if (stage.startsWith("上传")) abortUpload.abort();
        }),
        /取消.*停止回执/,
    );
    assert.equal(
        (await f.overview()).actions.find((a) => a.id === upload.id)?.runs[0]
            .state,
        "stopped",
    );
    // Pause a real node request just after its last successful renewal. The
    // real server both cancels the lease and handles the now-late write.
    for (const phase of ["chunk", "submit"]) {
        const pending = await f.plan(await f.request(board));
        const state = (await f.overview()).actions.find(
            (a) => a.id === pending.id,
        )!;
        const attempt = state.runs[0];
        const current = await f.read();
        let revoked = false;
        const relay = createServer(async (req, res) => {
            try {
                const body: Buffer[] = [];
                for await (const b of req) body.push(b);
                const data = Buffer.concat(body);
                const reached =
                    phase === "chunk"
                        ? req.method === "PUT"
                        : req.url?.endsWith("/events") &&
                          JSON.parse(data.toString()).type === "submit";
                if (!revoked && reached) {
                    await f.node.cancel({
                        operationId: randomUUID(),
                        reason: "试片接回",
                        itemId: current.id,
                        agreementId: current.agreementId!,
                        actionId: state.id,
                        runId: attempt.id,
                        generation: attempt.generation,
                        authGeneration: attempt.authGeneration,
                    });
                    revoked = true;
                }
                const target = request(
                    f.api.origin + req.url,
                    {
                        method: req.method,
                        headers: {
                            ...req.headers,
                            host: new URL(f.api.origin).host,
                        },
                    },
                    (reply) => {
                        res.writeHead(reply.statusCode!, reply.headers);
                        reply.pipe(res);
                    },
                );
                target.on("error", () => res.destroy());
                target.end(data);
            } catch {
                res.destroy();
            }
        });
        await new Promise<void>((resolve) =>
            relay.listen(0, "127.0.0.1", resolve),
        );
        try {
            const address = relay.address();
            assert(address && typeof address !== "string");
            const connection = join(f.root, phase + ".json");
            await writeFile(
                connection,
                JSON.stringify({
                    origin: "http://127.0.0.1:" + address.port,
                    token: f.registration.token,
                }),
                { mode: 0o600 },
            );
            await assert.rejects(
                runStudio(connection, pending.id),
                /停止回执 [a-f0-9-]{36}/,
            );
        } finally {
            relay.close();
            relay.closeAllConnections();
        }
        const ended = (await f.overview()).actions.find(
            (a) => a.id === pending.id,
        )!.runs[0];
        assert(revoked);
        assert.equal(ended.state, "stopped");
        const late = ended.events.filter((e) => e.kind === "submit");
        assert.deepEqual(
            late.map((e) => e.isolated),
            phase === "submit" ? [true] : [],
        );
        assert.equal((await f.read()).candidateId, null);
    }
    // The host (including CI) can have system-wide CJK fonts. Give the real
    // CLI a private fontconfig view: fallback only, then a user-installed TTC.
    const fonts = join(f.root, ".local/share/fonts");
    await mkdir(fonts, { recursive: true });
    const mounts: string[] = [];
    for (const dir of [
        "/usr/share/fonts",
        "/usr/local/share/fonts",
        "/var/cache/fontconfig",
    ]) {
        if (existsSync(dir)) mounts.push("--tmpfs", dir);
    }
    function install(family: string) {
        const [name, source] = execFileSync(
            "fc-match",
            ["-f", "%{family[0]}\n%{file}", family],
            { encoding: "utf8" },
        ).split("\n");
        assert.equal(name, family);
        mounts.push("--ro-bind", source, join(fonts, basename(source)));
    }
    const accountNode = (id: string) =>
        promisify(execFile)(
            "bwrap",
            [
                "--die-with-parent",
                "--new-session",
                "--ro-bind",
                "/",
                "/",
                "--dev",
                "/dev",
                "--bind",
                f.root,
                f.root,
                ...mounts,
                "--clearenv",
                "--setenv",
                "HOME",
                f.root,
                "--setenv",
                "TMPDIR",
                f.root,
                "--",
                process.execPath,
                "scripts/studio/run.ts",
                f.connection,
                id,
            ],
            { timeout: 120000 },
        );
    install("DejaVu Sans");
    const substituted = await f.plan(await f.request(board));
    await assert.rejects(
        accountNode(substituted.id),
        /缺少 Noto Sans CJK SC.*失败回执/,
    );
    await expectNoClip(substituted.id);
    install("Noto Sans CJK SC");
    const v1 = await f.plan(await f.request(board));
    await assert.rejects(
        runStudio(f.connection, v1.id, AbortSignal.abort()),
        /取消/,
    );
    const rendered = await accountNode(v1.id);
    assert.equal(JSON.parse(rendered.stdout).state, "submitted");
    assert.equal((await f.read()).candidateId, null);
    const { candidate, cut } = await f.adopt(v1.id);
    const one = await inspect(cut);
    assert.notEqual(one[0], one[22]);
    assert.equal(
        (await f.sign("成片 50 帧，逐帧对上两镜，脚本与字幕无异")).acceptedId,
        candidate.id,
    );
    const restricted = await f.edit(f.a, {
        type: "reopen",
        correction: {
            sourceId: candidate.id,
            range: { first: 1, last: 1 },
            reason: "仅限正文第一行",
        },
    });
    const limited = await f.request(board, {
        id: candidate.id,
        digest: candidate.digest,
        type: "rebuild",
        confirmAll: true,
        reason: "原批示不准换片",
    });
    const refused = await rejected(
        await f.a.post(f.quotePath, limited),
        422,
        "INVALID_TRANSITION",
    );
    assert.match(refused.message, /正文行/);
    await f.edit(f.a, {
        type: "expandRevision",
        revisionScopeId: restricted.revisionScopes.at(-1)!.id,
        range: null,
        reason: "允许按镜重做，须按新清单确认",
    });
    const change = {
        type: "expression" as const,
        id: candidate.id,
        digest: candidate.digest,
        shot: "C02",
        reason: "右格更换颜色",
    };
    const next = structuredClone(board);
    next.shots[1].expression!.description = "浅蓝色";
    next.shots[1].layers[1].file = await file("duplicate", "orange");
    await rejected(
        await f.a.post(f.quotePath, await f.request(next, change)),
        422,
        "INVALID_TRANSITION",
    );
    next.shots[1].layers[1].file = face;
    await rejected(
        await f.a.post(f.quotePath, await f.request(next)),
        422,
        "INVALID_TRANSITION",
    );
    const v2 = await f.plan(await f.request(next, change));
    const stages: string[] = [];
    const receipt = await runStudio(f.connection, v2.id, undefined, (m) =>
        stages.push(m),
    );
    assert.equal(receipt.state, "submitted");
    assert.match(stages[0], /复用/);
    const second = await f.adopt(v2.id);
    assert.equal(second.item.acceptedId, candidate.id);
    const two = await inspect(second.cut);
    assert.deepEqual(two.slice(0, 25), one.slice(0, 25));
    assert.notDeepEqual(two.slice(25), one.slice(25));
    assert.deepEqual(cut.clips[0], second.cut.clips[0]);
    assert.equal(second.cut.clips[1].version, 2);
    assert.ok(second.candidate.attachmentIds?.includes(cut.clips[0].file.id));
    const action = (await f.overview()).actions.find((a) => a.id === v2.id)!;
    const submitted = action.runs[0].events.find(
        (e) => e.kind === "submit",
    )!.payload;
    assert.ok("type" in submitted && submitted.type === "submit");
    assert.equal(submitted.attachmentIds.length, 4);
    assert(!submitted.attachmentIds.includes(cut.clips[0].file.id));
    assert.equal(action.usedMicros, 0);
    await f.sign("锁定镜版未变，其余画面改变并通过核验");
    await f.edit(f.a, { type: "reopen" });
    // A full remake must not issue a new version for a byte copy of either
    // the accepted movie or an existing take. Reject at the submit boundary.
    const replacement = await f.request(next, {
        id: second.candidate.id,
        digest: second.candidate.digest,
        type: "rebuild",
        confirmAll: true,
        reason: "全部镜头和整片重制",
    });
    await f.plan(replacement);
    const { lease } = await f.claim();
    const forged = structuredClone(second.cut);
    forged.operationId = replacement.operationId;
    for (const clip of forged.clips) {
        clip.file.id = randomUUID();
        clip.file.digest = hash("sha256", clip.file.id);
        clip.version++;
    }
    forged.movie.id = randomUUID();
    const cursor = await f.node.renew(lease);
    const attemptCopy = () =>
        f.node.event({
            ...lease,
            eventId: randomUUID(),
            sequence: cursor.sequence + 1,
            type: "submit",
            body: formatStudioCut(forged),
            implementations: [],
            attachmentIds: [
                forged.movie.id,
                forged.script.id,
                forged.subtitles.id,
                ...forged.clips.map((c) => c.file.id),
            ],
        });
    for (const target of [forged.movie, forged.clips[0].file]) {
        for (const prior of [second.cut.movie, second.cut.clips[1].file]) {
            target.digest = prior.digest;
            await assert.rejects(attemptCopy(), /HTTP 422/);
        }
        target.digest = hash("sha256", target.id);
    }
    await f.node.event({
        ...lease,
        eventId: randomUUID(),
        sequence: cursor.sequence + 1,
        type: "fail",
        body: "没有生产可交付的新片",
        effects: "none",
    });
    const manual = await f.edit(f.b, {
        type: "submit",
        agreementId: candidate.agreementId,
        body: formatStudioCut(second.cut),
        implementations: [],
        attachmentIds: second.candidate.attachmentIds,
    });
    const accepted = await f.sign("人工副本检查，不代表节点采纳");
    assert.equal(accepted.acceptedId, manual.candidateId);
    const copy = accepted.candidates.at(-1)!;
    await f.edit(f.a, { type: "reopen" });
    const attempt = await f.request(board, {
        ...change,
        id: copy.id,
        digest: copy.digest,
    });
    const error = await rejected(
        await f.a.post(f.quotePath, attempt),
        422,
        "INVALID_TRANSITION",
    );
    assert.match(error.message, /真实分镜/);
    const rebuild = await f.quote({
        ...attempt,
        change: {
            id: copy.id,
            digest: copy.digest,
            type: "rebuild",
            confirmAll: true,
            reason: "不依赖手工稿的来源",
        },
    });
    assert(rebuild.task.shots.every((take) => !take.reuse && !take.approved));
    await writeFile(join(f.root, page + ".png"), plate("midnightblue"));
    await writeFile(join(f.root, original + ".png"), plate("orange"));
    const blink = join(f.root, "blink.webm");
    await renderShot(
        f.root,
        {
            ...first,
            durationMs: 4000,
            offsetMs: 2400,
            voice: null,
            layers: [{ file: page }, { file: original, show: [29, 30] }],
        },
        blink,
        new AbortController().signal,
    );
    const images = frames(await readFile(blink));
    assert.equal(images[28], images[30]);
    assert.notEqual(images[28], images[29]);
    const bad = randomUUID();
    await writeFile(
        join(f.root, bad + ".wav"),
        await readFile(join(f.root, page + ".png")),
    );
    await assert.rejects(
        renderShot(
            f.root,
            { ...first, voice: bad },
            join(f.root, "bad.webm"),
            new AbortController().signal,
        ),
        /WAV/,
    );
});
