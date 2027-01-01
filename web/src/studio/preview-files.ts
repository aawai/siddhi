import type { AttachmentInfo } from "../../../shared/attachments.ts";
import {
    clipName,
    formatClock,
    parseStudioCut,
    studioFiles,
    studioMime,
    type StudioAsset,
    type StudioCut,
} from "../../../shared/studio.ts";

export type Clip = StudioCut["clips"][number];
export const clock = (ms: number) => formatClock(ms).slice(3);
export const duration = (cut: StudioCut) => {
    const last = cut.clips.at(-1)!;
    return last.startMs + last.durationMs;
};

export function bodySummary(body: string) {
    const cut = parseStudioCut(body);
    if (!cut) return body;
    return [
        `分镜清单 · ${cut.board.title} · ${cut.clips.length} 镜 · ${clock(duration(cut))}`,
        cut.board.direction,
        ...cut.board.shots.map((s, i) => {
            const clip = cut.clips[i];
            return `${clock(clip.startMs)} · ${s.id} v${clip.version} · ${s.scene} · ${s.speaker}：${s.line}`;
        }),
        `成片引用 SHA-256 ${cut.movie.digest}`,
    ].join("\n");
}

// A parsed manifest is not evidence of origin. Outputs must also belong to
// this submission. Inputs are only item references, not part of the output set.
export function references(
    itemId: string,
    files: AttachmentInfo[],
    attachmentIds: string[],
    cut: StudioCut,
) {
    function lookup(id: string, mime: string) {
        return files.find(
            (f) =>
                f.id === id &&
                f.itemId === itemId &&
                f.digest &&
                (f.mime === mime ||
                    (mime === "audio/wav" && f.mime === "audio/x-wav")) &&
                f.received === f.bytes &&
                f.bytes > 0,
        );
    }
    function output(asset: StudioAsset, mime: string, name: string) {
        if (!attachmentIds.includes(asset.id)) return;
        const file = lookup(asset.id, mime);
        if (file?.digest === asset.digest && file.name === name) return file;
    }
    function primary(key: keyof typeof studioFiles) {
        return output(cut[key], studioMime[key], studioFiles[key]);
    }
    const movie = primary("movie");
    const script = primary("script");
    const subtitles = primary("subtitles");
    return {
        movie,
        script,
        subtitles,
        clip: (c: Clip) =>
            output(c.file, studioMime.movie, clipName(c.shot, c.version)),
        input: (id: string, mime: string) =>
            movie && script && subtitles ? lookup(id, mime) : undefined,
    };
}
export type References = {
    movie: AttachmentInfo | undefined;
    script: AttachmentInfo | undefined;
    subtitles: AttachmentInfo | undefined;
    clip: (clip: Clip) => AttachmentInfo | undefined;
    input: (id: string, mime: string) => AttachmentInfo | undefined;
};
