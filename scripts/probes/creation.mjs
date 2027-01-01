import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

// Run in a disposable working directory. Never overwrite a previous take.
mkdirSync("takes");
process.chdir("takes");
const sha = (file) =>
    createHash("sha256").update(readFileSync(file)).digest("hex");
const save = (file, data) =>
    writeFileSync(file, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
const ffmpeg = (...args) =>
    execFileSync("ffmpeg", [
        "-nostdin",
        "-v",
        "error",
        "-xerror",
        "-n",
        ...args,
    ]);
const inputs = [
    { id: "A", color: "gold", y: 8 },
    { id: "B", color: "cyan", y: 34 },
    { id: "C", color: "lime", y: 60 },
];
const target = "B";
const fps = 12;
const frameBytes = (160 * 90 * 3) / 2;

function quote(version, ids, locked) {
    const plan = {
        version,
        render: ids,
        locked,
        remux: inputs.map((s) => s.id),
        providerFeeCNY: 0,
        capCNY: 0,
    };
    save(`${version}.quote.json`, plan);
    console.log("before", plan);
    return plan;
}

function render(plan, input) {
    assert(!plan.locked.includes(input.id), `locked: ${input.id}`);
    assert(plan.render.includes(input.id));
    const file = `${input.id}-${plan.version}.mp4`;
    const source = `color=0x182335:s=160x90:r=${fps}:d=1[bg];color=${input.color}:s=20x20:r=${fps}:d=1[box];[bg][box]overlay=x=10+10*t*12:y=${input.y}`;
    ffmpeg(
        "-f",
        "lavfi",
        "-i",
        source,
        "-an",
        "-c:v",
        "libx264",
        "-threads",
        "1",
        "-bf",
        "0",
        "-pix_fmt",
        "yuv420p",
        file,
    );
    return { ...input, file, sha256: sha(file) };
}

function decode(file, seconds) {
    const info = JSON.parse(
        execFileSync("ffprobe", [
            "-v",
            "error",
            "-show_entries",
            "stream=codec_name,width,height,duration,avg_frame_rate",
            "-of",
            "json",
            file,
        ]),
    );
    assert.equal(info.streams.length, 1);
    const stream = info.streams[0];
    assert.deepEqual(
        [
            stream.codec_name,
            stream.width,
            stream.height,
            stream.avg_frame_rate,
            Number(stream.duration),
        ],
        ["h264", 160, 90, `${fps}/1`, seconds],
    );
    const frames = ffmpeg(
        "-i",
        file,
        "-pix_fmt",
        "yuv420p",
        "-f",
        "rawvideo",
        "-",
    );
    assert.equal(frames.length, frameBytes * fps * seconds);
    return frames;
}

function exportTake(plan, shots) {
    const { version } = plan;
    assert.deepEqual(
        shots.map((s) => s.id),
        plan.remux,
    );
    for (const shot of shots) assert.equal(sha(shot.file), shot.sha256);
    const list = `${version}.ffconcat`;
    writeFileSync(list, shots.map((s) => `file ${s.file}\n`).join(""), {
        flag: "wx",
    });
    const file = `${version}.mp4`;
    ffmpeg(
        "-f",
        "concat",
        "-safe",
        "1",
        "-protocol_whitelist",
        "file",
        "-i",
        list,
        "-c",
        "copy",
        file,
    );
    const frames = decode(file, shots.length);
    const timeline = shots.map((shot, startSecond) => {
        const segment = frames.subarray(
            startSecond * fps * frameBytes,
            (startSecond + 1) * fps * frameBytes,
        );
        assert(segment.equals(decode(shot.file, 1)));
        return { ...shot, startSecond, durationSeconds: 1 };
    });
    const manifest = {
        plan,
        timeline,
        file,
        sha256: sha(file),
        actualProviderFeeCNY: 0,
    };
    save(`${version}.json`, manifest);
    console.log("after", manifest);
    return frames;
}

const first = quote(
    "v1",
    inputs.map((s) => s.id),
    [],
);
const before = exportTake(
    first,
    inputs.map((s) => render(first, s)),
);
const original = JSON.parse(readFileSync("v1.json", "utf8"));
const locked = original.timeline.filter((s) => s.id !== target);
const revision = quote(
    "v2",
    [target],
    locked.map((s) => s.id),
);
for (const shot of locked)
    assert.throws(() => render(revision, shot), /locked:/);
const revised = original.timeline.map((s) =>
    s.id === target ? render(revision, { ...s, color: "magenta" }) : s,
);
const after = exportTake(revision, revised);
assert.equal(sha(original.file), original.sha256);
for (const shot of original.timeline) {
    assert.equal(sha(shot.file), shot.sha256);
    const start = shot.startSecond * fps * frameBytes;
    const end = start + fps * frameBytes;
    assert.equal(
        before.subarray(start, end).equals(after.subarray(start, end)),
        shot.id !== target,
    );
}
console.log(
    "verified: A/C locked, B changed, both exports match their source shots",
);
