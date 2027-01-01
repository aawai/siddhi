import { isDeepStrictEqual } from "node:util";
import type {
    StudioBoard,
    StudioCut,
    StudioRequest,
} from "../../shared/studio.ts";
import { invalid } from "../write.ts";

type LocalChange = Exclude<StudioRequest["change"], null | { type: "rebuild" }>;

// Reconstruct the one permitted edit on the accepted board. New fields are
// locked by default, including nested transforms and timing on other shots.
export function revisionTarget(
    cut: StudioCut,
    board: StudioBoard,
    change: LocalChange,
) {
    const { shots, ...base } = cut.board;
    const { shots: next, ...draft } = board;
    const index = shots.findIndex((s) => s.id === change.shot);
    const current = shots[index],
        updated = next[index];
    if (
        !current ||
        !updated ||
        !isDeepStrictEqual(base, draft) ||
        shots.length !== next.length ||
        shots.some((s, i) => i !== index && !isDeepStrictEqual(s, next[i]))
    )
        invalid("修改超出已选单镜范围，请重新核价");
    let expected;
    if (change.type === "dialogue") {
        const { line, voice, durationMs } = updated;
        if (line === current.line || !voice || voice === current.voice)
            invalid("修改一句台词时须替换该句的配音和文字");
        expected = { ...current, line, voice, durationMs };
    } else {
        const face = current.expression;
        if (
            !face ||
            !updated.expression ||
            updated.expression.description === face.description
        )
            invalid("请确认并说明新的表情");
        const file = updated.layers[face.layer]?.file;
        if (!file || file === current.layers[face.layer].file)
            invalid("须更换指定表情图层");
        const layers = shots[index].layers.slice();
        layers[face.layer] = { ...layers[face.layer], file };
        expected = {
            ...current,
            layers,
            expression: {
                ...face,
                description: updated.expression.description,
            },
        };
    }
    if (!isDeepStrictEqual(expected, updated))
        invalid("请勿更改范围外的角色、图层、顺序或台词");
    return index;
}
