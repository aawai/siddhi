import { unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
    studioBounds,
    studioRate,
    layerFrames,
    studioShot,
    type StudioLayer,
    type StudioShot,
} from "../../shared/studio.ts";
import {
    captionFamily,
    encode,
    frameMs,
    input,
    localName,
    mediaBytes,
    verifyCaptions,
    verifyWebm,
    verifyPng,
} from "./ffmpeg.ts";

function checkVoice(data: Buffer, availableMs: number) {
    if (
        data.length < 44 ||
        data.toString("latin1", 0, 4) !== "RIFF" ||
        data.readUInt32LE(4) !== data.length - 8 ||
        data.toString("latin1", 8, 12) !== "WAVE"
    )
        throw new Error("配音不是完整 WAV 文件");
    let pcm = false;
    let samples = 0;
    let pos = 12;
    while (pos + 8 <= data.length) {
        const type = data.toString("latin1", pos, pos + 4);
        const size = data.readUInt32LE(pos + 4);
        pos += 8;
        if (pos + size > data.length) throw new Error("WAV 数据不完整");
        if (type === "fmt ") {
            if (
                pcm ||
                size < 16 ||
                data.readUInt16LE(pos) !== 1 ||
                data.readUInt16LE(pos + 2) !== 1 ||
                data.readUInt32LE(pos + 4) !== 24000 ||
                data.readUInt32LE(pos + 8) !== 48000 ||
                data.readUInt16LE(pos + 12) !== 2 ||
                data.readUInt16LE(pos + 14) !== 16
            )
                throw new Error("配音须为单声道 24000 Hz、16 位 PCM WAV");
            pcm = true;
        } else if (type === "data") {
            if (!pcm || samples || !size || size % 2)
                throw new Error("WAV 音频段无效");
            samples = size / 2;
        }
        pos += size + (size % 2);
    }
    if (pos !== data.length || !samples) throw new Error("WAV 缺少有效配音");
    if (samples > availableMs * 24)
        throw new Error("配音超出镜头时长，不能截断");
}

function compose(layer: StudioLayer, index: number, ms: number) {
    const { first, after, up, down } = layerFrames(layer, ms / frameMs);
    const start = layer.from ?? [0, 0];
    const end = layer.to ?? [0, 0];
    const [dx, dy, cycles] = layer.sway ?? [0, 0, 1];
    const visible = `gte(n,${first})*lt(n,${after})`;
    // Hit both endpoints on sampled frames, with zero velocity at either end.
    const progress = `(t/${(ms - frameMs) / 1000})`;
    const tween = `${progress}*${progress}*(3-2*${progress})`;
    const wave = `sin(2*PI*${cycles}*t/${ms / 1000})`;
    function position(axis: number, amplitude: number) {
        const distance = end[axis] - start[axis];
        return `round(${start[axis]}+(${distance})*${tween}+(${amplitude})*${wave})`;
    }
    const filters = [
        `tpad=stop_mode=clone:stop=${ms / frameMs - 1}`,
        `settb=1/${studioRate}`,
        "setpts=N",
        index ? "format=rgba" : "format=rgb24",
    ];
    if (up) filters.push(`fade=t=in:s=${first}:n=${up}:alpha=1`);
    if (down) filters.push(`fade=t=out:s=${after - down}:n=${down}:alpha=1`);
    const image = `[${index}:v]${filters.join(",")}`;
    if (!index) return `${image}[v0]`;
    return (
        `${image}[layer${index}];[v${index - 1}][layer${index}]` +
        `overlay=format=rgb:x='${position(0, dx)}':y='${position(1, dy)}':` +
        `enable='${visible}'[v${index}]`
    );
}

