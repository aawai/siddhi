import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import {
    pageLimits,
    pageBounds,
    permittedPage,
    studioBounds,
    studioRate,
} from "../../shared/studio.ts";

export const frameMs = 1000 / studioRate;
// Only fixed, local validation messages may enter an execution event.
export class SourceProblem extends Error {}

// Only bare file names in the private working directory are passed to libav.
export function localName(dir: string, path: string) {
    const name = basename(path);
    if (join(dir, name) !== path || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(name))
        throw new Error("媒体路径不在本次工作目录内");
    return name;
}

export async function mediaBytes(path: string, limit: number, prefix?: number) {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size === 0 || stat.size > limit)
        throw new Error("媒体文件类型或大小不符");
    const file = await open(path, "r");
    try {
        if (prefix === undefined) return await file.readFile();
        const buffer = Buffer.alloc(prefix);
        const { bytesRead } = await file.read(buffer, 0, prefix, 0);
        if (bytesRead !== prefix) throw new Error("媒体文件头不完整");
        return buffer;
    } finally {
        await file.close();
    }
}

// Inspect chunk boundaries without loading the page into a single buffer.
// Reject appended frames, APNG, invalid/truncated chunks and unbounded rasters
// before passing the single image to the decoder.
export async function verifyPng(path: string, layer: boolean) {
    const file = await open(path, "r");
    try {
        const stat = await file.stat();
        const header = Buffer.alloc(33);
        if (
            !stat.isFile() ||
            stat.size > (layer ? studioBounds.png : studioBounds.reference) ||
            (await file.read(header, 0, header.length, 0)).bytesRead !== 33 ||
            header.readBigUInt64BE() !== 0x89504e470d0a1a0an ||
            header.readUInt32BE(8) !== 13 ||
            header.toString("latin1", 12, 16) !== "IHDR"
        )
            throw new SourceProblem("无效的 PNG 文件头");
        const width = header.readUInt32BE(16),
            height = header.readUInt32BE(20);
        if (layer && (width !== 960 || height !== 540))
            throw new SourceProblem("分镜图层须为 960 × 540 PNG");
        if (!permittedPage(width, height))
            throw new SourceProblem("原页尺寸超限：" + pageLimits);
        let data = false;
        for (
            let pos = 33, n = 0;
            n < pageBounds.chunks && pos + 12 <= stat.size;
            n++
        ) {
            if ((await file.read(header, 0, 8, pos)).bytesRead !== 8) break;
            const length = header.readUInt32BE(0);
            const tag = header.toString("latin1", 4, 8);
            pos += 12 + length;
            if (tag === "IEND" && data && !length && pos === stat.size) return;
            if (tag === "IDAT" && length) data = true;
            if (["IHDR", "acTL", "fcTL", "fdAT", "IEND"].includes(tag)) break;
        }
        throw new SourceProblem("须为完整的单帧 PNG：" + pageLimits);
    } finally {
        await file.close();
    }
}

export async function verifySource(
    dir: string,
    name: string,
    kind: "comic" | "novel",
    signal: AbortSignal,
) {
    const path = join(dir, name);
    localName(dir, path);
    if (kind === "novel") {
        const decoder = new TextDecoder("utf-8", { fatal: true });
        function decode(data?: Buffer) {
            try {
                return decoder.decode(data, { stream: !!data });
            } catch (error) {
                if (error instanceof TypeError)
                    throw new SourceProblem("小说原稿须完整使用 UTF-8 编码");
                throw error;
            }
        }
        let content = false;
        for await (const chunk of createReadStream(path, { signal })) {
            const text = decode(chunk);
            if (text.includes("\0"))
                throw new SourceProblem("小说原稿包含二进制内容");
            content ||= /\S/.test(text);
        }
        decode();
        if (!content) throw new SourceProblem("小说原稿为空");
        return;
    }
    await verifyPng(path, false);
    await run(
        dir,
        "ffmpeg",
        [
            "-nostdin",
            "-xerror",
            ...input(
                "image2",
                name,
                "-pattern_type",
                "none",
                "-c:v",
                "png",
                "-threads:v",
                "1",
                "-err_detect",
                "crccheck+explode",
            ),
            "-map",
            "0:v",
            "-f",
            "null",
            "-",
        ],
        signal,
        // At most 24 Mpx × 8 bytes (RGBA64), plus decoder alignment.
        256 * 1024 ** 2,
    ).catch((err) => {
        signal.throwIfAborted();
        if (err instanceof Error && "code" in err) throw err;
        throw new SourceProblem(
            "无法完整解码漫画原页，请核对单帧 PNG 和尺寸：" + pageLimits,
        );
    });
}

