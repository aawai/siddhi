import { Hono } from "hono";
import { importRequest, type ImportMaterial } from "../../shared/imports.ts";
import type { LegacySource } from "../../shared/team.ts";
import { authorized, input, pathId } from "../api.ts";
import type { Environment } from "../app.ts";
import { authorizeDocument } from "../documents/anchors.ts";
import { resourceAccess } from "../identity/access.ts";
import { applyOnce, invalid, sha256 } from "../write.ts";
import { buildReview } from "./review.ts";
import { history, persist } from "./store.ts";

// Searcher personal exports have no historical revision counter. The exported
// file's SHA-256, not the manifest format version, identifies this edition.
function convert(material: ImportMaterial): {
    title: string;
    source: LegacySource;
} {
    if (material.source === "spec-clarify")
        return {
            title: material.review.title.trim() || "历史审核",
            source: buildReview(material.review),
        };
    const { document: doc, markdown } = material;
    if (
        sha256(markdown) !== doc.sha256 ||
        sha256(JSON.stringify(doc.links)) !== doc.linksSha256 ||
        !markdown.startsWith(doc.prefix) ||
        !markdown.endsWith(doc.suffix) ||
        doc.prefix.length + doc.suffix.length > markdown.length
    )
        invalid("文档内容或链接摘要与 Searcher 清单不符");
    const assets = new Set(doc.assets.map((a) => a.path));
    if (
        assets.size !== doc.assets.length ||
        assets.has(doc.path) ||
        doc.links.some(
            (link) =>
                link && "assetPath" in link && !assets.has(link.assetPath),
        )
    )
        invalid("附件路径重复或不在文档清单内");
    const evidence = [`Searcher documents.json v2 · ${doc.path}`];
    if (doc.missing) evidence.push("原包存在缺失材料");
    for (const file of doc.assets)
        evidence.push(
            `${file.problem ? "源文件不可用" : "待对照受管附件"}：${file.name} · ${file.path} · ${file.size} B · SHA-256 ${file.sha256}`,
        );
    return {
        title: doc.title?.trim() || doc.path,
        source: {
            source: "searcher",
            externalId: doc.id,
            sourceRevision: doc.sha256,
            entries: [
                {
                    externalId: doc.id,
                    snapshot: markdown,
                    digest: doc.sha256,
                    state: "unverified",
                    evidence,
                },
            ],
        },
    };
}

export const importRoutes = new Hono<Environment>();
importRoutes.post("/imports", async (c) => {
    const request = await input(c, importRequest);
    const { operationId, material, ...destination } = request;
    return c.json(
        await authorized(c, async (client, actor) => {
            const scope = { ...destination, authorId: actor.id };
            await resourceAccess(client, scope, actor.id, true);
            return applyOnce(
                client,
                {
                    actorId: actor.id,
                    workspaceId: destination.workspaceId,
                    command: "import.create",
                    operationId,
                },
                request,
                (id) => authorizeDocument(client, actor.id, id, true),
                async () => {
                    await resourceAccess(
                        client,
                        scope,
                        destination.respondentId,
                        true,
                    );
                    const { title, source } = convert(material);
                    return persist(
                        client,
                        actor.id,
                        destination,
                        title,
                        source,
                    );
                },
            );
        }),
    );
});
for (const kind of ["items", "documents"]) {
    importRoutes.get(`/${kind}/:id/provenance`, async (c) => {
        const id = pathId(c);
        return c.json(
            await authorized(c, (client, actor) =>
                history(client, actor.id, id, kind === "items"),
            ),
        );
    });
}
