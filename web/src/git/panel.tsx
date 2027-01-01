import { useEffect, useRef, useState } from "react";
import { Download, GitBranch, RotateCw } from "lucide-react";
import {
    gitOverview,
    type GitOverview,
    type GitRevision,
} from "../../../shared/git.ts";
import type { ItemDetail } from "../../../shared/items.ts";
import { ApiError, message } from "../api.ts";
import { useLogin } from "../identity/session.tsx";
import { planningScope, ReadResult, useRead } from "../planning/read.tsx";
import { when } from "../resource.tsx";
import { Notice } from "../ui.tsx";
import { GitEditor, statuses, type Editor } from "./editor.tsx";
import { RecoveredBranches, SourceTools } from "./source.tsx";
import "./panel.css";

type Props = {
    item: ItemDetail;
    reload: () => Promise<unknown>;
    onCheckout: () => void;
};
type Edit = (editor: Editor) => void;
const changes = { A: "新增", D: "删除", M: "修改" };
const sources = { manual: "人工登记", github: "GitHub 同步" };

function Review({
    overview,
    revision,
    edit,
    path,
}: {
    overview: GitOverview;
    revision: GitRevision;
    edit: Edit;
    path: string;
}) {
    const base = overview.checkouts.find(
        (entry) => entry.id === revision.checkoutId,
    )!;
    const { id, commit } = revision;
    const ci = overview.ci.filter(
        (run) => run.revisionId === id && run.commit === commit,
    );
    const pushes = overview.pushes.filter(
        (push) => push.revisionId === id && push.commit === commit,
    );
    const requests = overview.requests.filter(
        (link) => link.revisionId === id && link.commit === commit,
    );
    const target =
        commit && overview.canWrite ? { base, commit, revisionId: id } : null;
    return (
        <>
            <div className="git-facts">
                <p>
                    {base.repository} · {base.ref} · {when(revision.createdAt)}
                </p>
                <p>
                    对照基线 <code>{revision.baseline}</code>
                </p>
                <p>
                    {commit ? "提交 SHA" : "补丁摘要"}{" "}
                    <code>{commit ?? revision.digest}</code>
                </p>
            </div>
            <div className="row wrap between">
                <h3>变更文件 · {revision.files.length}</h3>
                <a
                    className="row"
                    download
                    href={`/api/v1${path}/revisions/${id}/patch`}
                >
                    <Download aria-hidden="true" />
                    下载补丁
                </a>
            </div>
            <ul className="git-files">
                {revision.files.map(({ path, status }) => (
                    <li key={status + path}>
                        <span data-change={status}>{changes[status]}</span>{" "}
                        <code>{path}</code>
                    </li>
                ))}
            </ul>
            <pre
                className="git-code"
                role="region"
                tabIndex={0}
                aria-label="基线与候选差异"
                dir="ltr"
            >
                {revision.patch}
            </pre>
            <h3>推送、CI 与合并请求</h3>
            {!commit ? (
                <p className="meta">
                    补丁没有提交 SHA，不能关联 CI 或合并请求。
                </p>
            ) : (
                <>
                    {pushes.map((push) => (
                        <div key={push.id} className="git-record">
                            <p>
                                托管推送已核实 · <code>{push.ref}</code>
                            </p>
                            <p className="meta">
                                提交 <code>{push.headSha}</code> ·{" "}
                                {when(push.createdAt)}
                            </p>
                            <p className="meta">审批 {push.approvalId}</p>
                        </div>
                    ))}
                    {!pushes.length && !ci.length && !requests.length && (
                        <p className="meta">此提交还没有回执或关联请求。</p>
                    )}
                    {ci.map((run) => (
                        <div key={run.id} className="git-record">
                            <div className="row wrap between">
                                <a
                                    href={run.url}
                                    target="_blank"
                                    rel="noreferrer"
                                >
                                    {run.name}
                                </a>
                                <span>
                                    {sources[run.source]} ·{" "}
                                    {statuses[run.status]}
                                </span>
                            </div>
                            <p className="meta">
                                {run.externalId} · {when(run.createdAt)}
                            </p>
                        </div>
                    ))}
                    {requests.map((link) => (
                        <div key={link.id} className="git-record">
                            <a href={link.url} target="_blank" rel="noreferrer">
                                {link.url}
                            </a>
                            <p className="meta">
                                {link.source === "hosted"
                                    ? `托管创建 PR · ${link.ref} → ${link.base}`
                                    : link.kind === "github"
                                      ? "GitHub PR"
                                      : "外部 MR"}{" "}
                                ·{" "}
                                {link.headSha
                                    ? "已同步提交 " + link.headSha
                                    : "人工关联，未核实请求的实际提交"}{" "}
                                · {when(link.createdAt)}
                            </p>
                            {link.source === "hosted" && (
                                <p className="meta">
                                    目标基线 <code>{link.baseSha}</code> · 审批{" "}
                                    {link.approvalId}
                                </p>
                            )}
                        </div>
                    ))}
                    {target && (
                        <div className="row wrap">
                            <button
                                type="button"
                                onClick={() =>
                                    edit({ action: "ci", ...target })
                                }
                            >
                                登记外部 CI
                            </button>
                            <button
                                type="button"
                                onClick={() =>
                                    edit({ action: "requests", ...target })
                                }
                            >
                                关联已有 PR 或 MR
                            </button>
                            {base.github && (
                                <button
                                    type="button"
                                    onClick={() =>
                                        edit({ action: "sync", ...target })
                                    }
                                >
                                    同步 GitHub
                                </button>
                            )}
                        </div>
                    )}
                </>
            )}
        </>
    );
}

