import { Fragment, Slice } from "@milkdown/kit/prose/model";
import type { EditorProps } from "@milkdown/kit/prose/view";
import { uuid } from "../../uuid.ts";
import { withoutIds } from "./blocks.ts";

// Keep rich copies local to this view. The clipboard token has no document
// data. Never parse external clipboard HTML, even in a detached document.
export function clipboard(
    warn: (message: string) => void,
): EditorProps["handleDOMEvents"] {
    let copy: { token: string; slice: Slice } | undefined;
    const mime = "application/x-siddhi-copy";
    return {
        copy(view, event) {
            if (!event.clipboardData || view.state.selection.empty)
                return false;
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
            event.preventDefault();
            return true;
        },
        paste(view, event) {
            event.preventDefault();
            if (!view.editable) return true;
            const data = event.clipboardData;
            const { schema, selection, tr } = view.state;
            const text = data?.getData("text/plain").replace(/\r\n?/g, "\n");
            if (!data || data.files.length || !text) {
                warn(
                    "不支持粘贴图片、文件或仅含网页格式的内容。请粘贴纯文本。",
                );
                return true;
            }
            if (selection.$from.parent.type.spec.code) tr.insertText(text);
            else if (copy && data.getData(mime) === copy.token)
                tr.replaceSelection(copy.slice);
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
