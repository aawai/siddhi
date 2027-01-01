import { useEffect, useRef, useState } from "react";
import { ArrowUp, FileCode, Folder } from "lucide-react";
import {
    branchApproval,
    branchHistory,
    branchIntent,
    branchObservation,
    branchRecord,
    recoveredBranches,
    sourceFile,
    sourceTree,
    type BranchApproval,
    type BranchEntry,
} from "../../../shared/branches.ts";
import type { GitCheckout } from "../../../shared/git.ts";
import type { ItemDetail } from "../../../shared/items.ts";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { ReadResult, useRead } from "../planning/read.tsx";
import { Dialog, Form, Notice } from "../ui.tsx";
import { uuid } from "../uuid.ts";
import "./source.css";

type Scope = {
    item: ItemDetail;
    base: GitCheckout;
    canCheckout: boolean;
    denied: () => void;
};
type Location = { path: string; onError: (error: unknown) => void };

function FileContent({
    path,
    onError,
    file,
    baseline,
}: Location & { file: string; baseline: string }) {
    const load = useRead(
        path + "?path=" + encodeURIComponent(file),
        sourceFile,
        baseline,
        onError,
    );
    return (
        <ReadResult load={load}>
            {(value) =>
                value.baseline === baseline && value.path === file ? (
                    <pre
                        aria-label={file}
                        className="git-code"
                        tabIndex={0}
                        role="region"
                        dir="ltr"
                    >
                        {value.text || "（空文件）"}
                    </pre>
                ) : (
                    <Notice>基线已变化，请刷新工作区。</Notice>
                )
            }
        </ReadResult>
    );
}
function Directory({
    files,
    path,
    onError,
    baseline,
}: Location & { files: string[]; baseline: string }) {
    const [folder, open] = useState("");
    const [file, select] = useState("");
    const heading = useRef<HTMLHeadingElement>(null);
    const folders = new Set<string>();
    const names: string[] = [];
    if (!file)
        for (const entry of files) {
            if (!entry.startsWith(folder)) continue;
            const slash = entry.indexOf("/", folder.length);
            if (slash === -1) names.push(entry);
            else folders.add(entry.slice(0, slash + 1));
        }
    function visit(directory: string, name = "") {
        select(name);
        open(directory);
        heading.current?.focus();
    }
    return (
        <div className="stack">
            <div className="row wrap between">
                <h4 ref={heading} tabIndex={-1} aria-live="polite">
                    {file || folder || "根目录"}
                </h4>
                {(folder || file) && (
                    <button
                        type="button"
                        className="quiet"
                        onClick={() =>
                            visit(
                                file
                                    ? folder
                                    : folder.slice(
                                          0,
                                          folder.lastIndexOf(
                                              "/",
                                              folder.length - 2,
                                          ) + 1,
                                      ),
                            )
                        }
                    >
                        <ArrowUp aria-hidden="true" />
                        返回上级
                    </button>
                )}
            </div>
            {file ? (
                <FileContent
                    path={path}
                    file={file}
                    baseline={baseline}
                    onError={onError}
                />
            ) : (
                <ul className="git-source-list">
                    {Array.from(folders, (name) => (
                        <li key={name}>
                            <button
                                type="button"
                                className="quiet"
                                onClick={() => visit(name)}
                            >
                                <Folder aria-hidden="true" />
                                {name.slice(folder.length)}
                            </button>
                        </li>
                    ))}
                    {names.map((name) => (
                        <li key={name}>
                            <button
                                type="button"
                                className="quiet"
                                onClick={() => visit(folder, name)}
                            >
                                <FileCode aria-hidden="true" />
                                {name.slice(folder.length)}
                            </button>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}
function Source({ path, onError, base }: Location & { base: GitCheckout }) {
    const load = useRead(path, sourceTree, base.id, onError);
    return (
        <div className="stack">
            <p className="meta">
                固定在 {base.baseline.slice(0, 12)}
                ，不跟随分支更新。只列出授权范围内不超过 512 KiB
                的普通文本文件。
            </p>
            <ReadResult load={load}>
                {({ baseline, files }) =>
                    baseline !== base.baseline ? (
                        <Notice>基线已变化，请刷新工作区。</Notice>
                    ) : files.length ? (
                        <Directory
                            files={files}
                            baseline={baseline}
                            path={path}
                            onError={onError}
                        />
                    ) : (
                        <p role="status">此基线没有可浏览的文件。</p>
                    )
                }
            </ReadResult>
        </div>
    );
}

function CheckHead({
    path,
    onError,
    record,
    clearNotice,
}: Location & { record: BranchEntry; clearNotice?: () => void }) {
    const [open, toggle] = useState(false);
    const [status, setStatus] = useState(record.status);
    return (
        <div className="git-record">
            <p role="status">
                <strong>{record.approval.branch}</strong> · 操作回执：
                {outcomes[status]}
            </p>
            <p className="meta">
                授权 {record.approval.id} · 事项第 {record.approval.revision} 版
            </p>
            <p className="meta">原操作人 {record.actorId}</p>
            <details
                onToggle={(e) => {
                    toggle(e.currentTarget.open);
                    if (e.currentTarget.open) clearNotice?.();
                }}
            >
                <summary>核对远程分支 {record.approval.branch}</summary>
                {open && (
                    <RemoteHead
                        path={path + "/" + record.approval.id}
                        onError={onError}
                        update={setStatus}
                    />
                )}
            </details>
        </div>
    );
}
export function RecoveredBranches({
    item,
    denied,
}: Pick<Scope, "item" | "denied">) {
    const { session } = useLogin();
    if (session.user.id !== item.ownerId) return null;
    return (
        <RecoveredList
            path={`/items/${item.id}/git/recovered-branches`}
            onError={(error) => {
                if (
                    error instanceof ApiError &&
                    [401, 403, 404].includes(error.status)
                )
                    denied();
            }}
        />
    );
}
function RecoveredList({ path, onError }: Location) {
    const load = useRead(path, recoveredBranches, path, onError);
    if (!load.error && !load.value?.length) return null;
    return (
        <details className="git-source">
            <summary>核对恢复前的远程分支</summary>
            <p className="meta">
                按原事项和固定提交核对，无需重新检出。只读，不会再次创建或恢复授权。
            </p>
            <ReadResult load={load}>
                {(records) => (
                    <div className="stack">
                        {records.map((record) => (
                            <div key={record.approval.id}>
                                <div className="git-facts">
                                    <p>
                                        原仓库 <code>{record.repository}</code>
                                    </p>
                                    <p>
                                        原来源 <code>{record.ref}</code>
                                    </p>
                                    <p>
                                        固定提交{" "}
                                        <code>{record.approval.baseline}</code>
                                    </p>
                                </div>
                                <CheckHead
                                    record={record}
                                    path={path}
                                    onError={onError}
                                />
                            </div>
                        ))}
                    </div>
                )}
            </ReadResult>
        </details>
    );
}

function RemoteHead({
    path,
    onError,
    update,
}: Location & { update: (status: BranchEntry["status"]) => void }) {
    const load = useRead(path, branchObservation, path, onError);
    const status = load.value?.status;
    useEffect(() => {
        if (status) update(status);
    }, [status, update]);
    return (
        <ReadResult load={load}>
            {({ approval, head }) => (
                <div className="stack">
                    <p role="status">
                        远端现状：
                        {head === null
                            ? "当前未查到分支。"
                            : head === approval.baseline
                              ? "当前提交与基线一致。"
                              : "当前提交与基线不同。"}{" "}
                        只核对现状，不会再次创建。
                    </p>
                    {head && <code>{head}</code>}
                    <button type="button" onClick={load.reload}>
                        重新核对
                    </button>
                </div>
            )}
        </ReadResult>
    );
}

function BranchDialog({
    path,
    onError,
    base,
    item,
    close,
    finish,
}: Location &
    Pick<Scope, "base" | "item"> & {
        close: () => void;
        finish: (notice: string) => void;
    }) {
    const { api } = useLogin();
    const [approval, setApproval] = useState<BranchApproval>();
    const [expired, expire] = useState(false);
    const controller = useRef<AbortController | null>(null);
    useEffect(() => () => controller.current?.abort(), []);
    useEffect(() => {
        if (!approval) return;
        const timer = window.setTimeout(
            () => expire(true),
            Math.max(0, Date.parse(approval.expiresAt) - Date.now()),
        );
        return () => window.clearTimeout(timer);
    }, [approval]);
    async function preview(form: FormData) {
        const intent = branchIntent.safeParse({
            operationId: uuid(),
            branch: form.get("branch"),
            baseline: base.baseline,
            revision: item.revision,
        });
        if (!intent.success)
            throw new ApiError(400, {
                code: "BRANCH_NAME",
                details: {},
                message:
                    "请输入新的短分支名，例如 fix/save。不要使用 refs/、siddhi/、提交 SHA 或特殊符号。",
            });
        controller.current = new AbortController();
        try {
            const result = await api.post(
                path,
                intent.data,
                branchApproval,
                undefined,
                AbortSignal.any([
                    controller.current.signal,
                    AbortSignal.timeout(15000),
                ]),
            );
            if (
                result.checkoutId !== base.id ||
                result.itemId !== item.id ||
                result.revision !== item.revision ||
                result.repository !== base.repository ||
                result.ref !== base.ref ||
                result.baseline !== base.baseline ||
                result.branch !== intent.data.branch
            )
                throw new ApiError(409, {
                    code: "BRANCH_STALE",
                    details: {},
                    message: "授权不匹配，请刷新后重新核对。",
                });
            setApproval(result);
        } catch (error) {
            onError(error);
            throw error;
        }
    }
    if (!approval)
        return (
            <Dialog key="preview" title="新建远程分支" onClose={close}>
                <Form
                    submit="核对授权范围"
                    onSubmit={preview}
                    className="stack git-form"
                >
                    <p>
                        从 <code>{base.ref}</code>{" "}
                        的固定提交创建。下一步需单独确认，此时不会写入仓库。
                    </p>
                    <label>
                        新分支名
                        <input
                            name="branch"
                            required
                            maxLength={229}
                            autoComplete="off"
                            placeholder="fix/save"
                        />
                    </label>
                </Form>
            </Dialog>
        );
    return (
        <Dialog key="confirm" title="确认一次建分支授权" onClose={close}>
            <div className="git-facts git-approval stack">
                <p>
                    事项：{approval.title} · 第 {approval.revision} 版<br />
                    <code>{approval.itemId}</code>
                </p>
                <p>
                    仓库：<code>{approval.repository}</code>
                </p>
                <p>
                    来源：<code>{approval.ref}</code>
                    <br />
                    固定提交：<code>{approval.baseline}</code>
                </p>
                <p>
                    新分支：<strong>{approval.branch}</strong>
                </p>
                <p>
                    仅本次有效，截止{" "}
                    {new Date(approval.expiresAt).toLocaleString("zh-CN", {
                        hour12: false,
                    })}
                </p>
            </div>
            {expired ? (
                <Notice>授权已过期，请关闭后重新核对。</Notice>
            ) : (
                <Form
                    submit="确认并创建分支"
                    danger
                    onSubmit={async () => {
                        controller.current = new AbortController();
                        const signal = controller.current.signal;
                        try {
                            const result = await api.post(
                                path + "/" + approval.id + "/confirm",
                                { operationId: uuid(), approval },
                                branchRecord,
                                undefined,
                                AbortSignal.any([
                                    signal,
                                    AbortSignal.timeout(75000),
                                ]),
                            );
                            if (!signal.aborted)
                                finish(
                                    `${approval.branch}：${outcomes[result.status]}`,
                                );
                        } catch (error) {
                            if (signal.aborted) return;
                            onError(error);
                            finish(
                                error instanceof ApiError && error.status < 500
                                    ? message(error)
                                    : "结果未明，请刷新记录并核对远程分支，不要再次提交。",
                            );
                        }
                    }}
                >
                    <label className="row">
                        <input type="checkbox" required />
                        仅允许新建，不覆盖、不提交、不提合并请求或合并。
                    </label>
                </Form>
            )}
        </Dialog>
    );
}
const outcomes = {
    created: "已创建分支。",
    unknown: "结果未明，仅可核对，不会重发。",
    blocked: "未发出写入，请核对基线、分支名和授权。",
};
function Branches({
    path,
    onError,
    item,
    base,
}: Location & Pick<Scope, "base" | "item">) {
    const load = useRead(path, branchHistory, base.id, onError);
    const [open, toggle] = useState(false);
    const [notice, report] = useState("");
    return (
        <div className="stack">
            {notice && <p role="status">{notice}</p>}
            <ReadResult load={load}>
                {({ canCreate, frozen, records }) => (
                    <>
                        <div className="row wrap between">
                            {canCreate ? (
                                <button
                                    type="button"
                                    onClick={() => {
                                        report("");
                                        toggle(true);
                                    }}
                                >
                                    新建远程分支
                                </button>
                            ) : (
                                <p className="meta">
                                    {frozen
                                        ? "恢复后缺少可核验的授权或流水，建分支已冻结。仍可核对历史记录。"
                                        : !base.paths.allow.length
                                          ? "此检出只记录基线，不允许创建分支。"
                                          : "当前只读。需要可处理的事项和已配置发布目标的 HTTPS 分支。"}
                                </p>
                            )}
                            <button
                                type="button"
                                className="quiet"
                                onClick={() => {
                                    report("");
                                    load.reload();
                                }}
                            >
                                刷新分支记录
                            </button>
                        </div>
                        {records.map((record) => (
                            <CheckHead
                                key={record.approval.id}
                                record={record}
                                path={path}
                                onError={onError}
                                clearNotice={() => report("")}
                            />
                        ))}
                        {open && canCreate && (
                            <BranchDialog
                                path={path}
                                onError={onError}
                                item={item}
                                base={base}
                                close={() => toggle(false)}
                                finish={(text) => {
                                    toggle(false);
                                    report(text);
                                    load.reload();
                                }}
                            />
                        )}
                    </>
                )}
            </ReadResult>
        </div>
    );
}
export function SourceTools({ item, base, canCheckout, denied }: Scope) {
    const { session } = useLogin();
    const [browse, showSource] = useState(false);
    const [branches, showBranches] = useState(false);
    const path = `/items/${item.id}/git/checkouts/${base.id}`;
    function onError(error: unknown) {
        if (error instanceof ApiError && [401, 403, 404].includes(error.status))
            denied();
    }
    return (
        <div className="stack git-source">
            <details onToggle={(event) => showSource(event.currentTarget.open)}>
                <summary>浏览固定版本代码</summary>
                {browse &&
                    (base.paths.allow.length === 0 ? (
                        <p role="status">
                            此检出只记录基线。
                            {canCheckout
                                ? "请新建检出并指定允许修改的路径后再浏览。"
                                : "请联系事项负责人或执行人补充检出路径。"}
                        </p>
                    ) : (
                        <Source
                            base={base}
                            path={path + "/source"}
                            onError={onError}
                        />
                    ))}
            </details>
            {session.user.id === item.ownerId && (
                <details
                    onToggle={(event) => showBranches(event.currentTarget.open)}
                >
                    <summary>远程分支与授权记录</summary>
                    {branches && (
                        <Branches
                            item={item}
                            base={base}
                            path={path + "/branches"}
                            onError={onError}
                        />
                    )}
                </details>
            )}
        </div>
    );
}
