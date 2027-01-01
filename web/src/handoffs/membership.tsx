import { useState } from "react";
import type { Workspace } from "../../../shared/identity.ts";
import { receipt } from "../../../shared/items.ts";
import { useLogin } from "../identity/session.tsx";
import { MemberSelect } from "../member-select.tsx";
import { Dialog, Form } from "../ui.tsx";
import { uuid } from "../uuid.ts";

const titles = {
    owners: "添加团队所有者",
    "transfer-project": "移交项目",
    leave: "退出团队",
};
type Action = {
    mode: keyof typeof titles;
    operationId: string;
    project?: Workspace["projects"][number];
};
export function TeamMembership({ workspace }: { workspace: Workspace }) {
    const { session, api, refresh } = useLogin();
    const [action, setAction] = useState<Action>();
    const [result, setResult] = useState("");
    if (workspace.personal) return null;
    const owner = workspace.role === "owner";
    const projects = workspace.projects.filter(
        (p) => p.ownerId === session.user.id,
    );
    const target = action?.project;
    const candidates = workspace.members.filter(
        (m) =>
            m.id !== session.user.id &&
            (target
                ? m.role === "owner" && target.memberIds.includes(m.id)
                : m.role === "member"),
    );
    const leaving = action?.mode === "leave";
    return (
        <section className="section stack" aria-label="团队交接">
            <h2>团队交接</h2>
            {owner && (
                <>
                    <p className="muted">
                        先添加接手的团队所有者，再移交名下项目。私有项目须先授予访问权。
                    </p>
                    <div>
                        <button
                            type="button"
                            onClick={() =>
                                setAction({
                                    mode: "owners",
                                    operationId: uuid(),
                                })
                            }
                        >
                            {titles.owners}
                        </button>
                    </div>
                    {projects.map((p) => (
                        <div className="line" key={p.id}>
                            <span>{p.name}</span>
                            <button
                                type="button"
                                className="quiet"
                                aria-label={`移交项目：${p.name}`}
                                onClick={() =>
                                    setAction({
                                        mode: "transfer-project",
                                        project: p,
                                        operationId: uuid(),
                                    })
                                }
                            >
                                移交项目
                            </button>
                        </div>
                    ))}
                </>
            )}
            {result && <p role="status">{result}</p>}
            <div className="row wrap between">
                <span className="meta">
                    退出前，请移交所有共享事项的负责人职责（包括已完成和已取消）及未完的执行工作。待答问题请先答复或请负责人改派。已归档事项请先找回。
                </span>
                <button
                    type="button"
                    className="quiet warn"
                    onClick={() =>
                        setAction({ mode: "leave", operationId: uuid() })
                    }
                >
                    退出团队
                </button>
            </div>
            {action && (
                <Dialog
                    title={titles[action.mode]}
                    onClose={() => setAction(undefined)}
                >
                    {!leaving && !candidates.length ? (
                        <p>
                            {target
                                ? "请先添加有权访问此项目的其他团队所有者。"
                                : "暂无可添加的成员，请先邀请成员加入团队。"}
                        </p>
                    ) : (
                        <Form
                            submit={
                                leaving
                                    ? "确认退出团队"
                                    : target
                                      ? "确认移交项目"
                                      : "确认添加所有者"
                            }
                            danger={leaving}
                            onSubmit={async (data) => {
                                await api.post(
                                    `/workspaces/${workspace.id}/${action.mode}`,
                                    {
                                        operationId: action.operationId,
                                        ...(!leaving && {
                                            toId: data.get("toId"),
                                        }),
                                        ...(target && { projectId: target.id }),
                                    },
                                    receipt,
                                );
                                if (leaving) {
                                    location.replace("/");
                                    return;
                                }
                                await refresh();
                                setResult(
                                    target
                                        ? `已移交项目「${target.name}」。`
                                        : "已添加团队所有者。",
                                );
                                setAction(undefined);
                            }}
                        >
                            {leaving ? (
                                <p>
                                    退出「{workspace.name}
                                    」后将失去团队访问权，所有设备都会退出登录。你的账号仍可登录其他空间。团队保留正式成果和署名，私人草稿不移交。
                                </p>
                            ) : (
                                <>
                                    <p>
                                        {target
                                            ? `接手人将管理「${target.name}」，原项目邀请失效。你仍保留项目访问权。`
                                            : "对方可管理团队成员和创建项目。此操作不会转移本机管理员身份，也不会授予私有项目或私人草稿的访问权。"}
                                    </p>
                                    <label>
                                        {target ? "项目接手人" : "新团队所有者"}
                                        <MemberSelect
                                            name="toId"
                                            members={candidates}
                                            initialId=""
                                            placeholder="请选择成员"
                                        />
                                    </label>
                                </>
                            )}
                        </Form>
                    )}
                </Dialog>
            )}
        </section>
    );
}
