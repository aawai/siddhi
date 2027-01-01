import { createContext, useContext, useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import type { ZodType } from "zod";
import {
    attachmentList,
    attachmentPath,
    type AttachmentInfo,
} from "../../../shared/attachments.ts";
import { documentSummary, documentDetail } from "../../../shared/documents.ts";
import { candidateSource, type ItemDetail } from "../../../shared/items.ts";
import { useLogin } from "../identity/session.tsx";
import { gitReferences } from "../../../shared/git-reference.ts";
import { GitMaterial, gitLabel } from "../git/reference.tsx";
import { message } from "../api.ts";
import { Notice } from "../ui.tsx";

type Candidate = ItemDetail["candidates"][number];
export type Manifest = Required<Pick<Candidate, "attachmentIds" | "sources">> &
    Pick<Candidate, "git">;
const documents = documentSummary.array();
export function useMaterials<T>(
    path: string | undefined,
    schema: ZodType<T>,
    generation?: string,
) {
    const { api } = useLogin();
    const [result, setResult] = useState<{
        path: string;
        generation?: string;
        data?: T;
        error?: string;
    }>();
    useEffect(() => {
        if (!path) return;
        const controller = new AbortController();
        void api
            .get(
                path,
                schema,
                AbortSignal.any([
                    controller.signal,
                    AbortSignal.timeout(15000),
                ]),
            )
            .then(
                (data) => {
                    if (!controller.signal.aborted)
                        setResult({ path, generation, data });
                },
                (e) => {
                    if (!controller.signal.aborted)
                        setResult({ path, generation, error: message(e) });
                },
            );
        return () => controller.abort();
    }, [api, path, schema, generation]);
    return result?.path === path && result?.generation === generation
        ? result
        : undefined;
}
export const Files = createContext<AttachmentInfo[]>([]);
export function useCandidateFiles(item: ItemDetail) {
    const result = useMaterials(
        item.candidates.some((c) => c.attachmentIds?.length)
            ? `/items/${item.id}/attachments`
            : undefined,
        attachmentList,
        item.candidates.at(-1)?.id,
    );
    return { files: result?.data?.files ?? [], error: result?.error };
}
export function materialLines(candidate: Candidate, files: AttachmentInfo[]) {
    const lines = (candidate.attachmentIds ?? []).map((id) => {
        const file = files.find((f) => f.id === id);
        return file
            ? `附件：${file.name} · SHA-256 ${file.digest}`
            : `附件：${id}`;
    });
    for (const s of candidate.sources ?? [])
        lines.push(
            s.kind === "document"
                ? `文档 ${s.documentId} · 修订 ${s.revision} · SHA-256 ${s.digest}`
                : `${s.url} · ${s.version ? "版本 " + s.version : "仅供参考"}`,
        );
    if (candidate.git) lines.push("Git " + gitLabel(candidate.git));
    return lines;
}
export function Materials({
    candidate,
    itemId,
}: {
    candidate: Candidate;
    itemId: string;
}) {
    const files = useContext(Files);
    return (
        <>
            {candidate.git && (
                <GitMaterial itemId={itemId} version={candidate.git} />
            )}
            {candidate.attachmentIds?.map((id) => {
                const file = files.find((f) => f.id === id);
                return (
                    <p key={id}>
                        <a href={attachmentPath(id)} download>
                            {file?.name ?? "下载附件"}
                        </a>
                        {file && (
                            <span className="meta">
                                {" "}
                                · {file.bytes} 字节 · SHA-256 {file.digest}
                            </span>
                        )}
                    </p>
                );
            })}
            {candidate.sources?.map((s, i) =>
                s.kind === "document" ? (
                    <p key={s.documentId}>
                        <Link
                            to="/documents/$id"
                            params={{ id: s.documentId }}
                            search={{ revision: s.revision, fromItem: itemId }}
                        >
                            查看文档 {i + 1} · 修订 {s.revision}
                        </Link>
                        <span className="meta"> · SHA-256 {s.digest}</span>
                    </p>
                ) : (
                    <p key={s.url}>
                        <a href={s.url} target="_blank" rel="noreferrer">
                            {s.url}
                        </a>{" "}
                        ·{" "}
                        {s.version
                            ? "固定版本 " + s.version
                            : "仅供参考，不作验收依据"}
                    </p>
                ),
            )}
        </>
    );
}
type EditorProps = {
    item: ItemDetail;
    value: Manifest;
    change: (value: Manifest) => void;
};
function Choices({
    item,
    value,
    change,
    remember,
}: EditorProps & { remember: (file: AttachmentInfo) => void }) {
    const files = useMaterials(`/items/${item.id}/attachments`, attachmentList);
    const git = useMaterials(`/items/${item.id}/git/revisions`, gitReferences);
    const docs = useMaterials(
        `/workspaces/${item.workspaceId}/documents`,
        documents,
    );
    const [docId, setDocId] = useState("");
    const doc = useMaterials(
        docId ? `/documents/${docId}` : undefined,
        documentDetail,
    );
    const [url, setUrl] = useState("");
    const [version, setVersion] = useState("");
    const [error, setError] = useState("");
    const { sources, attachmentIds } = value;
    const available = files?.data?.files.filter(
        (f) => f.digest && !attachmentIds.includes(f.id),
    );
    const options = docs?.data?.filter(
        (d) =>
            d.projectId === item.projectId &&
            d.private === item.private &&
            (!d.private || d.authorId === item.ownerId) &&
            !sources.some(
                (s) => s.kind === "document" && s.documentId === d.id,
            ),
    );
    const problem = files?.error || docs?.error || doc?.error || git?.error;
    return (
        <div className="stack">
            {problem && <Notice>{problem}</Notice>}
            <p className="meta">
                仅可选本事项已上传完成的附件和同范围文档。外部链接不自动访问，未填写版本时仅供参考。
            </p>
            {!!git?.data?.length && (
                <label>
                    固定 Git 版本
                    <select
                        value={value.git?.id ?? ""}
                        onChange={(e) =>
                            change({
                                ...value,
                                git: git.data!.find(
                                    (g) => g.id === e.target.value,
                                ),
                            })
                        }
                    >
                        <option value="">不附 Git 版本</option>
                        {git.data.map((g) => (
                            <option key={g.id} value={g.id}>
                                {g.commit
                                    ? "提交 " + g.commit.slice(0, 12)
                                    : "补丁 " + g.digest.slice(0, 12)}{" "}
                                · 基线 {g.baseline.slice(0, 12)}
                            </option>
                        ))}
                    </select>
                </label>
            )}
            {available?.map((f) => (
                <button
                    key={f.id}
                    type="button"
                    onClick={() => {
                        remember(f);
                        change({
                            ...value,
                            attachmentIds: [...attachmentIds, f.id],
                        });
                    }}
                >
                    附上 {f.name} · {f.bytes} 字节 · {f.digest?.slice(0, 12)}
                </button>
            ))}
            {!files ? (
                <p>正在读取附件…</p>
            ) : (
                !available?.length && <p className="meta">暂无其他可选附件</p>
            )}
            <label>
                来源文档
                <select
                    value={docId}
                    onChange={(e) => setDocId(e.target.value)}
                >
                    <option value="">选择同范围文档</option>
                    {options?.map((d) => (
                        <option key={d.id} value={d.id}>
                            {d.title}
                        </option>
                    ))}
                </select>
            </label>
            {docId && doc?.data && (
                <label>
                    固定文档修订
                    <select
                        defaultValue=""
                        onChange={(event) => {
                            const v = doc.data?.versions.find(
                                (v) =>
                                    v.revision === Number(event.target.value),
                            );
                            if (!v) return;
                            change({
                                ...value,
                                sources: [
                                    ...sources,
                                    {
                                        kind: "document",
                                        documentId: docId,
                                        revision: v.revision,
                                        digest: v.digest,
                                    },
                                ],
                            });
                            setDocId("");
                        }}
                    >
                        <option value="">选择修订并添加</option>
                        {doc.data.versions.map((v) => (
                            <option key={v.revision} value={v.revision}>
                                修订 {v.revision} · {v.title}
                            </option>
                        ))}
                    </select>
                </label>
            )}
            <label>
                外部链接
                <input
                    type="url"
                    maxLength={2048}
                    value={url}
                    onChange={(e) => setUrl(e.target.value)}
                />
            </label>
            <label>
                固定版本（选填）
                <input
                    maxLength={300}
                    value={version}
                    onChange={(e) => setVersion(e.target.value)}
                />
            </label>
            {error && <Notice>{error}</Notice>}
            <button
                type="button"
                disabled={!url}
                onClick={() => {
                    const parsed = candidateSource.safeParse({
                        kind: "link",
                        url,
                        version,
                    });
                    if (!parsed.success) {
                        setError("请填写不含账号和口令的 HTTP 或 HTTPS 链接");
                        return;
                    }
                    if (
                        sources.some(
                            (s) =>
                                s.kind === "link" &&
                                new URL(s.url).href === new URL(url).href,
                        )
                    ) {
                        setError("同一链接请只选一个版本");
                        return;
                    }
                    change({ ...value, sources: [...sources, parsed.data] });
                    setError("");
                    setUrl("");
                    setVersion("");
                }}
            >
                添加链接
            </button>
        </div>
    );
}
export function MaterialEditor({ item, value, change }: EditorProps) {
    const [selected, setSelected] = useState<Record<string, AttachmentInfo>>(
        {},
    );
    const [open, setOpen] = useState(false);
    const [generation, reload] = useState(0);
    const { attachmentIds, sources } = value;
    const files = useContext(Files);
    return (
        <div className="stack">
            {value.git && (
                <div>
                    <GitMaterial itemId={item.id} version={value.git} />
                    <button
                        type="button"
                        onClick={() => change({ ...value, git: null })}
                    >
                        移除 Git 版本
                    </button>
                </div>
            )}
            {attachmentIds.map((id) => (
                <p key={id}>
                    <a href={attachmentPath(id)} download>
                        {selected[id]?.name ??
                            files.find((f) => f.id === id)?.name ??
                            "附件 " + id}
                    </a>{" "}
                    <button
                        type="button"
                        className="quiet"
                        data-conditions-changed="true"
                        onClick={() =>
                            change({
                                ...value,
                                attachmentIds: attachmentIds.filter(
                                    (a) => a !== id,
                                ),
                            })
                        }
                    >
                        移除附件
                    </button>
                </p>
            ))}
            {sources.map((s, i) => (
                <p key={i}>
                    {s.kind === "document"
                        ? `文档 ${s.documentId} · 修订 ${s.revision}`
                        : `${s.url} · ${s.version || "仅供参考"}`}{" "}
                    <button
                        type="button"
                        className="quiet"
                        data-conditions-changed="true"
                        onClick={() =>
                            change({
                                ...value,
                                sources: sources.filter((entry) => entry !== s),
                            })
                        }
                    >
                        移除来源
                    </button>
                </p>
            ))}
            <details onToggle={(e) => setOpen(e.currentTarget.open)}>
                <summary>选择附件和来源</summary>
                {open && (
                    <>
                        <Choices
                            key={generation}
                            item={item}
                            value={value}
                            change={change}
                            remember={(file) =>
                                setSelected({ ...selected, [file.id]: file })
                            }
                        />
                        <button
                            type="button"
                            className="quiet"
                            onClick={() => reload(generation + 1)}
                        >
                            刷新可选材料
                        </button>
                    </>
                )}
            </details>
        </div>
    );
}
