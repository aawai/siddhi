import { useEffect, useEffectEvent, useState } from "react";
import {
    answerDuties,
    type AnswerDuties,
    handoffHistory,
} from "../../../shared/handoffs.ts";
import type { ItemDetail } from "../../../shared/items.ts";
import type { HandoffRecord } from "../../../shared/team.ts";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { MemberSelect } from "../member-select.tsx";
import { useOperation } from "../operations.ts";
import { participants, when, type Place } from "../resource.tsx";
import { Dialog, Form, Notice } from "../ui.tsx";
export { TeamMembership } from "./membership.tsx";

type Props = { item: ItemDetail; place: Place; onChanged: () => Promise<void> };
function References({
    item,
    record,
}: {
    item: ItemDetail;
    record: Pick<
        HandoffRecord,
        | "agreementId"
        | "candidateId"
        | "acceptedId"
        | "deliveredId"
        | "publishedId"
    >;
}) {
    const agreement = item.agreements.find((a) => a.id === record.agreementId);
    const candidate = item.candidates.find((c) => c.id === record.candidateId);
    const accepted = item.candidates.find((c) => c.id === record.acceptedId);
    const delivered = item.candidates.find((c) => c.id === record.deliveredId);
    const published = item.candidates.find((c) => c.id === record.publishedId);
    return (
        <p className="meta">
            {agreement ? `约定 A${agreement.version}` : "无固定约定"} ·{" "}
            {candidate ? `候选 V${candidate.version}` : "无当前候选"} ·{" "}
            {accepted ? `已认可 V${accepted.version}` : "尚无认可版"} ·{" "}
            {delivered
                ? `实际交付 V${delivered.version}`
                : accepted &&
                    item.agreements.find((a) => a.id === accepted.agreementId)
                        ?.snapshot.endpoint !== "publish"
                  ? "交付版未记录"
                  : "尚无交付版"}{" "}
            · {published ? `已发布 V${published.version}` : "尚无发布版"}
        </p>
    );
}
function History({
    item,
    person,
}: {
    item: ItemDetail;
    person: (id: string) => string;
}) {
    const { api } = useLogin();
    const [records, setRecords] = useState<HandoffRecord[]>();
    const [error, setError] = useState("");
    useEffect(() => {
        const controller = new AbortController();
        void api
            .get(
                `/items/${item.id}/handoffs`,
                handoffHistory,
                controller.signal,
            )
            .then(
                (data) => {
                    if (!controller.signal.aborted) setRecords(data);
                },
                (reason) => {
                    if (!controller.signal.aborted) setError(message(reason));
                },
            );
        return () => controller.abort();
    }, [api, item.id]);
    if (error) return <Notice>{error}</Notice>;
    if (!records) return <p role="status">正在读取交接记录…</p>;
    if (!records.length)
        return <p className="meta">暂无你可查看的交接记录。</p>;
    return records.map((r) => (
        <div key={r.id} className="stack">
            <h3>
                {person(r.fromId)} 交给 {person(r.toId)}
            </h3>
            <p className="meta">
                修订 {r.itemRevision} · {when(r.createdAt)} ·{" "}
                {person(r.issuerId)} 发起
            </p>
            <References item={item} record={r} />
            <dl>
                <dt className="meta">已做工作</dt>
                <dd className="prose-text">{r.progress}</dd>
                <dt className="meta">阻塞</dt>
                <dd className="prose-text">{r.blockers || "未记录"}</dd>
                <dt className="meta">下一步</dt>
                <dd className="prose-text">{r.next}</dd>
            </dl>
        </div>
    ));
}

