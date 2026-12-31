import { Fragment, Slice } from "@milkdown/kit/prose/model";
import type { EditorProps, EditorView } from "@milkdown/kit/prose/view";
import { uuid } from "../../uuid.ts";
import { withoutIds } from "./blocks.ts";

// Keep rich copies local to this view. The clipboard token has no document
// data. Never parse external clipboard HTML, even in a detached document.
export function clipboard(
    warn: (message: string) => void,
): EditorProps["handleDOMEvents"] {
    let copy: { token: string; slice: Slice } | undefined;
    const mime = "application/x-siddhi-copy";
    function copySelection(view: EditorView, event: ClipboardEvent) {
        if (view.state.selection.empty) return false;
        event.preventDefault();
        if (!event.clipboardData) {
            warn("无法写入剪贴板，请重试。");
            return false;
        }
        copy = {
            token: uuid(),
            slice: withoutIds(view.state.selection.content()),
        };
        event.clipboardData.setData(mime, copy.token);
        event.clipboardData.setData(
            "text/plain",
            copy.slice.content.textBetween(
                0,
                copy.slice.content.size,
                "\n",
                "\n",
            ),
        );
        return true;
    }
    return {
        copy: copySelection,
        cut(view, event) {
            if (!copySelection(view, event)) return event.defaultPrevented;
            if (view.editable)
                view.dispatch(
                    view.state.tr
                        .deleteSelection()
                        .setMeta("uiEvent", "cut")
                        .scrollIntoView(),
                );
            return true;
        },
        paste(view, event) {
            event.preventDefault();
            if (!view.editable) return true;
            const data = event.clipboardData;
            const { schema, selection, tr } = view.state;
            const text =
                data?.getData("text/plain").replace(/\r\n?/g, "\n") ?? "";
            const rich =
                copy && data?.getData(mime) === copy.token
                    ? copy.slice
                    : undefined;
            if (!data || data.files.length || (!text && !rich)) {
                warn(
                    "不支持粘贴图片、文件或仅含网页格式的内容。请粘贴纯文本。",
                );
                return true;
            }
            if (selection.$from.parent.type.spec.code) tr.insertText(text);
            else if (rich) tr.replaceSelection(rich);
            else if (!text.includes("\n")) tr.insertText(text);
            else {
                const lines = text
                    .split("\n")
                    .map((line) =>
                        schema.node(
                            "paragraph",
                            null,
                            line ? schema.text(line) : undefined,
                        ),
                    );
                tr.replaceSelection(new Slice(Fragment.from(lines), 1, 1));
            }
            if (data.types.includes("text/html"))
                warn("已按纯文本粘贴，不保留网页样式或图片。");
            view.dispatch(
                tr
                    .setMeta("paste", true)
                    .setMeta("uiEvent", "paste")
                    .scrollIntoView(),
            );
            return true;
        },
        drop(_view, event) {
            event.preventDefault();
            warn("不支持拖放内容。请粘贴文字，或通过 Markdown 调整段落顺序。");
            return true;
        },
    };
}