function run(
    dir: string,
    command: "ffmpeg" | "ffprobe" | "fc-match",
    args: string[],
    signal: AbortSignal,
    maxAllocation = 128 * 1024 ** 2,
): Promise<string> {
    signal.throwIfAborted();
    return new Promise((resolve, reject) => {
        const child = spawn(
            command,
            command === "fc-match"
                ? args
                : ["-v", "error", "-max_alloc", String(maxAllocation), ...args],
            {
                cwd: dir,
                // Do not inherit HOME, connection settings or arbitrary Fontconfig
                // rules. Include the node user's installed fonts, with a per-job cache.
                env: {
                    PATH: "/usr/local/bin:/usr/bin:/bin",
                    LANG: "C.UTF-8",
                    XDG_DATA_HOME: join(homedir(), ".local", "share"),
                    XDG_CACHE_HOME: dir,
                },
                shell: false,
                stdio: ["ignore", "pipe", "pipe"],
            },
        );
        const stdout: Buffer[] = [];
        let size = 0;
        let error: Error | undefined;
        function stop(reason: Error) {
            if (error) return;
            error = reason;
            child.kill("SIGKILL");
        }
        const abort = () => stop(signal.reason ?? new Error("媒体处理被中断"));
        signal.addEventListener("abort", abort, { once: true });
        const timer = setTimeout(
            () => stop(new Error(`${command} 超时`)),
            command === "ffmpeg" ? 180000 : 30000,
        );
        child.on("error", stop);
        child.stdout.on("error", stop);
        child.stderr.on("error", stop);
        child.stdout.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > 1024 ** 2) stop(new Error(`${command} 输出过大`));
            else if (!error) stdout.push(chunk);
        });
        // Even a zero exit with decoder errors is not a successful export.
        // Never surface file metadata or untrusted decoder diagnostics in events.
        child.stderr.on("data", () =>
            stop(new Error(`${command} 媒体处理出错`)),
        );
        child.on("close", (code) => {
            clearTimeout(timer);
            signal.removeEventListener("abort", abort);
            if (error) reject(error);
            else if (code !== 0) reject(new Error(`${command} 未正常退出`));
            else resolve(Buffer.concat(stdout).toString("utf8"));
        });
    });
}

export const captionFamily = "Noto Sans CJK SC";

// Fontconfig silently substitutes a different font when a family is missing.
// Query the same font and charset as drawtext, before any clip is encoded.
export async function verifyCaptions(
    dir: string,
    text: string,
    signal: AbortSignal,
) {
    let info: string;
    try {
        info = await run(
            dir,
            "fc-match",
            ["-f", "%{family}\n%{charset}", captionFamily],
            signal,
        );
    } catch (error) {
        signal.throwIfAborted();
        throw new SourceProblem(
            "字幕字体检查失败，请安装 fontconfig 并确认 fc-match 可用",
            { cause: error },
        );
    }
    const [family, coverage] = info.trim().split("\n");
    if (!coverage || !family.split(",").includes(captionFamily))
        throw new SourceProblem(
            "制作账号缺少 Noto Sans CJK SC 字幕字体，不能用替代字体交付",
        );
    const required = new Set(Array.from(text, (c) => c.codePointAt(0)!));
    for (const block of coverage.split(" ")) {
        const [first, last = first] = block.split("-");
        const start = Number.parseInt(first, 16),
            end = Number.parseInt(last, 16);
        for (const point of required)
            if (point >= start && point <= end) required.delete(point);
        if (!required.size) return;
    }
    throw new SourceProblem(
        "字幕含当前字体无法显示的字符，请核对字形与已批准的台词",
    );
}

