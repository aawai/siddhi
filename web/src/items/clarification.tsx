import type { ReactNode } from "react";
import { canCommand } from "../../../shared/transitions.ts";
import { when } from "../resource.tsx";
import { Form } from "../ui.tsx";
import { MemberSelect } from "../member-select.tsx";
import { sourceCurrent, type StandardProps } from "./standard.ts";
import "./clarification.css";

type Question = StandardProps["item"]["questions"][number];

function Entry({
    entry,
    label,
    person,
}: {
    entry: Question["answers"][number] | Question["decisions"][number];
    label: string;
    person: StandardProps["person"];
}) {
    return (
        <div
            id={"predecessorId" in entry ? `decision-${entry.id}` : undefined}
            tabIndex={-1}
        >
            <p className="meta">
                {label}
                {entry.sourceRevision !== null &&
                    ` · 原文修订 ${entry.sourceRevision}`}{" "}
                · {person(entry.authorId)} ·{" "}
                <time dateTime={entry.createdAt}>{when(entry.createdAt)}</time>
            </p>
            <p className="prose-text">{entry.body}</p>
        </div>
    );
}

function Append({
    more,
    children,
}: {
    more: string | false;
    children: ReactNode;
}) {
    return more ? (
        <details className="extra">
            <summary>{more}</summary>
            {children}
        </details>
    ) : (
        children
    );
}

function Thread({
    question: q,
    item,
    person,
    userId,
    send,
}: Omit<StandardProps, "members"> & { question: Question }) {
    const answer = q.answers.at(-1);
    const unordered = answer?.itemRevision === null && q.answers.length > 1;
    const decision = q.decisions.at(-1);
    const sourceRevision = item.source?.revision ?? null;
    const current = sourceCurrent(item);
    const stale =
        decision && (!current || decision.sourceRevision !== sourceRevision);
    const status = stale
        ? "决定待复核"
        : decision
          ? "已决定"
          : !answer
            ? "待答复"
            : q.blocking
              ? "待决定"
              : "已答复";
    const editable = canCommand(item.status, "answer");
    function decisionEntry(d: Question["decisions"][number], index: number) {
        return (
            <Entry
                key={d.id}
                entry={d}
                label={`决定 ${index + 1}`}
                person={person}
            />
        );
    }
    return (
        <section id={"question-" + q.id} className="stack">
            <div>
                <h3>
                    {status} · {person(q.respondentId)}
                </h3>
                <p className="meta">
                    {person(q.authorId)} 提问
                    {q.sourceRevision !== null &&
                        ` · 原文修订 ${q.sourceRevision}`}{" "}
                    · {when(q.createdAt)} ·{" "}
                    {q.blocking ? "需正式决定" : "不阻塞送验"}
                </p>
                <p className="prose-text">{q.body}</p>
            </div>
            {unordered ? (
                <>
                    <p className="notice">
                        升级前的答复无法确定先后，请逐条复核。
                    </p>
                    {q.answers.map((a) => (
                        <Entry
                            key={a.id}
                            entry={a}
                            label="升级前答复"
                            person={person}
                        />
                    ))}
                </>
            ) : (
                answer && (
                    <Entry entry={answer} label="最新答复" person={person} />
                )
            )}
            {decision && decisionEntry(decision, q.decisions.length - 1)}
            {stale && (
                <p className="meta">
                    原文已变化或不可用，旧决定不能作为新约定的依据。
                </p>
            )}
            {((!unordered && q.answers.length > 1) ||
                q.decisions.length > 1) && (
                <details className="extra">
                    <summary>查看以往答复与决定</summary>
                    <div className="stack">
                        {!unordered &&
                            q.answers
                                .slice(0, -1)
                                .map((a, i) => (
                                    <Entry
                                        key={a.id}
                                        entry={a}
                                        label={
                                            a.itemRevision === null
                                                ? "升级前答复"
                                                : `答复 ${i + 1}`
                                        }
                                        person={person}
                                    />
                                ))}
                        {q.decisions.slice(0, -1).map(decisionEntry)}
                    </div>
                </details>
            )}
            {editable && userId === q.respondentId && (
                <Append key={answer?.id} more={!!answer && "补充答复"}>
                    <Form
                        className="stack action-form"
                        submit="提交答复"
                        onSubmit={(data) =>
                            send({
                                type: "answer",
                                questionId: q.id,
                                body: String(data.get("body")),
                            })
                        }
                    >
                        <label>
                            答复内容
                            <textarea
                                required
                                rows={3}
                                maxLength={100000}
                                name="body"
                            />
                        </label>
                        <p className="meta">
                            答复不会自动成为决定，也不会更改已有决定。
                        </p>
                    </Form>
                </Append>
            )}
            {editable && userId === item.ownerId && answer && current && (
                <Append
                    key={"edit-" + decision?.id}
                    more={!!decision && !stale && "更正决定"}
                >
                    <Form
                        className="stack action-form"
                        replacesForms
                        submit="确认决定"
                        onSubmit={(data) =>
                            send({
                                type: "decide",
                                questionId: q.id,
                                predecessorId: decision?.id ?? null,
                                sourceRevision,
                                body: String(data.get("body")),
                            })
                        }
                    >
                        <label>
                            正式决定
                            <textarea
                                required
                                rows={3}
                                maxLength={100000}
                                name="body"
                            />
                        </label>
                        {decision && (
                            <p className="meta">
                                确认后新增一版决定，保留旧版。已有约定需重新起草。
                            </p>
                        )}
                    </Form>
                </Append>
            )}
        </section>
    );
}

export function Clarification(props: StandardProps) {
    const { item, send, members } = props;
    return (
        <div className="clarification stack">
            {item.questions.map((q) => (
                <Thread key={q.id} question={q} {...props} />
            ))}
            {canCommand(item.status, "ask") && (
                <Append
                    key={item.questions.length}
                    more={item.questions.length > 0 && "追加问题"}
                >
                    <Form
                        className="stack action-form"
                        replacesForms
                        submit="提出问题"
                        onSubmit={(data) =>
                            send({
                                type: "ask",
                                respondentId: String(data.get("respondent")),
                                body: String(data.get("body")),
                                blocking: data.has("blocking"),
                            })
                        }
                    >
                        <label>
                            问题
                            <textarea
                                name="body"
                                required
                                rows={3}
                                maxLength={100000}
                            />
                        </label>
                        <label>
                            指定答复人
                            <MemberSelect
                                name="respondent"
                                members={members}
                                initialId={
                                    members.length === 1 ? members[0].id : ""
                                }
                                placeholder="选择答复人"
                            />
                        </label>
                        <label className="check">
                            <input
                                type="checkbox"
                                name="blocking"
                                defaultChecked
                            />
                            需负责人明确决定后才能送验
                        </label>
                        {item.agreementId && (
                            <p className="meta">
                                勾选后需重新固定约定，待验收的轮次将失效。
                            </p>
                        )}
                    </Form>
                </Append>
            )}
        </div>
    );
}
