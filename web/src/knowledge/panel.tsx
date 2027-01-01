import { useState } from "react";
import { Link } from "@tanstack/react-router";
import {
    documentSummary,
    type DocumentDetail,
} from "../../../shared/documents.ts";
import { receipt, type ItemDetail } from "../../../shared/items.ts";
import { documentLinks, itemLinks } from "../../../shared/knowledge.ts";
import { useLogin } from "../identity/session.tsx";
import { useIntent } from "../operations.ts";
import { Form, Notice } from "../ui.tsx";
import { ApiError } from "../api.ts";
import { Disclosure, Read, useKnowledgeDenial } from "./disclosure.tsx";
import { Maintenance } from "./publish.tsx";

const documents = documentSummary.array();
export function DocumentKnowledge({
    doc,
    readOnly = false,
}: {
    doc: DocumentDetail;
    readOnly?: boolean;
}) {
    return (
        <Disclosure title="知识关联与模板" keepMounted={!readOnly}>
            <Read
                path={`/documents/${doc.id}/knowledge`}
                schema={documentLinks}
            >
                {(links) => (
                    <>
                        <h3>关联事项</h3>
                        {!links.length && (
                            <p className="meta">
                                没有可查看的关联。事项负责人可在事项中关联文档。
                            </p>
                        )}
                        {links.map(
                            ({ itemId, itemRevision, title, revision }) => (
                                <div
                                    className="row wrap between"
                                    key={`${itemId}:${revision}`}
                                >
                                    <Link
                                        to="/items/$id"
                                        params={{ id: itemId }}
                                    >
                                        {title} · 关联时事项修订 {itemRevision}
                                    </Link>
                                    <Link
                                        to="/documents/$id"
                                        params={{ id: doc.id }}
                                        search={{ revision, fromItem: itemId }}
                                    >
                                        查看原版 · 修订 {revision}
                                    </Link>
                                </div>
                            ),
                        )}
                    </>
                )}
            </Read>
            <Maintenance key={doc.id} doc={doc} readOnly={readOnly} />
        </Disclosure>
    );
}

export function ItemKnowledge({ item }: { item: ItemDetail }) {
    const { session } = useLogin();
    const [linked, setLinked] = useState<string>();
    const post = useIntent();
    const deny = useKnowledgeDenial();
    const [denied, setDenied] = useState(false);
    const path = `/items/${item.id}/knowledge`;
    return (
        <Disclosure title="关联知识文档">
            {denied && <Notice>文档或事项不可用，已重新核对访问权限。</Notice>}
            <Read path={path} schema={itemLinks}>
                {(links, refresh) => (
                    <>
                        {links.some(
                            (l) => `${l.documentId}:${l.revision}` === linked,
                        ) && <p role="status">已关联固定修订，未复制正文。</p>}
                        {!links.length && (
                            <p className="meta">没有可查看的关联文档。</p>
                        )}
                        {links.map(
                            ({ title, documentId, revision, itemRevision }) => (
                                <div
                                    key={`${documentId}:${revision}`}
                                    className="row wrap between"
                                >
                                    <Link
                                        to="/documents/$id"
                                        params={{ id: documentId }}
                                        search={{ revision, fromItem: item.id }}
                                    >
                                        {title} · 修订 {revision}
                                    </Link>
                                    <span className="meta">
                                        关联时事项修订 {itemRevision}
                                    </span>
                                </div>
                            ),
                        )}
                        {session.user.id === item.ownerId && (
                            <Read
                                path={`/workspaces/${item.workspaceId}/documents`}
                                schema={documents}
                            >
                                {(docs, reload) => {
                                    const available = docs.filter(
                                        (d) =>
                                            !links.some(
                                                (link) =>
                                                    link.documentId === d.id &&
                                                    link.revision ===
                                                        d.revision,
                                            ),
                                    );
                                    if (!available.length)
                                        return (
                                            <p className="meta">
                                                没有其他可关联的已保存修订。
                                            </p>
                                        );
                                    return (
                                        <Form
                                            submit="关联此修订"
                                            onSubmit={async (data) => {
                                                const doc = available.find(
                                                    (d) =>
                                                        `${d.id}:${d.revision}` ===
                                                        data.get("documentId"),
                                                );
                                                if (!doc) return;
                                                setLinked(undefined);
                                                setDenied(false);
                                                try {
                                                    await post(
                                                        path,
                                                        {
                                                            documentId: doc.id,
                                                            revision:
                                                                doc.revision,
                                                            itemRevision:
                                                                item.revision,
                                                        },
                                                        receipt,
                                                    );
                                                    setLinked(
                                                        `${doc.id}:${doc.revision}`,
                                                    );
                                                    refresh();
                                                } catch (error) {
                                                    if (await deny(error))
                                                        setDenied(true);
                                                    else if (
                                                        error instanceof
                                                            ApiError &&
                                                        error.status === 409
                                                    ) {
                                                        refresh();
                                                        reload();
                                                    }
                                                    throw error;
                                                }
                                            }}
                                        >
                                            <label>
                                                选择已保存的文档
                                                <select
                                                    required
                                                    name="documentId"
                                                    defaultValue=""
                                                >
                                                    <option value="">
                                                        请选择文档
                                                    </option>
                                                    {available.map((d) => (
                                                        <option
                                                            key={`${d.id}:${d.revision}`}
                                                            value={`${d.id}:${d.revision}`}
                                                        >
                                                            {d.title} · 修订{" "}
                                                            {d.revision}
                                                        </option>
                                                    ))}
                                                </select>
                                            </label>
                                            <p className="meta">
                                                仅双方都有权限的人可查看此关联。不会改变约定或验收依据。
                                            </p>
                                        </Form>
                                    );
                                }}
                            </Read>
                        )}
                    </>
                )}
            </Read>
        </Disclosure>
    );
}
