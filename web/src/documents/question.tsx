import { useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import type { DocumentDetail, Source } from "../../../shared/documents.ts";
import { itemDetail, type ItemDetail } from "../../../shared/items.ts";
import { fullText } from "../../../shared/plain.ts";
import { canCommand } from "../../../shared/transitions.ts";
import { ApiError } from "../api.ts";
import { Compare } from "../compare.tsx";
import { candidateSummary } from "../delivery/version.tsx";
import { useLogin } from "../identity/session.tsx";
import { agreementSummary } from "../items/agreement.tsx";
import { Status } from "../items/status.tsx";
import { MemberSelect } from "../member-select.tsx";
import { useOperation } from "../operations.ts";
import { participants, type Place } from "../resource.tsx";
import { Dialog, Form, Notice } from "../ui.tsx";

type Latest = { doc: DocumentDetail; item?: ItemDetail };
type Review = { id: string; revision: number };

function Basis({ item, place }: { item: ItemDetail; place: Place }) {
    const names = new Map(place.workspace.members.map((m) => [m.id, m.handle]));
    const person = (id: string) => names.get(id) ?? "已离开成员";
    const lines = [
        item.source &&
            `现有原文 · 修订 ${item.source.revision}：${item.source.quote}`,
        item.assigneeId && "执行人：" + person(item.assigneeId),
        ...item.questions.flatMap((q) => [
            (q.blocking ? "需正式决定" : "不阻塞送验") + "：" + q.body,
            ...q.answers.map((a) => person(a.authorId) + " 答复：" + a.body),
            ...q.decisions.map((d) => person(d.authorId) + " 决定：" + d.body),
        ]),
        ...item.agreements.flatMap((a) =>
            a.status === "superseded" ? [] : agreementSummary(a, person),
        ),
        ...candidateSummary(item, person),
    ];
    return (
        <div>
            <div className="row wrap">
                <h3>
                    {item.title} · 事项修订 {item.revision}
                </h3>
                <Status value={item.status} />
            </div>
            <p className="prose-text">{lines.filter(Boolean).join("\n")}</p>
        </div>
    );
}

function side(doc: DocumentDetail) {
    return {
        label: "文档修订 " + doc.revision,
        text: doc.title + "\n\n" + fullText(doc.body),
    };
}

export function Question({
    source,
    doc,
    place,
    queue,
    review,
    draft,
    loadDocument,
    checkAccess,
    rebase,
    close,
}: {
    source: Source;
    doc: DocumentDetail;
    place: Place;
    queue?: "workspace";
    review?: Review;
    draft?: FormData;
    loadDocument: (id: string) => Promise<DocumentDetail>;
    checkAccess: (reason: unknown) => Promise<never>;
    rebase: (
        doc: DocumentDetail,
        data: FormData,
        itemRevision?: number,
    ) => void;
    close: () => void;
}) {
    const navigate = useNavigate();
    const { api, session } = useLogin();
    const members = participants(place, doc.private, session.user.id);
    const send = useOperation(doc.workspaceId);
    // null means a stale write was rejected but the latest read failed.
    const [latest, setLatest] = useState<Latest | null>();
    async function refresh() {
        setLatest(null);
        const next = await loadDocument(doc.id);
        const item = review
            ? await api
                  .get("/items/" + review.id, itemDetail)
                  .catch(checkAccess)
            : undefined;
        setLatest({ doc: next, item });
    }
    const item = latest?.item;
    const blocked =
        item &&
        (item.ownerId !== session.user.id ||
            !canCommand(item.status, "reselect") ||
            item.source?.documentId !== doc.id ||
            item.source.revision === latest?.doc.revision);
    async function submit(data: FormData) {
        if (latest === null) return refresh();
        if (latest && !blocked) {
            rebase(latest.doc, data, item?.revision);
            return;
        }
        let id: string;
        if (blocked && item) id = item.id;
        else {
            try {
                const result = review
                    ? await send(
                          "/items/" + review.id + "/commands",
                          "item.reselect",
                          {
                              type: "reselect",
                              revision: review.revision,
                              source,
                          },
                      )
                    : await send("/items", "item.create", {
                          workspaceId: doc.workspaceId,
                          projectId: doc.projectId,
                          private: doc.private,
                          title: data.get("title"),
                          source,
                          question: {
                              respondentId: data.get("respondent"),
                              body: data.get("question"),
                              blocking: data.has("blocking"),
                          },
                      });
                id = result.id;
            } catch (error) {
                if (
                    error instanceof ApiError &&
                    error.status === 409 &&
                    (error.code === "DOCUMENT_STALE" ||
                        error.code === "ITEM_STALE")
                )
                    return refresh();
                return checkAccess(error);
            }
        }
        await navigate({
            to: "/items/$id",
            params: { id },
            search: { queue },
            hash: review ? "source" : undefined,
        });
    }
    const action = blocked
        ? "返回事项"
        : latest === null
          ? "重新读取最新内容"
          : latest
            ? "返回正文重选"
            : review
              ? "确认新选区"
              : "创建并提问";
    return (
        <Dialog
            title={review ? "更新事项原文" : "从选区创建事项"}
            onClose={close}
        >
            <Form submit={action} onSubmit={submit}>
                <blockquote className="source-note">
                    {review && `修订 ${source.revision} · `}
                    {source.quote}
                </blockquote>
                {latest && (
                    <>
                        <Notice>
                            {item && review && item.revision !== review.revision
                                ? `事项已从修订 ${review.revision} 更新到 ${item.revision}。`
                                : ""}
                            {doc.revision !== latest.doc.revision &&
                                "文档已更新。"}
                            {blocked
                                ? "当前事项无需或无法重选，请返回事项查看。"
                                : "请复核变化后在最新正文重新选择原文。"}
                        </Notice>
                        {doc.revision !== latest.doc.revision && (
                            <Compare
                                before={side(doc)}
                                after={side(latest.doc)}
                            />
                        )}
                        {item && <Basis item={item} place={place} />}
                        {!blocked && (
                            <label className="check">
                                <input type="checkbox" required />
                                我已复核最新内容
                            </label>
                        )}
                    </>
                )}
                {review ? (
                    <p>
                        旧选区和决定保留为历史。待签轮次会停止，决定和约定需要重新确认。
                    </p>
                ) : (
                    <>
                        <label>
                            事项标题
                            <input
                                required
                                name="title"
                                maxLength={300}
                                defaultValue={
                                    draft
                                        ? String(draft.get("title"))
                                        : Array.from(source.quote.trim())
                                              .slice(0, 120)
                                              .join("")
                                }
                            />
                        </label>
                        <label>
                            问题
                            <textarea
                                name="question"
                                maxLength={100000}
                                required
                                rows={3}
                                defaultValue={
                                    draft
                                        ? String(draft.get("question"))
                                        : source.quote
                                }
                            />
                        </label>
                        <label>
                            指定答复人
                            <MemberSelect
                                name="respondent"
                                members={members}
                                placeholder="选择可以查看原文的成员"
                                initialId={
                                    draft
                                        ? String(draft.get("respondent"))
                                        : members.length === 1
                                          ? members[0].id
                                          : ""
                                }
                            />
                        </label>
                        <label className="check">
                            <input
                                name="blocking"
                                type="checkbox"
                                defaultChecked={
                                    draft ? draft.has("blocking") : true
                                }
                            />
                            需负责人明确决定后才能送验
                        </label>
                    </>
                )}
            </Form>
        </Dialog>
    );
}
