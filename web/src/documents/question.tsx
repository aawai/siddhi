import { useNavigate } from "@tanstack/react-router";
import type { DocumentDetail, Source } from "../../../shared/documents.ts";
import { useLogin } from "../identity/session.tsx";
import { useOperation } from "../operations.ts";
import { participants, type Place } from "../resource.tsx";
import { Dialog, Form } from "../ui.tsx";

export function Reselect({
    itemId,
    revision,
    workspaceId,
    source,
    queue,
    close,
}: {
    itemId: string;
    revision: number;
    workspaceId: string;
    source: Source;
    queue?: "workspace";
    close: () => void;
}) {
    const send = useOperation(workspaceId);
    const navigate = useNavigate();
    return (
        <Dialog title="更新事项原文" onClose={close}>
            <Form
                submit="确认新选区"
                onSubmit={async () => {
                    await send(
                        "/items/" + itemId + "/commands",
                        "item.reselect",
                        { type: "reselect", revision, source },
                    );
                    await navigate({
                        to: "/items/$id",
                        params: { id: itemId },
                        search: { queue },
                        hash: "source",
                    });
                }}
            >
                <blockquote className="source-note">
                    修订 {source.revision} · {source.quote}
                </blockquote>
                <p>
                    旧选区和决定保留为历史。待签轮次会停止，决定和约定需要重新确认。
                </p>
            </Form>
        </Dialog>
    );
}

export function Question({
    source,
    doc,
    place,
    close,
}: {
    source: Source;
    doc: DocumentDetail;
    place: Place;
    close: () => void;
}) {
    const navigate = useNavigate();
    const { session } = useLogin();
    const members = participants(place, doc.private, session.user.id);
    const create = useOperation(doc.workspaceId);
    return (
        <Dialog title="从选区创建事项" onClose={close}>
            <Form
                submit="创建并提问"
                onSubmit={async (data) => {
                    const { id } = await create("/items", "item.create", {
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
                    await navigate({ to: "/items/$id", params: { id } });
                }}
            >
                <blockquote className="source-note">{source.quote}</blockquote>
                <label>
                    事项标题
                    <input
                        required
                        name="title"
                        maxLength={300}
                        defaultValue={Array.from(source.quote.trim())
                            .slice(0, 120)
                            .join("")}
                    />
                </label>
                <label>
                    问题
                    <textarea
                        name="question"
                        maxLength={100000}
                        required
                        rows={3}
                        defaultValue={source.quote}
                    />
                </label>
                <label>
                    指定答复人
                    <select
                        name="respondent"
                        required
                        defaultValue={members.length === 1 ? members[0].id : ""}
                    >
                        <option value="" disabled>
                            选择可以查看原文的成员
                        </option>
                        {members.map((m) => (
                            <option key={m.id} value={m.id}>
                                {m.handle}
                            </option>
                        ))}
                    </select>
                </label>
                <label className="check">
                    <input name="blocking" type="checkbox" defaultChecked />
                    需负责人明确决定后才能送验
                </label>
            </Form>
        </Dialog>
    );
}
