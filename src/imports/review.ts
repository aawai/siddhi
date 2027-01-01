// SPDX-License-Identifier: Apache-2.0
// Adapted from aawai/spec-clarify 6f157faf45236bd20b9073aba4c92927fab8a034,
// src/review/model.ts (buildReview, formatItemSnapshot) and src/export.ts.
// Changes: consume exported JSON fields, not the project/store, keep original
// body whitespace and orphan history, and never transfer people or grants.
// License and provenance: tests/fixtures/imports/.
import type { ReviewExport } from "../../shared/imports.ts";
import type { LegacySource } from "../../shared/team.ts";
import { invalid, sha256 } from "../write.ts";

function formatItemSnapshot(item: ReviewExport["items"][number]) {
    const lines = [`标题：${item.title}`];
    if (item.severity) lines.push(`严重度：${item.severity}`);
    for (const field of item.fields)
        lines.push(`${field.label}：${field.value}`);
    if (item.body) lines.push("", item.body);
    return lines.join("\n");
}

export function buildReview(review: ReviewExport): LegacySource {
    const entries: LegacySource["entries"] = [];
    const known = new Set<string>();
    function append(entry: LegacySource["entries"][number]) {
        if (known.has(entry.externalId))
            invalid("审核材料中有重复编号，请核对现行与撤下条目");
        known.add(entry.externalId);
        entries.push(entry);
    }
    for (const item of review.items) {
        const snapshot = formatItemSnapshot(item);
        // The exported 16-character semantic digest excludes whitespace and
        // may depend on a default document absent from schemaVersion 1. Keep
        // it verbatim, separately from the SHA-256 of our exact snapshot.
        const evidence = [
            `${item.group.source}:${item.line} · ${item.group.title}`,
            `原始摘要：${item.digest}`,
            ...item.timeline.map((event) => JSON.stringify(event)),
        ];
        append({
            externalId: item.id,
            snapshot,
            digest: sha256(snapshot),
            state: item.applied ? "applied" : item.status,
            evidence,
        });
    }
    for (const item of review.removedItems) {
        // Upstream no longer has the deleted document text. The timeline is
        // the only surviving snapshot; never invent a current question.
        const evidence = item.timeline.map((event) => JSON.stringify(event));
        const snapshot = evidence.join("\n") || `已撤下：${item.id}`;
        append({
            externalId: item.id,
            snapshot,
            digest: sha256(snapshot),
            state: "withdrawn",
            evidence,
        });
    }
    return {
        source: "spec-clarify",
        externalId: review.sources.join("、"),
        sourceRevision: review.generatedAt,
        entries,
    };
}