export function input(format: string, file: string, ...options: string[]) {
    return [
        // WebM is already framed. Avoid reparsing/dropping the terminating
        // Opus packet in libavformat 62; validation still decodes every frame.
        ...(format === "matroska" || format === "concat"
            ? ["-fflags", "+noparse+nofillin"]
            : []),
        "-protocol_whitelist",
        "file",
        "-f",
        format,
        ...options,
        "-i",
        file,
    ];
}

export async function verifyWebm(
    dir: string,
    name: string,
    durationMs: number,
    limit: number,
    signal: AbortSignal,
) {
    const header = await mediaBytes(join(dir, name), limit, 4);
    if (header.readUInt32BE() !== 0x1a45dfa3) throw new Error("不是 WebM 文件");
    const result = await run(
        dir,
        "ffprobe",
        [
            "-show_entries",
            "stream=codec_name,width,height,avg_frame_rate,time_base,sample_rate,channels:format=duration:frame=stream_index,pts,key_frame,nb_samples,width,height",
            "-of",
            "json=compact=1",
            ...input("matroska", name),
        ],
        signal,
    );
    const { streams, format, frames } = JSON.parse(result);
    const [video, audio] = streams;
    if (
        streams.length !== 2 ||
        video.codec_name !== "vp9" ||
        video.width !== 960 ||
        video.height !== 540 ||
        video.avg_frame_rate !== `${studioRate}/1` ||
        audio.codec_name !== "opus" ||
        audio.channels !== 1 ||
        audio.sample_rate !== "48000" ||
        video.time_base !== "1/1000" ||
        audio.time_base !== "1/1000" ||
        !(Math.abs(Number(format.duration) * 1000 - durationMs) <= frameMs)
    )
        throw new Error("WebM 音视频格式或时长不符");

    // Check *decoded* frames and samples. Opus exposes codec delay and final
    // discard padding at the packet level; neither belongs in the timeline.
    let count = 0;
    let origin = 0;
    let samples = 0;
    let audioOrigin = 0;
    for (const frame of frames) {
        const { stream_index, pts, key_frame, nb_samples } = frame;
        if (!Number.isInteger(pts)) throw new Error("缺少媒体时间戳");
        if (stream_index === 0) {
            if (!count) {
                if (key_frame !== 1 || Math.abs(pts) >= frameMs)
                    throw new Error("镜头未从关键帧开始");
                origin = pts;
            }
            if (
                pts !== origin + count * frameMs ||
                frame.width !== 960 ||
                frame.height !== 540
            )
                throw new Error("画面尺寸或时间轴不连续");
            count++;
        } else {
            if (!samples) audioOrigin = pts;
            if (
                stream_index !== 1 ||
                !Number.isInteger(nb_samples) ||
                nb_samples < 1 ||
                Math.abs(pts - audioOrigin - samples / 48) > 1
            )
                throw new Error("声音时间轴不连续");
            samples += nb_samples;
        }
    }
    if (
        count * frameMs !== durationMs ||
        samples !== durationMs * 48 ||
        Math.abs(audioOrigin - origin) > 8
    )
        throw new Error("音视频长度与分镜不符");
}

export async function encode(
    dir: string,
    args: string[],
    target: string,
    durationMs: number,
    kind: "clip" | "movie",
    signal: AbortSignal,
) {
    const name = localName(dir, target);
    const limit = studioBounds[kind];
    await run(
        dir,
        "ffmpeg",
        [
            "-nostdin",
            "-xerror",
            "-n",
            "-filter_complex_threads",
            "2",
            ...args,
            "-map_metadata",
            "-1",
            "-map_chapters",
            "-1",
            "-c:a",
            "libopus",
            "-b:a",
            "64k",
            "-ar",
            "48000",
            "-ac",
            "1",
            "-fs",
            String(limit),
            "-f",
            "webm",
            name,
        ],
        signal,
    );
    await verifyWebm(dir, name, durationMs, limit, signal);
}
