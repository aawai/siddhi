import { useEffect, useState } from "react";
import {
    attachmentPath,
    type AttachmentInfo,
} from "../../../shared/attachments.ts";
import {
    studioBounds,
    permittedPage,
    layerFrames,
    studioRate,
    type StudioBoard,
    type StudioShot,
} from "../../../shared/studio.ts";
import { Notice } from "../ui.tsx";

export function indexFiles(files: AttachmentInfo[], itemId: string) {
    const available = files.filter(
        (f) =>
            f.itemId === itemId &&
            f.digest &&
            f.bytes === f.received &&
            f.bytes > 0,
    );
    const images = available.filter((f) => f.mime === "image/png");
    return {
        all: new Map(available.map((f) => [f.id, f])),
        comic: images.filter((f) => f.bytes <= studioBounds.reference),
        novel: available.filter(
            (f) => f.mime === "text/plain" && f.bytes <= studioBounds.reference,
        ),
        png: images.filter((f) => f.bytes <= studioBounds.png),
        wav: available.filter(
            (f) =>
                ["audio/wav", "audio/x-wav"].includes(f.mime) &&
                f.bytes <= studioBounds.wav,
        ),
    };
}
export type Files = {
    all: Map<string, AttachmentInfo>;
    comic: AttachmentInfo[];
    novel: AttachmentInfo[];
    png: AttachmentInfo[];
    wav: AttachmentInfo[];
};
export function materialProblem(files: Files, board: StudioBoard) {
    if (!files[board.kind].some((f) => f.id === board.sourceId))
        return "请从本事项附件中选择有效的原作。";
    for (const s of board.shots) {
        if (s.voice && !files.wav.some((f) => f.id === s.voice))
            return s.id + " 的配音不在可用 WAV 附件中。";
        const missing = s.layers.findIndex(
            (l) => !files.png.some((f) => f.id === l.file),
        );
        if (missing !== -1) return `${s.id} 的第 ${missing} 层缺少可用 PNG。`;
    }
}
export function FileChoice({
    label,
    value,
    options,
    change,
    optional,
    locked,
}: {
    label: string;
    value: string | null;
    options: AttachmentInfo[];
    change: (id: string) => void;
    optional?: boolean;
    locked?: boolean;
}) {
    return (
        <label>
            {label}
            <select
                value={value ?? ""}
                disabled={locked}
                onChange={(e) => change(e.target.value)}
            >
                <option value="">
                    {optional ? "静音，仅字幕" : "请选择附件"}
                </option>
                {value && !options.some((f) => f.id === value) && (
                    <option disabled value={value}>
                        附件不可用 · {value}
                    </option>
                )}
                {options.map((f) => (
                    <option key={f.id} value={f.id}>
                        {f.name} · {f.digest!.slice(0, 10)} · {f.id.slice(-6)}
                    </option>
                ))}
            </select>
        </label>
    );
}
export function Excerpt({
    file,
    onPage,
}: {
    file: AttachmentInfo;
    onPage?: (ok: boolean) => void;
}) {
    const [text, setText] = useState("读取原文…");
    useEffect(() => {
        const controller = new AbortController();
        async function read() {
            const preview = Math.min(file.bytes, 65536);
            // A read-only peek fetches the excerpt. Before approval, validate
            // the entire authorized file, but keep only that same excerpt.
            const length = onPage ? file.bytes : preview;
            const response = await fetch(attachmentPath(file.id), {
                headers: { Range: `bytes=0-${length - 1}` },
                signal: controller.signal,
                cache: "no-store",
            });
            if (response.status !== 206 || !response.body) throw new Error();
            const utf8 = new TextDecoder("utf-8", { fatal: true });
            const stream = response.body.getReader();
            let received = 0,
                excerpt = "",
                content = false;
            try {
                for (;;) {
                    const { value, done } = await stream.read();
                    if (done) break;
                    if (received + value.length > length) throw new Error();
                    const keep = Math.min(
                        value.length,
                        Math.max(0, preview - received),
                    );
                    if (keep)
                        excerpt += utf8.decode(value.subarray(0, keep), {
                            stream: true,
                        });
                    const rest =
                        keep < value.length
                            ? utf8.decode(value.subarray(keep), {
                                  stream: true,
                              })
                            : "";
                    if (rest.includes("\0")) throw new Error();
                    content ||= /\S/.test(rest);
                    received += value.length;
                }
                if (length === file.bytes) utf8.decode();
                if (
                    received !== length ||
                    excerpt.includes("\0") ||
                    (!content && !/\S/.test(excerpt) && length === file.bytes)
                )
                    throw new Error();
            } finally {
                stream.releaseLock();
            }
            if (controller.signal.aborted) return;
            setText(excerpt);
            onPage?.(true);
        }
        void read().catch(() => {
            if (controller.signal.aborted) return;
            controller.abort();
            setText("无法读取原文，请核对访问权限与 UTF-8 编码。");
            onPage?.(false);
        });
        return () => controller.abort();
    }, [file, onPage]);
    return <pre className="studio-excerpt">{text}</pre>;
}
export function Original({
    files,
    board,
    onPage,
}: {
    files: Files;
    board: StudioBoard;
    onPage?: (ok: boolean) => void;
}) {
    const f = files[board.kind].find((f) => f.id === board.sourceId);
    if (!f) return null;
    return (
        <details>
            <summary>
                预览原作 · {f.name}
                {board.kind === "novel" && f.bytes > 65536
                    ? "（前 64 KiB）"
                    : ""}
            </summary>
            {board.kind === "comic" ? (
                <img
                    className="studio-original"
                    alt={f.name}
                    src={attachmentPath(f.id)}
                    onLoad={(e) =>
                        onPage?.(
                            permittedPage(
                                e.currentTarget.naturalWidth,
                                e.currentTarget.naturalHeight,
                            ),
                        )
                    }
                    onError={() => onPage?.(false)}
                />
            ) : (
                <Excerpt key={f.id} file={f} onPage={onPage} />
            )}
            <a href={attachmentPath(f.id) + "?download=1"} download>
                下载完整原作
            </a>
        </details>
    );
}
export function LayerPreview({ files, id }: { files: Files; id: string }) {
    const file = files.png.find((f) => f.id === id);
    if (!file) return null;
    return (
        <details>
            <summary>单看图层 · {file.name}</summary>
            <img
                className="studio-original"
                alt={file.name}
                src={attachmentPath(id)}
            />
            <p className="meta">
                {id} · SHA-256 {file.digest}
            </p>
        </details>
    );
}
type VoiceProps = {
    files: Files;
    shot: StudioShot;
    onCheck?: (valid: boolean) => void;
};
export function Voice({ files, shot, onCheck }: VoiceProps) {
    if (!shot.voice) return null;
    const voice = files.wav.find((f) => f.id === shot.voice);
    if (!voice) return <Notice>{shot.id} · 配音附件不可用。</Notice>;
    return (
        <Recording
            key={voice.id + ":" + voice.digest}
            voice={voice}
            shot={shot}
            onCheck={onCheck}
        />
    );
}
function Recording({
    voice,
    shot,
    onCheck,
}: Omit<VoiceProps, "files"> & { voice: AttachmentInfo }) {
    const [seconds, setSeconds] = useState<number | null>(null);
    const available = shot.durationMs - shot.offsetMs;
    function measure(audio: HTMLAudioElement) {
        if (seconds === -1) return;
        const value = audio.error ? -1 : audio.duration;
        setSeconds(value);
        onCheck?.(
            Number.isFinite(value) && value > 0 && value <= available / 1000,
        );
    }
    const over = seconds !== null && seconds > available / 1000;
    const usable = Number.isFinite(available) ? available + " 毫秒" : "待填写";
    return (
        <div>
            <audio
                controls
                preload="metadata"
                aria-label={voice.name}
                src={attachmentPath(voice.id)}
                onLoadedMetadata={(e) => measure(e.currentTarget)}
                onDurationChange={(e) => measure(e.currentTarget)}
                onError={() => {
                    setSeconds(-1);
                    onCheck?.(false);
                }}
            />
            <div aria-live="polite">
                {seconds === null ? (
                    <p className="meta">{shot.id} · 正在确认录音时长…</p>
                ) : seconds === -1 ? (
                    <Notice>{shot.id} · 无法试听，请检查录音格式。</Notice>
                ) : !Number.isFinite(seconds) || seconds <= 0 ? (
                    <Notice>{shot.id} · 无法确认录音时长，请检查录音。</Notice>
                ) : (
                    <p className={over ? "exec-warning" : "meta"}>
                        {shot.id} · 录音 {Number((seconds * 1000).toFixed(3))}{" "}
                        毫秒 · 可用 {usable}
                        {over && " · 配音不可截断，请调整时长或重录。"}
                    </p>
                )}
            </div>
        </div>
    );
}
export const frameMs = 1000 / studioRate;
export function frameCount(ms: number) {
    return Number.isFinite(ms) && ms > 0 && ms <= 15000
        ? Math.max(1, Math.round(ms / frameMs))
        : 1;
}
export function Frame({
    shot,
    files,
    frame,
}: {
    shot: StudioShot;
    files: Files;
    frame?: number;
}) {
    const frames = frameCount(shot.durationMs);
    const index = frame ?? Math.floor(frames / 2);
    const ms = index * frameMs;
    const duration = frames * frameMs;
    const u = frames > 1 ? index / (frames - 1) : 0;
    const eased = u * u * (3 - 2 * u);
    return (
        <span className="studio-frame">
            {!shot.layers[0].file && <span>选择底图</span>}
            {shot.layers.map((layer, i) => {
                const file = files.png.find((f) => f.id === layer.file);
                const { first, after, up, down } = layerFrames(layer, frames);
                if (!file || index < first || index >= after) return null;
                const [x, y, cycles] = layer.sway ?? [0, 0, 1];
                const wave = Math.sin((2 * Math.PI * cycles * ms) / duration);
                const [a, b] = layer.from ?? [0, 0];
                const [c, d] = layer.to ?? [0, 0];
                const dx = Math.round(a + (c - a) * eased + wave * x);
                const dy = Math.round(b + (d - b) * eased + wave * y);
                return (
                    <img
                        key={i}
                        alt={file.name}
                        src={attachmentPath(file.id)}
                        style={{
                            transform: `translate(${dx / 9.6}%, ${dy / 5.4}%)`,
                            opacity: Math.min(
                                1,
                                up ? (index - first) / up : 1,
                                down ? (after - index) / down : 1,
                            ),
                        }}
                    />
                );
            })}
            {frame !== undefined && ms >= shot.offsetMs && shot.line && (
                <span className="studio-subtitle">{shot.line}</span>
            )}
        </span>
    );
}
