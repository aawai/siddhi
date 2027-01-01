import type { Emphasis, Heading, Link, PhrasingContent, Strong } from "mdast";
import { gfmToMarkdown } from "mdast-util-gfm";
import { toMarkdown } from "mdast-util-to-markdown";
import { imagePath } from "../../shared/attachments.ts";
import type { Body, ProseNode } from "../../shared/documents.ts";

function fence(text: string, marker: string, min: number) {
    let size = min;
    for (const run of text.matchAll(marker === "`" ? /`+/g : /~+/g))
        size = Math.max(size, run[0].length + 1);
    return marker.repeat(size);
}
type Group = Link | Strong | Emphasis;
const extensions = [gfmToMarkdown()];
function inline(nodes: ProseNode[], depth?: Heading["depth"]) {
    const children: PhrasingContent[] = [];
    const stack: Group[] = [];
    const soft = new Set<PhrasingContent>();
    for (const { type, text = "", attrs = {}, marks = [] } of nodes) {
        let out = children;
        let depth = 0;
        let code = false;
        for (const mark of marks) {
            if (mark.type === "inlineCode") {
                code = true;
                continue;
            }
            if (
                mark.type !== "link" &&
                mark.type !== "strong" &&
                mark.type !== "emphasis"
            )
                continue;
            const current = stack[depth];
            const title =
                typeof mark.attrs?.title === "string" ? mark.attrs.title : null;
            if (
                !current ||
                current.type !== mark.type ||
                (current.type === "link" &&
                    (current.url !== mark.attrs?.href ||
                        current.title !== title))
            ) {
                stack.length = depth;
                const group: Group =
                    mark.type === "link"
                        ? {
                              type: "link",
                              url: String(mark.attrs?.href),
                              title,
                              children: [],
                          }
                        : { type: mark.type, children: [] };
                stack.push(group);
                out.push(group);
            }
            out = stack[depth++].children;
        }
        stack.length = depth;
        if (type === "image") {
            const id = imagePath.exec(String(attrs.src))?.[1];
            if (!id) throw new Error("INVALID_DOCUMENT_IMAGE");
            out.push({
                type: "image",
                url: "../../attachments/" + id,
                alt: String(attrs.alt ?? ""),
                title: typeof attrs.title === "string" ? attrs.title : null,
            });
        } else if (type === "hardbreak") {
            const br = { type: "break" } as const;
            if (attrs.isInline) soft.add(br);
            out.push(br);
        } else out.push({ type: code ? "inlineCode" : "text", value: text });
    }
    // Serialize the whole paragraph together so CommonMark delimiter flanking
    // rules see punctuation and letters on both sides of a marked span.
    return toMarkdown(
        depth
            ? { type: "heading", depth, children }
            : { type: "paragraph", children },
        {
            extensions,
            handlers: { break: (node) => (soft.has(node) ? "&#xA;" : "&#10;") },
        },
    ).replace(/\n$/, "");
}
function block({ type, attrs = {}, content = [] }: ProseNode): string {
    switch (type) {
        case "paragraph":
            return inline(content) || "&#x200B;";
        case "heading":
            return inline(content, (attrs.level ?? 1) as Heading["depth"]);
        case "hr":
            return "---";
        case "blockquote":
            return (
                "> " + content.map(block).join("\n\n").replaceAll("\n", "\n> ")
            );
        case "code_block": {
            const text = content[0]?.text ?? "";
            const info =
                String(attrs.language ?? "") +
                (attrs.meta ? " " + attrs.meta : "");
            const delimiter = fence(text, info.includes("`") ? "~" : "`", 3);
            return `${delimiter}${info}\n${text}\n${delimiter}`;
        }
        case "ordered_list":
        case "bullet_list":
            return content
                .map((item, i) => {
                    const prefix =
                        type === "ordered_list"
                            ? `${Number(attrs.order ?? 1) + i}. `
                            : "- ";
                    return (
                        prefix +
                        item
                            .content!.map(block)
                            .join("\n\n")
                            .replaceAll("\n", "\n" + " ".repeat(prefix.length))
                    );
                })
                .join(attrs.spread ? "\n\n" : "\n");
        case "table": {
            const rows = content.map(
                (row) =>
                    "| " +
                    row
                        .content!.map((cell) =>
                            block(cell.content![0]).replace(
                                /(?<!\\)\|/g,
                                "\\|",
                            ),
                        )
                        .join(" | ") +
                    " |",
            );
            const alignment = content[0].content!.map((cell) => {
                switch (cell.attrs?.alignment) {
                    case "center":
                        return ":---:";
                    case "right":
                        return "---:";
                    case null:
                        return "---";
                    default:
                        return ":---";
                }
            });
            rows.splice(1, 0, "| " + alignment.join(" | ") + " |");
            return rows.join("\n");
        }
        default:
            throw new Error("UNKNOWN_DOCUMENT_BLOCK");
    }
}
// The sibling JSON is authoritative for stable block IDs, marks and version
// digests. Markdown uses relative, offline links instead of live API URLs.
export function markdown(body: Body) {
    if (
        body.content.length === 1 &&
        body.content[0].type === "paragraph" &&
        !body.content[0].content?.length
    )
        return "";
    return body.content.map(block).join("\n\n") + "\n";
}
