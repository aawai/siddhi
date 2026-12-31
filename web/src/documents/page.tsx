import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { History, MessageSquarePlus, Save } from "lucide-react";
import {
    documentDetail,
    type DocumentDetail,
    type Source,
} from "../../../shared/documents.ts";
import { id as uuid } from "../../../shared/identity.ts";
import { plainText, fullText } from "../../../shared/plain.ts";
import { ApiError, message } from "../api.ts";
import { Compare } from "../compare.tsx";
import { useLogin } from "../identity/session.tsx";
import { NotFound } from "../identity/workspace.tsx";
import { checkSave } from "../operations.ts";
import {
    Resource,
    ResourceShell,
    when,
    type Place,
    type Scope,
} from "../resource.tsx";
import { Notice } from "../ui.tsx";
import { DocumentEditor, type SelectionRange } from "./editor.tsx";
import { Question } from "./question.tsx";
import { clearMarker, useDocumentSession, type Draft } from "./session.ts";

type Search = Partial<
    Pick<Source, "revision" | "blockId" | "start" | "end">
> & { fromItem?: string; queue?: "workspace"; reviewItemRevision?: number };
function focusRange(
    doc: DocumentDetail | undefined,
    search: Search,
): SelectionRange | null {
    const { blockId, start, end } = search;
    if (
        !doc ||
        !blockId ||
        start === undefined ||
        end === undefined ||
        end <= start
    )
        return null;
    const block = doc.body.content.find((b) => b.attrs.blockId === blockId);
    if (!block) return null;
    const text = plainText(block);
    return end <= text.length
        ? { blockId, start, end, quote: text.slice(start, end) }
        : null;
}
function Versions({ doc, search }: { doc: DocumentDetail; search: Search }) {
    return (
        <details className="section activity">
            <summary>
                <History />
                修订记录 · {doc.versions.length}
            </summary>
            {doc.versions.map((v) => (
                <div key={v.revision} className="line">
                    <Link
                        to="/documents/$id"
                        params={{ id: doc.id }}
                        search={{
                            revision: v.revision,
                            fromItem: search.fromItem,
                            reviewItemRevision: search.reviewItemRevision,
                            queue: search.queue,
                        }}
                    >
                        修订 {v.revision} · {v.title}
                    </Link>
                    <time className="meta" dateTime={v.createdAt}>
                        {when(v.createdAt)}
                    </time>
                </div>
            ))}
        </details>
    );
}
function bodyText({ title, body }: Draft) {
    return title + "\n\n" + fullText(body);
}
const labels = {
    idle: "保存文档",
    saving: "保存中…",
    checking: "正在核对…",
    source: "请应用或取消 Markdown 编辑",
    unknown: "继续核对",
    retry: "重试原保存",
    stale: "重新读取最新修订",
};
function Writer({
    initial,
    place,
    search = {},
    marker,
}: {
    initial?: DocumentDetail;
    place: Place;
    search?: Search;
    marker?: string;
}) {
    const { workspace, project } = place;
    const {
        base,
        draft,
        dirty,
        editorKey,
        sourceOpen,
        loadDocument,
        checkAccess,
        phase,
        error,
        revoked,
        conflict,
        resolve,
        edit,
        save,
    } = useDocumentSession(place, initial, marker);
    const { blockId, start, end } = search;
    const focus = useMemo(
        () => focusRange(initial, { blockId, start, end }),
        [initial, blockId, start, end],
    );
    const [selected, setSelection] = useState<{
        key: number;
        range: SelectionRange;
    } | null>(null);
    const selection = selected?.key === editorKey ? selected.range : null;
    const [asking, setAsking] = useState<Source>();
    const [heldQuestion, holdQuestion] = useState<FormData>();
    const [reviewRevision, setReviewRevision] = useState(
        search.reviewItemRevision,
    );
    const [composing, setComposing] = useState(false);
    if (revoked) return <NotFound title="文档不可用" />;
    const readOnly = !!search.revision;
    const reviewing = search.fromItem && reviewRevision;
    const busy =
        phase === "saving" || phase === "checking" || phase === "source";
    const canSave =
        !readOnly &&
        !busy &&
        dirty &&
        !composing &&
        !conflict &&
        (phase !== "idle" || !!draft.title.trim());
    const clean = base && !dirty && !busy && !conflict && !composing;
    const status = busy
        ? labels[phase]
        : phase === "stale"
          ? "文档已被修改，本地草稿已保留"
          : phase === "unknown"
            ? "保存结果未知"
            : phase === "retry"
              ? "确认未提交"
              : dirty
                ? "有未保存的编辑"
                : base
                  ? "修订 " +
                    base.revision +
                    (readOnly ? " · 只读" : " · 已保存")
                  : "新文档";
    return (
        <article
            className="writer"
            onCompositionStartCapture={() => setComposing(true)}
            onCompositionEndCapture={() => setComposing(false)}
            onKeyDown={(event) => {
                if (
                    (event.ctrlKey || event.metaKey) &&
                    event.key.toLowerCase() === "s" &&
                    !readOnly
                ) {
                    event.preventDefault();
                    if (
                        canSave &&
                        !event.nativeEvent.isComposing &&
                        phase === "idle" &&
                        !event.repeat &&
                        !asking &&
                        !event.currentTarget.querySelector("dialog[open]")
                    )
                        void save();
                }
            }}
        >
            <div className="row wrap between doc-actions">
                {readOnly ? (
                    <h1>{draft.title}</h1>
                ) : (
                    <label className="doc-title">
                        <span className="sr-only">文档标题</span>
                        <input
                            placeholder="文档标题"
                            required
                            maxLength={120}
                            value={draft.title}
                            onChange={(e) => edit({ title: e.target.value })}
                        />
                    </label>
                )}
                {readOnly && base ? (
                    <Link
                        className="button"
                        to="/documents/$id"
                        params={{ id: base.id }}
                        search={{
                            fromItem: search.fromItem,
                            reviewItemRevision: search.reviewItemRevision,
                            queue: search.queue,
                        }}
                    >
                        打开最新正文
                    </Link>
                ) : (
                    <div className="row wrap">
                        {base && (
                            <button
                                type="button"
                                onMouseDown={(e) => e.preventDefault()}
                                disabled={!clean || !selection}
                                onClick={() => {
                                    if (selection)
                                        setAsking({
                                            ...selection,
                                            documentId: base.id,
                                            revision: base.revision,
                                        });
                                }}
                            >
                                <MessageSquarePlus />
                                {reviewing ? "更新事项原文" : "选区提问"}
                            </button>
                        )}
                        <button
                            type="button"
                            className="primary"
                            disabled={!canSave}
                            onClick={() => void save()}
                        >
                            <Save />
                            {labels[phase]}
                        </button>
                    </div>
                )}
            </div>
            {!initial && (
                <div className="row wrap doc-destination meta">
                    <span>
                        保存到 {workspace.name}
                        {project && " / " + project.name} ·{" "}
                        {workspace.personal || draft.private
                            ? "仅自己可见"
                            : project?.private
                              ? "仅项目成员可见"
                              : "团队成员共享"}
                    </span>
                    {!workspace.personal && !base && (
                        <label className="check">
                            <input
                                type="checkbox"
                                checked={draft.private}
                                disabled={phase !== "idle"}
                                onChange={(e) =>
                                    edit({ private: e.target.checked })
                                }
                            />
                            仅自己可见
                        </label>
                    )}
                </div>
            )}
            {heldQuestion && !asking && (
                <p className="save-hint" role="status">
                    提问草稿已保留，请重新选择原文后点击「选区提问」。
                </p>
            )}
            {error && <Notice>{error}</Notice>}
            {phase === "unknown" && (
                <Notice>保存结果未知。请继续核对原操作，不要重新创建。</Notice>
            )}
            {phase === "retry" && (
                <p className="save-hint" role="status">
                    已确认上次未提交。重试只发送上次保存的内容，之后的编辑仍会保留。
                </p>
            )}
            {conflict && (
                <div className="conflict stack" role="alert">
                    <h2>文档已被修改，本地草稿已保留</h2>
                    <Compare
                        before={{ label: "本地草稿", text: bodyText(draft) }}
                        after={{
                            label: "最新修订 " + conflict.revision,
                            text: bodyText(conflict),
                        }}
                    />
                    <div className="row wrap">
                        <button
                            type="button"
                            onClick={() => resolve(conflict, true)}
                        >
                            保留草稿，基于新版继续编辑
                        </button>
                        <button
                            type="button"
                            onClick={() => resolve(conflict, false)}
                        >
                            放弃草稿，读取新版
                        </button>
                    </div>
                </div>
            )}
            <DocumentEditor
                key={editorKey}
                initial={draft.body}
                saved={base?.body}
                readOnly={readOnly}
                focusRange={editorKey === 0 ? focus : null}
                onSourceOpen={sourceOpen}
                onChange={(body) => edit({ body })}
                onSelection={(range) =>
                    setSelection(range && { key: editorKey, range })
                }
                status={status}
                hint={
                    readOnly
                        ? ""
                        : dirty || !base
                          ? "先保存文档，再选择同一段内的文字提问。"
                          : reviewing
                            ? "请在同一段内选择新的原文，再更新事项。"
                            : "选择同一段内的文字即可提问。"
                }
            />
            {base && <Versions doc={base} search={search} />}
            {asking && base && (
                <Question
                    doc={base}
                    place={place}
                    source={asking}
                    queue={search.queue}
                    review={
                        search.fromItem && reviewRevision
                            ? { id: search.fromItem, revision: reviewRevision }
                            : undefined
                    }
                    draft={heldQuestion}
                    loadDocument={loadDocument}
                    checkAccess={checkAccess}
                    rebase={(remote, data, revision) => {
                        if (revision) setReviewRevision(revision);
                        else holdQuestion(data);
                        setAsking(undefined);
                        resolve(remote, false);
                    }}
                    close={() => {
                        holdQuestion(undefined);
                        setAsking(undefined);
                    }}
                />
            )}
        </article>
    );
}
function readMarker(key: string) {
    try {
        return sessionStorage.getItem(key);
    } catch {
        return undefined;
    }
}
function NewDocument({ place }: { place: Place }) {
    const { api, session } = useLogin();
    const navigate = useNavigate();
    const workspaceId = place.workspace.id,
        target = place.project?.id ?? null;
    const key = [
        "siddhi.create",
        session.epoch,
        session.user.id,
        workspaceId,
        target ?? "workspace",
    ].join(":");
    const [prior] = useState(() => readMarker(key));
    const [ready, setReady] = useState(prior === null);
    const [error, setError] = useState("");
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        if (!prior || ready || !uuid.safeParse(prior).success) return;
        const ctrl = new AbortController();
        void checkSave(
            api,
            workspaceId,
            {
                command: "document.create",
                target,
                operationId: prior,
                snapshot: null,
            },
            ctrl.signal,
        )
            .then(async (result) => {
                if (ctrl.signal.aborted) return;
                if (result.state === "unknown") {
                    setError("上次保存结果未知。请继续核对，不要重新创建。");
                    return;
                }
                if (result.state === "absent") {
                    clearMarker(key, prior);
                    setReady(true);
                    return;
                }
                await navigate({
                    to: "/documents/$id",
                    params: { id: result.receipt.id },
                    replace: true,
                });
                clearMarker(key, prior);
            })
            .catch((e) => {
                if (!ctrl.signal.aborted)
                    setError(
                        e instanceof ApiError && e.status === 404
                            ? "无法核对上次保存。请确认当前账号仍有访问权限。"
                            : message(e),
                    );
            });
        return () => ctrl.abort();
    }, [api, key, navigate, workspaceId, target, prior, ready, attempt]);
    if (prior !== null && !uuid.safeParse(prior).success)
        return (
            <Notice>
                无法读取上次保存的核对编号，请检查标签页存储。未发送任何文档内容。
            </Notice>
        );
    if (error)
        return (
            <div className="stack">
                <Notice>{error}</Notice>
                <button
                    type="button"
                    onClick={() => {
                        setError("");
                        setAttempt((n) => n + 1);
                    }}
                >
                    继续核对
                </button>
            </div>
        );
    if (!ready) return <p role="status">正在核对上次保存…</p>;
    return (
        <>
            {prior && (
                <Notice>
                    上次未保存，无法重发原请求。重新编辑并明确保存时会创建新的文档。
                </Notice>
            )}
            <Writer place={place} marker={key} />
        </>
    );
}
export default function DocumentPage(
    props: { scope: Scope } | { id: string; search: Search },
) {
    if ("scope" in props)
        return (
            <ResourceShell scope={props.scope} creating>
                {(place) => <NewDocument place={place} />}
            </ResourceShell>
        );
    const { id, search } = props;
    const path =
        "/documents/" +
        encodeURIComponent(id) +
        (search.revision ? "?revision=" + search.revision : "");
    return (
        <Resource path={path} schema={documentDetail} title="文档不可用">
            {(doc) => (
                <ResourceShell scope={doc}>
                    {(place) => (
                        <Writer initial={doc} place={place} search={search} />
                    )}
                </ResourceShell>
            )}
        </Resource>
    );
}
