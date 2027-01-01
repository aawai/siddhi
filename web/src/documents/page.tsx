import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { MessageSquarePlus, Save } from "lucide-react";
import {
    documentDetail,
    type DocumentDetail,
    type Source,
} from "../../../shared/documents.ts";
import { plainText } from "../../../shared/plain.ts";
import { Provenance } from "../imports/panel.tsx";
import { DocumentTools } from "../collaboration/document-tools.tsx";
import { AttachmentPanel } from "../attachments/panel.tsx";
import { Compare } from "../compare.tsx";
import { NotFound } from "../identity/workspace.tsx";
import {
    Resource,
    ResourceShell,
    type Place,
    type Scope,
} from "../resource.tsx";
import { Notice } from "../ui.tsx";
import { DocumentEditor, type SelectionRange } from "./editor.tsx";
import { Question } from "./question.tsx";
import { useDocumentSession } from "./session.ts";
import { OpenDrafts, type Recovery } from "./drafts-open.tsx";
import { Versions, bodyText, DraftChoices } from "./history.tsx";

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
    recovery,
}: {
    initial?: DocumentDetail;
    place: Place;
    search?: Search;
    recovery?: Recovery;
}) {
    const { workspace, project } = place;
    const [asking, setAsking] = useState<Source>();
    const {
        base,
        draft,
        dirty,
        editorKey,
        incoming,
        offline,
        merged,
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
        entries,
        damaged,
        discardDamaged,
        verifyAccess,
        imageError,
        accessError,
        recoverEntry,
        recovering,
        restore,
        manual,
        requiresEdit,
        composing,
        setComposing,
        sourceEditing,
        storage,
    } = useDocumentSession(place, initial, recovery, !!asking);
    const { blockId, start, end } = search;
    const focus = useMemo(
        () => focusRange(initial, { blockId, start, end }),
        [initial, blockId, start, end],
    );
    const [selected, setSelection] = useState<{
        key: number;
        range: SelectionRange;
    } | null>(null);
    const selection = selected?.key === editorKey ? selected.range : undefined;
    const [heldQuestion, holdQuestion] = useState<FormData>();
    const [reviewRevision, setReviewRevision] = useState(
        search.reviewItemRevision,
    );
    if (revoked) return <NotFound title="文档不可用" />;
    const readOnly = !!search.revision;
    const reviewing = search.fromItem && reviewRevision;
    const busy =
        phase === "saving" || phase === "checking" || phase === "source";
    const canSave =
        !readOnly &&
        !busy &&
        !recovering &&
        !sourceEditing &&
        !requiresEdit &&
        dirty &&
        !composing &&
        !conflict &&
        (phase !== "idle" || !!draft.title.trim());
    const clean =
        !!base &&
        !dirty &&
        storage !== "clearing" &&
        !busy &&
        !conflict &&
        !composing &&
        !recovering &&
        !sourceEditing &&
        !entries.length;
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
                : storage === "clearing"
                  ? "正在清理本机草稿…"
                  : storage === "uncleared"
                    ? "本机草稿未清理，重新打开时请核对"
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
                            disabled={recovering}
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
                            aria-describedby={
                                !base ? "draft-destination" : undefined
                            }
                            onClick={() => void save()}
                        >
                            <Save />
                            {labels[phase]}
                        </button>
                    </div>
                )}
            </div>
            {!initial && (
                <div
                    className="row wrap doc-destination meta"
                    id="draft-destination"
                >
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
                                disabled={phase !== "idle" || recovering}
                                onChange={(e) =>
                                    edit({ private: e.target.checked })
                                }
                            />
                            仅自己可见
                        </label>
                    )}
                </div>
            )}
            {!readOnly && !base && (
                <p className="draft-state">
                    首次保存前仅在本机编辑。请确认保存位置和可见范围，点击「保存文档」或按快捷键保存后才会创建。
                </p>
            )}
            {offline && (
                <p role="status" className="save-hint">
                    暂时无法同步。连接恢复后将核对最新修订。
                </p>
            )}
            {merged && dirty && !conflict && (
                <p role="status" className="save-hint">
                    已合并修订 {base?.revision}，本地修改仍在编辑器中。
                </p>
            )}
            {requiresEdit && (
                <Notice>上次请求已结束。请先重新编辑，再手动保存。</Notice>
            )}
            {storage === "error" && (
                <Notice>
                    无法写入本机草稿。请在离开前复制内容或从 Markdown
                    导出，避免丢失修改。
                </Notice>
            )}
            {dirty && storage !== "error" && (
                <p className="draft-state" role="status">
                    {storage === "local"
                        ? "已加密保留本机草稿"
                        : "正在保留本机草稿…"}
                    {phase === "idle" && base && !conflict
                        ? !draft.title.trim()
                            ? " · 补全标题后才能保存新修订"
                            : manual || entries.length
                              ? " · 核对后请手动保存为新修订"
                              : " · 停止输入后自动保存"
                        : ""}
                </p>
            )}
            {damaged.map((item, index) => (
                <div className="draft-choice stack" key={index}>
                    <Notice>
                        无法验证本机草稿 {index + 1}
                        ，已保留在此浏览器中。可重新打开文档重试，或丢弃这份草稿。
                    </Notice>
                    <div>
                        <button
                            type="button"
                            onClick={() => void discardDamaged(item)}
                        >
                            丢弃无法验证的草稿
                        </button>
                    </div>
                </div>
            ))}
            <DraftChoices
                entries={entries}
                base={base}
                disabled={
                    dirty || busy || composing || sourceEditing || recovering
                }
                recover={recoverEntry}
            />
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
                    <p>
                        可从编辑器的 Markdown
                        菜单另存本地副本，再决定保留哪一版。
                    </p>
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
                            disabled={composing || sourceEditing}
                            onClick={() => resolve(conflict, true)}
                        >
                            保留草稿，基于新版继续编辑
                        </button>
                        <button
                            type="button"
                            disabled={composing || sourceEditing}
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
                incoming={incoming}
                saved={base?.body}
                title={draft.title}
                documentId={base?.id}
                readOnly={readOnly || recovering}
                focusRange={editorKey === 0 ? focus : null}
                verifyAccess={verifyAccess}
                imageError={imageError}
                accessError={accessError}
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
            {base && <Provenance documentId={base.id} />}
            {base && (
                <DocumentTools
                    doc={base}
                    clean={clean}
                    selection={selection}
                    readOnly={readOnly}
                />
            )}
            {base && (
                <AttachmentPanel
                    accessError={accessError}
                    documentId={base.id}
                    readOnly={readOnly || recovering}
                />
            )}
            {base && (
                <Versions
                    doc={base}
                    search={search}
                    clean={clean}
                    load={loadDocument}
                    restore={restore}
                />
            )}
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
export default function DocumentPage(
    props: { scope: Scope } | { id: string; search: Search },
) {
    if ("scope" in props)
        return (
            <ResourceShell scope={props.scope} creating>
                {(place) => (
                    <OpenDrafts place={place}>
                        {(recovery) => (
                            <Writer place={place} recovery={recovery} />
                        )}
                    </OpenDrafts>
                )}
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
                    {(place) =>
                        search.revision ? (
                            <Writer
                                initial={doc}
                                place={place}
                                search={search}
                            />
                        ) : (
                            <OpenDrafts initial={doc} place={place}>
                                {(recovery) => (
                                    <Writer
                                        initial={recovery.head ?? doc}
                                        place={place}
                                        search={search}
                                        recovery={recovery}
                                    />
                                )}
                            </OpenDrafts>
                        )
                    }
                </ResourceShell>
            )}
        </Resource>
    );
}
