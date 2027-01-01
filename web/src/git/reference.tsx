import type { GitReference } from "../../../shared/git-reference.ts";
export function gitLabel(ref: GitReference) {
    return (
        (ref.commit ? "提交 " + ref.commit : "补丁") +
        " · SHA-256 " +
        ref.digest +
        " · 基线 " +
        ref.baseline
    );
}
export function GitMaterial({
    itemId,
    version,
}: {
    itemId: string;
    version: GitReference;
}) {
    return (
        <div className="git-facts">
            <p>Git {gitLabel(version)}</p>
            <a
                download
                href={
                    "/api/v1/items/" +
                    itemId +
                    "/git/revisions/" +
                    version.id +
                    "/patch"
                }
            >
                下载此版本补丁
            </a>
        </div>
    );
}
