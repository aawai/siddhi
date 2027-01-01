import type { PoolClient } from "pg";
import type { ActionPlan } from "../../shared/execution.ts";
import type { GitCheckout, GitRevision } from "../../shared/git.ts";
import { delegationReview, type FileCheck } from "../../shared/hosted.ts";
import { detail, type Item } from "../items/store.ts";
import { withCandidate } from "../git/repository.ts";
import { invalid, sha256 } from "../write.ts";

export async function criteria(
    client: PoolClient,
    item: Item,
    plan: ActionPlan,
) {
    if (!plan.hosted || plan.mode < 3) return [];
    const checked = delegationReview(
        await detail(client, item.ownerId, item.id),
        { ...plan, hosted: plan.hosted },
    );
    if ("problem" in checked) invalid(checked.problem);
    return checked.checks;
}

export type FileResult = Pick<
    FileCheck,
    "conditionId" | "conditionRevision" | "path"
> & {
    proof: string;
    failed: string[];
};
// Inspect the committed blobs in a fresh reconstruction. No compiler, shell,
// path discovery, project configuration or candidate-provided code runs here.
export function evaluateCandidate(
    checkout: GitCheckout,
    revision: GitRevision,
    checks: FileCheck[],
) {
    return withCandidate(checkout, revision, async (_, commit, readChanged) => {
        const files = new Map<string, { text: string; digest: string }>();
        const results: FileResult[] = [];
        for (const {
            conditionId,
            conditionRevision,
            path,
            includes,
            excludes,
        } of checks) {
            let file = files.get(path);
            if (
                !file &&
                revision.files.some((f) => f.path === path && f.status !== "D")
            ) {
                const text = await readChanged(path);
                file = { text, digest: sha256(text) };
                files.set(path, file);
            }
            const failed: string[] = [];
            if (!file) failed.push("文件没有有效改动");
            else {
                for (const [i, value] of includes.entries())
                    if (!file.text.includes(value))
                        failed.push("缺少必含片段 " + (i + 1));
                for (const [i, value] of excludes.entries())
                    if (file.text.includes(value))
                        failed.push("仍有禁止片段 " + (i + 1));
            }
            const proof = [
                "受托规则核对 · 版本 " + commit,
                "文件 " + JSON.stringify(path),
                file ? "SHA-256 " + file.digest : "未修改",
                failed.length
                    ? failed.join("、")
                    : "字面检查通过（必含 " +
                      includes.length +
                      "，禁含 " +
                      excludes.length +
                      "），未运行代码，不代表语义正确。",
            ].join("\n");
            results.push({
                conditionId,
                conditionRevision,
                path,
                proof,
                failed,
            });
        }
        return results;
    });
}
