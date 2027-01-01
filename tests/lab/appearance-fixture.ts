import { randomUUID } from "node:crypto";
import { documentDetail } from "../../shared/documents.ts";
import { peopleAt } from "../support/identity.ts";

function paragraph(text: string, blockId = randomUUID()) {
    return {
        type: "paragraph",
        attrs: { blockId },
        content: [{ type: "text", text }],
    };
}

// Publish both revisions before asking: a stale anchor cannot be answered.
export async function appearanceFixture(origin: string) {
    const { a, scope, actorId } = await peopleAt(origin);
    const title = "保存与恢复约定";
    const old = "网络中断后立即重新提交。";
    const rows = [
        {
            title: "确认断网重试顺序",
            quote: "网络中断后先查操作回执，再决定是否重新提交。",
            question: "何时允许重新提交？",
            answer: "确认原操作没有写入后，再使用原操作编号提交。",
        },
        {
            title: "保留后续编辑",
            quote: "恢复旧版时不得覆盖尚未保存的本地编辑。",
            question: "如何处理新版与草稿冲突？",
            answer: "保留本地草稿，展示两版内容，由编辑者核对。",
        },
    ];
    const content = rows.map(({ quote }) => paragraph(quote));
    const source = await a.write("/documents", {
        operationId: randomUUID(),
        ...scope,
        title,
        body: {
            type: "doc",
            content: [paragraph(old, content[0].attrs.blockId), content[1]],
        },
    });
    const path = "/documents/" + source.id;
    const { digest, revision } = documentDetail.parse(await a.read(path));
    await a.write(path, {
        operationId: randomUUID(),
        base: { digest, revision },
        title,
        body: { type: "doc", content },
    });
    const items = [];
    for (const [i, row] of rows.entries()) {
        const { id } = await a.write("/items", {
            operationId: randomUUID(),
            ...scope,
            title: row.title,
            question: {
                respondentId: actorId,
                blocking: true,
                body: row.question,
            },
            source: {
                documentId: source.id,
                revision: 2,
                blockId: content[i].attrs.blockId,
                start: 0,
                end: row.quote.length,
                quote: row.quote,
            },
        });
        items.push({ ...row, id });
    }
    const paragraphs = Array.from(
        { length: 320 },
        (_, index) =>
            `第 ${index + 1} 节　${rows[index % rows.length].title}。` +
            "编辑者核对本次修订与操作回执，注明变更范围和依据。若本机存在尚未提交的草稿，应当先比较版本，保留原文，再由负责人决定是否采用。" +
            rows[index % rows.length].quote,
    );
    const long = await a.write("/documents", {
        operationId: randomUUID(),
        ...scope,
        title: "编辑手册 · 修订核查记录",
        body: {
            type: "doc",
            content: paragraphs.map((text) => paragraph(text)),
        },
    });
    return {
        space: "/spaces/" + scope.workspaceId,
        queue: `/projects/${scope.projectId}/review`,
        path,
        old,
        title,
        items,
        paragraphs,
        long: "/documents/" + long.id,
    };
}
