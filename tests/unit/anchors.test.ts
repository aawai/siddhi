import assert from "node:assert/strict";
import { test } from "node:test";
import type { Body, ProseNode } from "../../shared/documents.ts";
import { locateSource } from "../../src/documents/anchors.ts";
import { validBody } from "../../src/documents/body.ts";
import { sha256 } from "../../src/write.ts";

const source = {
    documentId: "01988888-0000-7000-8000-000000000001",
    blockId: "01988888-0000-7000-8000-000000000002",
    revision: 1,
    start: 1,
    end: 3,
    quote: "人人",
};

test("relocation counts UTF-16 units, checks surrounding text and rejects overlapping copies", () => {
    const original = "问人人。";
    const hash = sha256(JSON.stringify(["问", "人人", "。"]));
    const moved = locateSource(source, hash, original, 2, "𠮷\n问人人。");
    assert.deepEqual(moved.locatedSource, {
        ...source,
        start: 4,
        end: 6,
        revision: 2,
    });
    assert.equal(moved.source?.start, 1);
    // Deleting one identical passage must not silently bind to the survivor.
    const duplicate = locateSource(
        source,
        sha256(JSON.stringify(["问", "人人", "。" + original])),
        original + original,
        2,
        original,
    );
    assert.equal(duplicate.sourceStatus, "ambiguous");
    assert.equal(duplicate.locatedSource, null);
    for (const [current, status] of [
        ["问人人人。", "ambiguous"],
        ["问他人。", "changed"],
        ["答人人。", "changed"],
        [null, "removed"],
    ] as const) {
        const result = locateSource(source, hash, original, 2, current);
        assert.equal(result.sourceStatus, status);
        assert.equal(result.locatedSource, null);
        assert.deepEqual(result.source, source);
    }
});

test("the document grammar rejects unsafe inline content and nested block IDs", () => {
    const attrs = { blockId: source.blockId };
    const paragraph = (child: ProseNode): Body => ({
        type: "doc",
        content: [{ type: "paragraph", attrs, content: [child] }],
    });
    const link = (href: string) =>
        paragraph({
            type: "text",
            text: "来源",
            marks: [{ type: "link", attrs: { href } }],
        });
    assert.ok(validBody({ body: link("https://example.org/") }));
    for (const body of [
        link("javascript:alert(1)"),
        link("java\nscript:alert(1)"),
        link("data:text/html,test"),
        paragraph({
            type: "image",
            attrs: { src: "https://example.org/image" },
        }),
        paragraph({ type: "html", text: "<script>" }),
        paragraph({
            type: "text",
            text: "来源",
            marks: [
                {
                    type: "link",
                    attrs: {
                        href: "https://example.org/",
                        onclick: "alert(1)",
                    },
                },
            ],
        }),
        {
            type: "doc",
            content: [
                {
                    type: "blockquote",
                    attrs,
                    content: [{ type: "paragraph", attrs }],
                },
            ],
        },
    ] satisfies Body[]) {
        assert.equal(validBody({ body }), false);
    }
});