export async function renderShot(
    dir: string,
    shot: StudioShot,
    target: string,
    signal: AbortSignal,
): Promise<void> {
    signal.throwIfAborted();
    const { durationMs, offsetMs, layers, line, voice } =
        studioShot.parse(shot);
    const args: string[] = [];
    const filters: string[] = [];
    for (const [index, layer] of layers.entries()) {
        const file = `${layer.file}.png`;
        await verifyPng(join(dir, file), true);
        args.push(
            ...input(
                "image2",
                file,
                "-pattern_type",
                "none",
                "-framerate",
                String(studioRate),
                "-c:v",
                "png",
                "-threads:v",
                "1",
                "-err_detect",
                "crccheck+explode",
            ),
        );
        filters.push(compose(layer, index, durationMs));
    }
    if (voice) {
        const file = `${voice}.wav`;
        checkVoice(
            await mediaBytes(join(dir, file), studioBounds.wav),
            durationMs - offsetMs,
        );
        args.push(...input("wav", file, "-c:a", "pcm_s16le"));
        filters.push(
            `[${layers.length}:a]adelay=${offsetMs}:all=1,apad=whole_len=${durationMs * 24}[audio]`,
        );
    } else {
        filters.push(
            `anullsrc=r=48000:cl=mono,atrim=end_sample=${durationMs * 48}[audio]`,
        );
    }

    // Use separate, centred lines. Neither filter syntax nor drawtext's %{...}
    // expansion is allowed to interpret dialogue from the board.
    const dialogue = line.replace(/[\p{Zl}\p{Zp}]/gu, " ");
    await verifyCaptions(dir, dialogue, signal);
    const chars = Array.from(dialogue);
    const split =
        chars.length > 24 ? Math.ceil(chars.length / 2) : chars.length;
    const lines = [chars.slice(0, split).join("")];
    if (split < chars.length) lines.push(chars.slice(split).join(""));
    const captions: string[] = [];
    const temporary: string[] = [];
    try {
        for (const [index, text] of lines.entries()) {
            const name = `caption-${index}.txt`;
            const path = join(dir, name);
            await writeFile(path, text, { flag: "wx", mode: 0o600 });
            temporary.push(path);
            const y = lines.length === 1 ? 503 : 492 + index * 23;
            captions.push(
                `drawtext=font='${captionFamily}':textfile=${name}:expansion=none:` +
                    `fontsize=${lines.length === 1 ? 26 : 20}:fontcolor=white:bordercolor=black:borderw=2:` +
                    `x=(w-text_w)/2:y=${y}-text_h/2:enable='gte(round(t*1000),${offsetMs})'`,
            );
        }
        filters.push(
            `[v${layers.length - 1}]${captions.join(",")},setsar=1,format=yuv420p[video]`,
        );
        await encode(
            dir,
            [
                ...args,
                "-filter_complex",
                filters.join(";"),
                "-map",
                "[video]",
                "-map",
                "[audio]",
                "-c:v",
                "libvpx-vp9",
                "-threads:v",
                "4",
                "-row-mt",
                "1",
                "-deadline",
                "good",
                "-cpu-used",
                "4",
                "-b:v",
                "0",
                "-crf",
                "26",
            ],
            target,
            durationMs,
            "clip",
            signal,
        );
    } finally {
        for (const path of temporary) await unlink(path);
    }
}

export async function assemble(
    dir: string,
    clips: { path: string; durationMs: number }[],
    target: string,
    signal: AbortSignal,
): Promise<void> {
    signal.throwIfAborted();
    const duration = clips.reduce((sum, clip) => sum + clip.durationMs, 0);
    if (!clips.length || clips.length > 12 || duration > 60000)
        throw new Error("整片镜数或时长超限");
    const manifest = "timeline.ffconcat";
    const inputs = input("concat", manifest, "-safe", "1");
    const entries: string[] = [];
    const filters: string[] = [];
    const tracks: string[] = [];
    for (const [i, clip] of clips.entries()) {
        const { durationMs } = clip;
        if (
            !Number.isInteger(durationMs) ||
            durationMs < 1000 ||
            durationMs > 15000 ||
            durationMs % frameMs
        )
            throw new Error("镜头时长不符");
        const name = localName(dir, clip.path);
        await verifyWebm(dir, name, durationMs, studioBounds.clip, signal);
        entries.push(`file ${name}\nduration ${durationMs / 1000}\n`);
        // Decode each Opus stream with its own pre-skip and discard padding.
        // Join exact sample counts instead of concatenating Opus packets.
        inputs.push(...input("matroska", name));
        filters.push(`[${i + 1}:a]asetpts=N/SR/TB[a${i}]`);
        tracks.push(`[a${i}]`);
    }
    filters.push(`${tracks.join("")}concat=n=${clips.length}:v=0:a=1[audio]`);
    const path = join(dir, manifest);
    await writeFile(path, entries.join(""), { flag: "wx", mode: 0o600 });
    try {
        await encode(
            dir,
            [
                ...inputs,
                "-filter_complex",
                filters.join(";"),
                "-map",
                "0:v:0",
                "-map",
                "[audio]",
                "-c:v",
                "copy",
                // Remove the input container's initial Opus offset, not video data.
                "-bsf:v",
                `setts=pts=N*${frameMs}:dts=N*${frameMs}:duration=${frameMs}:time_base=1/1000`,
            ],
            target,
            duration,
            "movie",
            signal,
        );
    } finally {
        await unlink(path);
    }
}