function AnswerPanel({
    item,
    place,
    onChanged,
    person,
    notify,
}: Props & { notify: (text: string) => void; person: (id: string) => string }) {
    const { api, session } = useLogin();
    const post = useOperation(item.workspaceId);
    const [open, setOpen] = useState(false);
    const [duties, setDuties] = useState<AnswerDuties>();
    const [error, setError] = useState("");
    const [selected, setSelected] = useState<ItemDetail["questions"][number]>();
    const owner = session.user.id === item.ownerId;
    const path = "/items/" + item.id;
    const revoked = useEffectEvent(async () => {
        try {
            await onChanged();
        } catch (reason) {
            setError(message(reason));
        }
    });
    useEffect(() => {
        if (!open) return;
        const controller = new AbortController();
        setError("");
        void api
            .get(path + "/answer-duties", answerDuties, controller.signal)
            .then(
                (data) => {
                    if (controller.signal.aborted) return;
                    if (data.revision !== item.revision)
                        setError("事项已有更新，请刷新后核对。");
                    else setDuties(data);
                },
                (reason) => {
                    if (controller.signal.aborted) return;
                    setError(message(reason));
                    if (reason instanceof ApiError && reason.status === 404)
                        void revoked();
                },
            );
        return () => controller.abort();
    }, [open, api, path, item.revision]);
    const members = selected
        ? participants(place, false, session.user.id).filter(
              (m) => m.id !== selected.respondentId,
          )
        : [];
    const pending = new Set(duties?.pending);
    return (
        <details
            open={open}
            onToggle={(e) => {
                setOpen(e.currentTarget.open);
                if (!e.currentTarget.open) setDuties(undefined);
            }}
        >
            <summary>
                {owner && item.status !== "cancelled" && item.status !== "done"
                    ? "改派答复人及查看记录"
                    : "查看答复人改派记录"}
            </summary>
            {error ? (
                <Notice>{error}</Notice>
            ) : !duties ? (
                <p role="status">正在读取答复职责…</p>
            ) : (
                <div className="stack">
                    {owner && !pending.size && (
                        <p className="meta">暂无待改派的答复。</p>
                    )}
                    {item.questions
                        .filter((q) => pending.has(q.id))
                        .map((q) => (
                            <div className="stack" key={q.id}>
                                <p className="prose-text">{q.body}</p>
                                <div className="row wrap between">
                                    <span>
                                        {person(q.respondentId)} 待答复
                                        {q.blocking && " · 阻塞"}
                                    </span>
                                    <button
                                        type="button"
                                        onClick={() => setSelected(q)}
                                    >
                                        改派答复人
                                    </button>
                                </div>
                            </div>
                        ))}
                    {!duties.history.length && (
                        <p className="meta">暂无你可查看的改派记录。</p>
                    )}
                    {duties.history.map((r) => (
                        <p key={r.revision} className="meta">
                            修订 {r.revision} · {when(r.createdAt)} ·{" "}
                            {person(r.issuerId)} 将
                            <a href={"#question-" + r.questionId}>问题</a>从{" "}
                            {person(r.fromId)} 改派给 {person(r.toId)}
                        </p>
                    ))}
                </div>
            )}
            {selected && (
                <Dialog
                    title="改派答复人"
                    onClose={() => setSelected(undefined)}
                >
                    {!members.length ? (
                        <p>
                            没有其他有权答复的成员，请先邀请成员或授予项目访问权。
                        </p>
                    ) : (
                        <Form
                            replacesForms
                            submit="确认改派"
                            onSubmit={async (data) => {
                                try {
                                    await post(
                                        path + "/transfer-answer",
                                        "item.transferAnswer",
                                        {
                                            revision: item.revision,
                                            questionId: selected.id,
                                            toId: data.get("toId"),
                                        },
                                    );
                                } catch (reason) {
                                    if (
                                        reason instanceof ApiError &&
                                        reason.status === 404
                                    ) {
                                        setSelected(undefined);
                                        setOpen(false);
                                        await onChanged();
                                    }
                                    throw reason;
                                }
                                setSelected(undefined);
                                notify("答复人已改派，原答复与决定已保留。");
                                await onChanged();
                            }}
                        >
                            <p className="prose-text">{selected.body}</p>
                            <p>
                                当前答复人：{person(selected.respondentId)}
                                。仅改派本次待答职责，既有答复、署名和决定不变。
                            </p>
                            <label>
                                新答复人
                                <MemberSelect
                                    name="toId"
                                    members={members}
                                    initialId=""
                                    placeholder="请选择有权答复的成员"
                                />
                            </label>
                        </Form>
                    )}
                </Dialog>
            )}
        </details>
    );
}