function Workspace({
    item,
    reload,
    onCheckout,
    recoveryDenied,
    denyRecovery,
}: Props & { recoveryDenied: boolean; denyRecovery: () => void }) {
    const path = `/items/${item.id}/git`;
    const [editor, edit] = useState<Editor>();
    const [checkoutId, selectBase] = useState<string>();
    const [revisionId, selectRevision] = useState<string>();
    const [error, setError] = useState("");
    const [notice, report] = useState("");
    const feedback = useRef<HTMLParagraphElement>(null);
    useEffect(() => {
        if (notice) feedback.current?.focus();
    }, [notice]);
    async function refreshItem() {
        setError("");
        try {
            await reload();
        } catch (reason) {
            setError(message(reason));
        }
    }
    const load = useRead(path, gitOverview, String(item.revision), (reason) => {
        if (
            reason instanceof ApiError &&
            [401, 403, 404].includes(reason.status)
        ) {
            edit(undefined);
            void refreshItem();
        }
    });
    return (
        <section aria-label="Git 工作区" className="stack git-workspace">
            <div className="row wrap between">
                <p ref={feedback} tabIndex={-1} role="status" className="meta">
                    {notice || "人工检出与审阅，不会自动同步远程仓库。"}
                </p>
                <button
                    className="quiet"
                    type="button"
                    onClick={() => {
                        report("");
                        load.reload();
                        void refreshItem();
                    }}
                >
                    <RotateCw aria-hidden="true" />
                    刷新工作区
                </button>
            </div>
            {error && <Notice>{error}</Notice>}
            <ReadResult load={load}>
                {(overview) => {
                    const {
                        checkouts,
                        revisions,
                        repositories,
                        canWrite,
                        currentRevisionId,
                    } = overview;
                    const base =
                        checkouts.find((entry) => entry.id === checkoutId) ??
                        checkouts[0];
                    const selected =
                        revisions.find(
                            (entry) =>
                                entry.id === (revisionId ?? currentRevisionId),
                        ) ?? revisions[0];
                    return (
                        <>
                            {!canWrite && (
                                <p className="meta">
                                    只读模式，可审阅已有差异和下载补丁。
                                </p>
                            )}
                            {canWrite && !repositories.length && (
                                <p>
                                    暂无授权仓库。请联系实例管理员配置可读取的远程仓库。
                                </p>
                            )}
                            <div className="row wrap between">
                                <h3>检出基线</h3>
                                {canWrite && repositories.length > 0 && (
                                    <button
                                        type="button"
                                        className={base ? undefined : "primary"}
                                        onClick={() =>
                                            edit({
                                                action: "checkouts",
                                                revision: item.revision,
                                                repositories,
                                            })
                                        }
                                    >
                                        新建检出
                                    </button>
                                )}
                            </div>
                            {recoveryDenied ? (
                                <p role="status">
                                    恢复记录访问权限已变化，请先核对最新事项。
                                </p>
                            ) : (
                                <RecoveredBranches
                                    key={item.revision}
                                    item={item}
                                    denied={() => {
                                        denyRecovery();
                                        void refreshItem();
                                    }}
                                />
                            )}
                            {base ? (
                                <>
                                    <label>
                                        工作基线
                                        <select
                                            value={base.id}
                                            onChange={(event) =>
                                                selectBase(event.target.value)
                                            }
                                        >
                                            {checkouts.map((entry) => (
                                                <option
                                                    key={entry.id}
                                                    value={entry.id}
                                                >
                                                    {entry.ref} ·{" "}
                                                    {entry.baseline.slice(
                                                        0,
                                                        12,
                                                    )}{" "}
                                                    · {when(entry.createdAt)} ·{" "}
                                                    {entry.repository}
                                                </option>
                                            ))}
                                        </select>
                                    </label>
                                    <div className="git-facts">
                                        <p>
                                            {base.repository} · {base.ref}
                                        </p>
                                        <p>
                                            基线 SHA{" "}
                                            <code>{base.baseline}</code>
                                        </p>
                                        <p>
                                            允许修改：
                                            {base.paths.allow.join("、") ||
                                                "无"}{" "}
                                            · 禁止修改：
                                            {base.paths.deny.join("、") || "无"}
                                        </p>
                                    </div>
                                    <SourceTools
                                        key={base.id + ":" + item.revision}
                                        item={item}
                                        base={base}
                                        canCheckout={
                                            canWrite &&
                                            repositories.includes(
                                                base.repository,
                                            )
                                        }
                                        denied={() => {
                                            load.reload();
                                            void refreshItem();
                                        }}
                                    />
                                    {canWrite &&
                                        base.paths.allow.length > 0 &&
                                        repositories.includes(
                                            base.repository,
                                        ) && (
                                            <button
                                                className="primary"
                                                type="button"
                                                onClick={() =>
                                                    edit({
                                                        action: "revisions",
                                                        base,
                                                        revision: item.revision,
                                                    })
                                                }
                                            >
                                                添加候选
                                            </button>
                                        )}
                                </>
                            ) : (
                                <p className="meta">还没有检出记录。</p>
                            )}
                            {selected && (
                                <>
                                    <label className="git-history">
                                        查看候选
                                        <select
                                            value={selected.id}
                                            onChange={(event) =>
                                                selectRevision(
                                                    event.target.value,
                                                )
                                            }
                                        >
                                            {revisions.map((entry) => (
                                                <option
                                                    key={entry.id}
                                                    value={entry.id}
                                                >
                                                    {entry.id ===
                                                    currentRevisionId
                                                        ? "当前"
                                                        : "历史"}{" "}
                                                    ·{" "}
                                                    {entry.commit
                                                        ? "提交"
                                                        : "补丁"}{" "}
                                                    {(
                                                        entry.commit ??
                                                        entry.digest
                                                    ).slice(0, 12)}{" "}
                                                    · {when(entry.createdAt)}
                                                </option>
                                            ))}
                                        </select>
                                    </label>
                                    {selected.id !== currentRevisionId && (
                                        <p role="status">
                                            正在查看历史候选，以下差异和回执不属于当前版本。
                                        </p>
                                    )}
                                    <Review
                                        key={selected.id}
                                        revision={selected}
                                        overview={overview}
                                        edit={(value) => {
                                            report("");
                                            edit(value);
                                        }}
                                        path={path}
                                    />
                                </>
                            )}
                        </>
                    );
                }}
            </ReadResult>
            {editor && (
                <GitEditor
                    path={path}
                    editor={editor}
                    close={() => edit(undefined)}
                    denied={() => {
                        edit(undefined);
                        load.reload();
                        void refreshItem();
                    }}
                    saved={(id) => {
                        if (editor.action === "checkouts") {
                            selectBase(id);
                            onCheckout();
                        }
                        if (editor.action === "revisions") selectRevision(id);
                        report(
                            {
                                checkouts: "已检出基线。",
                                revisions: "已保存 Git 候选。",
                                ci: "已登记外部 CI。",
                                requests: "已关联请求。",
                                sync: "已同步 GitHub。",
                            }[editor.action],
                        );
                        edit(undefined);
                        load.reload();
                    }}
                />
            )}
        </section>
    );
}

export function GitPanel(props: Props) {
    const [open, setOpen] = useState(false);
    // A draft can keep the stale owner revision mounted after a handoff.
    // Keep the denial outside both the overview request and the disclosure.
    const [deniedFor, setDeniedFor] = useState<string>();
    const version = props.item.id + ":" + props.item.revision;
    const { session } = useLogin();
    const workspace =
        open &&
        session.workspaces.find((entry) => entry.id === props.item.workspaceId);
    return (
        <details
            className="section git-panel"
            onToggle={(event) => setOpen(event.currentTarget.open)}
        >
            <summary>
                <GitBranch aria-hidden="true" />
                Git 工作区
            </summary>
            {workspace && (
                <Workspace
                    key={props.item.id + planningScope(workspace)}
                    recoveryDenied={deniedFor === version}
                    denyRecovery={() => setDeniedFor(version)}
                    {...props}
                />
            )}
        </details>
    );
}
