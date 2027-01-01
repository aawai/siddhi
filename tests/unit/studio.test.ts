import assert from "node:assert/strict";
import { test } from "node:test";
import {
    captions,
    formatStudioCut,
    parseStudioCut,
    studioBoard,
    studioCut,
    storyboard,
    type StudioBoard,
    type StudioCut,
} from "../../shared/studio.ts";
import { revisionTarget } from "../../src/studio/revision.ts";

const id = () => crypto.randomUUID();
const asset = () => ({ id: id(), digest: "b".repeat(64) });
function previous() {
    const shots = ["C01", "C02", "C03"].map((key, i) => ({
        id: key,
        source: "第 " + (i + 1) + " 格",
        scene: "潮线",
        speaker: "沙鸥",
        line: ["寄给谁？", "大海。", "天亮见！"][i],
        durationMs: 5000,
        offsetMs: 800,
        voice: id(),
        layers: [{ file: id() }, { file: id(), to: [60, 0] }],
        expression: { layer: 1, description: "微笑" },
    }));
    const board = studioBoard.parse({
        title: "第一封信",
        kind: "comic",
        sourceId: id(),
        license: "原创",
        direction: "从左向右",
        shots,
    });
    const cut = studioCut.parse({
        format: "studio.cut/1",
        operationId: id(),
        board,
        clips: shots.map((s, i) => ({
            shot: s.id,
            version: 2,
            file: asset(),
            startMs: i * 5000,
            durationMs: 5000,
        })),
        movie: asset(),
        script: asset(),
        subtitles: asset(),
    });
    return {
        cut,
        board: structuredClone(board),
        change: {
            type: "expression" as const,
            shot: "C02",
            id: id(),
            digest: "a".repeat(64),
            reason: "只改第二格",
        },
    };
}
test("S14 只替换指定表情，拒绝移动图层、偷改邻镜、隐式重排与照搬原件", () => {
    const { cut, board, change } = previous();
    assert.throws(() => revisionTarget(cut, board, change), /表情/);
    board.shots[1].layers[1].file = id();
    board.shots[1].expression!.description = "扬眉";
    assert.equal(revisionTarget(cut, board, change), 1);
    for (const alter of [
        (b: StudioBoard) => (b.shots[1].layers[1].to = [40, 0]),
        (b: StudioBoard) => (b.shots[1].layers[0].file = id()),
        (b: StudioBoard) => (b.shots[2].scene = "换景"),
        (b: StudioBoard) => b.shots.reverse(),
        (b: StudioBoard) => (b.shots[1].offsetMs += 40),
        (b: StudioBoard) => (b.license = "来源待查"),
    ]) {
        const altered = structuredClone(board);
        alter(altered);
        assert.throws(() => revisionTarget(cut, altered, change), /范围/);
    }
});
test("S14 表情层至少占一个可见帧，进出点按 25 fps 取样", () => {
    const { board } = previous();
    const shot = board.shots[0];
    shot.durationMs = 1000;
    shot.offsetMs = 0;
    shot.layers[1].show = [97, 100];
    assert.equal(studioBoard.safeParse(board).success, false);
    shot.layers[1].show = [96, 100];
    assert.equal(studioBoard.safeParse(board).success, true);
    shot.layers[1].fade = [4, 0];
    assert.equal(studioBoard.safeParse(board).success, false);
    shot.layers[1].show = [3, 6];
    shot.layers[1].fade = [3, 0];
    assert.equal(studioBoard.safeParse(board).success, false);
    shot.durationMs = 4000;
    shot.layers[1].show = [29, 30];
    delete shot.layers[1].fade;
    assert.equal(studioBoard.safeParse(board).success, true);
});
test("S15 重配一句，字幕与后镜出入点跟随；不许借调时更换旁白或直接静音", () => {
    const { cut, board, change } = previous();
    cut.board.kind = board.kind = "novel";
    const dialogue = { ...change, type: "dialogue" as const };
    board.shots[1].durationMs += 1000;
    board.shots[1].line = "那一片海。";
    assert.throws(() => revisionTarget(cut, board, dialogue), /配音/);
    board.shots[1].voice = null;
    assert.throws(() => revisionTarget(cut, board, dialogue), /配音/);
    board.shots[1].voice = id();
    assert.equal(revisionTarget(cut, board, dialogue), 1);
    assert.match(
        captions(board),
        /00:00:05,800 --> 00:00:11,000\n那一片海。\n\n3\n00:00:11,800 --> 00:00:16,000/,
    );
    assert.deepEqual(JSON.parse(storyboard(board)), board);
    board.shots[1].speaker = "海豹";
    assert.throws(() => revisionTarget(cut, board, dialogue), /范围/);
});
test("S14/S15 错位、同名镜头、串用剪辑文件和过界层不作为可播放清单", () => {
    const { cut } = previous();
    assert.deepEqual(parseStudioCut(formatStudioCut(cut)), cut);
    for (const tamper of [
        (c: StudioCut) => c.clips[2].startMs++,
        (c: StudioCut) => (c.clips[1].file = c.clips[0].file),
        (c: StudioCut) => (c.board.shots[1].id = "C01"),
        (c: StudioCut) => (c.board.shots[0].layers[0].to = [1, 1]),
        (c: StudioCut) => (c.board.shots[0].layers[1].fade = [50, 60]),
    ]) {
        const bad = structuredClone(cut);
        tamper(bad);
        assert.equal(parseStudioCut(JSON.stringify(bad)), null);
    }
});