export function HandoffPanel({ item, place, onChanged }: Props) {
    const { session } = useLogin();
    const post = useOperation(item.workspaceId);
    const [transfer, setTransfer] = useState<{
        role: "assignee" | "owner";
        id: string;
        revision: number;
    }>();
    const role =
        transfer?.id === item.id && transfer.revision === item.revision
            ? transfer.role
            : undefined;
    const [open, setOpen] = useState(false);
    const [notice, setNotice] = useState("");
    if (item.private || place.workspace.personal) return null;
    const user = session.user.id;
    const owner = user === item.ownerId;
    const closed = item.status === "done" || item.status === "cancelled";
    const canSend = owner || (!closed && user === item.assigneeId);
    const transferOwner = role === "owner";
    const fromId = transferOwner
        ? item.ownerId
        : (item.assigneeId ?? item.ownerId);
    const members = participants(place, false, user).filter(
        (m) => m.id !== fromId,
    );
    const person = (id: string) =>
        place.workspace.members.find((m) => m.id === id)?.handle ??
        "已离开成员";
    const path = `/items/${item.id}/`;
    return (
        <section className="stack" aria-label="事项交接">
            <div className="row wrap between">
                <h2>交接</h2>
                {canSend && (
                    <div className="row wrap">
                        {!closed && (
                            <button
                                type="button"
                                onClick={() =>
                                    setTransfer({
                                        role: "assignee",
                                        id: item.id,
                                        revision: item.revision,
                                    })
                                }
                            >
                                交接执行
                            </button>
                        )}
                        {owner && (
                            <button
                                type="button"
                                className="quiet"
                                onClick={() =>
                                    setTransfer({
                                        role: "owner",
                                        id: item.id,
                                        revision: item.revision,
                                    })
                                }
                            >
                                移交负责人
                            </button>
                        )}
                    </div>
                )}
            </div>
            {notice && <p role="status">{notice}</p>}
            {item.assigneeId && (
                <p>
                    当前执行人：{person(item.assigneeId)}
                    {!item.agreementId &&
                        item.kind === "standard" &&
                        !closed &&
                        canSend &&
                        "。交稿前，请负责人核对依据，起草并固定约定。"}
                </p>
            )}
            {item.questions.length > 0 && (
                <AnswerPanel
                    notify={setNotice}
                    key={item.id + ":" + item.revision}
                    item={item}
                    place={place}
                    onChanged={onChanged}
                    person={person}
                />
            )}
            <details
                open={open}
                onToggle={(e) => setOpen(e.currentTarget.open)}
            >
                <summary>查看交接记录</summary>
                {open && (
                    <History
                        key={item.id + ":" + item.revision}
                        item={item}
                        person={person}
                    />
                )}
            </details>
            {role && canSend && (
                <Dialog
                    title={transferOwner ? "移交事项负责人" : "交接执行"}
                    onClose={() => setTransfer(undefined)}
                >
                    {members.length === 0 ? (
                        <p>
                            没有其他有权接手的成员。请先邀请成员或授予项目访问权。
                        </p>
                    ) : (
                        <Form
                            replacesForms
                            submit="确认交接"
                            onSubmit={async (data) => {
                                try {
                                    await post(
                                        path +
                                            (transferOwner
                                                ? "transfer-owner"
                                                : "handoffs"),
                                        transferOwner
                                            ? "item.transferOwner"
                                            : "item.handoff",
                                        {
                                            revision: item.revision,
                                            toId: data.get("toId"),
                                            progress: data.get("progress"),
                                            blockers: data.get("blockers"),
                                            next: data.get("next"),
                                        },
                                    );
                                } catch (error) {
                                    if (
                                        error instanceof ApiError &&
                                        error.status === 404
                                    ) {
                                        setOpen(false);
                                        await onChanged();
                                    }
                                    throw error;
                                }
                                setTransfer(undefined);
                                setOpen(true);
                                setNotice(
                                    closed
                                        ? "已移交负责人。事项仍处于结束状态。"
                                        : "已交接。新约定固定后，接手人可继续交稿。",
                                );
                                await onChanged();
                            }}
                        >
                            <p>
                                由 {person(fromId)} 交出
                                {transferOwner ? "负责人职责" : "执行工作"}。
                                {closed
                                    ? "不指派执行人。"
                                    : transferOwner &&
                                        item.assigneeId &&
                                        item.assigneeId !== item.ownerId
                                      ? "原执行人不变。"
                                      : transferOwner
                                        ? "接手人同时负责执行。"
                                        : "负责人不变。"}
                            </p>
                            <References item={item} record={item} />
                            <label>
                                接手人
                                <MemberSelect
                                    name="toId"
                                    members={members}
                                    initialId=""
                                    placeholder="请选择有权访问的成员"
                                />
                            </label>
                            <label>
                                已做工作
                                <textarea
                                    name="progress"
                                    required
                                    rows={3}
                                    maxLength={100000}
                                />
                            </label>
                            <label>
                                阻塞（选填）
                                <textarea
                                    name="blockers"
                                    rows={2}
                                    maxLength={10000}
                                />
                            </label>
                            <label>
                                下一步
                                <textarea
                                    name="next"
                                    required
                                    rows={2}
                                    maxLength={100000}
                                />
                            </label>
                            <p className="meta">
                                交接说明仅供仍有访问权的交接双方、发起人和负责人查看。不要填写口令或私人内容。
                            </p>
                            <p className="notice">
                                {item.kind === "quick" &&
                                    "事项将展开为标准事项。"}
                                {closed
                                    ? "仅移交后续管理职责，不重开或恢复事项。保留原签署和交付记录，恢复工作后须重新确认约定。"
                                    : "原约定和候选保留在历史中，本轮验收终止。负责人须重新确认约定。待答问题须单独改派。"}
                                私人草稿和权限不会移交。
                            </p>
                        </Form>
                    )}
                </Dialog>
            )}
        </section>
    );
}
