import { statuses } from "./status.ts";
import { useEffect, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import { receipt } from "../../../shared/items.ts";
import {
    provenance,
    type ImportMaterial,
    type ProvenanceRecord,
} from "../../../shared/imports.ts";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { participants, type Place } from "../resource.tsx";
import { MemberSelect } from "../member-select.tsx";
import { Dialog, Form, Notice } from "../ui.tsx";
import { uuid } from "../uuid.ts";
import { openPackage, transfer, type Package } from "./package.ts";
import "./style.css";

function Records({ record }: { record: ProvenanceRecord }) {
    return (
        <div className="import-records">
            <p>
                {record.source === "searcher" ? "Searcher" : "spec-clarify"} ·{" "}
                {record.externalId}
            </p>
            <p className="meta">
                来源修订：{record.sourceRevision} · 悉地修订 {record.revision}
            </p>
            <p>历史记录，未核验。旧答复与落地回执不代表当前决定或签署。</p>
            <Link
                to="/documents/$id"
                params={{ id: record.documentId }}
                search={{}}
            >
                查看导入文档
            </Link>
            {record.entries.map((entry) => (
                <details key={entry.externalId}>
                    <summary>
                        {entry.externalId} · {statuses[entry.state]}
                    </summary>
                    {entry.itemId && (
                        <Link
                            to="/items/$id"
                            params={{ id: entry.itemId }}
                            search={{}}
                        >
                            复核事项 {entry.externalId}
                        </Link>
                    )}
                    <p className="prose-text">{entry.snapshot}</p>
                    <p className="meta">快照 SHA-256：{entry.digest}</p>
                    {entry.evidence.map((value, i) => (
                        <p key={i} className="prose-text">
                            {value}
                        </p>
                    ))}
                </details>
            ))}
        </div>
    );
}
export function Provenance({
    itemId,
    documentId,
}: {
    itemId?: string;
    documentId?: string;
}) {
    const { api } = useLogin();
    const path =
        (itemId ? "/items/" + itemId : "/documents/" + documentId) +
        "/provenance";
    const [result, setResult] = useState<{
        path: string;
        record?: ProvenanceRecord | null;
        error?: string;
    }>();
    useEffect(() => {
        if (!itemId && !documentId) return;
        let controller: AbortController | undefined;
        function load() {
            controller?.abort();
            const request = new AbortController();
            controller = request;
            void api
                .get(
                    path,
                    provenance,
                    AbortSignal.any([
                        request.signal,
                        AbortSignal.timeout(15000),
                    ]),
                )
                .then(
                    (record) => {
                        if (!request.signal.aborted)
                            setResult({ path, record });
                    },
                    (error) => {
                        if (!request.signal.aborted)
                            setResult({ path, error: message(error) });
                    },
                );
        }
        load();
        window.addEventListener("focus", load);
        return () => {
            controller?.abort();
            window.removeEventListener("focus", load);
        };
    }, [path, api, itemId, documentId]);
    if (!result || result.path !== path) return null;
    if (result.error) return <Notice>无法读取来源：{result.error}</Notice>;
    return result.record ? (
        <details className="import-history">
            <summary>导入来源与旧回执</summary>
            <Records record={result.record} />
        </details>
    ) : null;
}

function invalidArchive(error: unknown): never {
    if (error instanceof ApiError) throw error;
    throw new ApiError(422, {
        code: "INVALID_PACKAGE",
        message: "无法读取材料，请检查文件完整性、格式、条目数量与版本。",
        details: {},
    });
}
function ImportDialog({ place, close }: { place: Place; close: () => void }) {
    const { api, session } = useLogin();
    const [bundle, setBundle] = useState<Package>();
    const [result, setResult] = useState<ProvenanceRecord>();
    const [progress, setProgress] = useState("");
    const [retry, setRetry] = useState(false);
    const [selection, setSelection] = useState(0);
    const operation = useRef<{ key: string; id: string } | null>(null);
    const transfers = useRef(new Map<string, string>());
    const { workspace, project } = place;
    useEffect(
        () => () => {
            void bundle?.close();
        },
        [bundle],
    );
    async function upload(
        data: Package,
        material: ImportMaterial,
        documentId: string,
    ) {
        if (material.source !== "searcher") return;
        let verified = 0,
            missing = 0;
        for (const asset of material.document.assets) {
            const entry = data.files.get(asset.path);
            if (!entry || asset.problem) {
                missing++;
                continue;
            }
            setProgress(`正在核验附件：${asset.name}`);
            await transfer(
                api,
                documentId,
                asset,
                entry,
                transfers.current,
            ).catch(invalidArchive);
            verified++;
        }
        setProgress(`附件已核验 ${verified} 份，缺失或不可用 ${missing} 份。`);
        setRetry(false);
    }
    return (
        <Dialog title="导入历史材料" onClose={close}>
            {!bundle ? (
                <Form
                    submit="读取材料"
                    onSubmit={async (data) => {
                        const file = data.get("archive");
                        if (file instanceof File)
                            setBundle(
                                await openPackage(file).catch(invalidArchive),
                            );
                    }}
                >
                    <p>
                        选择 Searcher 个人导出 ZIP（含 documents.json v2），或
                        spec-clarify 的 JSON
                        审核导出（v1）。仅选择已脱敏的材料。
                    </p>
                    <label>
                        导出文件
                        <input
                            type="file"
                            name="archive"
                            accept=".zip,.json"
                            required
                        />
                    </label>
                    <p className="meta">
                        每次导入一份文档，保留原文与旧回执。不访问外链，不迁入账号、授权或签署。
                    </p>
                </Form>
            ) : result ? (
                <div className="stack">
                    <p role="status">
                        已创建新文档与{" "}
                        {result.entries.filter((entry) => entry.itemId).length}{" "}
                        个待复核事项。{progress}
                    </p>
                    {retry && (
                        <Form
                            submit="重试未完成的附件"
                            onSubmit={async () => {
                                await upload(
                                    bundle,
                                    await bundle
                                        .read(selection)
                                        .catch(invalidArchive),
                                    result.documentId,
                                );
                            }}
                        />
                    )}
                    <Records record={result} />
                </div>
            ) : (
                <Form
                    submit="确认导入"
                    onSubmit={async (data) => {
                        const respondentId = String(data.get("respondentId"));
                        const key = selection + ":" + respondentId;
                        if (operation.current?.key !== key)
                            operation.current = { key, id: uuid() };
                        const material = await bundle
                            .read(selection)
                            .catch(invalidArchive);
                        const doc = await api.post(
                            "/imports",
                            {
                                operationId: operation.current.id,
                                workspaceId: workspace.id,
                                projectId: project?.id ?? null,
                                private: false,
                                respondentId,
                                material,
                            },
                            receipt,
                        );
                        const record = await api.get(
                            "/documents/" + doc.id + "/provenance",
                            provenance,
                        );
                        if (!record)
                            throw new ApiError(404, {
                                code: "NOT_FOUND",
                                message: "无法核对导入来源，请重新检查权限。",
                                details: {},
                            });
                        if (material.source === "searcher") {
                            try {
                                await upload(bundle, material, doc.id);
                            } catch (error) {
                                setRetry(true);
                                setProgress(
                                    "附件未全部发布。" + message(error),
                                );
                            }
                        }
                        setResult(record);
                    }}
                >
                    {progress && <p role="status">{progress}</p>}
                    <label>
                        来源文档
                        <select
                            value={selection}
                            onChange={(e) =>
                                setSelection(Number(e.target.value))
                            }
                        >
                            {bundle.choices.map((name, index) => (
                                <option key={index} value={index}>
                                    {name}
                                </option>
                            ))}
                        </select>
                    </label>
                    <label>
                        导入事项答复人
                        <MemberSelect
                            name="respondentId"
                            members={participants(
                                place,
                                false,
                                session.user.id,
                            )}
                            initialId={session.user.id}
                            placeholder="请选择有权答复的成员"
                        />
                    </label>
                    <p>
                        新建到「{project?.name ?? workspace.name}」，
                        {workspace.personal
                            ? "仅自己"
                            : project?.private
                              ? "项目成员"
                              : "空间成员"}
                        可见。旧记录一律未核验，不覆盖已有文档。
                    </p>
                </Form>
            )}
        </Dialog>
    );
}
export function ImportPanel({ workspace, project }: Place) {
    const [open, setOpen] = useState(false);
    return (
        <>
            <button type="button" onClick={() => setOpen(true)}>
                导入历史材料
            </button>
            {open && (
                <ImportDialog
                    key={project?.id ?? workspace.id}
                    place={{ workspace, project }}
                    close={() => setOpen(false)}
                />
            )}
        </>
    );
}
